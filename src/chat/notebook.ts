import { CipherError } from "../lib/crypto/encoding";
import { rawApi } from "./client";
import { openNote, sealNote, type NotePlain } from "./crypto/notebook";

// The shared notebook of a 1:1 chat (protocol 9c of the chat server): one text. One request per action, the sealing and opening here.

/** How often the editing page renews the lock (the server's lease is 45 s) and how long "the other person updated it" stays on screen. */
export const NOTE_RENEW_MS = 15_000;
export const NOTE_TOAST_MS = 4_000;

export interface NoteView {
  version: number;
  /** The user id of the person who saved it. */
  by: string;
  /** Server time of the save, ms. */
  at: number;
  /** null: it cannot be opened (damaged, or sealed under another key). */
  plain: NotePlain | null;
}

export interface NoteLock {
  holder: string;
  expiresAt: number;
}

interface WireNote {
  version: number;
  ct: string;
  by: string;
  at: number;
}

/** The notebook of a chat: `note` is null while nothing was saved. */
export async function loadNotebook(key: Uint8Array, conv: string): Promise<{ note: NoteView | null; lock: NoteLock | null }> {
  const r = await rawApi().get<{ note: WireNote | null; lock: NoteLock | null }>(`/notes?conv=${encodeURIComponent(conv)}`);
  if (!r.note) return { note: null, lock: r.lock ?? null };
  let plain: NotePlain | null = null;
  try {
    plain = await openNote(key, conv, r.note.version, r.note.ct);
  } catch (e) {
    if (!(e instanceof CipherError)) throw e;
  }
  return { note: { version: r.note.version, by: r.note.by, at: r.note.at, plain }, lock: r.lock ?? null };
}

/** Takes the edit lock or renews it (the other person holding it is a 409 `locked`). Returns when it ends unless renewed. */
export const takeNoteLock = async (conv: string): Promise<number> => (await rawApi().post<{ expiresAt: number }>(`/notes/${encodeURIComponent(conv)}/lock`, {})).expiresAt;

/** Gives the lock up; never throws (the lease ends it anyway). */
export const releaseNoteLock = async (conv: string): Promise<void> => {
  try {
    await rawApi().del(`/notes/${encodeURIComponent(conv)}/lock`);
  } catch {
    /* the lease ends by itself */
  }
};

/** Saves the text at `baseVersion` (0 for the first save). A 409 `conflict` carries the stored `version` and `ct`. */
export async function saveNote(key: Uint8Array, conv: string, baseVersion: number, plain: NotePlain): Promise<number> {
  const ct = await sealNote(key, conv, baseVersion + 1, plain);
  return (await rawApi().put<{ version: number }>(`/notes/${encodeURIComponent(conv)}`, { baseVersion, ct })).version;
}

/** Opens the text a 409 conflict answered with (the stored one). */
export const openStored = (key: Uint8Array, conv: string, version: number, ct: string): Promise<NotePlain> => openNote(key, conv, version, ct);
