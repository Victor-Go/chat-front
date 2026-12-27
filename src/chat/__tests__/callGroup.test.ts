import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CONNECT_MS, ENDED_MS, RING_MS, createCallFlow, type CallDeps } from "../callFlow";
import type { IceServer, Peer, PeerEvents } from "../net/call";
import type { Frame } from "../net/socket";
import type { CallOutcome, CallView } from "../store";

/** A call of up to four people (docs/protocol.md section 9b): a mesh of pairs, told apart by `from`, with `join` and `offer` between people who are both in. */
class FakePeer implements Peer {
  closed = false;
  accepted = "";
  answerSet = "";
  candidates: string[] = [];
  readonly ev: PeerEvents;
  readonly offerer: boolean;
  constructor(ev: PeerEvents, offerer: boolean) {
    this.ev = ev;
    this.offerer = offerer;
  }
  async offer() {
    return "OFFER";
  }
  async accept(offer: string) {
    this.accepted = offer;
    return "ANSWER";
  }
  async setAnswer(a: string) {
    this.answerSet = a;
  }
  async addCandidate(json: string) {
    this.candidates.push(json);
  }
  setMuted() {}
  close() {
    this.closed = true;
  }
}

const people = ["alice", "bob", "carol", "dave", "erin"];

function setup(me = "alice", over: Partial<CallDeps> = {}) {
  const sent: Frame[] = [];
  /** The `seen` frames (who is in the call, for people who are not each other's contacts) are kept apart from the rest. */
  const seen: Frame[] = [];
  const views: (CallView | null)[] = [];
  const backs: boolean[] = [];
  const records: [string, CallOutcome, number][] = [];
  const peers: FakePeer[] = [];
  const clock = { now: 1000 };
  let n = 0;
  const deps: CallDeps = {
    send: (f) => ((f.op === "seen" ? seen : sent).push(f), true),
    iceServers: async (): Promise<IceServer[]> => [],
    microphone: async () => ({ getTracks: () => [], getAudioTracks: () => [] }) as unknown as MediaStream,
    makePeer: (_i, _m, ev, offerer) => {
      const p = new FakePeer(ev, offerer);
      peers.push(p);
      return p;
    },
    show: (v) => views.push(v),
    touch: () => {},
    ring: () => {},
    ringback: (on) => backs.push(on),
    record: (userId, outcome, sec) => records.push([userId, outcome, sec]),
    notify: () => {},
    isContact: (id) => people.includes(id) && id !== me,
    myId: () => me,
    supported: () => true,
    newId: () => `call${++n}`,
    now: () => clock.now,
    ...over,
  };
  const flow = createCallFlow(deps);
  const last = () => views[views.length - 1];
  /** What the screen says about the people in the call, by user id. */
  const states = () => Object.fromEntries((last()?.members ?? []).map((m) => [m.userId, m.state]));
  const frame = (op: string, from: string, extra: Record<string, unknown> = {}, id = "call1"): Frame => ({ t: "call", id, from, op, ...extra });
  return { flow, sent, seen, views, backs, records, peers, clock, last, states, frame };
}
type T = ReturnType<typeof setup>;
const ops = (t: T) => t.sent.map((f) => `${f.op}:${f.to}`);

/** I called bob and he answered and the audio is up. */
async function inCallWithBob(me = "alice"): Promise<T> {
  const t = setup(me);
  await t.flow.start("bob");
  t.flow.onFrame(t.frame("answer", "bob", { data: "ANS" }));
  t.peers[0].ev.onConnected();
  t.sent.length = 0;
  return t;
}

describe("people in the call who are not my contact, brought in by somebody I am linked to", () => {
  it("an invite names them with the pass for us; after answering I tell them I am in, with the pass, and the smaller id offers", async () => {
    const t = setup("alice");
    t.flow.onFrame(t.frame("invite", "bob", { data: "THEIR-OFFER", with: ["zed"], who: [{ userId: "zed", handle: "zed", aliased: true, pass: "P1" }] }, "in1"));
    expect(t.last()?.seen).toEqual([{ userId: "zed", handle: "zed", aliased: true }]);
    expect(t.states()).toEqual({ bob: "ringing", zed: "ringing" });
    await t.flow.answer();
    expect(t.sent.filter((f) => f.op === "join")).toEqual([{ t: "call", id: "in1", to: "zed", op: "join", pass: ["P1"] }]);
    t.flow.onFrame(t.frame("join", "zed", {}, "in1"));
    await vi.advanceTimersByTimeAsync(0);
    expect(t.sent.some((f) => f.op === "offer" && f.to === "zed" && (f.pass as string[])[0] === "P1")).toBe(true); // alice < zed
  });

  it("a member joining is announced to the others, and the others to them", async () => {
    const t = await inCallWithBob();
    await t.flow.add("carol");
    t.flow.onFrame(t.frame("answer", "carol", { data: "ANS" }));
    expect(t.seen.map((f) => `${f.to}:${f.data}`).sort()).toEqual(["bob:+carol", "carol:+bob"]);
  });

  it("a person named by a member is taken in and told I am in; my own contacts are left to join me themselves", async () => {
    const t = await inCallWithBob();
    t.flow.onFrame(t.frame("join", "zed")); // arrives before I am told of them: remembered
    t.flow.onFrame(t.frame("seen", "bob", { data: "+zed", who: { userId: "zed", handle: "zed", pass: "P2" } }));
    t.flow.onFrame(t.frame("seen", "bob", { data: "+zed", who: { userId: "zed", handle: "zed", pass: "P2" } }));
    t.flow.onFrame(t.frame("seen", "bob", { data: "+carol", who: { userId: "carol", handle: "carol", pass: "P3" } }));
    expect(t.last()?.seen).toEqual([{ userId: "zed", handle: "zed" }]);
    expect(t.sent.filter((f) => f.op === "join")).toEqual([{ t: "call", id: "call1", to: "zed", op: "join", pass: ["P2"] }]);
    expect(t.states().zed).toBe("connecting"); // alice < zed: alice offers
  });
});

describe("what the server says about calls as a whole", () => {
  it("a page in a call reports it with its touch, and says when it has left", async () => {
    const touch = vi.fn();
    const t = setup("alice", { touch });
    await t.flow.start("bob");
    t.flow.onFrame(t.frame("answer", "bob", { data: "ANS" }));
    t.peers[0].ev.onConnected();
    expect(touch).toHaveBeenLastCalledWith({ id: "call1", with: ["bob"], relay: false });
    t.flow.hangUp();
    expect(touch).toHaveBeenLastCalledWith(null);
  });

  it("`halt` ends the call as a network problem, writes no record and tells nobody", async () => {
    const t = await inCallWithBob();
    t.flow.onFrame({ t: "call", op: "halt" });
    expect(t.last()).toMatchObject({ phase: "ended", reason: "network" });
    expect(t.sent).toEqual([]);
    expect(t.records).toEqual([]);
  });
});

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("adding a person to a call I am in", () => {
  it("rings them with the names of those already in it, no ringback, and a decline only ends their ring", async () => {
    const t = await inCallWithBob();
    const tones = t.backs.length;
    await t.flow.add("carol");
    expect(t.sent).toEqual([{ t: "call", id: "call1", to: "carol", op: "invite", data: "OFFER", with: ["bob"] }]); // the same call id: pairs are told apart by `from`
    expect(t.backs).toHaveLength(tones); // no tone for a person added during a call
    expect(t.states()).toEqual({ bob: "connected", carol: "ringing" });
    t.flow.onFrame(t.frame("decline", "carol"));
    expect(t.records).toEqual([["carol", "declined", 0]]);
    expect(t.states()).toEqual({ bob: "connected" });
    expect(t.last()).toMatchObject({ phase: "active" }); // the call with bob goes on
    expect(t.peers[1].closed).toBe(true);
  });

  it("rings out for each person on their own: no answer for carol, the call with bob goes on", async () => {
    const t = await inCallWithBob();
    await t.flow.add("carol");
    await vi.advanceTimersByTimeAsync(RING_MS + 1);
    expect(ops(t)).toEqual(["invite:carol", "end:carol", "summary:carol"]);
    expect(t.records).toEqual([["carol", "noanswer", 0]]);
    expect(t.last()).toMatchObject({ phase: "active" });
  });

  it("holds at four people, and only takes contacts and people not in it yet", async () => {
    const t = await inCallWithBob();
    await t.flow.add("bob"); // already in
    await t.flow.add("alice"); // me
    await t.flow.add("stranger");
    expect(t.sent).toEqual([]);
    await t.flow.add("carol");
    await t.flow.add("dave");
    t.sent.length = 0;
    await t.flow.add("erin"); // a fifth
    expect(t.sent).toEqual([]);
    expect(t.last()?.members).toHaveLength(3);
    expect(t.sent).toEqual([]);
  });

  it("is not possible before there is a call, or while I am still deciding", async () => {
    const t = setup();
    await t.flow.add("carol");
    t.flow.onFrame(t.frame("invite", "bob", { data: "O" }, "in1"));
    await t.flow.add("carol");
    expect(t.sent).toEqual([]);
  });

  it("when the server refuses the invite (no right to call) that person is dropped quietly and the call goes on", async () => {
    const t = await inCallWithBob();
    await t.flow.add("carol");
    t.flow.onFrame({ t: "call", id: "call1", op: "failed", reason: "not_allowed" });
    expect(t.states()).toEqual({ bob: "connected" });
    expect(t.records).toEqual([]); // it never rang
    expect(t.last()).toMatchObject({ phase: "active" });
  });

  it("hanging up tells everybody, and writes one record per person I rang: answered with its own length, cancelled for the one still ringing", async () => {
    const t = await inCallWithBob();
    await t.flow.add("carol");
    t.sent.length = 0;
    t.clock.now += 61_000;
    t.flow.hangUp();
    expect(ops(t).sort()).toEqual(["end:bob", "end:carol", "summary:bob", "summary:carol"]);
    expect(t.records).toEqual([
      ["bob", "answered", 61],
      ["carol", "cancelled", 0],
    ]);
    expect(t.last()).toBeNull();
  });
});

describe("a person who is in the call leaves", () => {
  it("the call goes on with the rest, and ends, as ended, when the last one leaves", async () => {
    const t = await inCallWithBob();
    await t.flow.add("carol");
    t.flow.onFrame(t.frame("answer", "carol", { data: "ANS" }));
    t.peers[1].ev.onConnected();
    t.clock.now += 10_000;
    t.flow.onFrame(t.frame("end", "bob"));
    expect(t.records).toEqual([["bob", "answered", 10]]);
    expect(t.states()).toEqual({ carol: "connected" });
    expect(t.last()).toMatchObject({ phase: "active" });
    t.flow.onFrame(t.frame("end", "carol"));
    expect(t.last()).toMatchObject({ phase: "ended", reason: "ended" });
    expect(t.records.map((r) => r[0])).toEqual(["bob", "carol"]);
    await vi.advanceTimersByTimeAsync(ENDED_MS + 1);
    expect(t.last()).toBeNull();
  });

  it("a path that is lost for good drops that person (and tells them), not the call", async () => {
    const t = await inCallWithBob();
    await t.flow.add("carol");
    t.flow.onFrame(t.frame("answer", "carol", { data: "ANS" }));
    t.sent.length = 0;
    t.peers[1].ev.onFailed();
    expect(ops(t)).toEqual(["end:carol", "summary:carol"]);
    expect(t.records).toEqual([["carol", "failed", 0]]);
    expect(t.last()).toMatchObject({ phase: "active" });
  });

  it("a pair that does not come up in time is shown as not connected; the call ends only when nobody is connected any more", async () => {
    const t = await inCallWithBob();
    await t.flow.add("carol");
    t.flow.onFrame(t.frame("answer", "carol", { data: "ANS" }));
    await vi.advanceTimersByTimeAsync(CONNECT_MS + 1);
    expect(t.states()).toEqual({ bob: "connected", carol: "failed" });
    expect(t.last()).toMatchObject({ phase: "active" });
    t.flow.onFrame(t.frame("end", "bob"));
    expect(t.last()).toMatchObject({ phase: "ended", reason: "failed" }); // carol was answered but never came up
  });
});

describe("being called into a call that has others in it", () => {
  const invite = (me: string) => {
    const t = setup(me);
    t.flow.onFrame(t.frame("invite", "bob", { data: "THEIR-OFFER", with: ["carol", "stranger", "bob"] }, "in1"));
    return t;
  };

  it("rings once, for the one who called; the others are only remembered (and not people who are not contacts)", () => {
    const t = invite("alice");
    expect(t.last()).toMatchObject({ phase: "ringing", dir: "in", userId: "bob", id: "in1" });
    expect(t.last()?.members.map((m) => m.userId)).toEqual(["bob", "carol"]);
    expect(t.sent).toEqual([]);
  });

  it("answering answers the caller and tells the others I am in; the smaller id then offers, no ring", async () => {
    const t = invite("alice");
    await t.flow.answer();
    expect(t.sent).toEqual([
      { t: "call", id: "in1", to: "bob", op: "answer", data: "ANSWER" },
      { t: "call", id: "in1", to: "carol", op: "join" },
    ]);
    expect(t.peers).toHaveLength(1); // carol has not said she is in: no connection yet
    t.sent.length = 0;
    t.flow.onFrame(t.frame("join", "carol", {}, "in1")); // she answered too: alice < carol, so alice offers
    expect(t.peers).toHaveLength(2);
    expect(t.peers[1].offerer).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(t.sent).toEqual([{ t: "call", id: "in1", to: "carol", op: "offer", data: "OFFER" }]); // told already: no second `join`
    t.flow.onFrame(t.frame("answer", "carol", { data: "ANS" }, "in1"));
    expect(t.peers[1].answerSet).toBe("ANS");
    expect(t.states()).toEqual({ bob: "connecting", carol: "connecting" });
    t.peers[1].ev.onConnected();
    expect(t.states().carol).toBe("connected");
    expect(t.last()).toMatchObject({ phase: "active" });
  });

  it("when she spoke up while I was still deciding, the offer goes out as soon as I am in", async () => {
    const t = invite("alice");
    t.flow.onFrame(t.frame("join", "carol", {}, "in1"));
    expect(t.sent).toEqual([]);
    await t.flow.answer();
    await vi.advanceTimersByTimeAsync(0);
    expect(ops(t)).toEqual(["answer:bob", "join:carol", "offer:carol"]);
  });

  it("the larger id waits for the offer and answers it (with its candidates, once the answer is out)", async () => {
    const t = invite("dave");
    await t.flow.answer();
    t.sent.length = 0;
    t.flow.onFrame(t.frame("join", "carol", {}, "in1"));
    expect(t.peers).toHaveLength(1); // dave > carol: carol offers
    expect(t.sent).toEqual([]);
    t.flow.onFrame(t.frame("ice", "carol", { data: "early" }, "in1"));
    t.flow.onFrame(t.frame("offer", "carol", { data: "HER-OFFER" }, "in1"));
    expect(t.peers[1].offerer).toBe(false);
    expect(t.peers[1].accepted).toBe("HER-OFFER");
    await vi.advanceTimersByTimeAsync(0);
    expect(t.sent).toEqual([{ t: "call", id: "in1", to: "carol", op: "answer", data: "ANSWER" }]);
    expect(t.peers[1].candidates).toEqual(["early"]);
    t.peers[1].ev.onCandidate("late");
    expect(ops(t)).toEqual(["answer:carol", "ice:carol"]);
  });

  it("an offer before I am in is not answered, and one from somebody I have no part with is ignored", async () => {
    const t = invite("dave");
    t.flow.onFrame(t.frame("offer", "carol", { data: "HER-OFFER" }, "in1"));
    expect(t.peers).toHaveLength(0);
    await t.flow.answer();
    t.flow.onFrame(t.frame("offer", "erin", { data: "X" }, "in1")); // not told of: not in this call
    expect(t.peers).toHaveLength(1);
  });

  it("a person who says `join` is taken in when she is a contact and there is room; a stranger or a fifth is not", async () => {
    const t = setup("alice");
    await t.flow.start("bob");
    t.flow.onFrame(t.frame("answer", "bob", { data: "A" }));
    t.flow.onFrame(t.frame("join", "stranger"));
    expect(t.last()?.members.map((m) => m.userId)).toEqual(["bob"]);
    t.flow.onFrame(t.frame("join", "carol"));
    t.flow.onFrame(t.frame("join", "dave"));
    t.flow.onFrame(t.frame("join", "erin")); // alice, bob, carol, dave are four
    expect(t.last()?.members.map((m) => m.userId)).toEqual(["bob", "carol", "dave"]);
  });

  it("a person who joins is told that I am in (once), and the pair is made by the smaller id", async () => {
    const t = await inCallWithBob("carol");
    t.flow.onFrame(t.frame("join", "dave"));
    t.flow.onFrame(t.frame("join", "dave"));
    expect(ops(t)).toEqual(["join:dave", "offer:dave"].slice(0, 1)); // dave answered somebody else's invite and heard from him first: the reply comes once
    await vi.advanceTimersByTimeAsync(0);
    expect(ops(t)).toEqual(["join:dave", "offer:dave"]); // carol < dave: carol offers
  });

  it("the caller's own end while I am deciding is a missed call even with others named", () => {
    const t = invite("alice");
    t.flow.onFrame(t.frame("end", "bob", {}, "in1"));
    expect(t.last()).toMatchObject({ phase: "ended", reason: "missed" });
  });
});

describe("a path that is restarted", () => {
  it("an offer from somebody I already have a connection with is a restart: answered on the same connection", async () => {
    const t = await inCallWithBob("alice");
    t.flow.onFrame(t.frame("offer", "bob", { data: "RESTART" }));
    await vi.advanceTimersByTimeAsync(0);
    expect(t.peers).toHaveLength(1);
    expect(t.peers[0].accepted).toBe("RESTART");
    expect(t.sent).toEqual([{ t: "call", id: "call1", to: "bob", op: "answer", data: "ANSWER" }]);
  });

  it("the side that restarts sends its new offer as an `offer`, and takes the answer like the first one", async () => {
    const t = await inCallWithBob("alice");
    t.peers[0].ev.onRenegotiate?.("NEW-OFFER");
    expect(t.sent).toEqual([{ t: "call", id: "call1", to: "bob", op: "offer", data: "NEW-OFFER" }]);
    t.flow.onFrame(t.frame("answer", "bob", { data: "NEW-ANS" }));
    expect(t.peers[0].answerSet).toBe("NEW-ANS");
    expect(t.last()).toMatchObject({ phase: "active" });
  });
});

describe("the host", () => {
  async function withBobAndCarol() {
    const t = await inCallWithBob();
    await t.flow.add("carol");
    t.flow.onFrame(t.frame("answer", "carol", { data: "ANS" }));
    t.peers[1].ev.onConnected();
    t.sent.length = 0;
    return t;
  }

  it("takes one person out and goes on with the others, taking nothing more from the one removed", async () => {
    const t = await withBobAndCarol();
    expect(t.last()?.host).toBe(true);
    t.flow.remove("carol");
    expect(ops(t)).toEqual(["remove:bob", "remove:carol", "end:carol", "summary:carol"]);
    expect(t.sent[0].data).toBe("carol");
    t.flow.onFrame(t.frame("join", "carol"));
    expect(Object.keys(t.states())).toEqual(["bob"]);
    t.sent.length = 0;
    await t.flow.add("carol");
    expect(ops(t)).toEqual(["remove:bob", "invite:carol"]);
    expect(t.sent[0].data).toBe("+carol");
  });

  it("ends the call for everybody", async () => {
    const t = await withBobAndCarol();
    t.flow.endForAll();
    expect(ops(t)).toEqual(["remove:bob", "remove:carol", "end:bob", "end:carol", "summary:bob", "summary:carol"]);
    expect(t.flow.busy()).toBe(false);
  });

  it("is the only one obeyed", async () => {
    const t = setup("bob");
    t.flow.onFrame(t.frame("invite", "alice", { data: JSON.stringify({ type: "offer", sdp: "x", host: "alice" }), with: ["carol"] }));
    await t.flow.answer();
    expect(t.last()?.host).toBeUndefined();
    t.flow.remove("carol");
    t.flow.onFrame(t.frame("remove", "carol", { data: "*" }));
    expect(t.flow.busy()).toBe(true);
    t.flow.onFrame(t.frame("remove", "alice", { data: "carol" }));
    expect(Object.keys(t.states())).toEqual(["alice"]);
    t.flow.onFrame(t.frame("remove", "alice", { data: "bob" }));
    expect(t.flow.busy()).toBe(false);
    expect(t.last()?.reason).toBe("removed");
  });
});
