import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CAPTURE_STALE_MS, RELAY_AFTER_MS, NETWORK_LOST_MS, RELAY_RETRY_MS, RELAY_STALE_MS, createCallFlow, type CallDeps } from "../callFlow";
import type { IceServer, Peer, PeerEvents } from "../net/call";
import { CAPTURE_DELAY_MS, CHUNK_SAMPLES, HANGOVER_CHUNKS, HARD_BACKLOG, MAX_BACKLOG, relayAudio, toBase64, HEARTBEAT_CHUNKS, createChunker, decodeAdpcm, encodeAdpcm, fromBase64 } from "../net/relayAudio";
import type { Frame } from "../net/socket";
import type { CallView } from "../store";

/** The audio over the server for a pair with no direct path (protocol section 9b). */
class FakePeer implements Peer {
  closed = false;
  ev!: PeerEvents;
  async offer() {
    return "OFFER";
  }
  async accept() {
    return "ANSWER";
  }
  async setAnswer() {}
  async addCandidate() {}
  setMuted() {}
  close() {
    this.closed = true;
  }
}

function setup(offered = true) {
  const sent: Frame[] = [];
  const views: (CallView | null)[] = [];
  const peers: FakePeer[] = [];
  const played: string[] = [];
  const mic = { captures: 0, stopped: false, chunk: (_: string) => {}, playerClosed: false };
  const clock = { now: 1000 };
  let losses = 0;
  const deps: CallDeps = {
    pathLost: () => losses++,
    send: (f) => (sent.push(f), true),
    iceServers: async (): Promise<IceServer[]> => [],
    microphone: async () => ({ getTracks: () => [], getAudioTracks: () => [] }) as unknown as MediaStream,
    makePeer: (_i, _m, ev) => {
      const p = new FakePeer();
      p.ev = ev;
      peers.push(p);
      return p;
    },
    show: (v) => views.push(v),
    touch: () => {},
    ring: () => {},
    ringback: () => {},
    record: () => {},
    notify: () => {},
    isContact: () => true,
    myId: () => "alice",
    supported: () => true,
    newId: () => "call1",
    now: () => clock.now,
    relay: {
      offered: () => offered,
      supported: () => true,
      prime: () => {},
      capture: (_m, onChunk) => {
        mic.chunk = onChunk;
        mic.captures++;
        return { force: () => {}, stop: () => (mic.stopped = true) };
      },
      player: () => ({ stream: null, push: (d) => played.push(d), close: () => (mic.playerClosed = true) }),
    },
  };
  const flow = createCallFlow(deps);
  const state = () => views[views.length - 1]?.members[0]?.state;
  const wait = async (ms: number) => {
    clock.now += ms;
    await vi.advanceTimersByTimeAsync(ms);
  };
  const frame = (op: string, extra: Record<string, unknown> = {}): Frame => ({ t: "call", id: "call1", from: "bob", op, ...extra });
  const relays = () => sent.filter((f) => f.op === "relay").length;
  return { flow, lost: () => losses, sent, views, peers, played, mic, state, wait, frame, relays };
}

async function answered(offered = true) {
  const t = setup(offered);
  await t.flow.start("bob");
  t.flow.onFrame(t.frame("answer", { data: "ANS" }));
  return t;
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("falling back to the server", () => {
  it("asks for it when the direct path does not come up in time, and is connected by the first piece of the other voice", async () => {
    const t = await answered();
    await t.wait(RELAY_AFTER_MS - 1);
    expect(t.relays()).toBe(0);
    await t.wait(1);
    expect(t.relays()).toBe(1);
    expect(t.peers[0].closed).toBe(true);

    t.flow.onFrame(t.frame("relay", { k: "TICKET" }));
    t.mic.chunk("MINE");
    expect(t.sent.at(-1)).toEqual({ t: "a", k: ["TICKET"], c: "call1", s: 1, d: "MINE" });
    expect(Object.keys(t.sent.at(-1)!)[0]).toBe("t"); // the server tells audio by its first bytes

    t.flow.onAudio({ t: "a", from: "bob", c: "call1", s: 5, d: "THEIRS" });
    expect(t.state()).toBe("connected");
    t.flow.onAudio({ t: "a", from: "bob", c: "call1", s: 4, d: "LATE" });
    t.flow.onAudio({ t: "a", from: "mallory", c: "call1", s: 9, d: "NOT IN THE CALL" });
    t.flow.onAudio({ t: "a", from: "bob", c: "other", s: 9, d: "ANOTHER CALL" });
    expect(t.played).toEqual(["THEIRS"]);

    t.flow.hangUp();
    expect(t.mic.stopped && t.mic.playerClosed).toBe(true);
  });

  it("follows the other side at once, and gives a new ticket when its socket is new", async () => {
    const t = await answered();
    t.flow.onFrame(t.frame("relay", { k: "TICKET" }));
    expect(t.relays()).toBe(1);
    expect(t.peers[0].closed).toBe(true);
    t.flow.socketOpened();
    expect(t.relays()).toBe(2);
  });

  it("asks again while nothing has been heard", async () => {
    const t = await answered();
    await t.wait(RELAY_AFTER_MS);
    await t.wait(RELAY_RETRY_MS);
    expect(t.relays()).toBe(2);
  });

  it("asks again, and looks at its socket, when the voice stops arriving in the middle of a call", async () => {
    const t = await answered();
    t.flow.onFrame(t.frame("relay", { k: "TICKET" }));
    t.flow.onAudio({ t: "a", from: "bob", c: "call1", s: 1, d: "ONE" });
    const before = t.relays();
    await t.wait(RELAY_STALE_MS - 1000);
    expect(t.relays()).toBe(before);
    await t.wait(2000);
    expect(t.relays()).toBe(before + 1);
    expect(t.lost()).toBeGreaterThan(0);
    await t.wait(4000); // still inside the 15 s the network is given
    t.flow.onFrame(t.frame("relay", { k: "NEW" }));
    t.flow.onAudio({ t: "a", from: "bob", c: "call1", s: 2, d: "TWO" });
    t.mic.chunk("MINE");
    expect(t.sent.at(-1)?.k).toEqual(["NEW"]);
    expect(t.played).toEqual(["ONE", "TWO"]);
  });

  it("starts its own capture again when it gives nothing, and asks the other side to when nothing arrives", async () => {
    const t = await answered();
    t.flow.onFrame(t.frame("relay", { k: "TICKET" }));
    expect(t.mic.captures).toBe(1);
    t.mic.chunk("ONE");
    t.flow.onAudio({ t: "a", from: "bob", c: "call1", s: 1, d: "THEIRS" });
    await t.wait(CAPTURE_STALE_MS + 1000);
    expect(t.mic.captures).toBe(2);
    expect(t.sent.filter((f) => f.op === "relay").at(-1)?.data).toBe("again");
  });

  it("does the same when the other side says it hears nothing", async () => {
    const t = await answered();
    t.flow.onFrame(t.frame("relay", { k: "TICKET" }));
    await t.wait(5000);
    t.flow.onFrame(t.frame("relay", { k: "TICKET", data: "again" }));
    expect(t.mic.captures).toBe(2);
    expect(t.lost()).toBeGreaterThan(0);
  });

  it("takes over a path that is lost in the middle of a call", async () => {
    const t = await answered();
    t.peers[0].ev.onConnected();
    t.peers[0].ev.onFailed();
    expect(t.relays()).toBe(1);
    expect(t.sent.some((f) => f.op === "end")).toBe(false);
  });

  it("leaves a short loss to the direct path", async () => {
    const t = await answered();
    t.peers[0].ev.onConnected();
    t.peers[0].ev.onLost?.();
    await t.wait(RELAY_AFTER_MS - 1);
    t.peers[0].ev.onConnected();
    await t.wait(RELAY_AFTER_MS);
    expect(t.relays()).toBe(0);
    t.peers[0].ev.onLost?.();
    await t.wait(RELAY_AFTER_MS);
    expect(t.relays()).toBe(1);
  });

  it("measures the delay with a probe the other side sends back", async () => {
    const t = await answered();
    t.flow.onFrame(t.frame("relay", { k: "TICKET" }));
    await t.wait(1000);
    const probe = t.sent.find((f) => f.t === "a" && String(f.d).startsWith("?"))!;
    expect(probe.k).toEqual(["TICKET"]);
    await t.wait(200);
    t.flow.onAudio({ t: "a", from: "bob", c: "call1", s: 0, d: `!${String(probe.d).slice(1)}` });
    await t.wait(2000);
    expect(t.views.at(-1)?.members[0].net?.delayMs).toBe(Math.round(100 + CAPTURE_DELAY_MS));
    t.flow.onAudio({ t: "a", from: "bob", c: "call1", s: 0, d: "?77" });
    expect(t.sent.at(-1)).toMatchObject({ t: "a", d: "!77" });
    expect(t.played).toEqual([]);
  });

  it("changes nothing when the server has no relay", async () => {
    const t = await answered(false);
    await t.wait(RELAY_AFTER_MS);
    expect(t.relays()).toBe(0);
    expect(t.peers[0].closed).toBe(false);
  });
});

describe("the codec", () => {
  const tone = (n: number, amplitude: number) => Float32Array.from({ length: n }, (_, i) => amplitude * Math.sin((i * 2 * Math.PI * 440) / 16000));

  it("gives back the voice closely, and half a byte a sample", () => {
    const pcm = Int16Array.from(tone(CHUNK_SAMPLES, 0.5), (v) => Math.round(v * 32767));
    const bytes = encodeAdpcm(pcm, { pred: 0, index: 0 });
    expect(bytes.length).toBe(3 + CHUNK_SAMPLES / 2);
    const out = decodeAdpcm(bytes);
    let error = 0;
    let signal = 0;
    for (let i = 200; i < pcm.length; i++) {
      error += (pcm[i] - out[i]) ** 2;
      signal += pcm[i] ** 2;
    }
    expect(10 * Math.log10(signal / error)).toBeGreaterThan(25); // dB
  });

  it("cuts 48 kHz into 200 ms pieces and leaves silences out but for a heartbeat", () => {
    const sent: string[] = [];
    const chunker = createChunker(48000, (d) => sent.push(d));
    const quiet = new Float32Array(9600);
    chunker.push(Float32Array.from({ length: 9600 }, (_, i) => 0.3 * Math.sin(i / 20)));
    expect(sent.length).toBe(1);
    expect(decodeAdpcm(fromBase64(sent[0])).length).toBe(CHUNK_SAMPLES);
    for (let i = 0; i < HEARTBEAT_CHUNKS * 2; i++) chunker.push(quiet);
    expect(sent.length).toBe(1 + HANGOVER_CHUNKS + 2); // the hangover, then one every heartbeat
  });
});

describe("playback", () => {
  it("never lays one piece over another, and drops what a burst brings in beyond the backlog", () => {
    const starts: number[] = [];
    class Ctx {
      state = "running";
      currentTime = 10;
      createMediaStreamDestination = () => ({ stream: { getTracks: () => [] } });
      createBuffer = (_c: number, length: number, rate: number) => ({ duration: length / rate, getChannelData: () => new Float32Array(length) });
      createBufferSource = () => ({ buffer: null, connect() {}, start: (at: number) => starts.push(at) });
    }
    vi.stubGlobal("AudioContext", Ctx);
    const player = relayAudio.player();
    const piece = toBase64(encodeAdpcm(new Int16Array(CHUNK_SAMPLES), { pred: 0, index: 0 }));
    for (let i = 0; i < 20; i++) player.push(piece);
    const length = CHUNK_SAMPLES / 16000;
    for (let i = 1; i < starts.length; i++) expect(starts[i]).toBeCloseTo(starts[i - 1] + length);
    expect(starts.at(-1)! - 10).toBeLessThanOrEqual(MAX_BACKLOG);
    expect(starts.length).toBeLessThan(20);
    // speech is not thrown away for a short pile-up: it waits its turn, up to the hard limit
    const kept = starts.length;
    const loud = toBase64(encodeAdpcm(Int16Array.from({ length: CHUNK_SAMPLES }, (_, i) => 8000 * Math.sin(i / 5)), { pred: 0, index: 0 }));
    for (let i = 0; i < 20; i++) player.push(loud);
    expect(starts.length).toBeGreaterThan(kept);
    expect(starts.at(-1)! - 10).toBeLessThanOrEqual(HARD_BACKLOG + 0.001);
    vi.unstubAllGlobals();
  });
});

describe("relaying in a group", () => {
  const from = (who: string, op: string, extra: Record<string, unknown> = {}): Frame => ({ t: "call", id: "call1", from: who, op, ...extra });

  async function twoRelayed() {
    const t = await answered();
    t.flow.onFrame(t.frame("relay", { k: "TO-BOB" }));
    await t.flow.add("carol");
    t.flow.onFrame(from("carol", "answer", { data: "ANS" }));
    t.flow.onFrame(from("carol", "relay", { k: "TO-CAROL" }));
    return t;
  }

  it("sends one frame with a ticket for each person, and hears each separately", async () => {
    const t = await twoRelayed();
    t.mic.chunk("MINE");
    expect(t.sent.at(-1)).toMatchObject({ t: "a", k: ["TO-BOB", "TO-CAROL"], d: "MINE" });
    t.flow.onAudio({ t: "a", from: "carol", c: "call1", s: 1, d: "CAROL" });
    t.flow.onAudio({ t: "a", from: "bob", c: "call1", s: 1, d: "BOB" });
    expect(t.played).toEqual(["CAROL", "BOB"]);
    expect(t.views.at(-1)?.members.map((m) => m.state)).toEqual(["connected", "connected"]);
  });

  it("stops sending to, and hearing, a person the host removed", async () => {
    const t = await twoRelayed();
    t.flow.remove("bob");
    t.mic.chunk("MINE");
    expect(t.sent.at(-1)?.k).toEqual(["TO-CAROL"]);
    t.flow.onAudio({ t: "a", from: "bob", c: "call1", s: 9, d: "GONE" });
    t.flow.onFrame(t.frame("relay", { k: "AGAIN" }));
    expect(t.played).toEqual([]);
    t.mic.chunk("MINE");
    expect(t.sent.at(-1)?.k).toEqual(["TO-CAROL"]);
  });
});

describe("a broken relay on screen", () => {
  it("does not go on showing the delay it measured before", async () => {
    const t = await answered();
    t.flow.onFrame(t.frame("relay", { k: "TICKET" }));
    await t.wait(1000);
    const probe = t.sent.find((f) => f.t === "a" && String(f.d).startsWith("?"))!;
    t.flow.onAudio({ t: "a", from: "bob", c: "call1", s: 1, d: "SOUND" });
    t.flow.onAudio({ t: "a", from: "bob", c: "call1", s: 0, d: `!${String(probe.d).slice(1)}` });
    await t.wait(2000);
    expect(t.views.at(-1)?.members[0].net?.delayMs).toBeDefined();
    await t.wait(RELAY_STALE_MS + 2000);
    expect(t.views.at(-1)?.members[0].net).toMatchObject({ flowing: false });
    expect(t.views.at(-1)?.members[0].net?.delayMs).toBeUndefined();
  });
});

describe("sound that the phone stopped", () => {
  it("is asked for again", async () => {
    const resumed = vi.fn(async () => {});
    let ctx: { state: string } | undefined;
    class Ctx {
      state = "running";
      resume = resumed;
      createScriptProcessor() {}
      createMediaStreamDestination() {
        return { stream: { getTracks: () => [] } };
      }
      constructor() {
        ctx = this;
      }
    }
    vi.stubGlobal("AudioContext", Ctx);
    vi.resetModules();
    const { relayAudio: fresh } = await import("../net/relayAudio");
    fresh.player();
    fresh.resume!();
    expect(resumed).not.toHaveBeenCalled();
    ctx!.state = "interrupted";
    fresh.resume!();
    expect(resumed).toHaveBeenCalledOnce();
    vi.unstubAllGlobals();
  });
});

describe("a network that stays away", () => {
  it("ends the call after 15 s without the other voice, and says it was the network", async () => {
    const t = await answered();
    t.peers[0].ev.onConnected();
    t.peers[0].ev.onFailed();
    t.flow.onAudio({ t: "a", from: "bob", c: "call1", s: 1, d: "SOUND" });
    await t.wait(NETWORK_LOST_MS - 1000);
    expect(t.flow.busy()).toBe(true);
    await t.wait(2000);
    expect(t.flow.busy()).toBe(false);
    expect(t.sent.filter((f) => f.op === "end").at(-1)).toMatchObject({ op: "end", to: "bob" });
    expect(t.views.at(-1)?.reason).toBe("network");
  });

  it("answers a relay for a call I am no longer in with its end", () => {
    const t = setup();
    t.flow.onFrame(t.frame("relay", { k: "TICKET" }));
    expect(t.sent).toEqual([{ t: "call", id: "call1", to: "bob", op: "end" }]);
  });
});

describe("down to 16 kHz", () => {
  it("keeps the voice and takes out what would fold back as a wrong tone", () => {
    for (const rate of [48000, 44100]) {
      const level = (f: number) => {
        const out: number[] = [];
        const chunker = createChunker(rate, (data) => out.push(...decodeAdpcm(fromBase64(data))));
        chunker.push(Float32Array.from({ length: rate }, (_, i) => 0.3 * Math.sin((2 * Math.PI * f * i) / rate)));
        const part = out.slice(3200, 9600);
        return Math.sqrt(part.reduce((sum, v) => sum + (v / 32768) ** 2, 0) / part.length) / (0.3 / Math.SQRT2);
      };
      expect(level(1000)).toBeGreaterThan(0.9);
      expect(level(10_000)).toBeLessThan(0.05);
      expect(level(12_000)).toBeLessThan(0.05);
    }
  });
});
