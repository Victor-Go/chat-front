import { describe, expect, it } from "vitest";
import { keepMenuClosed } from "../keys";

const up = (key: string) => {
  const e = new KeyboardEvent("keyup", { key, cancelable: true, bubbles: true });
  window.dispatchEvent(e);
  return e.defaultPrevented;
};

describe("Alt+S and the browser's menu", () => {
  it("takes the release of Alt that follows, so the menu does not open, and only that one", () => {
    keepMenuClosed();
    expect(up("s")).toBe(false);
    expect(up("Alt")).toBe(true);
    expect(up("Alt")).toBe(false); // a lone press of Alt afterwards is the browser's again
  });

  it("leaves Alt alone when Alt+S was not used", () => {
    expect(up("Alt")).toBe(false);
  });
});
