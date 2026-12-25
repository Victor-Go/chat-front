/**
 * Sign-in with a short code (docs/app-unlock.md of the server, section 3b): the kept sign-in. The registration, its keys (not extractable) and
 * the box that holds the master key are stored for the origin, so a new tab or a reload asks for the code. The server checks and counts every code.
 * A sign-in with the password makes this tab a one-time one: it leaves the registration alone unless it sets a code of its own.
 */
import { argon2idAsync } from "@noble/hashes/argon2.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { randomBytes } from "../lib/crypto/secrets";
import { utf8 } from "../lib/crypto/aead";
import { create } from "zustand";
import { lockAdmin } from "./adminLock";
import { enrollDevice, lock, logout, masterKey, onPasswordSignIn, onSignedOutByServer, onSignInGone, removeDevice, resume, unlockRequest, type EnrollBy, type OnProgress, type SessionPayload } from "./client";
import { readStored, writeStored, type Stored } from "./codeStore";
import { newHeader, openHeader, type DeviceKey } from "./lockbox/box";
import { canKeep, idbStore } from "./lockbox/idb";
import type { Kept } from "./lockbox/keeper";
import { holdTab, releaseTab } from "./lockbox/tab";
import { tellTakeover, warnIfCallElsewhere } from "./tabCall";
import { isUnlockInfo, openAfterCode, type HeaderSlot } from "./lockbox/unlocked";
import { appMessages } from "./i18nApp";
import { useLangStore } from "./lang";
import { fromB64, toB64 } from "./crypto/b64";
import { ApiError } from "./net/api";
import { patch, useChat } from "./store";
import { solveInWorkers } from "./workers/client";
import type { Challenge } from "./workers/solve";

export const DAYS = [1, 3, 7, 14] as const;
export type Days = (typeof DAYS)[number];

type Registration = Stored;

let reg: Registration | null = null;
/** This tab was signed in with the password and has set no code since: the registration, if there is one, is not this tab's. */
let oneTime = false;

/**
 * What the screens look at. Nothing secret. `stored`: this browser has a registration. `registered`: it has one and this tab goes by it
 * (locked, it asks for the code; signed in, it is a kept sign-in). `loaded`: the store has been read.
 */
export const useCodeLock = create<{ loaded: boolean; stored: boolean; registered: boolean; expiresAt: number }>(() => ({ loaded: false, stored: false, registered: false, expiresAt: 0 }));

function show(): void {
  useCodeLock.setState({ stored: reg !== null, registered: reg !== null && !oneTime, expiresAt: reg?.expiresAt ?? 0 });
}

function adopt(next: Registration | null): void {
  if (next?.deviceId !== reg?.deviceId) work = pending = null;
  reg = next;
  show();
}

const channel = typeof BroadcastChannel === "undefined" ? null : new BroadcastChannel("chat-code");

/** The local data of a registration that is over. What opens it goes with the registration; this takes the bytes as well. */
function wipeData(): void {
  if (canKeep()) void idbStore.wipe().catch(() => undefined);
}

async function put(next: Registration | null): Promise<boolean> {
  if (next === null || next.deviceId !== reg?.deviceId) wipeData();
  adopt(next);
  const written = await writeStored(next);
  channel?.postMessage(null);
  return written;
}

/** Reads what is stored: at the start, and whenever another tab has changed it. */
export async function load(): Promise<void> {
  const found = await readStored();
  const kept = reg !== null && !oneTime;
  if (found !== undefined) adopt(found);
  useCodeLock.setState({ loaded: true });
  // Ended from another tab. A kept sign-in does not carry on as a one-time one.
  if (kept && !reg && useChat.getState().phase === "ready") lock();
}
/** When another tab of this browser last began to take the account's one session with this registration. */
let takenAt = -Infinity;
const TAKING_MS = 30_000;
/** Said before the request goes out, so it is here before the server tells this browser's other tabs that they are replaced. */
function taking(): void {
  channel?.postMessage("taking");
  tellTakeover(); // a tab on a call hangs up properly while its session still works
}
channel?.addEventListener("message", (e: MessageEvent) => {
  if (e.data === "taking") takenAt = Date.now();
  else void load();
});

/** The registration is over for this browser. */
export function forget(): void {
  adopt(null);
  wipeData();
  void writeStored(null).then(() => channel?.postMessage(null));
}

/** The same for one registration: another tab may have stored a newer one meanwhile. False: it could not be deleted here. */
async function drop(deviceId: string): Promise<boolean> {
  const found = await readStored();
  if (found && found.deviceId !== deviceId) {
    adopt(found);
    return true;
  }
  return put(null);
}

/** Between the sign-in page and the code screen, in this tab only. */
export function choosePassword(on: boolean): void {
  oneTime = on;
  show();
}

/** The person gives the code up for the password, on the code screen: what this browser kept is deleted, as in the app. */
export async function giveUp(): Promise<void> {
  if (reg) await drop(reg.deviceId);
}

onSignInGone((userId) => {
  if (reg && reg.userId === userId) forget();
});
// Signed out by the server: the password is needed again, as in the app. Another tab of this browser taking the session over is not that.
onSignedOutByServer((userId) => {
  if (!reg || oneTime || reg.userId !== userId || Date.now() - takenAt < TAKING_MS) return;
  const { deviceId } = reg;
  adopt(null); // at once: the page locks next, and must not ask for the code
  void drop(deviceId);
});
onPasswordSignIn({
  deviceToKeep: () => {
    if (reg) taking();
    return reg?.deviceId;
  },
  signedIn: () => choosePassword(true),
});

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
  if (!r.box) throw new Error("no box");
  const both = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: bytes(r.box.iv) }, r.outer, bytes(r.box.ct)));
  return new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: bytes(both.slice(0, 12)) }, await shareKey(share), bytes(both.slice(12))));
}

/** The most pictures and recordings a browser keeps. */
const MEDIA_MAX = 100 * 1024 * 1024;

const deviceKey = (outer: CryptoKey): DeviceKey => ({
  seal: async (plain) => {
    const iv = randomBytes(12);
    const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: bytes(iv) }, outer, bytes(plain)));
    const both = new Uint8Array(12 + ct.length);
    both.set(iv);
    both.set(ct, 12);
    return toB64(both);
  },
  open: async (sealed) => {
    const both = fromB64(sealed);
    return new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: bytes(both.slice(0, 12)) }, outer, bytes(both.slice(12))));
  },
});

/** The header of one registration, where the registration is kept. */
function headerSlot(deviceId: string): HeaderSlot {
  const current = async () => {
    const found = await readStored();
    if (found === undefined) throw new Error("cannot read");
    if (found?.deviceId !== deviceId) throw new Error("another registration");
    return found;
  };
  return {
    read: async () => (await current()).lockbox ?? null,
    write: async (header, confirmed) => {
      const found = await current();
      const next: Stored = { ...found, lockbox: header, ...(confirmed ? { box: undefined } : {}) };
      if (!(await writeStored(next))) throw new Error("not stored");
      if (reg?.deviceId === deviceId) reg = next;
    },
  };
}

/** The master key, and the local data where there is some, after a right code. Null: nothing here opens with what the server handed out. */
async function openWhatIsKept(r: Registration, share: string, info: unknown): Promise<{ mk: Uint8Array; kept?: Kept } | null> {
  const owner = { userId: r.userId, deviceId: r.deviceId };
  if (isUnlockInfo(info) && canKeep()) {
    await holdTab(() => lock(null));
    try {
      const opened = await openAfterCode({ share, info, owner, device: deviceKey(r.outer), slot: headerSlot(r.deviceId), store: idbStore, mediaMax: MEDIA_MAX, earlierMasterKey: () => unbox(share, r), released: releaseTab });
      if (opened.kind === "dead") {
        releaseTab();
        return null;
      }
      return { mk: opened.mk, kept: opened.kept };
    } catch (e) {
      releaseTab();
      throw e;
    }
  }
  // A server that says nothing about local data (an older one, put back): the master key alone, from wherever it is.
  if (r.lockbox) {
    const shares = r.lockbox.wraps.map((w) => ({ n: w.n, share }));
    const opened = await openHeader(r.lockbox, deviceKey(r.outer), owner, shares);
    opened?.dk.fill(0);
    if (opened) return { mk: opened.mk };
  }
  try {
    return { mk: await unbox(share, r) };
  } catch {
    return null;
  }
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
 * Registers this browser. It takes the ticket of the password sign-in that just happened or, given `by`, the password.
 * `duress` null: the server gets a random value of the same shape.
 */
export async function enroll(code: string, duress: string | null, days: Days, by?: EnrollBy, onProgress?: OnProgress): Promise<void> {
  const mk = masterKey();
  const userId = useChat.getState().me?.userId;
  if (!mk || !userId) throw new ApiError(401, "unauthorized");
  try {
    const usage = { name: "ECDSA", namedCurve: "P-256" };
    const pair = await crypto.subtle.generateKey(usage, false, ["sign", "verify"]);
    const hmac = await crypto.subtle.generateKey({ name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const outer = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
    const signKey = toB64(new Uint8Array(await crypto.subtle.exportKey("spki", pair.publicKey)));
    const salt = randomBytes(16);
    const verifier = await valueOf(code, salt, hmac);
    const duressVerifier = duress ? await valueOf(duress, salt, hmac) : toB64(randomBytes(32));
    const r = await enrollDevice(async () => ({ signKey, verifier, duressVerifier, days }), by, onProgress);
    const kept = typeof r.n === "number" && canKeep() ? { lockbox: await newHeader(deviceKey(outer), { userId, deviceId: r.deviceId }, { n: r.n, share: r.share }, mk) } : { box: await boxUp(r.share, outer, mk) };
    // Signed out while this was under way (idle, a sign-in elsewhere): there is nothing to keep.
    if (useChat.getState().phase !== "ready") throw new ApiError(401, "unauthorized");
    oneTime = false;
    await put({ deviceId: r.deviceId, userId, salt, expiresAt: r.expiresAt, sign: pair.privateKey, hmac, outer, ...kept });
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
  lockbox?: unknown;
}

/** Sends a code; with null, the last one again (after a failure that brought no answer). */
export async function unlock(code: string | null, client: unknown): Promise<UnlockResult> {
  // Another tab may have set the codes again, or ended them.
  const found = await readStored();
  if (found !== undefined) adopt(found);
  const r = reg;
  if (!r) return { kind: "gone", reason: "ended" };
  if (code !== null) {
    pending = null;
    pending = { attemptId: toB64(randomBytes(16)), verifier: await valueOf(code, r.salt, r.hmac) };
  }
  if (!pending) return { kind: "retry", error: new ApiError(0, "network") };
  try {
    await warnIfCallElsewhere();
  } catch (e) {
    return { kind: "retry", error: e };
  }
  const { attemptId, verifier } = pending;
  for (let tries = 0; ; tries++) {
    try {
      prepare();
      if (!work) return { kind: "gone", reason: "ended" };
      const pow = await work.solved;
      work = null; // a challenge is used once
      const raw = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, r.sign, bytes(utf8(`chat-unlock-v1\n${r.deviceId}\n${pow.id}\n${attemptId}\n${verifier}`)));
      const signature = toB64(derSignature(new Uint8Array(raw)));
      taking(); // here and not earlier: the proof of work may take longer than the other tabs listen for
      const answer = await unlockRequest<Answer>("/auth/device/unlock", { deviceId: r.deviceId, attemptId, verifier, pow, signature, client, ...(canKeep() ? { lockbox: { chg: "" } } : {}) });
      pending = null;
      if (answer.k === "wiped") {
        await drop(r.deviceId);
        return { kind: "gone", reason: "duress" };
      }
      if (!answer.share || !answer.session) return { kind: "retry", error: new ApiError(0, "internal") };
      const opened = await openWhatIsKept(r, answer.share, answer.lockbox);
      if (!opened) {
        await drop(r.deviceId);
        return { kind: "gone", reason: "ended" };
      }
      try {
        await resume(answer.session, opened.mk, () => undefined, opened.kept);
      } catch (e) {
        opened.kept?.box.lock();
        opened.kept?.released();
        throw e;
      }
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
        await drop(r.deviceId);
        const reason = e.extra.reason;
        return { kind: "gone", reason: reason === "attempts" || reason === "expired" ? reason : "ended" };
      }
      return { kind: "retry", error: e };
    }
  }
}

/** The person signs out. A kept sign-in takes its registration with it; a one-time one leaves it alone. */
export async function signOut(): Promise<void> {
  // From the code screen there is no session, and the registration goes on this device alone.
  const mine = reg && !oneTime && (useChat.getState().phase !== "ready" || reg.userId === useChat.getState().me?.userId) ? reg.deviceId : null;
  let ended = true;
  if (mine) {
    const told = await removeDevice().then(
      () => true,
      () => false,
    );
    // Either is enough: without the share nothing here opens, and without what is here the share opens nothing.
    ended = (await drop(mine)) || told;
  }
  await logout();
  if (!ended) patch({ notice: appMessages[useLangStore.getState().lang].code.signOutIncomplete });
}
