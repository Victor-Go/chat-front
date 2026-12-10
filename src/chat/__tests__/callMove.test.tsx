import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CallOverlay } from "../components/CallOverlay";
import { setLang } from "../lang";
import { useChat, type CallView } from "../store";

const live: CallView = { id: "k", userId: "bob", dir: "out", phase: "active", muted: false, startedAt: 1, members: [] };

beforeEach(() => {
  setLang("en");
  // A card of 340 x 300 in the middle of the top of a 1000 x 800 window.
  vi.stubGlobal("innerWidth", 1000);
  vi.stubGlobal("innerHeight", 800);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({ left: 330, right: 670, top: 16, bottom: 316 } as DOMRect);
  useChat.setState({ call: live });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  useChat.setState({ call: null });
});

const card = () => document.querySelector<HTMLElement>(".ch-call")!;
// jsdom has no PointerEvent: an event of the pointer's name with the position is what the handlers read.
const pointer = (type: string, x: number, y: number) => fireEvent(screen.getByLabelText("Move the call window"), new MouseEvent(type, { bubbles: true, clientX: x, clientY: y }));

describe("moving the call card", () => {
  it("follows the bar at its top and stays on the screen", () => {
    render(<CallOverlay />);
    pointer("pointerdown", 500, 30);
    pointer("pointermove", 600, 130);
    expect([card().style.left, card().style.right, card().style.top]).toEqual(["100px", "-100px", "116px"]);
    pointer("pointermove", 5000, -5000);
    expect([card().style.left, card().style.top]).toEqual(["322px", "8px"]);
    pointer("pointerup", 5000, -5000);
    pointer("pointermove", 0, 0);
    expect(card().style.left).toBe("322px");
  });

  it("moves with the arrow keys, and the next call starts where calls start", () => {
    render(<CallOverlay />);
    fireEvent.keyDown(screen.getByLabelText("Move the call window"), { key: "ArrowDown" });
    expect(card().style.top).toBe("40px");
    act(() => useChat.setState({ call: null }));
    act(() => useChat.setState({ call: live }));
    expect(card().style.top).toBe("");
  });
});
