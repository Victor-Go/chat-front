// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type Tab = typeof import("../tabCall");

/** Two tabs of one browser: the same module loaded twice, so each has a channel of its own on the one name. */
const open: Tab[] = [];
async function tab(inCall: boolean): Promise<{ mod: Tab; hungUp: ReturnType<typeof vi.fn> }> {
  vi.resetModules();
  const mod = await import("../tabCall");
  const hungUp = vi.fn();
  mod.registerCalls(() => inCall, hungUp);
  open.push(mod);
  return { mod, hungUp };
}

beforeEach(() => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] }));
afterEach(() => {
  vi.useRealTimers();
  // The tabs of this test are closed: the next one starts with none on a call.
  for (const m of open.splice(0)) m.registerCalls(() => false, () => {});
});

describe("tabs of one browser and a call", () => {
  it("a tab that is on a call answers the question of another", async () => {
    const calling = await tab(true);
    const asking = await tab(false);
    const answer = asking.mod.otherTabInCall(50);
    await vi.advanceTimersByTimeAsync(0);
    await new Promise((r) => setImmediate(r));
    expect(await answer).toBe(true);
    expect(calling.hungUp).not.toHaveBeenCalled();
  });

  it("nobody on a call: the answer is no, after a short wait", async () => {
    await tab(false);
    const asking = await tab(false);
    const answer = asking.mod.otherTabInCall(50);
    await vi.advanceTimersByTimeAsync(60);
    expect(await answer).toBe(false);
  });

  it("the tab that takes over makes the one on a call hang up", async () => {
    const calling = await tab(true);
    const idle = await tab(false);
    const taker = await tab(false);
    taker.mod.tellTakeover();
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    expect(calling.hungUp).toHaveBeenCalledOnce();
    expect(idle.hungUp).not.toHaveBeenCalled();
  });

  it("warns once when another tab is on a call, and lets the same attempt through the second time", async () => {
    await tab(true);
    const asking = await tab(false);
    const first = asking.mod.warnIfCallElsewhere().catch((e: unknown) => e);
    await new Promise((r) => setImmediate(r));
    const err = (await first) as { code?: string; extra?: { reason?: string } };
    expect(err.code).toBe("conflict");
    expect(err.extra?.reason).toBe("call_elsewhere");
    await expect(asking.mod.warnIfCallElsewhere()).resolves.toBeUndefined();
  });
});
