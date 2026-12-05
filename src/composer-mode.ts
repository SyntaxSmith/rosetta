import { setTimeout as wait } from "node:timers/promises";
import type { ChromeClient } from "./chrome.js";
import type { RunConversationInput } from "./types.js";
import { ASTRA_MODEL } from "./astra.js";

const PICKER = 'button[data-composer-navigation-target="reasoning"]';
export const PRO_COMPOSER = `/\\bpro\\b/i.test(document.querySelector(${JSON.stringify(PICKER)})?.textContent || '')`;
export const INSTANT_COMPOSER = `(() => {
  const picker = document.querySelector(${JSON.stringify(PICKER)});
  return picker?.getAttribute('data-selected-reasoning-effort') === 'none' &&
    picker.getAttribute('aria-expanded') !== 'true' && !(${PRO_COMPOSER});
})()`;

export const COMPOSER_DIALOG = `(() => {
  const dialog = [...document.querySelectorAll('dialog[open], [role="alertdialog"], [role="dialog"][aria-modal="true"]')]
    .find(el => el.getClientRects().length && getComputedStyle(el).visibility === 'visible');
  if (!dialog) return null;
  const title = dialog.getAttribute('aria-label') || dialog.querySelector('h1,h2,[role="heading"]')?.textContent;
  return (title || dialog.textContent || '').trim().slice(0, 160) || 'unnamed dialog';
})()`;

export function needsInstantComposer({ model, thinkingEffort }: RunConversationInput): boolean {
  return !!model && thinkingEffort === undefined && !isProModel(model) && !/-thinking(?:-|$)/i.test(model);
}

export function isProModel(model: string): boolean {
  return model === ASTRA_MODEL || /(?:^|-)pro(?:-|$)/i.test(model);
}

interface PickerState {
  instant: boolean;
  expanded: boolean;
  ready: boolean;
  canOpen: boolean;
  dialog: string | null;
}

async function pickerState(runtime: ChromeClient["Runtime"], focus = false): Promise<PickerState> {
  const { result } = await runtime.evaluate({
    expression: `(() => {
      const dialog = ${COMPOSER_DIALOG};
      const picker = document.querySelector(${JSON.stringify(PICKER)});
      const expanded = picker?.getAttribute('aria-expanded') === 'true';
      const instant = ${INSTANT_COMPOSER};
      if (!dialog && ${focus} && !instant && !expanded) picker?.focus();
      const popup = document.getElementById(picker?.getAttribute('aria-controls') || '');
      const active = document.activeElement;
      return {
        instant, expanded, dialog, canOpen: !!picker && active === picker &&
          !picker.disabled && picker.getAttribute('aria-disabled') !== 'true',
        ready: expanded && !!(popup?.contains(active) || active?.closest('[role="menu"]') ||
          active?.matches('[role="slider"], input[type="range"]')),
      };
    })()`,
    returnByValue: true,
  });
  const state = result?.value as PickerState | undefined;
  if (!state) throw new Error("Could not read the ChatGPT model picker. No prompt was sent.");
  if (state.dialog) throw new Error(`ChatGPT is blocked by a dialog: ${state.dialog}`);
  return state;
}

/** Set the actual webpage lane before any typed prompt can be submitted. */
export async function selectInstantComposer({ Runtime, Input }: ChromeClient): Promise<void> {
  const poll = async (until: (state: PickerState) => boolean, focus = false) => {
    let state = await pickerState(Runtime, focus);
    for (let i = 0; !until(state) && i < 10; i++) {
      await wait(100);
      state = await pickerState(Runtime, focus);
    }
    return state;
  };
  const start = await poll(state => state.instant || state.expanded || state.canOpen, true);
  if (start.instant && !start.expanded) return;

  const key = async (name: string, windowsVirtualKeyCode: number, code = name) => {
    await Input.dispatchKeyEvent({ type: "keyDown", key: name, code, windowsVirtualKeyCode });
    await Input.dispatchKeyEvent({ type: "keyUp", key: name, code, windowsVirtualKeyCode });
  };
  if (!start.expanded) {
    if (!start.canOpen) throw new Error("Could not focus the ChatGPT model picker. No prompt was sent.");
    await key(" ", 32, "Space");
  }
  const opened = await poll(state => state.ready);
  if (!opened.ready) throw new Error("Could not open the ChatGPT model picker. No prompt was sent.");

  // The current picker has at most six strength positions; the leftmost is Instant.
  for (let i = 0; i < 5; i++) await key("ArrowLeft", 37);
  await key("Escape", 27);

  const state = await poll(state => state.instant && !state.expanded);
  if (!state.instant || state.expanded) {
    throw new Error("ChatGPT did not confirm Instant mode. No prompt was sent.");
  }
}
