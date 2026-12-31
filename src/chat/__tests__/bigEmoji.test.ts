import { describe, it, expect } from "vitest";
import { bigEmojiCount } from "../bigEmoji";
import { EMOJIS } from "../emoji";

describe("bigEmojiCount", () => {
  it("counts one to three emoji", () => {
    expect(bigEmojiCount("😀")).toBe(1);
    expect(bigEmojiCount("👍👍")).toBe(2);
    expect(bigEmojiCount(" 😂 🤣\n😅 ")).toBe(3);
  });
  it("takes a composed emoji as one", () => {
    for (const e of ["❤️", "👍🏽", "☝🏽", "👨‍👩‍👧‍👦", "❤️‍🔥", "🏳️‍🌈", "🇨🇦", "1️⃣", "🏴󠁧󠁢󠁥󠁮󠁧󠁿"]) expect(bigEmojiCount(e), e).toBe(1);
  });
  it("covers every emoji offered beside the message box", () => {
    for (const e of EMOJIS) expect(bigEmojiCount(e), e).toBe(1);
  });
  it("leaves everything else as it is", () => {
    for (const t of ["", "  ", "😀😀😀😀", "hi 😀", "😀!", "1", "123", "#", "©", "❤", "你好", ":)", "> 😀", "**😀**"]) expect(bigEmojiCount(t), t).toBe(0);
  });
});
