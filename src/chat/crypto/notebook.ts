import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { concat, importAesKey, open, seal, utf8, utf8Decode } from "../../lib/crypto/aead";
import { CipherError } from "../../lib/crypto/encoding";
import { randomBytes } from "../../lib/crypto/secrets";
import { fromB64, toB64 } from "./b64";

// The shared notebook of a 1:1 chat (protocol 9c of the chat server): one text, its UTF-8 bytes sealed with a subkey of the chat key:
//   subkey = HKDF-SHA256(chatKey, salt = 16 random bytes, info = "chat/note/v1")
//   ct     = base64url(ver(1) | salt(16) | nonce(12) | AES-256-GCM(subkey, nonce, aad, text bytes))
//   aad    = ver | utf8("<conv>|<version>"), where version is the version this write produces.
const VERSION = 1;
const INFO = utf8("chat/note/v1");
const SALT_LEN = 16;
const NONCE_LEN = 12;

/**
 * The most characters of the text: 1024, like a message and a favourite's note. A character is one code point (a Chinese character or an emoji is one),
 * at most 4 bytes, so the text is at most 4096 bytes and 5522 base64url characters sealed (the server takes 5600); a Chinese text of 1024 characters is
 * 3072 bytes and about 4150 characters, a row of about 4.3 KB.
 */
export const NOTE_TEXT_MAX = 1024;

/** How many characters the text has, for the counter next to the text field. */
export const noteTextSize = (text: string): number => Array.from(text).length;

/** The text cut to the limit (what the text field keeps when more is typed or pasted). */
export const clipNote = (text: string): string => Array.from(text).slice(0, NOTE_TEXT_MAX).join("");

const aadOf = (conv: string, version: number): Uint8Array => concat(Uint8Array.of(VERSION), utf8(`${conv}|${version}`));

async function subkey(chatKey: Uint8Array, salt: Uint8Array): Promise<CryptoKey> {
  const raw = hkdf(sha256, chatKey, salt, INFO, 32);
  try {
    return await importAesKey(raw);
  } finally {
    raw.fill(0);
  }
}

/** `version` is the version the write produces (the base version plus one). Throws CipherError("format") for a text of more than 1024 characters. */
export async function sealNote(chatKey: Uint8Array, conv: string, version: number, text: string): Promise<string> {
  if (noteTextSize(text) > NOTE_TEXT_MAX) throw new CipherError("format");
  const bytes = utf8(text);
  const salt = randomBytes(SALT_LEN);
  const nonce = randomBytes(NONCE_LEN);
  const body = await seal(await subkey(chatKey, salt), nonce, aadOf(conv, version), bytes);
  return toB64(concat(Uint8Array.of(VERSION), salt, nonce, body));
}

/** Throws CipherError("decrypt") for a text of another chat or version, a wrong key, or damaged bytes. */
export async function openNote(chatKey: Uint8Array, conv: string, version: number, ct: string): Promise<string> {
  let data: Uint8Array;
  try {
    data = fromB64(ct);
  } catch {
    throw new CipherError("decrypt");
  }
  if (data.length < 1 + SALT_LEN + NONCE_LEN + 16 || data[0] !== VERSION) throw new CipherError("decrypt");
  const salt = data.subarray(1, 1 + SALT_LEN);
  const nonce = data.subarray(1 + SALT_LEN, 1 + SALT_LEN + NONCE_LEN);
  return utf8Decode(await open(await subkey(chatKey, salt), nonce, aadOf(conv, version), data.subarray(1 + SALT_LEN + NONCE_LEN)));
}
