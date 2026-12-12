import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { concat, importAesKey, open, seal, utf8, utf8Decode } from "../../lib/crypto/aead";
import { CipherError } from "../../lib/crypto/encoding";
import { randomBytes } from "../../lib/crypto/secrets";
import { fromB64, toB64 } from "./b64";

// The shared notebook of a 1:1 chat (protocol 9c of the chat server): one text, sealed with a subkey of the chat key:
//   subkey = HKDF-SHA256(chatKey, salt = 16 random bytes, info = "chat/note/v1")
//   ct     = base64url(ver(1) | salt(16) | nonce(12) | AES-256-GCM(subkey, nonce, aad, plaintext))
//   aad    = ver | utf8("<conv>|<version>"), where version is the version this write produces.
const VERSION = 1;
const INFO = utf8("chat/note/v1");
const SALT_LEN = 16;
const NONCE_LEN = 12;

/** The most UTF-8 bytes of the serialized plaintext (title and escapes included): a Chinese character is 3 bytes. */
export const NOTE_PLAIN_MAX = 4096;

export interface NotePlain {
  title: string;
  text: string;
  editedAt: number;
}

const plainBytes = (p: NotePlain): Uint8Array => utf8(JSON.stringify(p));

/** How many bytes the text would take, for the counter next to the text field (the edit time is a 13 digit number). */
export const notePlainSize = (title: string, text: string): number => plainBytes({ title, text, editedAt: 9999999999999 }).length;

const aadOf = (conv: string, version: number): Uint8Array => concat(Uint8Array.of(VERSION), utf8(`${conv}|${version}`));

async function subkey(chatKey: Uint8Array, salt: Uint8Array): Promise<CryptoKey> {
  const raw = hkdf(sha256, chatKey, salt, INFO, 32);
  try {
    return await importAesKey(raw);
  } finally {
    raw.fill(0);
  }
}

/** `version` is the version the write produces (the base version plus one). Throws CipherError("format") for a page that is too big. */
export async function sealNote(chatKey: Uint8Array, conv: string, version: number, plain: NotePlain): Promise<string> {
  const bytes = plainBytes(plain);
  if (bytes.length > NOTE_PLAIN_MAX) throw new CipherError("format");
  const salt = randomBytes(SALT_LEN);
  const nonce = randomBytes(NONCE_LEN);
  const body = await seal(await subkey(chatKey, salt), nonce, aadOf(conv, version), bytes);
  return toB64(concat(Uint8Array.of(VERSION), salt, nonce, body));
}

/** Throws CipherError("decrypt") for a text of another chat or version, a wrong key, or damaged bytes. */
export async function openNote(chatKey: Uint8Array, conv: string, version: number, ct: string): Promise<NotePlain> {
  let data: Uint8Array;
  try {
    data = fromB64(ct);
  } catch {
    throw new CipherError("decrypt");
  }
  if (data.length < 1 + SALT_LEN + NONCE_LEN + 16 || data[0] !== VERSION) throw new CipherError("decrypt");
  const salt = data.subarray(1, 1 + SALT_LEN);
  const nonce = data.subarray(1 + SALT_LEN, 1 + SALT_LEN + NONCE_LEN);
  const plain = utf8Decode(await open(await subkey(chatKey, salt), nonce, aadOf(conv, version), data.subarray(1 + SALT_LEN + NONCE_LEN)));
  let v: unknown;
  try {
    v = JSON.parse(plain);
  } catch {
    throw new CipherError("decrypt");
  }
  const o = v as Partial<NotePlain> | null;
  if (!o || typeof o.title !== "string" || typeof o.text !== "string" || typeof o.editedAt !== "number") throw new CipherError("decrypt");
  return { title: o.title, text: o.text, editedAt: o.editedAt };
}

