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
export interface Saved {
  token: string;
  box: string;
  idleMinutes: number;
  lang: Lang;
  last: number;
}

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

export const store = (v: Saved): boolean => write(v);

export function noteActivity(now: number): void {
  const v = read();
  if (v) write({ ...v, last: now });
}

export function updateSaved(p: Partial<Pick<Saved, "idleMinutes" | "lang">>): void {
  const v = read();
  if (v) write({ ...v, ...p });
}

/**
 * What a page that lost its memory may carry on with: after a reload, after a phone browser threw the page away to save memory,
 * or on coming back from the back/forward cache. Only within the idle time; anything older is removed. sessionStorage belongs to
 * one tab, so another tab never sees it (a browser may bring it back with a reopened tab).
 */
export function takeSaved(now: number): { saved: Saved } | { expiredAfter: number } | null {
  const v = read();
  if (!v) return null;
  if (now - v.last >= v.idleMinutes * 60_000) {
    clearSaved();
    return { expiredAfter: v.idleMinutes };
  }
  return { saved: v };
}
