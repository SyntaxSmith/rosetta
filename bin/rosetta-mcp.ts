#!/usr/bin/env node
/**
 * rosetta-mcp — Model Context Protocol server for rosetta.
 *
 * Speaks MCP over stdio. Exposes a `consult` tool that runs a one-shot or
 * recall-threaded conversation against ChatGPT (instant or Pro) and returns
 * the assistant's text. Designed to be registered in Claude Code, Codex CLI,
 * Cline, or any other MCP-aware host.
 *
 * # Conversation model
 *
 * Each `rosetta-mcp` process IS one conversation by default — equivalent to
 * a single chatgpt.com tab where you keep typing into the same chat. The
 * server holds the current `(conversationId, messageId)` in memory so back-
 * to-back `consult` calls automatically thread together. When the host
 * (Claude Code, Codex, Cline, …) shuts the server down, the in-memory
 * conversation is gone — restart = clean slate.
 *
 * Tool args control deviations from that default:
 *   - `fresh: true`           → abandon the current session conversation, start
 *                               a new one (which becomes the new session default).
 *                               Like clicking "New chat" on chatgpt.com.
 *   - `recall: "<name>"`      → ignore session, route this call through a
 *                               disk-persisted named thread (`~/.rosetta/state.json`).
 *                               Use for long-lived contexts that must survive
 *                               MCP server restarts. Multiple distinct names
 *                               coexist as parallel contexts.
 *   - `fresh: true` + `recall: "<name>"` → reset that named thread, start over.
 *
 * # Configuration via env
 *   ROSETTA_CDP_PORT  — CDP debug port of the auth-holder Chrome (default 9222)
 *   ROSETTA_CDP_HOST  — CDP debug host (default 127.0.0.1)
 *   ROSETTA_TIMEOUT_MS — wall-clock cap per call in ms (default 60 min, 0 disables)
 */

import { createRequire } from "node:module";
import { ASTRA_MODEL } from "../src/astra.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import {
  clearThread,
  closeAllOpenTabs,
  openSession,
  RosettaAuthError,
  RosettaRequestError,
  runConversation,
  type RunConversationInput,
} from "../src/index.js";

const SERVER_NAME = "rosetta";
// Report the real package version in the MCP handshake instead of a drifting
// hardcode. "../package.json" resolves when running the TS source (tsx/CLI
// hacking); "../../package.json" resolves from the published dist/bin layout.
function readServerVersion(): string {
  const require = createRequire(import.meta.url);
  for (const p of ["../package.json", "../../package.json"]) {
    try {
      const v = require(p) as { version?: string };
      if (typeof v.version === "string") return v.version;
    } catch { /* try next layout */ }
  }
  return "0.0.0";
}
const SERVER_VERSION = readServerVersion();

const port = Number(process.env["ROSETTA_CDP_PORT"] ?? 9222);
const host = process.env["ROSETTA_CDP_HOST"] ?? "127.0.0.1";

// Optional wall-clock override passed through to runConversation.
const timeoutEnv = Number(process.env["ROSETTA_TIMEOUT_MS"]);
const timeoutMs = Number.isFinite(timeoutEnv) && timeoutEnv >= 0 ? timeoutEnv : undefined;

// Per-MCP-server-process conversation pointer. Lives in memory only —
// process exit = clean reset. Cross-process persistence is opt-in via the
// `recall: "<name>"` arg, which routes to ~/.rosetta/state.json instead.
let sessionConvId: string | undefined;
let sessionMsgId: string | undefined;

const server = new McpServer({
  name: SERVER_NAME,
  version: SERVER_VERSION,
});

server.registerTool(
  "consult",
  {
    description:
      "Send a prompt to ChatGPT (instant or Pro) via a logged-in Chrome and " +
      "return the assistant's text. Pro thinking can take 30s–15min depending " +
      "on the prompt; the call blocks until the answer streams back.\n\n" +
      "By default, successive calls in the same MCP session continue the same " +
      "conversation (multi-turn context retained). Keep that default for follow-ups, " +
      "revisions, related subtasks, and new evidence. Pass `fresh: true` only for a " +
      "genuinely unrelated problem, an independent zero-context/adversarial review, " +
      "an overlong or contaminated thread, or an explicit user request. Use " +
      "`recall: \"<name>\"` for a disk-persisted thread that survives process restarts.",
    inputSchema: {
      prompt: z.string().min(1).describe("The user prompt to send to ChatGPT."),
      pro: z
        .boolean()
        .optional()
        .describe(
          "Use 6.2 Astra Pro, the default ChatGPT model. " +
            "kept for backward compatibility.",
        ),
      model: z
        .string()
        .optional()
        .describe(
          `Explicit model slug (overrides pro). Default ${ASTRA_MODEL} (6.2 Astra Pro, ultra). Other ` +
            "tiers: `gpt-5-6-thinking` (thinking), `gpt-5-6` (base), `gpt-5-5-pro` (legacy Pro).",
        ),
      thinkingEffort: z
        .string()
        .optional()
        .describe(
          "6.2 Astra Pro defaults to ultra. Other thinking_effort values include standard, extended and max. The web UI's " +
            "中/高/极高 lanes are `gpt-5-6-thinking` with these three values. Omit to use " +
            "the model's natural default.",
        ),
      fresh: z
        .boolean()
        .optional()
        .describe(
          "Abandon the current session conversation and start a new one. The new " +
            "conversation becomes the session default for subsequent calls. Combine " +
            "with `recall` to reset that named thread instead. Do not use for ordinary " +
            "follow-ups or related subtasks; reserve it for unrelated problems, " +
            "independent zero-context/adversarial reviews, overlong/contaminated " +
            "threads, or an explicit user request.",
        ),
      recall: z
        .string()
        .optional()
        .describe(
          "Use a disk-persisted named thread (survives MCP server restarts). " +
            "Different names coexist as independent parallel contexts. Omit to use " +
            "the current MCP session's in-memory conversation.",
        ),
      conversationId: z
        .string()
        .optional()
        .describe("Continue an explicit ChatGPT conversation by id (advanced; overrides session/recall)."),
      parentMessageId: z
        .string()
        .optional()
        .describe("Branch from a specific message id (advanced)."),
      attachments: z
        .array(z.string())
        .optional()
        .describe(
          "Local file paths to attach to the prompt (images, PDFs, CSVs, etc.). " +
            "Each file is fed into ChatGPT's composer the same way drag-dropping in the web UI does. " +
            "20 MB per-file cap. Sequential — fail-fast if any file errors.",
        ),
    },
  },
  async (args, extra) => {
    const cdp = await openSession({ port, host });

    // Progress heartbeat. MCP hosts abort calls whose server stays silent too
    // long — Claude Code's stdio idle watchdog defaults to 30 min, which plain
    // Pro CoT can exceed. Emitting notifications/progress every minute keeps
    // the call alive and surfaces elapsed-time/char-count updates to the host
    // UI. No-ops when the host sent no progressToken.
    const progressToken = extra._meta?.progressToken;
    const startedAt = Date.now();
    let streamedChars = 0;
    const sendProgress = (message: string): void => {
      if (progressToken === undefined) return;
      void extra
        .sendNotification({
          method: "notifications/progress",
          params: {
            progressToken,
            progress: Math.round((Date.now() - startedAt) / 1000),
            message,
          },
        })
        .catch(() => undefined);
    };
    const heartbeat = setInterval(() => {
      const minutes = Math.round((Date.now() - startedAt) / 60_000);
      sendProgress(
        streamedChars > 0
          ? `streaming answer… ${minutes} min elapsed, ${streamedChars} chars so far`
          : `ChatGPT is thinking… ${minutes} min elapsed`,
      );
    }, 60_000);

    try {
      const model = args.model ?? ASTRA_MODEL;
      const usingNamedThread = typeof args.recall === "string" && args.recall.length > 0;

      // If `fresh` is set, wipe whichever thread we'd otherwise carry forward.
      if (args.fresh) {
        if (usingNamedThread) {
          clearThread(args.recall as string);
        } else {
          sessionConvId = undefined;
          sessionMsgId = undefined;
        }
      }

      // Build runConversation input. Three branches:
      //   1. Named cross-session thread → delegate everything to runConversation's
      //      `recall` machinery (it'll load + save to disk, auto-keepConversation).
      //   2. Implicit MCP session thread → pass conversationId/parentMessageId by
      //      hand from in-memory state; capture the result back into module scope.
      //   3. Caller explicitly pinned conversationId/parentMessageId → those win.
      const runInput: RunConversationInput = {
        prompt: args.prompt,
        model,
      };
      if (args.thinkingEffort) runInput.thinkingEffort = args.thinkingEffort;
      let isSessionThread = false;
      if (usingNamedThread) {
        runInput.recall = args.recall as string;
      } else {
        isSessionThread = true;
        if (sessionConvId && sessionMsgId) {
          runInput.conversationId = sessionConvId;
          runInput.parentMessageId = sessionMsgId;
        }
      }
      if (args.conversationId) runInput.conversationId = args.conversationId;
      if (args.parentMessageId) runInput.parentMessageId = args.parentMessageId;
      if (args.attachments && args.attachments.length > 0) {
        runInput.attachments = args.attachments.map((p) => ({ path: p }));
      }

      const result = await runConversation(cdp, runInput, {
        // Always keep the conversation alive — both named threads and the
        // session thread want to chain into future calls.
        keepConversation: true,
        timeoutMs,
        onChunk: (delta) => {
          streamedChars += delta.length;
        },
      });

      // Update the in-memory session pointer if this call participated in
      // the session thread. Named-thread persistence is handled by
      // runConversation itself.
      if (isSessionThread && result.conversationId && result.messageId) {
        sessionConvId = result.conversationId;
        sessionMsgId = result.messageId;
      }

      return {
        content: [
          {
            type: "text" as const,
            text: result.text,
          },
        ],
        structuredContent: {
          text: result.text,
          conversationId: result.conversationId,
          messageId: result.messageId,
          modelSlug: result.modelSlug ?? model,
          finishReason: result.finishReason ?? "",
          tookMs: result.tookMs,
          eventCount: result.eventCount,
          serverPid: process.pid,
          threadKind: usingNamedThread ? ("named" as const) : ("session" as const),
          threadName: usingNamedThread ? args.recall : undefined,
        },
      };
    } catch (err) {
      const message =
        err instanceof RosettaAuthError
          ? `auth error [${err.code}]: ${err.message}${err.hint ? `\nhint: ${err.hint}` : ""}`
          : err instanceof RosettaRequestError
            ? `request error [${err.code}] HTTP ${err.status}: ${err.message}` +
              (err.bodySnippet ? `\nbody: ${err.bodySnippet.slice(0, 240)}` : "")
            : err instanceof Error
              ? err.message
              : String(err);
      return {
        content: [{ type: "text" as const, text: message }],
        isError: true,
      };
    } finally {
      clearInterval(heartbeat);
      await cdp.close();
    }
  },
);

// Close any tabs we opened on graceful shutdown so the user's Chrome
// doesn't accumulate /c/<id> tabs from killed/restarted MCP sessions.
// SIGKILL still leaks (no signal delivered), but Ctrl-C and SIGTERM are
// covered. We snapshot the close-all promise on first signal so a second
// signal can hard-exit without waiting.
let __shuttingDown = false;
function gracefulShutdown(signal: NodeJS.Signals): void {
  if (__shuttingDown) {
    process.exit(130);
    return;
  }
  __shuttingDown = true;
  closeAllOpenTabs()
    .catch(() => undefined)
    .finally(() => process.exit(signal === "SIGTERM" ? 143 : 130));
  // Hard cap: if cleanup hangs, exit anyway after 3 s.
  setTimeout(() => process.exit(signal === "SIGTERM" ? 143 : 130), 3_000).unref();
}
process.on("SIGINT", gracefulShutdown);
process.on("SIGTERM", gracefulShutdown);

await server.connect(new StdioServerTransport());
