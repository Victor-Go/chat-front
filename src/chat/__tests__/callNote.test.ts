import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Api } from "../net/api";
import type { ChatSocket } from "../net/socket";
import { toEpochs } from "../crypto/keys";
import { CALL_NOTE_WAIT_MS, configure, lock, onFrame, sendText, testHooks } from "../client";
import { initialState, useChat } from "../store";

// A call that ended with the caller's network gone: the caller sends its record again once it is back, and says how the call ended; the other person
// shows that as a note on its own device if the record has not arrived a few seconds later, and drops the note when it does.

const CONV = "c1";
const { s } = testHooks;

function setup() {
  lock(null);
  useChat.setState({
    ...initialState,
    sound: false,
    phase: "ready",
    me: { userId: "me", handle: "me", role: "user", publicKey: "" },
    contacts: [{ userId: "bob", handle: "bob", role: "user", convId: CONV, key: null }],
  });
  const api = { token: "t", base: "http://x", get: vi.fn(async () => ({})), post: vi.fn(async () => ({})), put: vi.fn(), del: vi.fn(), request: vi.fn(), endSession: vi.fn(), onUnauthorized: null } as unknown as Api;
  configure(api, null, { notifyTitle: () => "", lockNotice: () => "" });
  s.epochs = toEpochs([{ id: 1, constant: "week_one" }], 1);
  s.groupKeys.set(CONV, new Map([[0, new Uint8Array(32).fill(5)]]));
  const sent: { clientMsgId: string }[] = [];
  s.ws = { send: vi.fn((f: { t: string; clientMsgId: string }) => (f.t === "send" ? (sent.push(f), true) : true)), stop: vi.fn() } as unknown as ChatSocket;
  return { sent };
}

beforeEach(() => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] }));
const settle = async (until?: () => boolean): Promise<void> => {
  const end = Date.now() + (until ? 5000 : 150);
  while (Date.now() < end && !until?.()) await new Promise<void>((next) => setImmediate(next));
};
afterEach(async () => {
  await settle();
  vi.useRealTimers();
  lock(null);
});

const notes = () => (useChat.getState().messages[CONV] ?? []).filter((m) => m.id.startsWith("call-note:"));
const summary = (id: string, data = "answered:93") => onFrame({ t: "call", id, from: "bob", op: "summary", data });

describe("the note of a call whose record has not come", () => {
  it("is shown after a few seconds, once however often it is told, and is a call record of that call", async () => {
    setup();
    await summary("k1");
    await summary("k1");
    expect(notes()).toEqual([]); // the record may be on its way
    await vi.advanceTimersByTimeAsync(CALL_NOTE_WAIT_MS + 100);
    expect(notes()).toHaveLength(1);
    expect(notes()[0]).toMatchObject({ seq: 0, mine: false, senderId: "bob", payload: { k: "call", call: { outcome: "answered", sec: 93, id: "k1" } } });
    await summary("k1");
    await vi.advanceTimersByTimeAsync(CALL_NOTE_WAIT_MS + 100);
    expect(notes()).toHaveLength(1);
  });

  it("is not shown when the record of that call is already in the chat", async () => {
    setup();
    await summary("k2");
    useChat.setState({ messages: { [CONV]: [{ id: "m1", seq: 4, senderId: "bob", role: "user", time: 1, mine: false, payload: { k: "call", call: { outcome: "answered", sec: 93, id: "k2" }, sentAt: 1 }, status: "sent" }] } });
    await vi.advanceTimersByTimeAsync(CALL_NOTE_WAIT_MS + 100);
    expect(notes()).toEqual([]);
  });

  it("is not made for somebody who is not a contact, or for a bad summary", async () => {
    setup();
    await onFrame({ t: "call", id: "k3", from: "eve", op: "summary", data: "answered:5" });
    await onFrame({ t: "call", id: "k4", from: "bob", op: "summary", data: "answered:-5" });
    await vi.advanceTimersByTimeAsync(CALL_NOTE_WAIT_MS + 100);
    expect(notes()).toEqual([]);
  });
});

describe("a call record that could not be sent", () => {
  it("is sent again, with the same id, once the socket is up, and not once it is sent", async () => {
    const { sent } = setup();
    await sendText(CONV, "stand-in for the record");
    const id = useChat.getState().messages[CONV]![0]!.id;
    testHooks.watchRecord(CONV, id);
    await vi.advanceTimersByTimeAsync(16_000); // nobody answered: failed
    expect(useChat.getState().messages[CONV]![0]!.status).toBe("failed");
    useChat.setState({ socket: "closed" });
    await vi.advanceTimersByTimeAsync(10_000);
    await settle();
    expect(sent).toHaveLength(1); // the socket is down: nothing is tried
    useChat.setState({ socket: "open" });
    await vi.advanceTimersByTimeAsync(5_100);
    await settle(() => sent.length >= 2);
    expect(sent.map((f) => f.clientMsgId)).toEqual([id, id]);
    await onFrame({ t: "ack", conv: CONV, clientMsgId: id, seq: 9, serverTime: 1, used: 1 });
    await vi.advanceTimersByTimeAsync(20_000);
    await settle();
    expect(sent).toHaveLength(2); // sent: it is not tried again
  });
});
