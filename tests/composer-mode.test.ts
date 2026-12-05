import { runInNewContext } from "node:vm";
import { expect, test, vi } from "vitest";
import type { ChromeClient } from "../src/chrome.js";
import { needsInstantComposer, selectInstantComposer } from "../src/composer-mode.js";

test("the Instant request selects the webpage's leftmost lane before submission", async () => {
  let lane = 6;
  let expanded = false;
  let active: unknown;
  const slider = {};
  const picker = {
    get textContent() { return lane === 6 ? "6.2 Astra Pro" : "即时"; },
    focus() { active = picker; },
    getAttribute(key: string) {
      if (key === "aria-expanded") return String(expanded);
      if (key === "aria-controls" && expanded) return "picker-menu";
      if (key === "data-selected-reasoning-effort") return "none";
      return null;
    },
  };
  const document = {
    get activeElement() { return active; },
    querySelector: () => picker,
    querySelectorAll: () => [],
    getElementById: (id: string) => id === "picker-menu" && { contains: (node: unknown) => node === slider },
  };
  const dispatchKeyEvent = vi.fn(async ({ type, code }) => {
    if (type !== "keyUp") return;
    if (code === "Space" && active === picker) { expanded = true; active = slider; }
    if (code === "ArrowLeft" && active === slider) lane = Math.max(1, lane - 1);
    if (code === "Escape" && active === slider) { expanded = false; active = picker; }
  });
  const client = {
    Runtime: { evaluate: async ({ expression }: { expression: string }) => ({
      result: { value: runInNewContext(expression, { document }) },
    }) },
    Input: { dispatchKeyEvent },
  } as unknown as ChromeClient;

  await selectInstantComposer(client);
  expect(lane).toBe(1);
  expect(expanded).toBe(false);
  expect(dispatchKeyEvent.mock.calls.filter(([e]) => e.type === "keyDown").map(([e]) => e.code))
    .toEqual(["Space", ...Array(5).fill("ArrowLeft"), "Escape"]);
  dispatchKeyEvent.mockClear();
  await selectInstantComposer(client);
  expect(dispatchKeyEvent).not.toHaveBeenCalled();
});

test("does not mistake Pro or reasoning requests for Instant", () => {
  expect(needsInstantComposer({ model: "gpt-5-6", prompt: "test" })).toBe(true);
  expect(needsInstantComposer({ model: "gpt-6-pro", prompt: "test" })).toBe(false);
  expect(needsInstantComposer({ model: "gpt-6.2-astra-wm", prompt: "test" })).toBe(false);
  expect(needsInstantComposer({ model: "gpt-5-6-thinking", prompt: "test" })).toBe(false);
});
