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
  it("wipes, then tries to resume, keeping what the tab stored", () => {
    const resume = vi.fn();
    renderHook(() => useReturnFromCache(resume));
    show(false); // an ordinary load: App resumes by itself
    expect(resume).not.toHaveBeenCalled();
    show(true);
    expect(lock).toHaveBeenCalledWith(null, { keepSaved: true });
    expect(resume).toHaveBeenCalledOnce();
  });
});
