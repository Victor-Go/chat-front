/**
 * The data store of the web page: one IndexedDB database of its own, apart from the registration. Everything that reaches it is already
 * encrypted. A write is one transaction with strict durability.
 */
import { OWNER_KEY, type Store } from "./box";

const DB = "chat-lockbox";
const TABLE = "data";

function connect(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open(DB, 1);
    open.onupgradeneeded = () => void open.result.createObjectStore(TABLE);
    open.onerror = () => reject(open.error);
    open.onsuccess = () => resolve(open.result);
  });
}

async function run<T>(mode: IDBTransactionMode, act: (t: IDBObjectStore, done: (value: T) => void, refuse: () => void) => void): Promise<T> {
  const db = await connect();
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction(TABLE, mode, { durability: "strict" });
      let out: T;
      let refused = false;
      act(
        tx.objectStore(TABLE),
        (value) => (out = value),
        () => {
          refused = true;
          tx.abort();
        },
      );
      tx.oncomplete = () => resolve(out);
      tx.onerror = tx.onabort = () => reject(refused ? new Error("another owner") : (tx.error ?? new Error("aborted")));
    });
  } finally {
    db.close();
  }
}

const range = (prefix: string) => IDBKeyRange.bound(prefix, prefix + "\uffff");
const bytesOf = (v: unknown): Uint8Array | null => (v instanceof Uint8Array ? v : v instanceof ArrayBuffer ? new Uint8Array(v) : null);

/** Whether this browser can keep local data: it needs the database, and the locks that keep two tabs out of each other's way. */
export const canKeep = (): boolean => typeof indexedDB !== "undefined" && typeof navigator !== "undefined" && typeof navigator.locks?.request === "function";

export const idbStore: Store = {
  get: (key) =>
    run("readonly", (t, done) => {
      const req = t.get(key);
      req.onsuccess = () => done(bytesOf(req.result));
    }),
  list: (prefix) =>
    run("readonly", (t, done) => {
      const keys = t.getAllKeys(range(prefix));
      const values = t.getAll(range(prefix));
      // requests of one transaction answer in the order they were made
      values.onsuccess = () => {
        const out: [string, Uint8Array][] = [];
        keys.result.forEach((k, i) => {
          const b = bytesOf(values.result[i]);
          if (b) out.push([String(k), b]);
        });
        done(out);
      };
    }),
  write: (owner, puts, deletes, deletePrefixes = []) =>
    run<void>("readwrite", (t, _done, refuse) => {
      const req = t.get(OWNER_KEY);
      req.onsuccess = () => {
        const held = bytesOf(req.result);
        if (!held || held.length !== owner.length || !held.every((b, i) => b === owner[i])) return refuse();
        for (const p of deletePrefixes) t.delete(range(p));
        for (const k of deletes) t.delete(k);
        for (const [k, v] of puts) t.put(v, k);
      };
    }),
  reset: (owner) =>
    run<void>("readwrite", (t) => {
      t.clear();
      t.put(owner, OWNER_KEY);
    }),
  wipe: () => run<void>("readwrite", (t) => void t.clear()),
};
