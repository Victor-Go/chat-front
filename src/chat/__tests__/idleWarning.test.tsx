import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";
import { useIdleLogout } from "../hooks";
import { initialState, useChat } from "../store";
import { lock, touch } from "../client";
import { useCodeLock } from "../codeLock";

vi.mock("../client", async (orig) => ({ ...(await orig<typeof import("../client")>()), lock: vi.fn(), touch: vi.fn(), callInProgress: () => false }));

beforeEach(() => {
  vi.mocked(lock).mockClear();
  vi.useFakeTimers();
  useChat.setState({ ...initialState });
  useCodeLock.setState({ registered: false, expiresAt: 0 });
});
afterEach(() => vi.useRealTimers());

const notice = (n: number) => `idle ${n}`;
const move = (x: number, y: number) => window.dispatchEvent(new MouseEvent("pointermove", { clientX: x, clientY: y }));

describe("the inactivity logout", () => {
  it("signs out with its own notice, naming the minutes", () => {
    renderHook(() => useIdleLogout(true, notice));
    act(() => void vi.advanceTimersByTime(301_000));
    expect(lock).toHaveBeenCalledWith("idle 5");
  });

  it.each([10, 30, 60])("a one-time sign-in set to %i minutes signs out then, and keeps the server's session until it does", (minutes) => {
    vi.mocked(touch).mockClear();
    useChat.setState({ idleMinutes: minutes });
    renderHook(() => useIdleLogout(true, notice));
    act(() => void vi.advanceTimersByTime(minutes * 60_000 - 2000));
    expect(lock).not.toHaveBeenCalled();
    expect(vi.mocked(touch).mock.calls.length).toBeGreaterThanOrEqual(Math.floor((minutes - 1) / 4));
    act(() => void vi.advanceTimersByTime(3000));
    expect(lock).toHaveBeenCalledWith(`idle ${minutes}`);
  });

  it("a kept sign-in locks after five minutes whatever was chosen for a one-time one", () => {
    useChat.setState({ idleMinutes: 60 });
    useCodeLock.setState({ registered: true, expiresAt: Date.now() + 86_400_000 });
    renderHook(() => useIdleLogout(true, notice));
    act(() => void vi.advanceTimersByTime(301_000));
    expect(lock).toHaveBeenCalledWith(null);
  });

  it("ignores a small or slow mouse movement but counts 10 px within a second", () => {
    renderHook(() => useIdleLogout(true, notice));
    act(() => void vi.advanceTimersByTime(280_000));
    act(() => {
      move(0, 0);
      move(5, 5); // 7 px: a twitch
    });
    act(() => void vi.advanceTimersByTime(1500));
    act(() => {
      move(100, 100); // a new anchor after more than a second
      vi.advanceTimersByTime(1500);
      move(120, 100); // 20 px, but too slow
    });
    act(() => void vi.advanceTimersByTime(19_000)); // over five minutes since the start, nothing counted
    expect(lock).toHaveBeenCalled();
  });

  it("does not take the list scrolling by itself (a new message) for the person", () => {
    renderHook(() => useIdleLogout(true, notice));
    act(() => void vi.advanceTimersByTime(290_000));
    act(() => void window.dispatchEvent(new Event("scroll")));
    act(() => void vi.advanceTimersByTime(11_000));
    expect(lock).toHaveBeenCalled();
  });

  it("counts a real mouse movement as activity", () => {
    renderHook(() => useIdleLogout(true, notice));
    act(() => void vi.advanceTimersByTime(290_000));
    act(() => {
      move(0, 0);
      vi.advanceTimersByTime(300);
      move(30, 0);
    });
    act(() => void vi.advanceTimersByTime(30_000));
    expect(lock).not.toHaveBeenCalled();
  });
});

describe("with a short code set", () => {
  it("locks without a notice after five minutes, so the code screen comes up", () => {
    useCodeLock.setState({ registered: true, expiresAt: Date.now() + 86_400_000 });
    renderHook(() => useIdleLogout(true, notice));
    act(() => void vi.advanceTimersByTime(299_000));
    expect(lock).not.toHaveBeenCalled();
    act(() => void vi.advanceTimersByTime(2000));
    expect(lock).toHaveBeenCalledWith(null);
  });

  it("locks when the term is over, however active the person is", () => {
    useCodeLock.setState({ registered: true, expiresAt: Date.now() + 10_000 });
    renderHook(() => useIdleLogout(true, notice));
    act(() => void vi.advanceTimersByTime(9000));
    expect(lock).not.toHaveBeenCalled();
    act(() => void vi.advanceTimersByTime(2000));
    expect(lock).toHaveBeenCalledWith(null);
  });
});

describe("the inactivity warning", () => {
  it("shows in the last 30 seconds and goes away when the person is signed out", () => {
    const { result, rerender } = renderHook(({ on }) => useIdleLogout(on, notice), { initialProps: { on: true } });
    act(() => void vi.advanceTimersByTime(280_000));
    expect(result.current.warning).toBe(true);
    rerender({ on: false }); // signed out
    expect(result.current.warning).toBe(false);
  });
});
