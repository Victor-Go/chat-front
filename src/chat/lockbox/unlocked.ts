/**
 * What happens to the local data between a right code and a working session, the same for the web page and the phone app. The host supplies
 * the device's key, where the header is kept and where the data goes.
 */
import { commitProof, newHeader, OpenBox, openHeader, retire, type DeviceKey, type Header, type Owner, type Share, type Store } from "./box";
import { memoryStore, type Kept, type UnlockInfo } from "./keeper";

export interface HeaderSlot {
  /** Null: there is none. Rejects when it cannot be read, which says nothing about whether there is one. */
  read(): Promise<Header | null>;
  /** Resolves only when the header is durably stored. `confirmed`: the server has confirmed the share of the only wrap left that matters. */
  write(header: Header, confirmed: boolean): Promise<void>;
}

export type Unlocked =
  | { kind: "open"; mk: Uint8Array; kept: Kept }
  /** The header does not open with what the server handed out: the registration is of no use and the password is needed. */
  | { kind: "dead" };

export function isUnlockInfo(v: unknown): v is UnlockInfo {
  const o = v as UnlockInfo | null;
  return !!o && Number.isInteger(o.n) && !!o.next && Number.isInteger(o.next.n) && typeof o.next.share === "string" && typeof o.chg === "string";
}

export async function openAfterCode(o: {
  share: string;
  info: UnlockInfo;
  owner: Owner;
  device: DeviceKey;
  slot: HeaderSlot;
  store: Store;
  mediaMax: number;
  /** The master key of a registration from before there was local data, opened with the current share. Rejects when there is none. */
  earlierMasterKey: () => Promise<Uint8Array>;
  released?: () => void;
}): Promise<Unlocked> {
  const shares: Share[] = [{ n: o.info.n, share: o.share }, o.info.next];
  let header = await o.slot.read();
  if (!header) {
    let mk: Uint8Array;
    try {
      mk = await o.earlierMasterKey();
    } catch {
      return { kind: "dead" };
    }
    try {
      header = await newHeader(o.device, o.owner, shares[0], mk);
    } finally {
      mk.fill(0);
    }
  }
  const opened = await openHeader(header, o.device, o.owner, shares);
  if (!opened) return { kind: "dead" };

  // The wrap for the next share has to be on disk before the server is asked to make that share the current one. If it cannot be written,
  // the server is not asked and everything stays as it was.
  let staged = false;
  try {
    await o.slot.write(opened.header, false);
    staged = true;
  } catch {
    /* this unlock works from the share there is */
  }

  let box: OpenBox;
  try {
    box = await OpenBox.open(o.store, opened.dk.slice());
  } catch {
    box = await OpenBox.open(memoryStore(), opened.dk.slice());
  }
  opened.dk.fill(0);

  return {
    kind: "open",
    mk: opened.mk,
    kept: {
      info: o.info,
      box,
      mediaMax: o.mediaMax,
      released: o.released ?? (() => {}),
      commit: staged ? commitProof(o.info.next, o.owner.deviceId) : null,
      committed: async (n) => {
        const now = await o.slot.read();
        if (now) await o.slot.write(retire(now, n), true);
      },
    },
  };
}
