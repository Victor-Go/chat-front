/** A sent file (chat-server docs/protocol.md section 10): what the web page and the Android app share about it. */
import { stripControls } from "./text";

/** The most bytes a file that is sent may have: 2 MB, a million bytes each, like the monthly limit. */
export const FILE_MAX_BYTES = 2_000_000;
const NAME_MAX = 200;
/** An ending longer than this is not taken for an extension when a long name is cut. */
const EXT_MAX = 16;

export const fitsFile = (bytes: number): boolean => bytes >= 1 && bytes <= FILE_MAX_BYTES;

/**
 * A name that is safe to show and to save under, from the name a sender claims: no control or direction characters (they can make "exe" read as
 * "jpg"), no folders, no leading dots, at most NAME_MAX characters with the extension kept, and never empty.
 */
export function cleanFileName(name: string): string {
  const base = stripControls(name.replace(/[\p{Cc}\u2028\u2029]/gu, "")).split(/[/\\]/).pop() ?? "";
  const safe = base
    .replace(/[<>:"|?*]/g, "_")
    .replace(/^[\s.]+/, "")
    .replace(/[\s.]+$/, "");
  const chars = Array.from(safe);
  if (chars.length <= NAME_MAX) return safe || "file";
  const dot = chars.lastIndexOf(".");
  const ext = dot > 0 && chars.length - dot <= EXT_MAX ? chars.slice(dot) : [];
  return [...chars.slice(0, NAME_MAX - ext.length), ...ext].join("");
}
