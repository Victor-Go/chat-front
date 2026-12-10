import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BATCH_MS, CallPeer, DISCONNECT_GRACE_MS, GATHER_MS, MAX_RESTARTS, RESTART_DELAY_MS, tuneOpus, VOICE_BPS, type PeerEvents } from "../net/call";

const SDP = ["v=0", "m=audio 9 UDP/TLS/RTP/SAVPF 111 63", "a=rtpmap:111 opus/48000/2", "a=fmtp:111 minptime=10;useinbandfec=0", "a=rtpmap:63 red/48000/2", ""].join("\r\n");

class FakePc extends EventTarget {
  iceGatheringState = "new";
  connectionState = "new";
  iceConnectionState = "new";
  localDescription: { type: string; sdp: string } | null = null;
  onicecandidate: ((e: { candidate: { toJSON: () => unknown } | null }) => void) | null = null;
  ontrack: unknown = null;
  onconnectionstatechange: (() => void) | null = null;
  offers: unknown[] = [];
  added: unknown[] = [];
  restarted = 0;
  closed = false;
  sdp = SDP;
  addTrack() {}
  getSenders() {
    return [];
  }
  async createOffer(o?: unknown) {
    this.offers.push(o);
    return { type: "offer", sdp: this.sdp };
  }
  async createAnswer() {
    return { type: "answer", sdp: this.sdp };
  }
  async setLocalDescription(d: { type: string; sdp: string }) {
    this.localDescription = d;
  }
  async setRemoteDescription() {}
  async addIceCandidate(c: unknown) {
    this.added.push(c);
  }
  restartIce() {
    this.restarted++;
  }
  close() {
    this.closed = true;
  }
  gathered() {
    this.iceGatheringState = "complete";
    this.dispatchEvent(new Event("icegatheringstatechange"));
  }
  state(s: string) {
    this.connectionState = s;
    this.onconnectionstatechange?.();
  }
  found(candidate: string) {
    this.onicecandidate?.({ candidate: { toJSON: () => ({ candidate }) } });
  }
}

function make(offerer: boolean) {
  const pc = new FakePc();
  const stopped: boolean[] = [];
  const track = { enabled: true, stop: () => stopped.push(true) };
  const local = { getAudioTracks: () => [track], getTracks: () => [track] } as unknown as MediaStream;
  const ev = { onCandidate: vi.fn(), onRemoteStream: vi.fn(), onConnected: vi.fn(), onFailed: vi.fn(), onRenegotiate: vi.fn() } satisfies PeerEvents;
  const peer = new CallPeer([], local, ev, offerer, () => pc as unknown as RTCPeerConnection);
  return { pc, peer, ev, stopped };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("tuneOpus", () => {
  it("asks for speech: mono, the voice bit rate, DTX and in-band FEC, keeping what the browser already said", () => {
    const out = tuneOpus(SDP);
    const line = out.split("\r\n").find((l) => l.startsWith("a=fmtp:111"))!;
    const params = new Map(line.slice("a=fmtp:111 ".length).split(";").map((kv) => kv.split("=") as [string, string]));
    expect(params.get("minptime")).toBe("10");
    expect(params.get("useinbandfec")).toBe("1"); // replaced, not repeated
    expect(params.get("usedtx")).toBe("1");
    expect(params.get("stereo")).toBe("0");
    expect(params.get("maxaveragebitrate")).toBe(String(VOICE_BPS));
    expect(out.match(/a=fmtp:111/g)).toHaveLength(1);
    expect(out).toContain("a=rtpmap:63 red/48000/2"); // the rest is left alone
  });

  it("adds the line when the description has none, with the line ending it uses, and leaves a description without Opus as it was", () => {
    const bare = ["m=audio 9 UDP/TLS/RTP/SAVPF 111", "a=rtpmap:111 opus/48000/2", "a=sendrecv", ""].join("\r\n");
    const out = tuneOpus(bare);
    expect(out.split("\r\n")).toContain("a=fmtp:111 usedtx=1;useinbandfec=1;maxaveragebitrate=32000;stereo=0;sprop-stereo=0");
    expect(out.indexOf("a=rtpmap:111")).toBeLessThan(out.indexOf("a=fmtp:111"));
    expect(out.indexOf("a=fmtp:111")).toBeLessThan(out.indexOf("a=sendrecv"));
    expect(tuneOpus("a=rtpmap:0 PCMU/8000\n")).toBe("a=rtpmap:0 PCMU/8000\n");
  });
});

describe("the description carries its candidates", () => {
  it("waits for the gathering to finish, sends nothing on its own meanwhile, and sends the ones that come later in one batch", async () => {
    const { pc, peer, ev } = make(true);
    const offer = peer.offer();
    await vi.advanceTimersByTimeAsync(0);
    pc.found("early"); // inside the description, not a frame of its own
    pc.gathered();
    const text = JSON.parse(await offer) as { type: string; sdp: string };
    expect(text.type).toBe("offer");
    expect(text.sdp).toContain("usedtx=1"); // what was set locally is what goes out
    expect(ev.onCandidate).not.toHaveBeenCalled();
    pc.found("late-1");
    pc.found("late-2");
    expect(ev.onCandidate).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(BATCH_MS);
    expect(ev.onCandidate).toHaveBeenCalledTimes(1);
    expect(JSON.parse(ev.onCandidate.mock.calls[0][0] as string)).toEqual([{ candidate: "late-1" }, { candidate: "late-2" }]);
    pc.found("late-3");
    await vi.advanceTimersByTimeAsync(BATCH_MS);
    expect(ev.onCandidate.mock.calls[1][0]).toBe(JSON.stringify({ candidate: "late-3" })); // a single one stays a single object
  });

  it("does not wait longer than GATHER_MS for a STUN or TURN server that does not answer", async () => {
    const { peer } = make(true);
    const offer = peer.offer();
    let done = false;
    void offer.then(() => (done = true));
    await vi.advanceTimersByTimeAsync(GATHER_MS - 1);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(2);
    expect(done).toBe(true);
  });

  it("takes one candidate or a batch of them", async () => {
    const { pc, peer } = make(false);
    const answer = peer.accept(JSON.stringify({ type: "offer", sdp: SDP }));
    await vi.advanceTimersByTimeAsync(GATHER_MS + 1);
    expect(JSON.parse(await answer).type).toBe("answer");
    await peer.addCandidate(JSON.stringify({ candidate: "one" }));
    await peer.addCandidate(JSON.stringify([{ candidate: "a" }, { candidate: "b" }]));
    await peer.addCandidate("not json");
    expect(pc.added).toEqual([{ candidate: "one" }, { candidate: "a" }, { candidate: "b" }]);
  });
});

describe("a lost path", () => {
  async function connected(offerer: boolean) {
    const t = make(offerer);
    const o = offerer ? t.peer.offer() : t.peer.accept(JSON.stringify({ type: "offer", sdp: SDP }));
    await vi.advanceTimersByTimeAsync(GATHER_MS + 1);
    await o;
    if (offerer) await t.peer.setAnswer(JSON.stringify({ type: "answer", sdp: SDP }));
    t.pc.state("connected");
    return t;
  }

  it("is restarted by the side that offered first: new candidates, a new offer for the other side to answer", async () => {
    const { pc, peer, ev } = await connected(true);
    pc.state("disconnected");
    await vi.advanceTimersByTimeAsync(RESTART_DELAY_MS + 1);
    expect(pc.restarted).toBe(1);
    expect(pc.offers.at(-1)).toEqual({ iceRestart: true });
    await vi.advanceTimersByTimeAsync(GATHER_MS + 1);
    expect(ev.onRenegotiate).toHaveBeenCalledTimes(1);
    expect(JSON.parse(ev.onRenegotiate.mock.calls[0][0] as string).type).toBe("offer");
    expect(ev.onFailed).not.toHaveBeenCalled();
    pc.state("connected"); // it healed: nothing is given up
    await vi.advanceTimersByTimeAsync(DISCONNECT_GRACE_MS + 1);
    expect(ev.onFailed).not.toHaveBeenCalled();
    peer.close();
  });

  it("is only waited for by the side that answered: it does not offer, and gives up when nothing comes", async () => {
    const { pc, ev } = await connected(false);
    pc.state("failed");
    await vi.advanceTimersByTimeAsync(DISCONNECT_GRACE_MS - 1);
    expect(pc.restarted).toBe(0);
    expect(ev.onRenegotiate).not.toHaveBeenCalled();
    expect(ev.onFailed).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2);
    expect(ev.onFailed).toHaveBeenCalledTimes(1);
  });

  it("is given up after the grace period when the restart does not help, and restarts only a few times", async () => {
    const { pc, ev } = await connected(true);
    for (let i = 0; i < MAX_RESTARTS + 2; i++) {
      pc.state("failed");
      await vi.advanceTimersByTimeAsync(1);
      pc.state("connected");
    }
    expect(pc.restarted).toBe(MAX_RESTARTS);
    pc.state("failed");
    await vi.advanceTimersByTimeAsync(DISCONNECT_GRACE_MS + 1);
    expect(ev.onFailed).toHaveBeenCalledTimes(1);
  });
});

describe("closing", () => {
  it("closes this connection and leaves the microphone alone (the other connections of the call share it)", () => {
    const { pc, peer, stopped } = make(true);
    peer.close();
    expect(pc.closed).toBe(true);
    expect(stopped).toEqual([]);
  });
});
