/**
 * Sign-in with a short code (docs/app-unlock.md of the server, section 3b). The registration, its keys (not extractable) and the box that holds
 * the master key live in this tab's memory and nowhere else: a reload or closing the tab loses them. The server checks and counts every code.
 */
import { argon2idAsync } from "@noble/hashes/argon2.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { randomBytes } from "../lib/crypto/secrets";
import { utf8 } from "../lib/crypto/aead";
import { create } from "zustand";
import { lockAdmin } from "./adminLock";
import { enrollDevice, logout, masterKey, onSignInGone, removeDevice, resume, unlockRequest, type OnProgress, type SessionPayload } from "./client";
import { fromB64, toB64 } from "./crypto/b64";
import { ApiError } from "./net/api";
import { useChat } from "./store";
import { solveInWorkers } from "./workers/client";
import type { Challenge } from "./workers/solve";

export const DAYS = [1, 3, 7, 14] as const;
export type Days = (typeof DAYS)[number];

interface Registration {
  deviceId: string;
  salt: Uint8Array;
  expiresAt: number;
  sign: CryptoKey;
  hmac: CryptoKey;
  outer: CryptoKey;
  box: { iv: Uint8Array; ct: Uint8Array };
}

let reg: Registration | null = null;

/** What the screens look at: whether this tab has a registration, and until when. Nothing secret. */
export const useCodeLock = create<{ registered: boolean; expiresAt: number }>(() => ({ registered: false, expiresAt: 0 }));

export function forget(): void {
  reg = null;
  work = null;
  pending = null;
  useCodeLock.setState({ registered: false, expiresAt: 0 });
}
onSignInGone(forget);

const ARGON = { m: 8 * 1024, t: 2, p: 1, dkLen: 32 };
const LOCAL = utf8("chat/web/local/v1");
const bytes = (b: Uint8Array) => b as Uint8Array<ArrayBuffer>;

async function valueOf(code: string, salt: Uint8Array, hmac: CryptoKey): Promise<string> {
  const stretched = await argon2idAsync(utf8(code), salt, ARGON);
  try {
    return toB64(new Uint8Array(await crypto.subtle.sign("HMAC", hmac, bytes(stretched))));
  } finally {
    stretched.fill(0);
  }
}

async function shareKey(share: string): Promise<CryptoKey> {
  const raw = hkdf(sha256, fromB64(share), undefined, LOCAL, 32);
  try {
    return await crypto.subtle.importKey("raw", bytes(raw), "AES-GCM", false, ["encrypt", "decrypt"]);
  } finally {
    raw.fill(0);
  }
}

/** Sealed twice: with a key from the server's share, then with this tab's own key. */
async function boxUp(share: string, outer: CryptoKey, plain: Uint8Array): Promise<Registration["box"]> {
  const inIv = randomBytes(12);
  const inner = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: bytes(inIv) }, await shareKey(share), bytes(plain)));
  const both = new Uint8Array(12 + inner.length);
  both.set(inIv);
  both.set(inner, 12);
  const iv = randomBytes(12);
  return { iv, ct: new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: bytes(iv) }, outer, both)) };
}

async function unbox(share: string, r: Registration): Promise<Uint8Array> {
  const both = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: bytes(r.box.iv) }, r.outer, bytes(r.box.ct)));
  return new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: bytes(both.slice(0, 12)) }, await shareKey(share), bytes(both.slice(12))));
}

/** WebCrypto signs as r || s; the server reads ASN.1 DER. */
export function derSignature(raw: Uint8Array): Uint8Array {
  const int = (part: Uint8Array): number[] => {
    let i = 0;
    while (i < part.length - 1 && part[i] === 0) i++;
    const v = [...part.subarray(i)];
    if (v[0] & 0x80) v.unshift(0);
    return [0x02, v.length, ...v];
  };
  const body = [...int(raw.subarray(0, 32)), ...int(raw.subarray(32))];
  return Uint8Array.from([0x30, body.length, ...body]);
}

/**
 * Registers this tab. It takes the ticket of the password sign-in that just happened or, without one, the password again.
 * `duress` null: the server gets a random value of the same shape.
 */
export async function enroll(code: string, duress: string | null, days: Days, password?: string, onProgress?: OnProgress): Promise<void> {
  const mk = masterKey();
  if (!mk) throw new ApiError(401, "unauthorized");
  try {
    const usage = { name: "ECDSA", namedCurve: "P-256" };
    const pair = await crypto.subtle.generateKey(usage, false, ["sign", "verify"]);
    const hmac = await crypto.subtle.generateKey({ name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const outer = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
    const signKey = toB64(new Uint8Array(await crypto.subtle.exportKey("spki", pair.publicKey)));
    const salt = randomBytes(16);
    const verifier = await valueOf(code, salt, hmac);
    const duressVerifier = duress ? await valueOf(duress, salt, hmac) : toB64(randomBytes(32));
    const r = await enrollDevice(async () => ({ signKey, verifier, duressVerifier, days }), password, onProgress);
    const box = await boxUp(r.share, outer, mk);
    // Signed out while this was under way (idle, a sign-in elsewhere): there is nothing to keep.
    if (useChat.getState().phase !== "ready") throw new ApiError(401, "unauthorized");
    forget();
    reg = { deviceId: r.deviceId, salt, expiresAt: r.expiresAt, sign: pair.privateKey, hmac, outer, box };
    useCodeLock.setState({ registered: true, expiresAt: r.expiresAt });
  } finally {
    mk.fill(0);
  }
}

/** What the unlock screen is told. `gone`: the registration is over and the password is needed. */
export type UnlockResult =
  | { kind: "ok" }
  | { kind: "wrong"; attemptsLeft: number }
  | { kind: "gone"; reason: "attempts" | "expired" | "ended" | "duress" }
  | { kind: "retry"; error: unknown };

let work: { made: number; solved: Promise<{ id: string; nonces: number[] }> } | null = null;
/** The attempt that got no answer: sending it again is not counted twice. */
let pending: { attemptId: string; verifier: string } | null = null;

/** Does the proof of work while the code is being typed. */
export function prepare(): void {
  if (!reg || (work && Date.now() - work.made < 90_000)) return;
  const solved = unlockRequest<Challenge>("/pow/challenge", { action: "devunlock", subject: reg.deviceId }).then(async (c) => ({ id: c.id, nonces: await solveInWorkers(c, () => undefined) }));
  solved.catch(() => (work = null));
  work = { made: Date.now(), solved };
}

interface Answer {
  k: "ok" | "wiped";
  share?: string;
  session?: SessionPayload;
}

/** Sends a code; with null, the last one again (after a failure that brought no answer). */
export async function unlock(code: string | null, client: unknown): Promise<UnlockResult> {
  const r = reg;
  if (!r) return { kind: "gone", reason: "ended" };
  if (code !== null) {
    pending = null;
    pending = { attemptId: toB64(randomBytes(16)), verifier: await valueOf(code, r.salt, r.hmac) };
  }
  if (!pending) return { kind: "retry", error: new ApiError(0, "network") };
  const { attemptId, verifier } = pending;
  for (let tries = 0; ; tries++) {
    try {
      prepare();
      if (!work) return { kind: "gone", reason: "ended" };
      const pow = await work.solved;
      work = null; // a challenge is used once
      const raw = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, r.sign, bytes(utf8(`chat-unlock-v1\n${r.deviceId}\n${pow.id}\n${attemptId}\n${verifier}`)));
      const signature = toB64(derSignature(new Uint8Array(raw)));
      const answer = await unlockRequest<Answer>("/auth/device/unlock", { deviceId: r.deviceId, attemptId, verifier, pow, signature, client });
      pending = null;
      if (answer.k === "wiped") {
        forget();
        return { kind: "gone", reason: "duress" };
      }
      if (!answer.share || !answer.session) return { kind: "retry", error: new ApiError(0, "internal") };
      let mk: Uint8Array;
      try {
        mk = await unbox(answer.share, r);
      } catch {
        forget();
        return { kind: "gone", reason: "ended" };
      }
      await resume(answer.session, mk);
      lockAdmin(); // management asks for the password first in a session opened with the code
      return { kind: "ok" };
    } catch (e) {
      work = null;
      if (!(e instanceof ApiError)) return { kind: "retry", error: e };
      const code_ = e.code as string;
      if (code_ === "pow_invalid" && tries === 0) continue;
      if (code_ === "unlock_wrong") {
        pending = null;
        return { kind: "wrong", attemptsLeft: Number(e.extra.attemptsLeft ?? 0) };
      }
      if (code_ === "device_revoked" || code_ === "bad_signature") {
        forget();
        const reason = e.extra.reason;
        return { kind: "gone", reason: reason === "attempts" || reason === "expired" ? reason : "ended" };
      }
      return { kind: "retry", error: e };
    }
  }
}

/** The person switches the code off (needs a live session). */
export async function remove(): Promise<void> {
  await removeDevice();
  forget();
}

/** The person signs out: the registration goes with the session. */
export async function signOut(): Promise<void> {
  if (reg) await removeDevice().catch(() => undefined);
  forget();
  await logout();
}
