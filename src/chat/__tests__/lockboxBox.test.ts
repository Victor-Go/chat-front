// @vitest-environment node
import { describe, expect, it } from "vitest";
import { createHmac } from "node:crypto";
import { importAesKey, open as aeadOpen, seal as aeadSeal, concat, utf8 } from "../../lib/crypto/aead";
import { randomBytes } from "../../lib/crypto/secrets";
import { toB64, fromB64 } from "../crypto/b64";
import { commitProof, LockedError, newHeader, OpenBox, openHeader, OWNER_KEY, retire, type DeviceKey, type Header, type Owner, type Share, type Store } from "../lockbox/box";

function memStore(): Store & { rows: Map<string, Uint8Array>; dieInNextWrite: boolean } {
  const rows = new Map<string, Uint8Array>();
  const same = (owner: Uint8Array) => {
    const held = rows.get(OWNER_KEY);
    return !!held && held.length === owner.length && held.every((b, i) => b === owner[i]);
  };
  const store = {
    rows,
    dieInNextWrite: false,
    get: async (key: string) => rows.get(key)?.slice() ?? null,
    list: async (prefix: string) => [...rows].filter(([k]) => k.startsWith(prefix)).map(([k, v]): [string, Uint8Array] => [k, v.slice()]),
    write: async (owner: Uint8Array, puts: [string, Uint8Array][], deletes: string[], prefixes: string[] = []) => {
      if (!same(owner)) throw new Error("another owner");
      if (store.dieInNextWrite) {
        store.dieInNextWrite = false;
        throw new Error("killed"); // an atomic write that did not commit has written nothing
      }
      for (const p of prefixes) for (const k of [...rows.keys()]) if (k.startsWith(p)) rows.delete(k);
      for (const k of deletes) rows.delete(k);
      for (const [k, v] of puts) rows.set(k, v.slice());
    },
    reset: async (owner: Uint8Array) => {
      rows.clear();
      rows.set(OWNER_KEY, owner.slice());
    },
    wipe: async () => rows.clear(),
  };
  return store;
}

async function deviceKey(): Promise<DeviceKey> {
  const key = await importAesKey(randomBytes(32));
  return {
    seal: async (plain) => {
      const nonce = randomBytes(12);
      return toB64(concat(nonce, await aeadSeal(key, nonce, utf8("device"), plain)));
    },
    open: async (sealed) => {
      const all = fromB64(sealed);
      return aeadOpen(key, all.subarray(0, 12), utf8("device"), all.subarray(12));
    },
  };
}

const owner: Owner = { userId: "alice", deviceId: "dev1" };
const mk = new Uint8Array(32).fill(9);
const share = (n: number): Share => ({ n, share: toB64(randomBytes(32)) });

/** The server's side of the replacement of shares, as the Go server does it. */
function server() {
  let cur = share(1);
  let next: Share | null = null;
  return {
    get current() {
      return cur;
    },
    unlock(): Share[] {
      next ??= share(cur.n + 1);
      return [cur, next];
    },
    commit(n: number) {
      if (next && next.n === n) [cur, next] = [next, null];
      return cur.n === n;
    },
  };
}

/** A device: what is on its disk, and the steps a client takes. */
async function device() {
  const key = await deviceKey();
  const srv = server();
  let disk: Header = await newHeader(key, owner, srv.current, mk);
  return {
    key,
    srv,
    get disk() {
      return disk;
    },
    set disk(h: Header) {
      disk = h;
    },
    /** One unlock, stopped after `until` as if the process had died there. */
    async unlock(until: "answer" | "staged" | "committed" | "done"): Promise<boolean> {
      const shares = srv.unlock();
      if (until === "answer") return true;
      const got = await openHeader(disk, key, owner, shares);
      if (!got) return false;
      expect(got.mk).toEqual(mk);
      disk = got.header;
      if (until === "staged") return true;
      const n = shares[1].n;
      if (!srv.commit(n)) return false;
      if (until === "committed") return true;
      disk = retire(disk, n);
      return true;
    },
  };
}

describe("replacing the share", () => {
  const points = ["answer", "staged", "committed", "done"] as const;

  for (const at of points) {
    it(`opens again after being killed at "${at}"`, async () => {
      const d = await device();
      expect(await d.unlock(at)).toBe(true);
      expect(await d.unlock("done")).toBe(true);
    });
  }

  it("opens after any sequence of three kills", async () => {
    for (const a of points)
      for (const b of points)
        for (const c of points) {
          const d = await device();
          for (const at of [a, b, c]) expect(await d.unlock(at), `${a} ${b} ${c}`).toBe(true);
          expect(await d.unlock("done"), `${a} ${b} ${c}`).toBe(true);
          expect(d.disk.wraps).toHaveLength(1);
        }
  });

  it("keeps the old wrap until the server has confirmed the new share", async () => {
    const d = await device();
    await d.unlock("staged");
    expect(d.disk.wraps.map((w) => w.n)).toEqual([1, 2]);
    expect(retire(d.disk, 7)).toBe(d.disk);
    await d.unlock("done");
    expect(d.disk.wraps).toHaveLength(1);
  });

  it("opens nothing with a copy of the disk from before an earlier replacement", async () => {
    const d = await device();
    const copied = structuredClone(d.disk);
    await d.unlock("done");
    expect(await openHeader(copied, d.key, owner, d.srv.unlock())).toBeNull();
  });
});

describe("what a header opens for", () => {
  it("needs the share", async () => {
    const d = await device();
    expect(await openHeader(d.disk, d.key, owner, [share(1)])).toBeNull();
    expect(await openHeader(d.disk, d.key, owner, [])).toBeNull();
  });

  it("needs the device's key", async () => {
    const d = await device();
    expect(await openHeader(d.disk, await deviceKey(), owner, d.srv.unlock())).toBeNull();
  });

  it("is bound to the account and the registration", async () => {
    const d = await device();
    expect(await openHeader(d.disk, d.key, { ...owner, userId: "bob" }, d.srv.unlock())).toBeNull();
    expect(await openHeader(d.disk, d.key, { ...owner, deviceId: "dev2" }, d.srv.unlock())).toBeNull();
  });

  it("is bound to the number of the share", async () => {
    const d = await device();
    const relabelled = { ...d.disk, wraps: [{ ...d.disk.wraps[0], n: 2 }] };
    expect(await openHeader(relabelled, d.key, owner, [{ n: 2, share: d.srv.current.share }])).toBeNull();
  });

  it("makes the proof the server checks", () => {
    const s = share(4);
    const expected = createHmac("sha256", Buffer.from(s.share, "base64url")).update("chat/lockbox/commit/v1|dev1|4").digest("base64url");
    expect(commitProof(s, "dev1")).toEqual({ deviceId: "dev1", n: 4, proof: expected });
  });
});

describe("the data", () => {
  const dk = () => new Uint8Array(32).fill(3);

  it("comes back after a lock and an open", async () => {
    const store = memStore();
    let box = await OpenBox.open(store, dk());
    expect(box.fresh).toBe(true);
    await box.commit([{ put: "msg", group: "c1", id: "1", value: { text: "one" } }, { putBytes: "blob", group: "c1", id: "f", bytes: utf8("picture") }]);
    box.lock();
    box = await OpenBox.open(store, dk());
    expect(box.fresh).toBe(false);
    expect(await box.get("msg", "1", "c1")).toEqual({ text: "one" });
    expect(await box.getBytes("blob", "f", "c1")).toEqual(utf8("picture"));
  });

  it("zeroes the data key it is given", async () => {
    const key = dk();
    await OpenBox.open(memStore(), key);
    expect(key).toEqual(new Uint8Array(32));
  });

  it("gives nothing once locked", async () => {
    const box = await OpenBox.open(memStore(), dk());
    box.lock();
    expect(box.locked).toBe(true);
    await expect(box.get("msg", "1")).rejects.toThrow(LockedError);
    await expect(box.commit([{ put: "msg", id: "1", value: 1 }])).rejects.toThrow(LockedError);
  });

  it("has no plain text, no ids and no group names on disk", async () => {
    const store = memStore();
    const box = await OpenBox.open(store, dk());
    await box.commit([{ put: "msg", group: "conversation-with-bob", id: "record-4711", value: { handle: "bobby-tables" } }]);
    const disk = [...store.rows].map(([k, v]) => k + Buffer.from(v).toString("latin1")).join("\n");
    for (const secret of ["conversation-with-bob", "record-4711", "bobby-tables", "handle"]) expect(disk).not.toContain(secret);
  });

  it("does not have the data key on disk", async () => {
    const store = memStore();
    const box = await OpenBox.open(store, dk());
    await box.commit([{ put: "meta", id: "x", value: 1 }]);
    const needle = Buffer.from(dk()).toString("latin1");
    for (const v of store.rows.values()) expect(Buffer.from(v).toString("latin1")).not.toContain(needle);
  });

  it("lists one group and deletes one group", async () => {
    const box = await OpenBox.open(memStore(), dk());
    await box.commit([
      { put: "msg", group: "a", id: "1", value: 1 },
      { put: "msg", group: "a", id: "2", value: 2 },
      { put: "msg", group: "b", id: "1", value: 3 },
    ]);
    expect((await box.list<number>("msg", "a")).map((r) => r.value).sort()).toEqual([1, 2]);
    await box.commit([{ delGroup: "msg", group: "a" }]);
    expect(await box.list("msg", "a")).toEqual([]);
    expect(await box.list("msg", "b")).toEqual([{ id: "1", value: 3 }]);
  });

  it("is all or nothing when a write is cut short", async () => {
    const store = memStore();
    const box = await OpenBox.open(store, dk());
    await box.commit([{ put: "chat", id: "c", value: { last: 1 } }]);
    store.dieInNextWrite = true;
    await expect(box.commit([{ put: "msg", group: "c", id: "2", value: 2 }, { put: "chat", id: "c", value: { last: 2 } }])).rejects.toThrow();
    expect(await box.get("chat", "c")).toEqual({ last: 1 });
    expect(await box.get("msg", "2", "c")).toBeNull();
  });

  it("treats a damaged record as absent", async () => {
    const store = memStore();
    const box = await OpenBox.open(store, dk());
    await box.commit([{ put: "meta", id: "x", value: 1 }]);
    const key = [...store.rows.keys()].find((k) => k !== OWNER_KEY)!;
    store.rows.get(key)![20] ^= 1;
    expect(await box.get("meta", "x")).toBeNull();
    expect(await box.list("meta")).toEqual([]);
  });

  it("does not open a record that was moved to another name", async () => {
    const store = memStore();
    const box = await OpenBox.open(store, dk());
    await box.commit([{ put: "meta", id: "a", value: "a" }]);
    const a = [...store.rows.keys()].find((k) => k !== OWNER_KEY)!;
    await box.commit([{ put: "meta", id: "b", value: "b" }]);
    const b = [...store.rows.keys()].find((k) => k !== OWNER_KEY && k !== a)!;
    store.rows.set(b, store.rows.get(a)!);
    expect(await box.get("meta", "b")).toBeNull();
  });

  it("starts empty when the store was evicted", async () => {
    const store = memStore();
    let box = await OpenBox.open(store, dk());
    await box.commit([{ put: "meta", id: "x", value: 1 }]);
    store.rows.clear();
    box = await OpenBox.open(store, dk());
    expect(box.fresh).toBe(true);
    expect(await box.get("meta", "x")).toBeNull();
  });

  it("throws away what another data key left behind", async () => {
    const store = memStore();
    let box = await OpenBox.open(store, dk());
    await box.commit([{ put: "meta", id: "x", value: "alice's" }]);
    box = await OpenBox.open(store, new Uint8Array(32).fill(4));
    expect(box.fresh).toBe(true);
    expect(store.rows.size).toBe(1);
  });

  it("refuses to write into a store that another account has taken over, or that was wiped", async () => {
    const store = memStore();
    const alice = await OpenBox.open(store, dk());
    const bob = await OpenBox.open(store, new Uint8Array(32).fill(4));
    await expect(alice.commit([{ put: "meta", id: "x", value: "late" }])).rejects.toThrow("another owner");
    expect(await bob.get("meta", "x")).toBeNull();
    await store.wipe();
    await expect(bob.commit([{ put: "meta", id: "x", value: "late" }])).rejects.toThrow("another owner");
    expect(store.rows.size).toBe(0);
  });

  it("uses other names on disk for every data key", async () => {
    const one = memStore();
    const two = memStore();
    await (await OpenBox.open(one, dk())).commit([{ put: "meta", id: "same", value: 1 }]);
    await (await OpenBox.open(two, new Uint8Array(32).fill(5))).commit([{ put: "meta", id: "same", value: 1 }]);
    expect([...one.rows.keys()].filter((k) => k !== OWNER_KEY)).not.toEqual([...two.rows.keys()].filter((k) => k !== OWNER_KEY));
  });
});

describe("the code", () => {
  it("takes no part: a header is the same function of its inputs whatever code was typed", () => {
    // newHeader and openHeader have no parameter for it; this holds the signature in place.
    expect(newHeader.length).toBe(4);
    expect(openHeader.length).toBe(4);
    expect(fromB64(toB64(mk))).toEqual(mk);
  });
});
