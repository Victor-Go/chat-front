import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Api } from "../net/api";
import type { ChatSocket } from "../net/socket";
import { configure, lock, markRead, onFrame, PEER_READ_GAP_MS, READ_ACK_MS, READ_RETRIES, resumeView, testHooks } from "../client";
import { initialState, useChat, type Msg } from "../store";

// A read mark sent over the socket is sent again until the server says it has stored it.

const CONV = "c1";
const { s } = testHooks;
const theirs = (seq: number): Msg => ({ id: `m${seq}`, seq, senderId: "peer", role: "user", time: seq, mine: false, payload: { k: "text", text: "x", sentAt: seq }, status: "sent" });

let open = true;
function setup() {
  lock(null);
  open = true;
  useChat.setState({ ...initialState, sound: false, phase: "ready", me: { userId: "me", handle: "me", role: "user", publicKey: "" }, section: "contacts", activeConv: CONV, messages: { [CONV]: [theirs(4)] } });
  const post = vi.fn(async () => ({}));
  const api = { token: "t", base: "http://x", get: vi.fn(async () => ({})), post, put: vi.fn(), del: vi.fn(), request: vi.fn(), endSession: vi.fn(), onUnauthorized: null } as unknown as Api;
  configure(api, null, { notifyTitle: () => "", lockNotice: () => "" });
  const frames: { upTo: number }[] = [];
  s.ws = { send: vi.fn((f: { upTo: number }) => (open ? (frames.push(f), true) : false)), stop: vi.fn() } as unknown as ChatSocket;
  return { post, frames };
}

const wait = (times: number) => vi.advanceTimersByTimeAsync(READ_ACK_MS * times);
const newer = (seq: number) => useChat.setState({ messages: { [CONV]: [theirs(4), theirs(seq)] } });

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
});
afterEach(() => {
  lock(null);
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("read marks are confirmed", () => {
  it("is sent once when the confirmation comes", async () => {
    const { frames, post } = setup();
    markRead(CONV);
    await onFrame({ t: "readAck", conv: CONV, upTo: 4 });
    await wait(10);
    expect(frames).toHaveLength(1);
    expect(post).not.toHaveBeenCalled();
  });

  it("is sent three more times, a second apart, then given up until the chat is looked at again", async () => {
    const { frames } = setup();
    markRead(CONV);
    await vi.advanceTimersByTimeAsync(READ_ACK_MS - 1);
    expect(frames).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(frames).toHaveLength(2);
    await wait(10);
    expect(frames).toHaveLength(1 + READ_RETRIES);
    markRead(CONV);
    expect(frames).toHaveLength(2 + READ_RETRIES);
  });

  it("a newer mark takes the place of the one waiting, and a confirmation of the older one does not stop it", async () => {
    const { frames } = setup();
    markRead(CONV);
    newer(5);
    markRead(CONV);
    await onFrame({ t: "readAck", conv: CONV, upTo: 4 });
    await wait(1);
    expect(frames.map((f) => f.upTo)).toEqual([4, 5, 5]);
  });

  it("goes over HTTPS when the socket has closed meanwhile", async () => {
    const { frames, post } = setup();
    markRead(CONV);
    open = false;
    await wait(10);
    expect(frames).toHaveLength(1);
    expect(post.mock.calls).toEqual([["/conversations/read", { conv: CONV, upTo: 4 }]]);
  });

  it("stops at a lock", async () => {
    const { frames } = setup();
    markRead(CONV);
    lock(null);
    await wait(10);
    expect(frames).toHaveLength(1);
  });
});

describe("a lost read push is made up for", () => {
  const mine = (seq: number): Msg => ({ ...theirs(seq), senderId: "me", mine: true });
  function look(peerRead: number) {
    setup();
    const get = vi.fn(async () => ({ messages: [], peerRead }));
    s.api!.get = get as unknown as Api["get"];
    useChat.setState({ messages: { [CONV]: [mine(3)] } });
    return get;
  }
  const settle = () => vi.advanceTimersByTimeAsync(0);

  it("asks when my newest message still shows as unread, and only once for one look", async () => {
    const get = look(3);
    resumeView();
    resumeView();
    await settle();
    expect(get.mock.calls).toEqual([[`/messages?conv=${CONV}&afterSeq=3&limit=1`]]);
    expect(useChat.getState().reads[CONV]).toBe(3);
    await wait(10);
    resumeView(); // read: nothing left to ask
    await settle();
    expect(get).toHaveBeenCalledTimes(1);
  });

  it("asks again at a later look while it is still unread", async () => {
    const get = look(2);
    resumeView();
    await settle();
    await vi.advanceTimersByTimeAsync(PEER_READ_GAP_MS);
    resumeView();
    await settle();
    expect(get).toHaveBeenCalledTimes(2);
    expect(useChat.getState().reads[CONV]).toBe(2);
  });
});
