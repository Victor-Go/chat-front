import { describe, expect, it, vi } from "vitest";
import { renderHook } from "@testing-library/react";
import { useReturnFromCache } from "../hooks";
import { lock } from "../client";

vi.mock("../client", async (orig) => ({ ...(await orig<typeof import("../client")>()), lock: vi.fn() }));

const show = (persisted: boolean) => {
  const e = new Event("pageshow");
  Object.defineProperty(e, "persisted", { value: persisted });
  window.dispatchEvent(e);
};

describe("coming back from the back/forward cache", () => {
  it("wipes whatever is left: the person signs in again", () => {
    renderHook(() => useReturnFromCache());
    show(false); // an ordinary load
    expect(lock).not.toHaveBeenCalled();
    show(true);
    expect(lock).toHaveBeenCalledWith(null);
  });
});
