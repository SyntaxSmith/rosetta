import { setTimeout as wait } from "node:timers/promises";
import type { ChromeClient } from "./chrome.js";

export const ASTRA_MODEL = "gpt-6.2-astra-wm";
export const ASTRA_PRO_EFFORT = "ultra";

/** Select the available controls in the web picker before typing a Pro prompt. */
export async function selectAstraPro({ Runtime, Input }: ChromeClient): Promise<void> {
  const inspect = async (action = "") => {
    const { result } = await Runtime.evaluate({
      expression: `(() => {
        const visible = selector => [...document.querySelectorAll(selector)].find(e => e.offsetWidth && e.offsetHeight);
        const picker = visible('button[data-composer-navigation-target="reasoning"]');
        const menu = visible('[role="menu"]');
        const family = [...(menu?.querySelectorAll('[role="menuitemradio"]') || [])]
          .find(e => /^(?:GPT[- ])?6\\.2 Astra$/i.test(e.textContent.trim()));
        const slider = menu?.querySelector('[role="slider"],input[type="range"]');
        const selected = picker?.getAttribute('aria-expanded') !== 'true' &&
          /6\\.2\\s+Astra\\s+Pro/i.test(picker?.textContent || '') &&
          picker?.getAttribute('data-selected-reasoning-effort') === 'ultra';
        const element = ({ picker, family, slider })[${JSON.stringify(action)}];
        if (element && !element.disabled && element.getAttribute('aria-disabled') !== 'true') {
          element.focus();
        }
        const r = element?.getBoundingClientRect();
        return { selected, label: picker?.textContent, open: picker?.getAttribute('aria-expanded') === 'true',
          point: r && !element.disabled && element.getAttribute('aria-disabled') !== 'true' ?
            {x:r.x + r.width / 2, y:r.y + r.height / 2} : undefined,
          hasSlider: !!slider, chosen: family?.getAttribute('aria-checked') === 'true',
          focused: !!element && element === document.activeElement && !element.disabled &&
            element.getAttribute('aria-disabled') !== 'true' };
      })()`,
      returnByValue: true,
    });
    if (!result?.value) throw new Error("Could not read the ChatGPT model picker.");
    return result.value as { selected: boolean; label?: string; open: boolean; hasSlider: boolean;
      chosen: boolean; focused: boolean; point?: { x: number; y: number } };
  };
  const click = async (point: { x: number; y: number }) => {
    for (const type of ["mousePressed", "mouseReleased"] as const) {
      await Input.dispatchMouseEvent({ type, ...point, button: "left", clickCount: 1 });
    }
  };
  const key = async (name: string, code: string, keyCode: number) => {
    for (const type of ["keyDown", "keyUp"] as const) {
      await Input.dispatchKeyEvent({ type, key: name, code, windowsVirtualKeyCode: keyCode });
    }
  };
  const openMenu = async () => {
    const picker = await inspect("picker");
    if (picker.selected && !picker.open) return picker;
    if (!picker.open && picker.point) await click(picker.point);
    for (let i = 0; i < 10; i++) {
      const state = await inspect();
      if (state.open && state.hasSlider) return state;
      await wait(100);
    }
    throw new Error(`Could not find GPT-6.2 Astra in the ChatGPT model picker (selection: ${picker.label ?? "loading"}).`);
  };
  for (let i = 0; i < 20; i++) {
    const state = await inspect();
    if (state.selected) return;
    await wait(100);
  }
  const current = await inspect();
  const menu = await openMenu();
  if (menu.selected && !menu.open) return;
  if (!/6\.2\s+Astra/i.test(current.label ?? "") && !menu.chosen) {
    const family = await inspect("family");
    if (!family.point) throw new Error("GPT-6.2 Astra is unavailable in the ChatGPT model picker.");
    await click(family.point);
    await wait(150);
    if ((await inspect()).selected) return;
    const reopened = await openMenu();
    if (reopened.selected && !reopened.open) return;
  }
  if (!(await inspect("slider")).focused) throw new Error("The Astra reasoning slider is unavailable.");
  for (let i = 0; i < 5; i++) await key("ArrowRight", "ArrowRight", 39);
  if ((await inspect()).open) await key("Escape", "Escape", 27);
  for (let i = 0; i < 10; i++) {
    if ((await inspect()).selected) return;
    await wait(100);
  }
  throw new Error("ChatGPT did not confirm 6.2 Astra Pro. No prompt was sent.");
}
