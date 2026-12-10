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
