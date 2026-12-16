import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { Shell } from "../components/Shell";
import { lock } from "../client";
import { useCodeLock } from "../codeLock";
import { setLang } from "../lang";
import { PATH, go } from "../route";
import { initialState, useChat } from "../store";

vi.mock("../client", async (orig) => ({ ...(await orig<typeof import("../client")>()), lock: vi.fn(), refreshUsage: vi.fn(), openConversation: vi.fn(async () => {}), resumeView: vi.fn() }));

beforeEach(() => {
  vi.mocked(lock).mockClear();
  setLang("zh");
  useChat.setState({ ...initialState, phase: "ready", me: { userId: "me1", handle: "me", role: "user", publicKey: "" } });
  go(PATH.me);
});

describe("立即锁定", () => {
  it("locks a kept sign-in", () => {
    useCodeLock.setState({ registered: true });
    render(<Shell />);
    fireEvent.click(screen.getByText("立即锁定"));
    expect(lock).toHaveBeenCalledTimes(1);
  });
  it("is not offered to a one-time sign-in", () => {
    useCodeLock.setState({ registered: false });
    render(<Shell />);
    expect(screen.queryByText("立即锁定")).toBeNull();
  });
});
