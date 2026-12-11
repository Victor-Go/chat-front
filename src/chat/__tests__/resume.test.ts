import { beforeEach, describe, expect, it } from "vitest";
import { clearSaved, isSaved, noteActivity, openResume, sealResume, store, takeSaved, type Saved } from "../resume";

const NOW = 1_800_000_000_000;
const base = { token: "tok", idleMinutes: 5, lang: "zh" as const, last: NOW };
const saved = (): Saved => ({ ...base, box: "x.y" });
const stored = (): Saved => JSON.parse(window.sessionStorage.getItem("chat.resume")!) as Saved;

beforeEach(() => clearSaved());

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
    expect(takeSaved(NOW + 5 * 60_000 - 1)).toEqual({ saved: saved() });
    expect(stored().last).toBe(NOW);
  });

  it("ends at the idle time", () => {
    store(saved());
    expect(takeSaved(NOW + 5 * 60_000)).toEqual({ expiredAfter: 5 });
    expect(isSaved()).toBe(false);
  });

  it("counts every activity, the one that reloads the page included", () => {
    store(saved());
    noteActivity(NOW + 120_000);
    expect(stored().last).toBe(NOW + 120_000);
  });

  it("stores nothing for somebody who did not choose it", () => {
    noteActivity(NOW);
    expect(window.sessionStorage.length).toBe(0);
  });
});
