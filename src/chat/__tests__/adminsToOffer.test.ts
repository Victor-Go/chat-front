import { describe, expect, it } from "vitest";
import { adminsToOffer } from "../store";

describe("the administrators offered to somebody who may only add administrators", () => {
  const victor = { userId: "1", handle: "victor", starter: true };
  const other: { userId: string; handle: string; starter?: boolean } = { userId: "2", handle: "barbara" };

  it("is the starter administrator alone, even when others are listed", () => {
    expect(adminsToOffer([other, victor])).toEqual([victor]);
  });

  it("is what is listed when the server marks no starter", () => {
    expect(adminsToOffer([other])).toEqual([other]);
  });
});
