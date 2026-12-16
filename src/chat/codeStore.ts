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
  box: { iv: Uint8Array; ct: Uint8Array };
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
      const tx = db.transaction(TABLE, mode);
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

export async function writeStored(value: Stored | null): Promise<void> {
  try {
    await run("readwrite", (t): IDBRequest<unknown> => (value ? t.put(value, KEY) : t.delete(KEY)) as IDBRequest<unknown>);
  } catch {
    /* kept in this page only */
  }
}
