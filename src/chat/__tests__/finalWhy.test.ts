import { describe, expect, it } from "vitest";
import { finalWhy } from "../client";

describe("why the server closed the socket", () => {
  it.each([
    ["session", "expired"],
    ["replaced", "replaced"],
    ["logout", "kicked"],
    ["deleted", "kicked"],
    ["reset", "kicked"],
  ])("%s is %s", (reason, why) => {
    expect(finalWhy(reason)).toBe(why);
  });
});
