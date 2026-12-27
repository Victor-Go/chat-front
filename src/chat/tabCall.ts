import { ApiError } from "./net/api";

/**
 * Two tabs of one browser cannot both be signed in: the one that signs in (or unlocks) ends the other's session. A call is lost with it, so the tabs talk
 * about it over a channel of their own: a tab that is about to take the session asks whether another is on a call, and tells it to hang up properly first.
 */
const channel = typeof BroadcastChannel === "undefined" ? null : new BroadcastChannel("chat-call");

let busy: () => boolean = () => false;
let hangUp: () => void = () => {};
let heard: (() => void) | null = null;

/** The call flow of this tab: whether it is on a call, and how it hangs up (the other side is told, and the record is written). */
export function registerCalls(inCall: () => boolean, end: () => void): void {
  busy = inCall;
  hangUp = end;
}

channel?.addEventListener("message", (e: MessageEvent) => {
  if (e.data === "ask") {
    if (busy()) channel.postMessage("busy");
  } else if (e.data === "busy") heard?.();
  else if (e.data === "takeover" && busy()) hangUp();
});

/** Is another tab of this browser on a call? Those that are answer at once; a tab that does not answer in time is taken as not on one. */
export function otherTabInCall(waitMs = 300): Promise<boolean> {
  if (!channel) return Promise.resolve(false);
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      heard = null;
      resolve(false);
    }, waitMs);
    heard = () => {
      clearTimeout(timer);
      heard = null;
      resolve(true);
    };
    channel.postMessage("ask");
  });
}

/** Said just before this tab's request that ends the other tabs' session goes out: a tab on a call hangs up properly while its session still works. */
export function tellTakeover(): void {
  channel?.postMessage("takeover");
}

const WARNED_MS = 60_000;
let warnedAt = -Infinity;
/**
 * Called before a sign-in or an unlock. If another tab is on a call it throws once, with a text that says so; the same attempt made again within a
 * minute goes through (and that call is ended properly).
 */
export async function warnIfCallElsewhere(): Promise<void> {
  if (Date.now() - warnedAt < WARNED_MS) {
    warnedAt = -Infinity;
    return;
  }
  if (await otherTabInCall()) {
    warnedAt = Date.now();
    throw new ApiError(0, "conflict", { reason: "call_elsewhere" });
  }
}
