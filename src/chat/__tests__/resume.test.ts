import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearSaved, isSaved, noteActivity, openResume, RELOAD_GESTURE_MS, sealResume, settleOnLeave, store, takeSaved, type Saved } from "../resume";

const NOW = 1_800_000_000_000;
const base = { token: "tok", idleMinutes: 5, lang: "zh" as const, last: NOW };
const saved = (): Saved => ({ ...base, box: "x.y" });
const stored = (): Saved => JSON.parse(window.sessionStorage.getItem("chat.resume")!) as Saved;
const navigation = (type: string) => vi.spyOn(performance, "getEntriesByType").mockReturnValue([{ type } as unknown as PerformanceEntry]);

beforeEach(() => clearSaved());
afterEach(() => vi.restoreAllMocks());

describe("staying signed in over a reload", () => {
  it("seals the master key so that only the server's key opens it", async () => {
    const mk = new Uint8Array(32).fill(7);
    const { key, saved: v } = await sealResume(mk, base);
    expect(JSON.stringify(v)).not.toContain(key);
    expect(await openResume(key, v.box)).toEqual(mk);
    await expect(openResume("A".repeat(43), v.box)).rejects.toThrow();
  });

  it("carries on after a reload within the idle time, without moving the clock", () => {
    store(saved());
    navigation("reload");
    expect(takeSaved(NOW + 5 * 60_000 - 1)).toEqual({ saved: saved() });
    expect(stored().last).toBe(NOW);
  });

  it("ends at the idle time", () => {
    store(saved());
    navigation("reload");
    expect(takeSaved(NOW + 5 * 60_000)).toEqual({ expiredAfter: 5 });
    expect(isSaved()).toBe(false);
  });

  it("only a reload counts", () => {
    store(saved());
    navigation("navigate");
    expect(takeSaved(NOW + 1000)).toBeNull();
    expect(isSaved()).toBe(false);
  });

  it("does not count the activity that was the reload itself", () => {
    store(saved());
    noteActivity(NOW + 60_000);
    noteActivity(NOW + 120_000); // F5, or the start of a pull to refresh
    noteActivity(NOW + 120_100);
    settleOnLeave(NOW + 120_200);
    expect(stored().last).toBe(NOW + 60_000);
  });

  it("keeps activity that was not just before leaving", () => {
    store(saved());
    noteActivity(NOW + 60_000);
    settleOnLeave(NOW + 60_000 + RELOAD_GESTURE_MS);
    expect(stored().last).toBe(NOW + 60_000);
  });

  it("stores nothing for somebody who did not choose it", () => {
    noteActivity(NOW);
    settleOnLeave(NOW);
    expect(window.sessionStorage.length).toBe(0);
  });
});
