import type { KeyboardEvent } from "react";

/** Enter runs `action`, except while an input method is still composing text. */
export const onEnter =
  (action: (() => void) | undefined) =>
  (e: KeyboardEvent<HTMLElement>): void => {
    if (action && e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      action();
    }
  };

/** Alt+S, the other "send" key. By the physical key, so that a Mac, where Option+S types a letter, counts too; Ctrl+Alt (AltGr) does not. */
export const isAltS = (e: { altKey: boolean; ctrlKey: boolean; metaKey: boolean; code: string }): boolean => e.altKey && !e.ctrlKey && !e.metaKey && e.code === "KeyS";

/**
 * Letting go of Alt after Alt+S would open the browser's menu bar (and take the keyboard focus into it), as a lone press of Alt does. The release is
 * taken here, once, so the menu stays shut. Call it from the keydown that handled Alt+S.
 */
export function keepMenuClosed(): void {
  if (waiting) return; // a key held down repeats the keydown
  waiting = true;
  const onUp = (e: globalThis.KeyboardEvent): void => {
    if (e.key !== "Alt") return;
    waiting = false;
    window.removeEventListener("keyup", onUp, true);
    e.preventDefault();
  };
  window.addEventListener("keyup", onUp, true);
}
let waiting = false;
