import { useEffect, useState } from "react";
import { callInProgress, lock, touch } from "./client";
import { useCodeLock } from "./codeLock";
import { LOCK_MINUTES, useChat } from "./store";

/** Anything the user does with the page counts, including swiping. A mouse only counts when it really moves (see MOVE_*). */
// Not "scroll": the chat scrolls itself to a new message, and that must not look like the person. A scroll by the person comes
// with a touch, a wheel, a key or a pointer.
const ACTIVITY = ["pointerdown", "touchstart", "touchmove", "wheel", "keydown", "input"] as const;
const WARN_MS = 30_000;
/** The server ends a session nobody is heard from for ten minutes, and a one-time sign-in may be left alone for longer than that. */
const BEAT_MS = 4 * 60_000;
/** A mouse or pen moving at least this many pixels within this time is activity; a nudge of the desk or a twitch is not. */
const MOVE_PX = 10;
const MOVE_MS = 1000;

/**
 * Without activity a kept sign-in locks after LOCK_MINUTES, and a one-time one signs out after the minutes chosen for it. The last-activity time is a plain number in memory, so a
 * phone that was in the background is judged by the clock when the page comes back, not by a timer that
 * the OS may have frozen. Nothing is stored.
 */
export function useIdleLogout(enabled: boolean, idleNotice: (minutes: number) => string): { warning: boolean } {
  const [warning, setWarning] = useState(false);
  useEffect(() => {
    if (!enabled) {
      setWarning(false); // signed out (by this timer or any other way): the warning that was up has nothing left to warn about
      return;
    }
    let last = Date.now();
    let beat = last;
    const check = () => {
      const minutes = useCodeLock.getState().registered ? LOCK_MINUTES : useChat.getState().idleMinutes;
      const limit = minutes * 60_000;
      // A voice call is activity: the person is talking, not idle, and signing them out would cut the call.
      if (callInProgress()) last = Date.now();
      const idle = Date.now() - last;
      // The term of the password sign-in is over, however busy the page is: the code screen comes up and the server answers there.
      const term = useCodeLock.getState();
      if (term.registered && !callInProgress() && Date.now() + useChat.getState().clockSkew >= term.expiresAt) return lock(null);
      if (idle >= limit) return lock(term.registered ? null : idleNotice(minutes));
      setWarning(limit - idle <= WARN_MS);
      if (minutes > LOCK_MINUTES && Date.now() - beat >= BEAT_MS) {
        beat = Date.now();
        touch();
      }
    };
    const onActivity = () => {
      last = Date.now();
      setWarning((w) => (w ? false : w));
      touch();
    };
    // Touch moves are swipes and always count; a mouse or pen has to cover MOVE_PX within MOVE_MS (measured from the last anchor point).
    let ax = 0;
    let ay = 0;
    let at = 0;
    const onMove = (e: PointerEvent) => {
      if (e.pointerType === "touch") return onActivity();
      const now = Date.now();
      if (now - at > MOVE_MS) {
        ax = e.clientX;
        ay = e.clientY;
        at = now;
      } else if (Math.hypot(e.clientX - ax, e.clientY - ay) >= MOVE_PX) {
        at = 0; // the next move starts a new measurement
        onActivity();
      }
    };
    const timer = setInterval(check, 1000);
    const onVisible = () => {
      if (document.visibilityState === "visible") check();
    };
    for (const name of ACTIVITY) window.addEventListener(name, onActivity, { passive: true, capture: true });
    window.addEventListener("pointermove", onMove, { passive: true, capture: true });
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("pageshow", check);
    return () => {
      clearInterval(timer);
      for (const name of ACTIVITY) window.removeEventListener(name, onActivity, { capture: true });
      window.removeEventListener("pointermove", onMove, { capture: true });
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("pageshow", check);
    };
  }, [enabled, idleNotice]);
  return { warning };
}

/** Leaving the page (a reload, closing it, bfcache or navigation) wipes every key and message from memory and ends the session (lock). */
export function useWipeOnLeave(enabled: boolean): void {
  useEffect(() => {
    if (!enabled) return;
    const onHide = () => lock(null);
    window.addEventListener("pagehide", onHide);
    return () => window.removeEventListener("pagehide", onHide);
  }, [enabled]);
}

/**
 * A page that comes back from the back/forward cache starts from nothing: whatever is left is wiped, and the person signs in again.
 * Always listening, because by then the page is already signed out.
 */
export function useReturnFromCache(): void {
  useEffect(() => {
    const onShow = (e: PageTransitionEvent) => {
      if (!e.persisted) return;
      lock(null);
    };
    window.addEventListener("pageshow", onShow);
    return () => window.removeEventListener("pageshow", onShow);
  }, []);
}

/**
 * Blurs everything the moment the page loses focus or visibility, so app switchers and screenshots do not
 * show messages. The attribute is set synchronously inside the event (before React renders) because some
 * platforms take the snapshot immediately.
 */
export function usePrivacyCover(enabled: boolean): { covered: boolean; uncover: () => void } {
  const [covered, setCovered] = useState(false);
  useEffect(() => {
    const root = document.documentElement;
    if (!enabled) {
      root.removeAttribute("data-covered");
      return;
    }
    const cover = () => {
      root.setAttribute("data-covered", "");
      setCovered(true);
    };
    const uncover = () => {
      root.removeAttribute("data-covered");
      setCovered(false);
    };
    const onVisibility = () => (document.visibilityState === "hidden" ? cover() : document.hasFocus() && uncover());
    window.addEventListener("blur", cover);
    window.addEventListener("focus", uncover);
    window.addEventListener("pagehide", cover);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("blur", cover);
      window.removeEventListener("focus", uncover);
      window.removeEventListener("pagehide", cover);
      document.removeEventListener("visibilitychange", onVisibility);
      root.removeAttribute("data-covered");
    };
  }, [enabled]);
  return {
    covered,
    uncover: () => {
      document.documentElement.removeAttribute("data-covered");
      setCovered(false);
    },
  };
}
