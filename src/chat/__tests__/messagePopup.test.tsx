import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { POPUP_MS, onFrame } from "../client";
import { MessagePopup } from "../components/MessagePopup";
import { setLang } from "../lang";
import { PATH, go } from "../route";
import { initialState, useChat, type Msg } from "../store";

const msg = (text: string, senderId = "peer"): Msg => ({
  id: "m1", seq: 1, senderId, role: "user", time: Date.now(), mine: false, status: "sent", payload: { k: "text", text, sentAt: 1 },
});
const frame = (conv: string, seq = 1) => ({
  t: "message", conv, seq, kind: "contact_declined", data: { handle: "bob" }, senderId: "official", role: "admin", clientMsgId: `o${seq}`, serverTime: Date.now(), epoch: 0, gen: 0, ct: "",
});

beforeEach(() => {
  setLang("zh");
  useChat.setState({
    ...initialState,
    phase: "ready",
    me: { userId: "me", handle: "me", role: "user", publicKey: "" },
    contacts: [
      { userId: "peer", handle: "peer", role: "user", convId: "c1", key: null },
      { userId: "other", handle: "other", role: "user", convId: "c2", key: null, nick: "老王" },
    ],
    groups: [{ id: "g1", name: "周末", ownerId: "peer", gen: 1, max: 8, needsRekey: false, members: [{ userId: "x", handle: "xia", role: "user" }], keys: new Map() }],
    activeConv: "c1",
  });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("a message from another chat", () => {
  it("shows the name and the text, and a tap opens that chat", () => {
    useChat.setState({ popup: { conv: "c2", msg: msg("在吗", "other") } });
    render(<MessagePopup />);
    expect(screen.getByText("@other (老王)")).toBeTruthy();
    fireEvent.click(screen.getByText("在吗"));
    expect(window.location.pathname).toBe(PATH.conversation);
    expect(useChat.getState().popup).toBeNull();
    act(() => go(PATH.home, undefined, { replace: true }));
  });

  it("in a group names the sender and the group", () => {
    useChat.setState({ popup: { conv: "g1", msg: msg("走吗", "x") } });
    render(<MessagePopup />);
    expect(document.querySelector(".ch-popup-name")?.textContent).toBe("@xia · 周末");
  });

  it("is raised by an arriving message, only over another open chat, and goes by itself", async () => {
    vi.useFakeTimers();
    await onFrame(frame("c1", 1));
    expect(useChat.getState().popup).toBeNull(); // the open chat itself
    await onFrame(frame("off", 2));
    expect(useChat.getState().popup?.conv).toBe("off");
    vi.advanceTimersByTime(POPUP_MS);
    expect(useChat.getState().popup).toBeNull();
    useChat.setState({ activeConv: null });
    await onFrame(frame("off", 3));
    expect(useChat.getState().popup).toBeNull(); // on the list the badges say it
  });
});
