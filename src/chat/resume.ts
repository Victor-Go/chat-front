/**
 * Staying signed in over a reload, when the person chose it (protocol section 6). This is the only file that touches web storage.
 * sessionStorage holds the session token, the master key sealed with a key that only the server keeps, the idle time and the time
 * of the last activity. Once the session is over the server gives the key to nobody, so what is left here opens nothing.
 */
import { importAesKey, open, seal, utf8 } from "../lib/crypto/aead";
import { randomBytes } from "../lib/crypto/secrets";
import { fromB64, toB64 } from "./crypto/b64";
import type { Lang } from "./i18n";

const NAME = "chat.resume";
const AAD = utf8("chat/resume/v1");
/** Activity this close before the page goes away is taken to be the reload itself (F5, pull to refresh, reaching for the button). */
export const RELOAD_GESTURE_MS = 3000;

export interface Saved {
  token: string;
  box: string;
  idleMinutes: number;
  lang: Lang;
  last: number;
}

/** Recent activity times, oldest first: the newest one older than the reload gesture, and everything after it. */
let recent: number[] = [];

const read = (): Saved | null => {
  try {
    const v = JSON.parse(window.sessionStorage.getItem(NAME) ?? "null") as Partial<Saved> | null;
    return v && typeof v.token === "string" && typeof v.box === "string" && typeof v.idleMinutes === "number" && typeof v.last === "number" ? (v as Saved) : null;
  } catch {
    return null;
  }
};
const write = (v: Saved): boolean => {
  try {
    window.sessionStorage.setItem(NAME, JSON.stringify(v));
    return true;
  } catch {
    return false;
  }
};

export function clearSaved(): void {
  recent = [];
  try {
    window.sessionStorage.removeItem(NAME);
  } catch {
    /* no storage, nothing kept */
  }
}

export const isSaved = (): boolean => read() !== null;

/** Seals the master key with a new key. Returns that key (for the server) and the record to store once the server has it. */
export async function sealResume(mk: Uint8Array, v: Omit<Saved, "box">): Promise<{ key: string; saved: Saved }> {
  const raw = randomBytes(32);
  const nonce = randomBytes(12);
  const ct = await seal(await importAesKey(raw), nonce, AAD, mk);
  const key = toB64(raw);
  raw.fill(0);
  return { key, saved: { ...v, box: toB64(nonce) + "." + toB64(ct) } };
}

export async function openResume(key: string, box: string): Promise<Uint8Array> {
  const raw = fromB64(key);
  try {
    const [nonce, ct] = box.split(".");
    return await open(await importAesKey(raw), fromB64(nonce), AAD, fromB64(ct ?? ""));
  } finally {
    raw.fill(0);
  }
}

export function store(v: Saved): boolean {
  recent = [v.last];
  return write(v);
}

export function noteActivity(now: number): void {
  const v = read();
  if (!v) return;
  recent.push(now);
  while (recent.length > 1 && now - recent[1] >= RELOAD_GESTURE_MS) recent.shift();
  write({ ...v, last: now });
}

/** The page is going away: activity in the last moments does not count. */
export function settleOnLeave(now: number): void {
  const v = read();
  if (!v || !recent.length) return;
  const before = recent.filter((t) => now - t >= RELOAD_GESTURE_MS);
  write({ ...v, last: before.length ? before[before.length - 1] : recent[0] });
}

export function updateSaved(p: Partial<Pick<Saved, "idleMinutes" | "lang">>): void {
  const v = read();
  if (v) write({ ...v, ...p });
}

/**
 * What a freshly loaded page may carry on with. Only a reload counts (not a reopened tab or a visit from elsewhere), and only
 * within the idle time; anything else is removed.
 */
export function takeSaved(now: number): { saved: Saved } | { expiredAfter: number } | null {
  const v = read();
  if (!v) return null;
  const nav = performance.getEntriesByType?.("navigation")[0] as PerformanceNavigationTiming | undefined;
  if (nav?.type !== "reload") {
    clearSaved();
    return null;
  }
  if (now - v.last >= v.idleMinutes * 60_000) {
    clearSaved();
    return { expiredAfter: v.idleMinutes };
  }
  recent = [v.last];
  return { saved: v };
}
