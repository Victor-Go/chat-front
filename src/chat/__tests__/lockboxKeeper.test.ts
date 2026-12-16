// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";
import { OpenBox, type Header } from "../lockbox/box";
import { Keeper, memoryStore, type ChatRow, type Kept, type KeptMessage, type UnlockInfo } from "../lockbox/keeper";
import { openAfterCode, type HeaderSlot } from "../lockbox/unlocked";
import { toB64 } from "../crypto/b64";

const DAY = 86_400_000;
let now = 1_000 * DAY;
let retention = 30 * DAY;
let store = memoryStore();
const dk = () => new Uint8Array(32).fill(3);

async function keeper(chg = "p.1.c", chats?: ChatRow[], mediaMax = 1000, fresh = false): Promise<Keeper> {
  if (fresh) store = memoryStore();
  const box = await OpenBox.open(store, dk());
  const info: UnlockInfo = { n: 1, next: { n: 2, share: "x" }, chg, ...(chats ? { chats } : {}) };
  const kept: Kept = { info, box, commit: null, committed: async () => {}, mediaMax, released: () => {} };
  return new Keeper(kept, { now: () => now, retentionMs: () => retention });
}

const msg = (seq: number, over: Partial<KeptMessage> = {}): KeptMessage => ({ conv: "c", seq, senderId: "bob", clientMsgId: `m${seq}`, epoch: 1, gen: 0, ct: `ct${seq}`, serverTime: now, role: "user", ...over });
const seqs = async (k: Keeper) => (await k.newest("c", 1000))?.messages.map((m) => m.seq);

beforeEach(() => {
  store = memoryStore();
  now = 1_000 * DAY;
  retention = 30 * DAY;
  // memoryStore does not hold an owner: make OpenBox see its own data again
  const kept = memoryStore();
  let owner: Uint8Array | null = null;
  store = {
    ...kept,
    get: async (key) => (key === "!owner" ? owner : kept.get(key)),
    reset: async (o) => {
      owner = o;
      await kept.reset(o);
    },
  };
});

describe("what an unlock has to read", () => {
  async function settled(chg: string, rows: ChatRow[]): Promise<void> {
    const k = await keeper(chg, rows);
    await k.plan();
    await k.applyVault([], 7);
    await k.settle(rows);
  }

  it("is everything on a device that holds nothing", async () => {
    expect(await (await keeper()).plan()).toEqual({ full: true, people: true, storageSince: 0, rows: null });
  });

  it("is nothing when the change number is the one that was settled", async () => {
    await settled("p.1.c", [["c", 5, 0, 5, 0]]);
    expect(await (await keeper("p.1.c")).plan()).toEqual({ full: false, people: false, storageSince: null, rows: [["c", 5, 0, 5, 0]] });
  });

  it("is only the lists when only the people part moved", async () => {
    await settled("p.1.c", []);
    expect(await (await keeper("q.1.c")).plan()).toMatchObject({ people: true, storageSince: null });
  });

  it("is only the storage, from where it was left, when only that part moved", async () => {
    await settled("p.1.c", []);
    expect(await (await keeper("p.2.c")).plan()).toMatchObject({ people: false, storageSince: 7 });
  });

  it("does not take kept rows for a chats part that has moved", async () => {
    await settled("p.1.c", [["c", 5, 0, 5, 0]]);
    expect((await (await keeper("p.1.d")).plan()).rows).toBeNull();
  });

  it("is the same again when the unlock died before it was settled", async () => {
    await settled("p.1.c", []);
    await (await keeper("q.2.d")).plan();
    expect(await (await keeper("q.2.d")).plan()).toMatchObject({ full: false, people: true, storageSince: 7 });
  });

  it("is everything again after twelve hours, and after the clock went back", async () => {
    await settled("p.1.c", []);
    now += 12 * 3600_000 + 1;
    expect((await (await keeper("p.1.c")).plan()).full).toBe(true);
    await settled("p.1.c", []);
    now -= DAY;
    expect((await (await keeper("p.1.c")).plan()).full).toBe(true);
  });
});

describe("kept messages", () => {
  it("are read back in order, with what the server still has", async () => {
    const k = await keeper();
    await k.replaceChat("c", [msg(4), msg(3), msg(5)], 5, 0, true);
    expect(await seqs(k)).toEqual([3, 4, 5]);
    expect(await k.chat("c")).toEqual({ low: 3, last: 5, rev: 0, hasMore: true });
  });

  it("take a live message only while the chat is current and only the next number", async () => {
    const k = await keeper();
    await k.replaceChat("c", [msg(1)], 1, 0, false);
    k.live(msg(2));
    await k.idle();
    expect(await seqs(k)).toEqual([1]);
    expect(k.missedCount("c")).toBe(1);
    k.markCurrent("c");
    k.live(msg(2));
    await k.idle();
    expect(await seqs(k)).toEqual([1, 2]);
    k.live(msg(4));
    await k.idle();
    expect(await seqs(k)).toEqual([1, 2]);
    expect(k.isCurrent("c")).toBe(false);
  });

  it("lose their text when they are deleted", async () => {
    const k = await keeper();
    await k.replaceChat("c", [msg(1), msg(2)], 2, 0, false);
    expect((await k.deleted("c", [2, 9])).map((m) => m.ct)).toEqual(["ct2"]);
    const kept = (await k.newest("c", 10))!.messages[1];
    expect(kept).toMatchObject({ seq: 2, deleted: true, ct: "", clientMsgId: "" });
    expect(await k.deleted("c", [2])).toEqual([]);
  });

  it("go when they are older than the retention period, also when the period is shortened", async () => {
    const k = await keeper();
    await k.replaceChat("c", [msg(1, { serverTime: now - 31 * DAY }), msg(2, { serverTime: now - 10 * DAY }), msg(3)], 3, 0, false);
    expect(await seqs(k)).toEqual([2, 3]);
    retention = 7 * DAY;
    expect(await seqs(k)).toEqual([3]);
    retention = 30 * DAY;
    expect(await seqs(k)).toEqual([3]);
  });

  it("are at most 500 a chat", async () => {
    const k = await keeper();
    await k.replaceChat("c", [msg(1)], 1, 0, false);
    await k.append("c", Array.from({ length: 600 }, (_, i) => msg(i + 2)), 601, 0);
    const all = (await seqs(k))!;
    expect(all).toHaveLength(500);
    expect(all[0]).toBe(102);
    expect(await k.chat("c")).toMatchObject({ low: 102, last: 601, hasMore: true });
  });

  it("count the unread ones as the server does", async () => {
    const k = await keeper();
    await k.replaceChat("c", [msg(1), msg(2), msg(3, { senderId: "me" }), msg(4, { deleted: true }), msg(5)], 5, 0, false);
    expect(await k.unread("c", 1, "me")).toBe(2);
  });

  it("answer a page of older ones only when they can", async () => {
    const k = await keeper();
    await k.replaceChat("c", [msg(10), msg(11), msg(12)], 12, 0, true);
    expect((await k.older("c", 12, 2))?.messages.map((m) => m.seq)).toEqual([10, 11]);
    expect(await k.older("c", 11, 5)).toBeNull();
    await k.extend("c", [msg(8), msg(9)], 10, false);
    expect(await k.older("c", 11, 5)).toEqual({ messages: [msg(8), msg(9), msg(10)], hasMore: false });
  });

  it("of a chat that is not in the list any more are deleted when the unlock settles", async () => {
    let k = await keeper();
    await k.plan();
    await k.replaceChat("c", [msg(1)], 1, 0, false);
    k.keepBlob("c", "file", new Uint8Array(10), false);
    await k.idle();
    await k.settle([["c", 1, 0, 1, 0]]);
    k = await keeper("p.1.d", [["other", 3, 0, 0, 0]]);
    await k.settle(null);
    expect(await seqs(k)).toEqual([1]);
    await k.plan();
    await k.settle(null);
    expect(await k.chat("c")).toBeNull();
    expect(await k.blob("c", "file")).toBeNull();
  });
});

describe("what stays through the full read every twelve hours", () => {
  it("is the messages and the files; the lists and the records are read again", async () => {
    let k = await keeper();
    await k.plan();
    await k.applyVault([{ id: "settings", version: 1, ciphertext: "x" }], 1);
    k.keepList("/contacts", { contacts: [] });
    await k.replaceChat("c", [msg(1), msg(2)], 2, 3, false);
    k.keepBlob("c", "file", new Uint8Array(10), false);
    await k.idle();
    await k.settle([["c", 2, 3, 2, 0]]);
    now += 13 * 3600_000;
    k = await keeper();
    expect((await k.plan()).full).toBe(true);
    expect(await k.vault()).toEqual([]);
    expect(await k.readList("/contacts")).toBeNull();
    expect(await k.chat("c")).toMatchObject({ last: 2, rev: 3 });
    expect(await seqs(k)).toEqual([1, 2]);
    expect(await k.blob("c", "file")).not.toBeNull();
  });
});

describe("the end of the retention period", () => {
  it("is applied at an unlock to chats nobody opens, and to their files but not to a favourite's", async () => {
    const k = await keeper();
    await k.plan();
    await k.replaceChat("c", [msg(1), msg(2, { serverTime: now + 25 * DAY })], 2, 0, false);
    k.keepBlob("c", "file", new Uint8Array(10), false);
    k.keepBlob("", "favourite", new Uint8Array(10), false);
    await k.idle();
    now += 31 * DAY;
    await k.plan();
    await k.settle([["c", 2, 0, 2, 0]]);
    now -= 31 * DAY; // read with a clock at which nothing would be hidden: it is gone from the store
    expect(await seqs(k)).toEqual([2]);
    expect(await k.blob("c", "file")).toBeNull();
    expect(await k.blob("", "favourite")).not.toBeNull();
  });
});

describe("kept pictures and recordings", () => {
  const bytes = (n: number) => new Uint8Array(n).fill(1);

  it("stay under the limit, whole pictures first out, least recently used first", async () => {
    const k = await keeper("p.1.c", undefined, 1000);
    k.keepBlob("c", "old-whole", bytes(400), false);
    await k.idle();
    now += 1000;
    k.keepBlob("c", "preview", bytes(300), true);
    await k.idle();
    now += 1000;
    k.keepBlob("c", "new-whole", bytes(250), false);
    await k.idle();
    now += 1000;
    await k.blob("c", "old-whole");
    await k.idle();
    k.keepBlob("c", "one-more", bytes(200), false);
    await k.idle();
    expect(await k.blob("c", "new-whole")).toBeNull();
    for (const id of ["old-whole", "preview", "one-more"]) expect(await k.blob("c", id), id).not.toBeNull();
  });

  it("never include one that is bigger than the limit", async () => {
    const k = await keeper("p.1.c", undefined, 100);
    k.keepBlob("c", "huge", bytes(101), false);
    await k.idle();
    expect(await k.blob("c", "huge")).toBeNull();
  });

  it("go with their message", async () => {
    const k = await keeper();
    k.keepBlob("c", "f", bytes(10), false);
    k.dropBlobs("c", ["f", "f|thumb"]);
    await k.idle();
    expect(await k.blob("c", "f")).toBeNull();
  });
});

describe("after a right code", () => {
  const device = { seal: async (b: Uint8Array) => toB64(b), open: async (s: string) => new Uint8Array(Buffer.from(s, "base64url")) };
  const owner = { userId: "u", deviceId: "d" };
  const share = (n: number) => ({ n, share: toB64(new Uint8Array(32).fill(n)) });
  const mk = new Uint8Array(32).fill(9);
  let header: Header | null;
  let failWrites = false;
  const slot: HeaderSlot = {
    read: async () => header,
    write: async (h) => {
      if (failWrites) throw new Error("disk");
      header = h;
    },
  };
  const open = (n: number, earlier = async (): Promise<Uint8Array> => mk.slice()) =>
    openAfterCode({ share: share(n).share, info: { n, next: share(n + 1), chg: "p.1.c" }, owner, device, slot, store, mediaMax: 1, earlierMasterKey: earlier });

  beforeEach(() => {
    header = null;
    failWrites = false;
  });

  it("makes the local data of a registration from before, around the master key it has", async () => {
    const r = await open(0);
    expect(r).toMatchObject({ kind: "open", mk });
    expect(header!.wraps.map((w) => w.n)).toEqual([0, 1]);
  });

  it("is of no use without a header and without an earlier master key", async () => {
    expect(await open(0, () => Promise.reject(new Error("none")))).toEqual({ kind: "dead" });
  });

  it("retires the older wrap only when the server has confirmed", async () => {
    const r = await open(1);
    if (r.kind !== "open") throw new Error("dead");
    expect(header!.wraps).toHaveLength(2);
    await r.kept.committed(2);
    expect(header!.wraps.map((w) => w.n)).toEqual([2]);
  });

  it("does not ask for the share to be replaced when the new wrap could not be stored", async () => {
    await open(1);
    const stored = structuredClone(header);
    failWrites = true;
    const r = await open(1);
    expect(r).toMatchObject({ kind: "open", kept: { commit: null } });
    expect(header).toEqual(stored);
  });

  it("works from memory when the store cannot be used", async () => {
    const broken = { ...store, get: vi.fn(() => Promise.reject(new Error("no database"))) };
    const r = await openAfterCode({ share: share(1).share, info: { n: 1, next: share(2), chg: "p.1.c" }, owner, device, slot, store: broken, mediaMax: 1, earlierMasterKey: async () => mk.slice() });
    expect(r).toMatchObject({ kind: "open", mk });
  });
});
