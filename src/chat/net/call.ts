/**
 * One WebRTC peer connection of a voice call (protocol section 9b of the chat server). A call of up to four people is a mesh: every two people have
 * their own connection, so there is one of these per other person. The audio goes between the browsers (DTLS-SRTP, which the browser enforces),
 * through the TURN relay only when no direct path exists; nothing here touches the chat socket: the descriptions and candidates are handed out as
 * strings and the call flow sends them as `call` frames. It lives in net/ because it is a network connection.
 *
 * Three things keep it close to what a native call feels like:
 *  - the description is handed out with its candidates in it (the connection gathers them first, for at most GATHER_MS), so a pair needs two
 *    frames instead of dozens, which matters because the whole WebSocket API is throttled (`ws_rate`); candidates that come later go out in batches;
 *  - Opus is asked for what speech needs (mono, about 32 kbit/s, in-band FEC, DTX), which also bounds what the relay has to carry;
 *  - a lost path is restarted (ICE restart) by the side that made the first offer, so a phone that moves from Wi-Fi to mobile data keeps the call.
 */

export interface IceServer {
  urls: string | string[];
  username?: string;
  credential?: string;
}

/** What a call's owner wants to hear about. */
export interface PeerEvents {
  /** Local ICE candidates that came after the description was handed out: one candidate, or a JSON array of them, as a string to send as an `ice` frame. */
  onCandidate: (json: string) => void;
  /** The other person's audio. */
  onRemoteStream: (stream: MediaStream) => void;
  /** The media path is up (a direct one or through the relay). */
  onConnected: () => void;
  /** The media path failed or was lost for good. */
  onFailed: () => void;
  /** The path is not working at the moment (it may heal, restart or fail). */
  onLost?: () => void;
  /** The path was lost and this side restarted it: the new offer, to send as an `offer` frame (the other side answers with `answer`). */
  onRenegotiate?: (offer: string) => void;
}

/** What the call flow needs of a peer; `CallPeer` is the real one and tests use a fake. */
export interface Peer {
  /** The offer to send as the `invite` (or, between two people who are both in, as an `offer`). */
  offer(): Promise<string>;
  /** Takes an offer (the first one, or a restart) and returns the answer to send. */
  accept(offer: string): Promise<string>;
  setAnswer(answer: string): Promise<void>;
  /** One candidate (a JSON object) or a batch of them (a JSON array). */
  addCandidate(json: string): Promise<void>;
  setMuted(muted: boolean): void;
  close(): void;
  /** Where the media path stands (optional: a fake peer has none). */
  diagnose?(): Promise<PeerNet>;
}

/** The state of the media path: the browser's own states, whether it runs direct or through the relay, and the audio bytes received so far. */
export interface PeerNet {
  conn: string;
  ice: string;
  path: "direct" | "relay" | "none";
  bytesIn: number;
  /** How late the other voice is heard, roughly (ms): half the round trip plus what the receiving buffer holds. Absent until measured. */
  delayMs?: number;
}

export type PeerFactory = (config: RTCConfiguration) => RTCPeerConnection;

/** How long a lost path may stay lost before the call (or, in a group, this person) is given up. A short loss often heals by itself or by a restart. */
export const DISCONNECT_GRACE_MS = 15_000;
/** How long a path may be "disconnected" before the side that offered first restarts it ("failed" restarts at once). */
export const RESTART_DELAY_MS = 1500;
/** The most restarts one connection makes: each costs two frames. */
export const MAX_RESTARTS = 5;
/** The longest a description waits for its candidates (a STUN or TURN server that does not answer must not hold up the ring). */
export const GATHER_MS = 2000;
/** Candidates that come after the description go out together, at most this long after the first. */
export const BATCH_MS = 250;
/** What one person's voice may use at most (bit/s), asked of the encoder; the relay's own caps are set from it. */
export const VOICE_BPS = 32_000;

/** The most one description or candidate may be (the server refuses a frame's `data` above 12 KiB). */
export const SIGNAL_MAX = 12 * 1024;

const OPUS_PARAMS: Record<string, string> = {
  usedtx: "1", // silence costs next to nothing
  useinbandfec: "1", // a lost packet is partly rebuilt from the next one
  maxaveragebitrate: String(VOICE_BPS),
  stereo: "0",
  "sprop-stereo": "0",
};

/** The SDP with Opus asked for speech: mono, `VOICE_BPS`, DTX and in-band FEC. Anything it cannot find is left as it was. */
export function tuneOpus(sdp: string): string {
  const pt = /^a=rtpmap:(\d+) opus\/48000/im.exec(sdp)?.[1];
  if (!pt) return sdp;
  const merge = (existing: string): string => {
    const map = new Map<string, string>();
    for (const part of existing.split(";")) {
      const kv = part.trim();
      if (!kv) continue;
      const i = kv.indexOf("=");
      map.set(i < 0 ? kv : kv.slice(0, i), i < 0 ? "" : kv.slice(i + 1));
    }
    for (const [k, v] of Object.entries(OPUS_PARAMS)) map.set(k, v);
    return [...map].map(([k, v]) => (v === "" ? k : `${k}=${v}`)).join(";");
  };
  const fmtp = new RegExp(`^a=fmtp:${pt} ([^\\r\\n]*)`, "m");
  if (fmtp.test(sdp)) return sdp.replace(fmtp, (_all, p: string) => `a=fmtp:${pt} ${merge(p)}`);
  const eol = sdp.includes("\r\n") ? "\r\n" : "\n";
  return sdp.replace(new RegExp(`^(a=rtpmap:${pt} opus/48000[^\\r\\n]*)`, "im"), (line) => `${line}${eol}a=fmtp:${pt} ${merge("")}`);
}

export class CallPeer implements Peer {
  private readonly pc: RTCPeerConnection;
  private readonly pending: string[] = [];
  private haveRemote = false;
  private closed = false;
  /** False while the description is being made: candidates found then are inside it and are not sent on their own. */
  private sealed = false;
  private batch: string[] = [];
  private batchTimer: ReturnType<typeof setTimeout> | undefined;
  private restarts = 0;
  private restartTimer: ReturnType<typeof setTimeout> | undefined;
  private graceTimer: ReturnType<typeof setTimeout> | undefined;

  private readonly local: MediaStream;
  private readonly ev: PeerEvents;
  /** This side made the first offer: it is the one that restarts a lost path (two sides restarting at once would collide). */
  private readonly offerer: boolean;

  constructor(iceServers: IceServer[], local: MediaStream, ev: PeerEvents, offerer = true, make: PeerFactory = (config) => new RTCPeerConnection(config)) {
    this.local = local;
    this.ev = ev;
    this.offerer = offerer;
    this.pc = make({ iceServers });
    for (const track of local.getAudioTracks()) this.pc.addTrack(track, local);
    this.pc.onicecandidate = (e) => {
      if (this.closed) return;
      if (!e.candidate) return this.flush(); // the end of gathering
      if (!this.sealed) return;
      const json = JSON.stringify(e.candidate.toJSON());
      if (json.length > SIGNAL_MAX) return;
      this.batch.push(json);
      this.batchTimer ??= setTimeout(() => this.flush(), BATCH_MS);
    };
    this.pc.ontrack = (e) => {
      if (!this.closed) this.ev.onRemoteStream(e.streams[0] ?? new MediaStream([e.track]));
    };
    this.pc.onconnectionstatechange = () => {
      if (this.closed) return;
      const st = this.pc.connectionState;
      clearTimeout(this.graceTimer);
      clearTimeout(this.restartTimer);
      if (st === "connected") {
        this.ev.onConnected();
        void this.capBitrate();
      } else if (st === "failed" || st === "disconnected") {
        this.ev.onLost?.();
        if (this.offerer && this.restarts < MAX_RESTARTS) this.restartTimer = setTimeout(() => void this.restart(), st === "failed" ? 0 : RESTART_DELAY_MS);
        this.graceTimer = setTimeout(() => {
          if (!this.closed && this.pc.connectionState !== "connected") this.ev.onFailed();
        }, DISCONNECT_GRACE_MS);
      }
    };
  }

  /** The candidates that came after the description, sent as one frame's data. */
  private flush(): void {
    clearTimeout(this.batchTimer);
    this.batchTimer = undefined;
    const list = this.batch.splice(0);
    if (this.closed || list.length === 0) return;
    this.ev.onCandidate(list.length === 1 ? list[0] : `[${list.join(",")}]`);
  }

  /** Waits until the browser has gathered its candidates, for at most GATHER_MS. */
  private gathered(): Promise<void> {
    const pc = this.pc;
    if (pc.iceGatheringState === "complete") return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        pc.removeEventListener("icegatheringstatechange", check);
        resolve();
      };
      const check = () => pc.iceGatheringState === "complete" && done();
      const timer = setTimeout(done, GATHER_MS);
      pc.addEventListener("icegatheringstatechange", check);
    });
  }

  private async describe(kind: "offer" | "answer", restart = false): Promise<string> {
    const d = kind === "offer" ? await this.pc.createOffer(restart ? { iceRestart: true } : undefined) : await this.pc.createAnswer();
    this.sealed = false;
    await this.pc.setLocalDescription({ type: d.type, sdp: tuneOpus(d.sdp ?? "") });
    await this.gathered();
    this.sealed = true;
    const local = this.pc.localDescription;
    const text = JSON.stringify({ type: local?.type ?? d.type, sdp: local?.sdp ?? d.sdp });
    if (text.length > SIGNAL_MAX) throw new Error("description too large");
    return text;
  }

  private async setRemote(text: string, type: "offer" | "answer"): Promise<void> {
    const d = JSON.parse(text) as RTCSessionDescriptionInit;
    if (d?.type !== type || typeof d.sdp !== "string") throw new Error("bad description");
    await this.pc.setRemoteDescription({ type, sdp: d.sdp });
    this.haveRemote = true;
    // Candidates that came before the description are added now.
    for (const c of this.pending.splice(0)) await this.addCandidate(c);
  }

  /** Asks the encoder for no more than VOICE_BPS (the relay's caps are set from it). Not every browser lets this be changed: then the SDP's hint stands. */
  private async capBitrate(): Promise<void> {
    try {
      for (const sender of this.pc.getSenders()) {
        const p = sender.getParameters();
        if (!p.encodings?.length) p.encodings = [{}];
        if (p.encodings[0].maxBitrate === VOICE_BPS) continue;
        p.encodings[0].maxBitrate = VOICE_BPS;
        await sender.setParameters(p);
      }
    } catch {
      /* the hint in the description stands */
    }
  }

  /** The path was lost and this side offered first: new candidates, a new offer. The other side answers it like any offer. */
  private async restart(): Promise<void> {
    if (this.closed || this.pc.connectionState === "connected" || !this.haveRemote) return;
    this.restarts++;
    try {
      this.pc.restartIce?.();
      this.ev.onRenegotiate?.(await this.describe("offer", true));
    } catch {
      /* the grace period decides */
    }
  }

  offer(): Promise<string> {
    return this.describe("offer");
  }

  async accept(offer: string): Promise<string> {
    await this.setRemote(offer, "offer");
    return this.describe("answer");
  }

  async setAnswer(answer: string): Promise<void> {
    await this.setRemote(answer, "answer");
    void this.capBitrate();
  }

  async addCandidate(json: string): Promise<void> {
    if (this.closed) return;
    if (!this.haveRemote) {
      this.pending.push(json);
      return;
    }
    let list: RTCIceCandidateInit[];
    try {
      const v = JSON.parse(json) as RTCIceCandidateInit | RTCIceCandidateInit[];
      list = Array.isArray(v) ? v : [v];
    } catch {
      return; // one bad candidate does not end a call
    }
    for (const c of list) {
      try {
        await this.pc.addIceCandidate(c);
      } catch {
        /* one bad candidate does not end a call */
      }
    }
  }

  setMuted(muted: boolean): void {
    for (const t of this.local.getAudioTracks()) t.enabled = !muted;
  }

  async diagnose(): Promise<PeerNet> {
    const byId = new Map<string, Record<string, unknown>>();
    let pairId = "";
    let bytesIn = 0;
    let buffered = 0;
    (await this.pc.getStats()).forEach((r: Record<string, unknown>) => {
      byId.set(String(r.id), r);
      if (r.type === "transport" && typeof r.selectedCandidatePairId === "string") pairId = r.selectedCandidatePairId;
      if (r.type === "inbound-rtp" && r.kind === "audio") {
        bytesIn += Number(r.bytesReceived ?? 0);
        if (Number(r.jitterBufferEmittedCount) > 0) buffered = (Number(r.jitterBufferDelay) / Number(r.jitterBufferEmittedCount)) * 1000;
      }
    });
    const pair = byId.get(pairId) ?? [...byId.values()].find((r) => r.type === "candidate-pair" && r.nominated === true && r.state === "succeeded");
    let path: PeerNet["path"] = "none";
    if (pair) {
      const kinds = [byId.get(String(pair.localCandidateId)), byId.get(String(pair.remoteCandidateId))].map((c) => c?.candidateType);
      path = kinds.includes("relay") ? "relay" : "direct";
    }
    const rtt = Number(pair?.currentRoundTripTime);
    return { conn: this.pc.connectionState, ice: this.pc.iceConnectionState, path, bytesIn, ...(Number.isFinite(rtt) ? { delayMs: Math.round((rtt * 1000) / 2 + buffered) } : {}) };
  }

  /** Closes this connection only: the microphone is shared by all the connections of a call and is released by the call flow. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.graceTimer);
    clearTimeout(this.restartTimer);
    clearTimeout(this.batchTimer);
    this.pc.onicecandidate = this.pc.ontrack = this.pc.onconnectionstatechange = null;
    try {
      this.pc.close();
    } catch {
      /* already closed */
    }
  }
}

/** Why the microphone could not be used, in the words of the call screen. */
export type MicFailure = "mic_denied" | "mic_missing" | "mic_failed" | "unsupported";

export class MicError extends Error {
  readonly reason: MicFailure;
  constructor(reason: MicFailure) {
    super(reason);
    this.reason = reason;
  }
}

/** Is a call possible in this browser at all? (A secure page and the media and peer APIs.) */
export function callsSupported(): boolean {
  return (
    typeof RTCPeerConnection !== "undefined" &&
    typeof navigator !== "undefined" &&
    !!navigator.mediaDevices?.getUserMedia &&
    (typeof isSecureContext === "undefined" || isSecureContext)
  );
}

/** Asks for the microphone, only now. Throws MicError. */
export async function openMicrophone(): Promise<MediaStream> {
  if (!callsSupported()) throw new MicError("unsupported");
  try {
    return await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true }, video: false });
  } catch (e) {
    const name = (e as { name?: string })?.name;
    if (name === "NotAllowedError" || name === "SecurityError") throw new MicError("mic_denied");
    if (name === "NotFoundError" || name === "OverconstrainedError") throw new MicError("mic_missing");
    throw new MicError("mic_failed");
  }
}
