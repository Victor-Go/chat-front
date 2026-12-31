/** A message of one to three emoji and nothing else is shown large, without the usual text size; web and app share this rule. */

// One emoji as a person sees it. A sign that is text by default (©, ❤, a digit) counts only with its emoji selector, skin tone or keycap.
const TONE = "(?:\\uFE0F|\\p{Emoji_Modifier})?";
const JOINED = `(?:\\u200D\\p{Extended_Pictographic}${TONE})*`;
const EMOJI = [
  "\\p{Regional_Indicator}{2}",
  "[0-9#*]\\uFE0F?\\u20E3",
  // Subdivision flags: a black flag followed by tag characters.
  "\\u{1F3F4}[\\u{E0020}-\\u{E007E}]+\\u{E007F}",
  `(?:\\p{Emoji_Presentation}${TONE}|\\p{Extended_Pictographic}(?:\\uFE0F|\\p{Emoji_Modifier}))${JOINED}`,
].join("|");

const ONE = new RegExp(EMOJI, "gu");
const ONLY = new RegExp(`^(?:(?:${EMOJI})\\s*){1,3}$`, "u");

/** How many emoji (1 to 3) the message consists of, spaces and line breaks aside; 0 when it holds anything else or more. */
export function bigEmojiCount(text: string): number {
  const t = text.trim();
  return ONLY.test(t) ? (t.match(ONE)?.length ?? 0) : 0;
}
