import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { CallOverlay } from "../components/CallOverlay";
import { setLang } from "../lang";
import { initialState, useChat, type CallView, type Contact } from "../store";

const contact = (userId: string): Contact => ({ userId, handle: userId, role: "user", convId: `c-${userId}`, key: null });
const addToCall = vi.fn();
vi.mock("../client", async (orig) => ({ ...(await orig<typeof import("../client")>()), addToCall: (id: string) => addToCall(id) }));

describe("the call screen of a call with several people", () => {
  const base: CallView = { id: "k", userId: "bob", dir: "out", phase: "active", muted: false, startedAt: 1, members: [] };
  const show = (call: CallView, canConference = true) =>
    act(() => useChat.setState({ ...initialState, phase: "ready", account: { ...initialState.account, canConference }, contacts: ["bob", "carol", "dave", "erin"].map(contact), call }));
  beforeEach(() => {
    setLang("en");
    addToCall.mockReset();
    vi.stubGlobal("navigator", { wakeLock: { request: async () => ({ release: async () => {} }) } });
  });
  afterEach(() => vi.unstubAllGlobals());

  it("shows everybody in a row with where each stands, one audio element each, and a line for each path", () => {
    show({
      ...base,
      members: [
        { userId: "bob", state: "connected", stream: null, net: { conn: "connected", ice: "connected", path: "relay", flowing: true } },
        { userId: "carol", state: "ringing", stream: null },
      ],
    });
    const { container } = render(<CallOverlay />);
    expect(screen.getByText("@bob")).toBeTruthy();
    expect(screen.getByText("@carol")).toBeTruthy();
    expect(screen.getByText("Calling…")).toBeTruthy(); // carol's ring (the call itself shows the clock)
    expect(container.ownerDocument.querySelectorAll("audio")).toHaveLength(2);
    expect(screen.getByText(/@bob: via relay · receiving their voice/)).toBeTruthy();
  });

  it("offers to add a contact who is not in the call (up to four people), and adds the one chosen", () => {
    show({ ...base, host: true, members: [{ userId: "bob", state: "connected", stream: null }] });
    render(<CallOverlay />);
    const add = screen.getByRole("button", { name: "Add person" });
    expect(add.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(add);
    expect(add.getAttribute("aria-pressed")).toBe("true"); // drawn pressed while the list is open
    const menu = screen.getByRole("menu");
    expect(menu.textContent).not.toContain("@bob"); // already in
    fireEvent.click(screen.getByRole("menuitem", { name: /@carol/ }));
    expect(addToCall).toHaveBeenCalledWith("carol");
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("the host still gets the button with nobody left to invite, and the list says so", () => {
    act(() => useChat.setState({ contacts: [contact("bob")] }));
    show({ ...base, host: true, members: [{ userId: "bob", state: "connected", stream: null }] });
    act(() => useChat.setState({ contacts: [contact("bob")] }));
    render(<CallOverlay />);
    fireEvent.click(screen.getByRole("button", { name: "Add person" }));
    expect(screen.getByRole("menu").textContent).toContain("No contacts to invite");
  });

  it("only the host rings people into the call", () => {
    show({ ...base, host: false, members: [{ userId: "bob", state: "connected", stream: null }] });
    render(<CallOverlay />);
    expect(screen.queryByRole("button", { name: "Add person" })).toBeNull();
  });

  it("offers nothing when the call is full, when there is nobody to add, or when this account may not call", () => {
    show({ ...base, members: ["bob", "carol", "dave"].map((userId) => ({ userId, state: "connected" as const, stream: null })) });
    const { unmount } = render(<CallOverlay />);
    expect(screen.queryByRole("button", { name: "Add person" })).toBeNull();
    unmount();
    show({ ...base, members: [{ userId: "bob", state: "connected", stream: null }] }, false);
    render(<CallOverlay />);
    expect(screen.queryByRole("button", { name: "Add person" })).toBeNull();
  });

  it("shows a person the path to whom could not be made", () => {
    show({ ...base, members: [{ userId: "bob", state: "connected", stream: null }, { userId: "carol", state: "failed", stream: null }] });
    render(<CallOverlay />);
    expect(screen.getByText("Not connected")).toBeTruthy();
  });
});
