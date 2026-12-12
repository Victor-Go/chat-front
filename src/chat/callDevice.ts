/**
 * What a browser lets a call page do about the phone itself: keep the screen from sleeping, and choose where the other person's voice comes out.
 * It cannot ring a locked phone, turn the screen off near the ear or pick the earpiece on iOS; those are not available to a web page.
 * Nothing here is stored.
 */

interface WakeLockSentinelLike {
  release(): Promise<void>;
}
interface WakeLockApi {
  request(type: "screen"): Promise<WakeLockSentinelLike>;
}

/**
 * Keeps the screen awake while a call lasts (a screen that sleeps takes the page's connection with it on most phones). The browser drops the lock
 * whenever the page is hidden, so it is asked for again when the page comes back. Returns a function that gives it up; where the browser has no
 * Wake Lock this does nothing and the returned function is a no-op.
 */
export function keepScreenAwake(): () => void {
  const api = (typeof navigator !== "undefined" ? (navigator as { wakeLock?: WakeLockApi }).wakeLock : undefined) ?? null;
  if (!api) return () => {};
  let sentinel: WakeLockSentinelLike | null = null;
  let stopped = false;
  const acquire = () => {
    if (stopped || sentinel) return;
    api
      .request("screen")
      .then((s) => {
        if (stopped) void s.release().catch(() => {});
        else sentinel = s;
      })
      .catch(() => {
        /* refused (battery saver, a hidden page): the call goes on, the screen may sleep */
      });
  };
  const onVisible = () => {
    if (document.visibilityState === "visible") {
      sentinel = null; // the browser released it when the page was hidden
      acquire();
    }
  };
  document.addEventListener("visibilitychange", onVisible);
  acquire();
  return () => {
    stopped = true;
    document.removeEventListener("visibilitychange", onVisible);
    void sentinel?.release().catch(() => {});
    sentinel = null;
  };
}

export interface Output {
  id: string;
  label: string;
}

type Sinkable = HTMLMediaElement & { setSinkId?: (id: string) => Promise<void> };

/** Can the page choose the output device? (Desktop Chrome and Edge, some Android Chrome; not iOS Safari: there the system's own picker is the way.) */
export function canChooseOutput(): boolean {
  return typeof HTMLMediaElement !== "undefined" && "setSinkId" in HTMLMediaElement.prototype && !!navigator.mediaDevices?.enumerateDevices;
}

/** The speakers and headphones the browser lists (names appear once the microphone has been allowed). */
export async function listOutputs(): Promise<Output[]> {
  if (!canChooseOutput()) return [];
  try {
    const devices = await navigator.mediaDevices.enumerateDevices();
    return devices.filter((d) => d.kind === "audiooutput").map((d, i) => ({ id: d.deviceId, label: d.label || String(i + 1) }));
  } catch {
    return [];
  }
}

/** Sends the voice to this device. False when the browser refuses. */
export async function sendOutputTo(el: HTMLMediaElement, id: string): Promise<boolean> {
  const sink = el as Sinkable;
  if (!sink.setSinkId) return false;
  try {
    await sink.setSinkId(id);
    return true;
  } catch {
    return false;
  }
}

/** Calls `fn` when a headset or speaker is plugged in or taken out. Returns the way to stop. */
export function onOutputsChange(fn: () => void): () => void {
  const md = typeof navigator !== "undefined" ? navigator.mediaDevices : undefined;
  if (!md?.addEventListener) return () => {};
  md.addEventListener("devicechange", fn);
  return () => md.removeEventListener("devicechange", fn);
}

/** The page counts as a phone's when it is this narrow; hands-free is offered only then, and drops out when the page grows wider. */
export const PHONE_WIDTH = "(max-width: 640px)";
/** How much louder hands-free makes the voice: the slider's ends and where it starts. */
export const LOUD_MIN = 1;
export const LOUD_MAX = 3;
export const LOUD_DEFAULT = 1.5;

/** Can the page make the voice louder than the browser plays it? (Web Audio, in every current phone browser.) */
export function canBoost(): boolean {
  return typeof AudioContext !== "undefined" && typeof AudioContext.prototype.createGain === "function" && typeof AudioContext.prototype.createMediaStreamSource === "function";
}

let boostContext: AudioContext | null = null;

export interface Boost {
  setGain(gain: number): void;
  stop(): void;
}

/**
 * Plays `stream` through a gain stage (1 = as it is, up to LOUD_MAX) and a compressor that keeps a loud voice from clipping. The caller mutes the
 * <audio> element that holds the stream (it must stay attached, or some browsers send no sound to Web Audio) and calls `stop` to hand the sound back.
 * Call it from a tap: a browser starts audio only after one. Nothing is stored.
 */
export function boostVoice(stream: MediaStream, gain: number): Boost {
  if (!boostContext || boostContext.state === "closed") boostContext = new AudioContext();
  const ctx = boostContext;
  void ctx.resume().catch(() => {});
  const source = ctx.createMediaStreamSource(stream);
  const amp = ctx.createGain();
  const limiter = ctx.createDynamicsCompressor();
  limiter.threshold.value = -10;
  limiter.knee.value = 6;
  limiter.ratio.value = 12;
  limiter.attack.value = 0.003;
  limiter.release.value = 0.25;
  const set = (g: number) => {
    amp.gain.value = Math.min(LOUD_MAX, Math.max(LOUD_MIN, g));
  };
  set(gain);
  source.connect(amp);
  amp.connect(limiter);
  limiter.connect(ctx.destination);
  return {
    setGain: set,
    stop: () => {
      source.disconnect();
      amp.disconnect();
      limiter.disconnect();
    },
  };
}
