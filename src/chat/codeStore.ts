import type { Header } from "./lockbox/box";

/**
 * Where the registration for a short code is kept between tabs and visits: one record in IndexedDB. Its keys are non-extractable CryptoKeys,
 * which IndexedDB stores as they are. Where there is no IndexedDB (or it refuses), the registration lives as long as the page.
 */
export interface Stored {
  deviceId: string;
  userId: string;
  salt: Uint8Array;
  expiresAt: number;
  sign: CryptoKey;
  hmac: CryptoKey;
  outer: CryptoKey;
  /** The master key under the share, for a registration that keeps no local data. */
  box?: { iv: Uint8Array; ct: Uint8Array };
  /** The data key of the local data, wrapped (lockbox/). A registration has this or `box`, and both only while it changes over. */
  lockbox?: Header;
}

const DB = "chat-code";
const TABLE = "registration";
const KEY = "this";

function run<T>(mode: IDBTransactionMode, act: (t: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open(DB, 1);
    open.onupgradeneeded = () => void open.result.createObjectStore(TABLE);
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction(TABLE, mode, { durability: "strict" });
      const req = act(tx.objectStore(TABLE));
      tx.oncomplete = () => {
        db.close();
        resolve(req.result);
      };
      tx.onerror = tx.onabort = () => {
        db.close();
        reject(tx.error);
      };
    };
  });
}

/** `undefined`: the store could not be read, which says nothing about what is in it. */
export async function readStored(): Promise<Stored | null | undefined> {
  try {
    return ((await run("readonly", (t) => t.get(KEY))) as Stored | undefined) ?? null;
  } catch {
    return undefined;
  }
}

/** False: it could not be written, and lives in this page only (or, for a deletion, is still there). */
export async function writeStored(value: Stored | null): Promise<boolean> {
  try {
    await run("readwrite", (t): IDBRequest<unknown> => (value ? t.put(value, KEY) : t.delete(KEY)) as IDBRequest<unknown>);
    return true;
  } catch {
    return false;
  }
}
