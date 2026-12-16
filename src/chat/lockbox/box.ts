/**
 * The local data store: what this device keeps between unlocks, encrypted (the chat server's docs/app-unlock.md, section 11). Callers read and
 * write plain values; the data key, the encryption, the record names and where the bytes go are this module's business.
 *
 * Two things are persisted apart. The *header* (the data key wrapped, and the master key under it) lives with the registration for a code. The
 * *data* lives in a Store and may vanish at any time (evicted, damaged): that only costs a full read from the server.
 */
import { hkdf } from "@noble/hashes/hkdf.js";
import { hmac } from "@noble/hashes/hmac.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { concat, importAesKey, open as aeadOpen, seal as aeadSeal, utf8, utf8Decode } from "../../lib/crypto/aead";
import { randomBytes } from "../../lib/crypto/secrets";
import { fromB64, toB64 } from "../crypto/b64";

/** Where the data goes. Keys are opaque ASCII, values opaque bytes. `write` is atomic: all of it or none, also when the process dies in it. */
export interface Store {
  get(key: string): Promise<Uint8Array | null>;
  list(prefix: string): Promise<[string, Uint8Array][]>;
  /** Refused (rejects, nothing written) when `owner` is not what the store holds under OWNER_KEY. */
  write(owner: Uint8Array, puts: [string, Uint8Array][], deletes: string[], deletePrefixes?: string[]): Promise<void>;
  /** Empties the store and makes `owner` its owner, in one step. */
  reset(owner: Uint8Array): Promise<void>;
  /** Deletes everything, the owner included. */
  wipe(): Promise<void>;
}
export const OWNER_KEY = "!owner";

/** The device's half: a key that cannot be exported from the device. */
export interface DeviceKey {
  seal(plain: Uint8Array): Promise<string>;
  open(sealed: string): Promise<Uint8Array>;
}

/** What is persisted next to the registration. Nothing in it opens without the device's key and a share the server still has. */
export interface Header {
  v: 1;
  /** The data key, once for each share that can currently open it: one, or two while a share is being replaced. */
  wraps: { n: number; ct: string }[];
  /** The account's master key, under the data key. */
  mk: string;
}

/** Whose data this is. Both are bound into every wrap: a header moved to another account or registration opens nothing. */
export interface Owner {
  userId: string;
  deviceId: string;
}

export interface Share {
  n: number;
  share: string;
}

export type Ns = "meta" | "vault" | "get" | "chat" | "msg" | "blob" | "blobix";

export type Op =
  | { put: Ns; group?: string; id: string; value: unknown }
  | { putBytes: Ns; group?: string; id: string; bytes: Uint8Array }
  | { del: Ns; group?: string; id: string }
  | { delGroup: Ns; group: string };

export class LockedError extends Error {
  constructor() {
    super("locked");
  }
}

const wipe = (b: Uint8Array): void => void b.fill(0);
const bytes = (b: Uint8Array) => b as Uint8Array<ArrayBuffer>;

async function sealWith(raw: Uint8Array, aad: Uint8Array, plain: Uint8Array): Promise<Uint8Array> {
  const nonce = randomBytes(12);
  return concat(nonce, await aeadSeal(await importAesKey(raw), nonce, aad, plain));
}
async function openWith(raw: Uint8Array, aad: Uint8Array, sealed: Uint8Array): Promise<Uint8Array> {
  return aeadOpen(await importAesKey(raw), sealed.subarray(0, 12), aad, sealed.subarray(12));
}

const derive = (key: Uint8Array, label: string): Uint8Array => hkdf(sha256, key, undefined, utf8(label), 32);
const wrapAad = (o: Owner, n: number): Uint8Array => utf8(JSON.stringify(["chat/lockbox/wrap/v1", o.userId, o.deviceId, n]));
const mkAad = (o: Owner): Uint8Array => utf8(JSON.stringify(["chat/lockbox/mk/v1", o.userId, o.deviceId]));

async function wrap(dk: Uint8Array, device: DeviceKey, owner: Owner, s: Share): Promise<{ n: number; ct: string }> {
  const raw = fromB64(s.share);
  const key = derive(raw, "chat/lockbox/share/v1");
  try {
    return { n: s.n, ct: await device.seal(await sealWith(key, wrapAad(owner, s.n), dk)) };
  } finally {
    wipe(raw);
    wipe(key);
  }
}

async function unwrap(w: { n: number; ct: string }, device: DeviceKey, owner: Owner, s: Share): Promise<Uint8Array | null> {
  const raw = fromB64(s.share);
  const key = derive(raw, "chat/lockbox/share/v1");
  try {
    const dk = await openWith(key, wrapAad(owner, w.n), await device.open(w.ct));
    return dk.length === 32 ? dk : null;
  } catch {
    return null;
  } finally {
    wipe(raw);
    wipe(key);
  }
}

/** A new header, with a new data key, around this master key. */
export async function newHeader(device: DeviceKey, owner: Owner, share: Share, mk: Uint8Array): Promise<Header> {
  const dk = randomBytes(32);
  const k = derive(dk, "chat/lockbox/mk/v1");
  try {
    return { v: 1, wraps: [await wrap(dk, device, owner, share)], mk: toB64(await sealWith(k, mkAad(owner), mk)) };
  } finally {
    wipe(k);
    wipe(dk);
  }
}

/**
 * Opens a header with the shares the server has just handed out (the current one, and the next when there is one). Null when none of them opens
 * a wrap: the registration, the device's key or the header is not the one this data was made with.
 *
 * `header` of the answer is what must be on disk before anything else happens: the wrap that opened, and a wrap for the newest share given.
 */
export async function openHeader(header: Header, device: DeviceKey, owner: Owner, shares: Share[]): Promise<{ header: Header; dk: Uint8Array; mk: Uint8Array } | null> {
  if (header?.v !== 1 || !Array.isArray(header.wraps)) return null;
  for (const s of shares) {
    for (const w of header.wraps) {
      if (w.n !== s.n) continue;
      const dk = await unwrap(w, device, owner, s);
      if (!dk) continue;
      const k = derive(dk, "chat/lockbox/mk/v1");
      let mk: Uint8Array;
      try {
        mk = await openWith(k, mkAad(owner), fromB64(header.mk));
      } catch {
        wipe(dk);
        return null;
      } finally {
        wipe(k);
      }
      const newest = shares.reduce((a, b) => (b.n > a.n ? b : a));
      // A wrap for the newest share that is already there may be from an attempt whose share was never the server's: it is made again.
      const wraps = newest.n === s.n ? [w] : [w, await wrap(dk, device, owner, newest)];
      return { header: { v: 1, wraps, mk: header.mk }, dk, mk };
    }
  }
  return null;
}

/** The header once the server has confirmed that share `n` is the current one. */
export function retire(header: Header, n: number): Header {
  return header.wraps.some((w) => w.n === n) ? { ...header, wraps: header.wraps.filter((w) => w.n >= n) } : header;
}

/** What the client sends to have share `n` made the current one. */
export function commitProof(share: Share, deviceId: string): { deviceId: string; n: number; proof: string } {
  const raw = fromB64(share.share);
  try {
    return { deviceId, n: share.n, proof: toB64(hmac(sha256, raw, utf8(`chat/lockbox/commit/v1|${deviceId}|${share.n}`))) };
  } finally {
    wipe(raw);
  }
}

/** The opened data store. Every method but `lock` rejects with LockedError once it is locked. */
export class OpenBox {
  private data: Uint8Array | null;
  private name: Uint8Array | null;
  private owner: Uint8Array | null;
  private readonly store: Store;
  /** True when there was nothing usable in the store: the caller reads everything from the server. */
  readonly fresh: boolean;

  private constructor(store: Store, data: Uint8Array, name: Uint8Array, owner: Uint8Array, fresh: boolean) {
    this.store = store;
    this.data = data;
    this.name = name;
    this.owner = owner;
    this.fresh = fresh;
  }

  /** Takes over `dk` (it is zeroed here). Data in the store that is not this data key's is thrown away. */
  static async open(store: Store, dk: Uint8Array): Promise<OpenBox> {
    const data = derive(dk, "chat/lockbox/data/v1");
    const name = derive(dk, "chat/lockbox/name/v1");
    const owner = derive(dk, "chat/lockbox/owner/v1");
    wipe(dk);
    const held = await store.get(OWNER_KEY);
    const mine = held !== null && held.length === owner.length && held.every((b, i) => b === owner[i]);
    if (!mine) await store.reset(owner.slice());
    return new OpenBox(store, data, name, owner, !mine);
  }

  get locked(): boolean {
    return this.data === null;
  }

  /** Forgets the keys. Synchronous and without I/O; what is stored stays as it is. */
  lock(): void {
    for (const k of [this.data, this.name, this.owner]) if (k) wipe(k);
    this.data = this.name = this.owner = null;
  }

  private tag(text: string): string {
    if (!this.name) throw new LockedError();
    return toB64(hmac(sha256, this.name, utf8(text)).subarray(0, 16));
  }
  private prefix(ns: Ns, group: string): string {
    return `${ns}|${this.tag(JSON.stringify(["g", ns, group]))}|`;
  }
  private key(ns: Ns, group: string, id: string): string {
    return this.prefix(ns, group) + this.tag(JSON.stringify(["i", ns, group, id]));
  }

  private async sealRecord(key: string, id: string, body: Uint8Array): Promise<Uint8Array> {
    if (!this.data) throw new LockedError();
    // [2 bytes: length of the id][the id][the value], so that a listing can say which record is which
    const idBytes = utf8(id);
    const plain = concat(new Uint8Array([idBytes.length >> 8, idBytes.length & 255]), idBytes, body);
    const k = this.data.slice();
    try {
      return await sealWith(k, utf8(key), plain);
    } finally {
      wipe(k);
    }
  }
  /** Null for a record that does not open: damaged, or moved from another place. It is then as if it were not there. */
  private async openRecord(key: string, sealed: Uint8Array): Promise<{ id: string; body: Uint8Array } | null> {
    if (!this.data) throw new LockedError();
    const k = this.data.slice();
    try {
      const plain = await openWith(k, utf8(key), sealed);
      const len = (plain[0] << 8) | plain[1];
      return { id: utf8Decode(plain.subarray(2, 2 + len)), body: plain.subarray(2 + len) };
    } catch {
      return null;
    } finally {
      wipe(k);
    }
  }

  async getBytes(ns: Ns, id: string, group = ""): Promise<Uint8Array | null> {
    const key = this.key(ns, group, id);
    const sealed = await this.store.get(key);
    if (!sealed) return null;
    return (await this.openRecord(key, sealed))?.body ?? null;
  }

  async get<T>(ns: Ns, id: string, group = ""): Promise<T | null> {
    const body = await this.getBytes(ns, id, group);
    if (!body) return null;
    try {
      return JSON.parse(utf8Decode(body)) as T;
    } catch {
      return null;
    }
  }

  async list<T>(ns: Ns, group = ""): Promise<{ id: string; value: T }[]> {
    const rows = await this.store.list(this.prefix(ns, group));
    const out: { id: string; value: T }[] = [];
    for (const [key, sealed] of rows) {
      const r = await this.openRecord(key, sealed);
      if (!r) continue;
      try {
        out.push({ id: r.id, value: JSON.parse(utf8Decode(r.body)) as T });
      } catch {
        /* as if it were not there */
      }
    }
    return out;
  }

  /** Applies all of it in one atomic write: what is stored is the state before or the state after, never between. */
  async commit(ops: Op[]): Promise<void> {
    if (ops.length === 0) return;
    const puts: [string, Uint8Array][] = [];
    const deletes: string[] = [];
    const prefixes: string[] = [];
    for (const op of ops) {
      if ("put" in op) {
        const key = this.key(op.put, op.group ?? "", op.id);
        puts.push([key, await this.sealRecord(key, op.id, utf8(JSON.stringify(op.value)))]);
      } else if ("putBytes" in op) {
        const key = this.key(op.putBytes, op.group ?? "", op.id);
        puts.push([key, await this.sealRecord(key, op.id, op.bytes)]);
      } else if ("del" in op) deletes.push(this.key(op.del, op.group ?? "", op.id));
      else prefixes.push(this.prefix(op.delGroup, op.group));
    }
    if (!this.owner) throw new LockedError();
    await this.store.write(bytes(this.owner.slice()), puts, deletes, prefixes);
  }

  /** Throws away all data and keeps the store open, for a full read from the server. */
  async clear(): Promise<void> {
    if (!this.owner) throw new LockedError();
    await this.store.reset(this.owner.slice());
  }
}
