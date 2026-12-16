// @vitest-environment node
import { afterEach, describe, expect, it } from "vitest";
import { configure, loadHistory, testHooks } from "../client";
import { OpenBox } from "../lockbox/box";
import { Keeper, memoryStore, type KeptMessage } from "../lockbox/keeper";
import type { Api } from "../net/api";
import { initialState, useChat } from "../store";

const conv = "c";
const msg = (seq: number): KeptMessage => ({ conv, seq, senderId: "bob", clientMsgId: `m${seq}`, epoch: 1, gen: 0, ct: "", serverTime: Date.now(), role: "user" });

async function setup(socket: "open" | "connecting", server: { messages: KeptMessage[]; lastSeq: number }) {
  const asked: string[] = [];
  const api = {
    token: "t",
    get: async (path: string) => {
      asked.push(path);
      return { ...server, hasMore: false, rev: 0, changed: [] };
    },
    post: async () => ({}),
  };
  configure(api as unknown as Api, null, { notifyTitle: () => "", lockNotice: () => "" });
  useChat.setState({ ...initialState, phase: "ready", socket, activeConv: conv, me: { userId: "me", handle: "me", role: "user", publicKey: "" } });
  const box = await OpenBox.open(memoryStore(), new Uint8Array(32).fill(1));
  const keep = new Keeper({ info: { n: 1, next: { n: 2, share: "x" }, chg: "p.1.c" }, box, commit: null, committed: async () => {}, mediaMax: 0, released: () => {} }, { now: Date.now, retentionMs: () => 30 * 86_400_000 });
  await keep.replaceChat(conv, [msg(1), msg(2)], 2, 0, false);
  keep.markCurrent(conv);
  testHooks.s.keep = keep;
  return { asked, keep };
}
const settle = () => new Promise((r) => setTimeout(r, 120));
const shown = () => (useChat.getState().messages[conv] ?? []).map((m) => m.seq);

afterEach(() => {
  testHooks.s.keep = null;
  testHooks.s.syncing.clear();
  configure(null, null, { notifyTitle: () => "", lockNotice: () => "" });
  useChat.setState(initialState);
});

describe("a chat shown from the local data", () => {
  it("is compared with the server once, when the live connection is up", async () => {
    const { asked } = await setup("open", { messages: [], lastSeq: 2 });
    await loadHistory(conv);
    await settle();
    expect(asked).toEqual(["/messages?conv=c&limit=50&afterSeq=2&sinceRev=0"]);
    await loadHistory(conv);
    await settle();
    expect(asked).toHaveLength(1);
    expect(shown()).toEqual([1, 2]);
  });

  it("is not compared before the connection is up, when a message could still be missed", async () => {
    const { asked } = await setup("connecting", { messages: [], lastSeq: 2 });
    await loadHistory(conv);
    await settle();
    expect(asked).toEqual([]);
  });

  it("shows a message that arrived between the unlock and the connection", async () => {
    await setup("open", { messages: [msg(3)], lastSeq: 3 });
    await loadHistory(conv);
    await settle();
    expect(shown()).toEqual([1, 2, 3]);
  });

  it("is compared again after the connection was lost", async () => {
    const { asked, keep } = await setup("open", { messages: [], lastSeq: 2 });
    await loadHistory(conv);
    await settle();
    keep.doubtAll();
    await loadHistory(conv);
    await settle();
    expect(asked.length).toBeGreaterThanOrEqual(2);
  });
});
