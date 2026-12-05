/**
 * Minimal conversation-mapping shapes used to prove that a Pro turn has
 * actually finished. ChatGPT adds many unrelated fields to these objects; the
 * verifier deliberately ignores them.
 */
export interface ConversationMappingMessage {
  id?: string;
  author?: { role?: string };
  recipient?: string;
  channel?: string | null;
  create_time?: number;
  content?: { content_type?: string; parts?: unknown[] };
  status?: string;
  end_turn?: boolean | null;
  metadata?: {
    model_slug?: string;
    turn_exchange_id?: string;
    poll_interval_ms?: number;
    reasoning_status?: string | null;
    is_visually_hidden_from_conversation?: boolean;
    finish_details?: { type?: string };
    post_response_feedback?: { evaluated_message_id?: string };
  } & Record<string, unknown>;
}

export interface ConversationMappingNode {
  id?: string;
  parent?: string | null;
  children?: string[];
  message?: ConversationMappingMessage | null;
}

export type ConversationMapping = Record<string, ConversationMappingNode>;

export interface ProTurnCompletion {
  done: boolean;
  finalText?: string;
  finalMessageId?: string;
  modelSlug?: string;
  finishReason?: string;
  reason?: string;
}

type KeyedMessage = {
  key: string;
  message: ConversationMappingMessage;
};

/**
 * Decide whether one exact Pro turn has reached a trustworthy final state.
 *
 * Important: `end_turn`, `finished_successfully`, stream terminators, and
 * create_time ordering are not completion proof. Pro can emit several short
 * progress texts carrying both flags and then resume reasoning. The live
 * mapping observed in August 2026 instead has this structural contract:
 *
 *   ... reasoning nodes -> reasoning_recap(reasoning_ended)
 *       -> recipient=all text(finish_details.type=stop)
 *
 * Newer turns can omit the recap and mark the selected terminal text with
 * channel="final" instead. For both formats we check for later or incomparable
 * reasoning nodes from the same turn. An optional current_node key can select between
 * completed branches, but cannot excuse unresolved reasoning on another branch.
 * Failing closed is intentional: an unverifiable response must not be
 * returned or persisted as though it were the final answer.
 */
export function evaluateProTurnCompletion(
  mapping: ConversationMapping,
  turnExchangeId: string,
  currentNodeKey?: string | null,
): ProTurnCompletion {
  if (!turnExchangeId) {
    return { done: false, reason: "missing turn_exchange_id" };
  }

  const turnMessages: KeyedMessage[] = [];
  for (const [key, node] of Object.entries(mapping)) {
    const message = node.message;
    if (!message || message.author?.role !== "assistant") continue;
    if (message.metadata?.turn_exchange_id !== turnExchangeId) continue;
    turnMessages.push({ key, message });
  }

  if (turnMessages.length === 0) {
    return { done: false, reason: "no assistant nodes for current turn_exchange_id" };
  }

  const reasoningEnded = turnMessages.filter(({ message }) =>
    message.content?.content_type === "reasoning_recap" &&
    message.recipient === "all" &&
    message.status === "finished_successfully" &&
    // The recap ends reasoning, not the turn. Since October 2026 the live
    // frontend marks it end_turn=false; the descendant final text below must
    // still carry end_turn=true.
    message.metadata?.reasoning_status === "reasoning_ended"
  );
  const terminalTexts = turnMessages.filter(({ message }) => {
    const parts = message.content?.parts;
    const finishType = message.metadata?.finish_details?.type;
    return message.content?.content_type === "text" &&
      message.recipient === "all" &&
      !message.metadata?.post_response_feedback &&
      (message.channel == null || message.channel === "final") &&
      message.status === "finished_successfully" &&
      message.end_turn === true &&
      // finish_details is absent entirely on minimal Pro turns (observed
      // 2026-08: trivial prompts produce end_turn=true + finished_successfully
      // with no finish_details object). Absent is fine; an explicit non-stop
      // type (max_tokens, …) still disqualifies.
      (finishType === "stop" || finishType === undefined) &&
      typeof message.id === "string" &&
      message.id.length > 0 &&
      Array.isArray(parts) &&
      typeof parts[0] === "string" &&
      parts[0].length > 0;
  });

  const hasSelection = currentNodeKey !== undefined && currentNodeKey !== null;
  const verifiedTexts = terminalTexts.filter(({ key, message }) =>
    (hasSelection && message.channel === "final") ||
    reasoningEnded.some((ended) => isDescendantOf(mapping, key, ended.key))
  );
  if (verifiedTexts.length === 0) {
    return {
      done: false,
      reason: reasoningEnded.length === 0
        ? "trusted reasoning_ended signal not present"
        : "no terminal recipient=all text after trusted reasoning_ended",
    };
  }

  const activeReasoning = turnMessages.filter(({ message }) =>
    message.metadata?.reasoning_status === "is_reasoning"
  );

  // current_node is a selector, not completion evidence. Validate its branch
  // and only discount historical reasoning on other independently finished
  // branches. A stale pointer, unfinished sibling, or corrupt ancestry must
  // not turn a progress message into a final answer.
  let candidates = verifiedTexts;
  if (hasSelection) {
    if (typeof currentNodeKey !== "string" || !hasValidAncestry(mapping, currentNodeKey)) {
      return { done: false, reason: "invalid current_node or ancestry" };
    }
    const completeLeaves = verifiedTexts.filter(({ key }) =>
      hasValidAncestry(mapping, key) &&
      !verifiedTexts.some((other) => isDescendantOf(mapping, other.key, key))
    );
    // A post-answer survey can become current_node. It points directly to
    // the answer it evaluates, both by parent key and by message id.
    const selected = mapping[currentNodeKey]!;
    const feedback = selected.message?.metadata?.post_response_feedback;
    const message = selected.message;
    const parent = selected.parent ? mapping[selected.parent]?.message : undefined;
    // Astra can append a finished, hidden thoughts display node after its final text.
    const hiddenTail = message?.author?.role === "assistant" && message.content?.content_type === "thoughts" &&
      message.status === "finished_successfully" && message.end_turn === false &&
      message.metadata?.is_visually_hidden_from_conversation === true &&
      message.metadata.reasoning_status === null && !selected.children?.length && parent?.channel === "final";
    const selectedAnswer = selected.parent && message?.metadata?.turn_exchange_id === turnExchangeId &&
      ((feedback && feedback.evaluated_message_id === parent?.id) || hiddenTail)
      ? selected.parent : currentNodeKey;
    candidates = completeLeaves.filter(({ key }) => key === selectedAnswer);
    if (candidates.length !== 1) {
      return { done: false, reason: "current_node is not a verified terminal leaf for this turn" };
    }
    if (!activeReasoning.every((active) =>
      active.key !== selectedAnswer &&
      !isDescendantOf(mapping, active.key, selectedAnswer) &&
      completeLeaves.some((leaf) => isDescendantOf(mapping, leaf.key, active.key))
    )) {
      return { done: false, reason: "unresolved reasoning remains on selected or sibling branch" };
    }
  }

  const structurallySafe = candidates.filter((candidate) =>
    hasSelection || activeReasoning.every((active) => {
      if (isDescendantOf(mapping, candidate.key, active.key)) return true;
      // Active reasoning after the candidate is a definite early-preamble
      // signature. An incomparable same-turn branch is also not proof of
      // completion, so reject it conservatively.
      return false;
    })
  );
  if (structurallySafe.length === 0) {
    return {
      done: false,
      reason: "active or graph-incomparable reasoning remains for final text candidate",
    };
  }

  // Prefer the leaf-most safe terminal text by ancestry, never by create_time.
  // Multiple incomparable leaves mean the branch is ambiguous, so fail closed.
  const leafCandidates = structurallySafe.filter((candidate) =>
    !structurallySafe.some((other) =>
      other.key !== candidate.key && isDescendantOf(mapping, other.key, candidate.key)
    )
  );
  if (leafCandidates.length !== 1) {
    return {
      done: false,
      reason: `ambiguous terminal text branches (${leafCandidates.length})`,
    };
  }

  const finalCandidate = leafCandidates[0];
  if (!finalCandidate) {
    return { done: false, reason: "terminal text candidate disappeared" };
  }
  const parts = finalCandidate.message.content?.parts;
  const finalText = Array.isArray(parts) && typeof parts[0] === "string" ? parts[0] : "";
  const finalMessageId = finalCandidate.message.id;
  if (!finalMessageId || !finalText) {
    return { done: false, reason: "terminal text is missing id or content" };
  }

  return {
    done: true,
    finalText,
    finalMessageId,
    modelSlug: finalCandidate.message.metadata?.model_slug,
    finishReason: finalCandidate.message.metadata?.finish_details?.type,
  };
}

function hasValidAncestry(mapping: ConversationMapping, key: string): boolean {
  const seen = new Set<string>();
  let current: string | null | undefined = key;
  while (current !== null && current !== undefined) {
    if (!current || seen.has(current) || !Object.hasOwn(mapping, current)) return false;
    seen.add(current);
    const node: ConversationMappingNode | undefined = mapping[current];
    if (!node || (node.parent != null && typeof node.parent !== "string")) return false;
    current = node.parent;
  }
  return true;
}

function isDescendantOf(
  mapping: ConversationMapping,
  descendantKey: string,
  ancestorKey: string,
): boolean {
  if (descendantKey === ancestorKey) return false;
  const seen = new Set<string>();
  let currentKey: string | null | undefined = descendantKey;
  while (currentKey && !seen.has(currentKey)) {
    seen.add(currentKey);
    const parent: string | null | undefined = mapping[currentKey]?.parent;
    if (!parent) return false;
    if (parent === ancestorKey) return true;
    currentKey = parent;
  }
  return false;
}
