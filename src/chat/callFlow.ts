import type { Frame } from "./net/socket";
import { MicError, type IceServer, type Peer, type PeerEvents } from "./net/call";
import { CAPTURE_DELAY_MS, type RelayAudio, type RelayPlayer } from "./net/relayAudio";
import { CALL_MAX_PEOPLE, type CallMember, type CallOutcome, type CallReason, type CallView } from "./store";

/**
 * The life of one voice call (docs/protocol.md section 9b of the chat server). The audio is WebRTC between the browsers; this decides what to send
 * and what a frame means. Everything it touches is handed in, so a test can drive it with a fake peer and no network.
 *
 * A call has up to four people and is a mesh: every two people have their own peer connection, and the server only ever relays a frame from one person
 * to one other (the pair must be contacts). It keeps no call state, so everything about who is in the call lives here, in every client.
 *
 *   caller:  invite -> (answer) -> connected -> end                       (one pair, exactly as a call of two)
 *   callee:  rings on invite -> answer (or decline) -> connected -> end
 *   more:    anybody who may call can invite another contact while in the call (`invite` with `with`: who is in it); whoever answers sends `join` to
 *            the others; of two people who are both in, the one with the smaller user id sends an `offer` (no ring), the other answers it.
 *
 * One call at a time. A frame whose call id is not the current one is ignored (the server relays blindly); within the call a pair is told apart by `from`.
 *
 * **Presence is never revealed passively** (protocol section 9b): a callee who is already on a call, or whose browser cannot call, sends nothing; the
 * caller keeps hearing the ringback until the ring time is up and the call ends as "no answer", exactly as for somebody who is not there. There is no
 * "offline" or "busy" on the caller's screen. The one exception is the callee's own decision to decline: it is sent at once and ends that person's ring.
 *
 * **No direct path.** A pair whose connection does not come up (or is lost) sends its audio over the server instead: each side sends `relay`, the
 * server hands the other side a ticket for that socket, and `{t:"a"}` frames with the audio go with the ticket. Once a pair relays it stays so.
 *
 * **The host** is whoever started the call (told inside the invite's description). Only they can take somebody out of it or end it for all (`remove`).
 *
 * Every person I rang leaves one message in the chat with them, written by me (`record`).
 */
export interface CallDeps {
  /** Sends a frame on the chat socket; false when it is not open. */
  send: (frame: Frame) => boolean;
  iceServers: () => Promise<IceServer[]>;
  microphone: () => Promise<MediaStream>;
  /** `offerer`: this side makes the first offer of the pair (and so restarts a lost path). */
  makePeer: (ice: IceServer[], mic: MediaStream, ev: PeerEvents, offerer: boolean) => Peer;
  /** Shows (or, with null, clears) the call on screen. */
  show: (view: CallView | null) => void;
  /** Keeps the session alive (a `ping` is not activity, and a call must not be cut by the idle timer). */
  touch: (call?: { id: string; with: string[]; relay: boolean } | null) => void;
  /** Rings (true) and stops ringing (false) for an incoming call. */
  ring: (on: boolean) => void;
  /** The ringback tone the caller hears while the other end rings (and the same while nobody answers). */
  ringback: (on: boolean) => void;
  /** Leaves the call record in the chat with this person: written by whoever rang them, once, when that person's part of the call has ended. */
  record: (userId: string, outcome: CallOutcome, sec: number, callId: string) => void;
  /**
   * A note about a call, on this device only: shown if the chat has no record of that call a few seconds later (the caller's record could not be sent,
   * its network was gone). Dropped by the client when the record arrives. `summary` frames and a call of mine that ended with the network gone make one.
   */
  localRecord?: (userId: string, callId: string, outcome: CallOutcome, sec: number) => void;
  /** Tells the person about an incoming call when the page is not being looked at. */
  notify: (userId: string) => void;
  /** Is this person one of my contacts? Calls from anybody else are ignored. */
  isContact: (userId: string) => boolean;
  newId: () => string;
  now: () => number;
  /** Can this browser make and take calls at all? When it cannot, an invite is ignored without a sound or a word (the caller sees "no answer"). */
  supported: () => boolean;
  /** My own user id: it decides which of two calls that cross is kept, and which of two people offers (the smaller id wins). Empty when not known. */
  myId: () => string;
  /** The audio over the server for pairs with no direct path; without it (or when the server has none) such a pair fails. */
  relay?: RelayAudio & { offered: () => boolean };
  /** The media path was lost: a good moment to make sure the chat socket is not a dead one (a phone that changed networks). */
  pathLost?: () => void;
}

/** How long a call rings before the caller gives up and the callee stops ringing (for each person rung). */
export const RING_MS = 45_000;
/** How long the end of a call stays on screen. */
export const ENDED_MS = 3000;
/** How often the session is kept alive during a call. */
export const KEEPALIVE_MS = 30_000;
/** How often the media path is looked at for the small status line of the call screen. */
export const NET_POLL_MS = 2000;
/** How often the delay figure of the call screen is measured. */
export const DELAY_EVERY_MS = 5000;
/** How long the path to one person may take to come up once both are in the call; then that person is shown as not connected. */
export const CONNECT_MS = 30_000;
/** How long a direct path (or one through TURN) may take before the pair goes over the server. */
export const RELAY_AFTER_MS = 6000;
/** While nothing is heard over the server, `relay` is sent again: after this long, then twice as long each time, up to `RELAY_RETRY_MAX_MS`. */
export const RELAY_RETRY_MS = 5000;
export const RELAY_RETRY_MAX_MS = 20_000;
/** The microphone's pieces come at least every 3 s (a silence has its heartbeat): this long without one and the capture is started again. */
export const CAPTURE_STALE_MS = 8000;
/** A quiet person is still heard every 3 s (the heartbeat): this long without a piece means the way is broken. */
export const RELAY_STALE_MS = 8000;
/** With nothing of a person's voice for this long (the network is gone, on one side or the other), the call with them ends. */
export const NETWORK_LOST_MS = 15_000;
/** A ticket lasts 10 minutes: a new one is given this often. */
export const RELAY_RENEW_MS = 8 * 60_000;
/** A `relay` from somebody I sent one to longer ago than this is answered with mine: theirs may be a retry because mine never arrived. */
export const RELAY_ECHO_MS = 4000;
/** How long after a call a `summary` is sent again on the first socket that opens (the caller's network may have been gone when the call ended). */
export const SUMMARY_KEEP_MS = 10 * 60_000;

const SUMMARY_OUTCOMES: readonly string[] = ["answered", "noanswer", "cancelled", "declined", "failed"];
/** `<outcome>:<seconds>`, the data of a `summary` frame; null when it is not that. */
export function parseSummary(data: string): { outcome: CallOutcome; sec: number } | null {
  const [outcome, secs, ...rest] = data.split(":");
  if (rest.length > 0 || !outcome || !SUMMARY_OUTCOMES.includes(outcome) || !secs || !/^(0|[1-9][0-9]{0,5})$/.test(secs)) return null;
  const sec = Number(secs);
  return sec <= 24 * 3600 ? { outcome: outcome as CallOutcome, sec } : null;
}

/** The server's reasons for refusing an invite, as the screen says them. */
const FAILED: Record<string, CallReason> = {
  not_allowed: "not_allowed",
  rate: "rate",
  not_found: "unavailable",
  not_contact: "unavailable",
  bad_request: "failed",
};

/**
 * ringing: I rang them and they have not answered. waiting: they are in this call as far as I know but there is no connection to them yet (they have not
 * said they are in, or I wait for their offer). connecting / connected: the peer connection. failed: it could not be made.
 */
type MemberState = "ringing" | "waiting" | "connecting" | "connected" | "failed";

interface Member {
  userId: string;
  /** I rang them: they get a record. */
  invited: boolean;
  /** They are in the call (they answered, or said `join`). */
  joined: boolean;
  /** I have told them that I am in. */
  told: boolean;
  state: MemberState;
  peer: Peer | null;
  /** Candidates that came before the peer existed (the callee has not answered yet). */
  early: string[];
  /** Local candidates wait here until the invite, offer or answer is out: the other side cannot use them before. */
  outbox: string[] | null;
  stream: MediaStream | null;
  net: CallMember["net"];
  ringTimer: ReturnType<typeof setTimeout> | undefined;
  connectTimer: ReturnType<typeof setTimeout> | undefined;
  /** Polls the media path while the call is being made or on (diagnose); lastBytes tells whether audio is still arriving. */
  netTimer: ReturnType<typeof setInterval> | undefined;
  lastBytes: number;
  /** The delay shown for this person, and when it was last taken. */
  delayMs: number | undefined;
  delayAt: number;
  /** Device time when the audio of this pair came up, for the length in the record. */
  connectedAt: number | null;
  recorded: boolean;
  /** Since when the direct path has been lost (null: it is not). */
  lostAt: number | null;
  fallbackTimer: ReturnType<typeof setTimeout> | undefined;
  /** Set once the pair's audio goes over the server. `ticket` is what lets me send to them. */
  relay: { player: RelayPlayer; ticket: string; heardAt: number | null; sentAt: number; tries: number; seq: number; timer: ReturnType<typeof setInterval> | undefined } | null;
}

interface Current {
  view: CallView;
  /** Bumped by every new call and by finishing: an await that returns after that is dropped. */
  token: number;
  mic: MediaStream | null;
  ice: IceServer[];
  /** The other people, in the order they were added. */
  members: Map<string, Member>;
  /** I am in the call: the caller from the start, a callee once it has answered. */
  joined: boolean;
  /** The person whose invite I got (empty when I made the call). */
  inviter: string;
  /** The inviter's offer, kept while the callee decides. */
  offer: string;
  /** Whom my last invite went to: the server's refusal (`failed`) does not say. */
  lastInvite: string;
  ringTimer: ReturnType<typeof setTimeout> | undefined;
  keepTimer: ReturnType<typeof setInterval> | undefined;
  /** The microphone cut into pieces, while any pair relays. */
  capture: ReturnType<RelayAudio["capture"]> | null;
  seq: number;
  /** When the capture last gave a piece (or was started), and whether the microphone is being opened again. */
  chunkAt: number;
  reopening: boolean;
  /** Who started the call. */
  host: string;
  /** People the host took out: nothing is taken from them until the host lets them back. */
  removed: Set<string>;
  /** People in the call who are not my contact, brought in by somebody who is linked to both of us: their name and the pass for the pair, which the server asks for. */
  roster: Map<string, { handle: string; aliased?: boolean; pass: string }>;
  /** `join`s that came from somebody I had not heard of yet (their name comes with a `seen` that may be behind): taken when I learn of them. */
  earlyJoins: Set<string>;
  /** Members I have already told the others about (`seen`). */
  announced: Set<string>;
}

/** What a person leaving says about how the call ended when nobody else is left. */
type Why = "noanswer" | "declined" | "ended" | "failed" | "refused" | "network";
const LAST: Record<Exclude<Why, "refused">, CallReason> = { noanswer: "no_answer", declined: "declined", ended: "ended", failed: "failed", network: "network" };

/** The invite's description with the call's host in it (an older client reads only `type` and `sdp`). */
function withHost(description: string, host: string): string {
  try {
    const d: unknown = JSON.parse(description);
    return d && typeof d === "object" && host ? JSON.stringify({ ...d, host }) : description;
  } catch {
    return description;
  }
}
function hostOf(description: string): string {
  try {
    const host = (JSON.parse(description) as { host?: unknown } | null)?.host;
    return typeof host === "string" ? host : "";
  } catch {
    return "";
  }
}

export function createCallFlow(d: CallDeps) {
  let cur: Current | null = null;
  let counter = 0;
  let endedTimer: ReturnType<typeof setTimeout> | undefined;
  /** What I told the people I rang about how their call ended: said again on the next socket that opens (it outlives the call). */
  let summaries: { id: string; to: string; data: string; at: number }[] = [];

  const memberView = (m: Member): CallMember => ({
    userId: m.userId,
    state: m.state === "waiting" ? "ringing" : m.state,
    stream: m.stream,
    ...(m.net ? { net: m.net } : {}),
  });
  const show = () =>
    cur &&
    d.show({
      ...cur.view,
      members: [...cur.members.values()].map(memberView),
      seen: [...cur.roster]
        .filter(([userId]) => cur!.members.has(userId))
        .map(([userId, r]) => ({ userId, handle: r.handle, ...(r.aliased ? { aliased: true } : {}) })),
    });
  const patchView = (p: Partial<CallView>) => {
    if (!cur) return;
    cur.view = { ...cur.view, ...p };
    show();
  };

  function newMember(userId: string, state: MemberState, init: Partial<Member> = {}): Member {
    return {
      userId,
      invited: false,
      joined: false,
      told: false,
      state,
      peer: null,
      early: [],
      outbox: [],
      stream: null,
      net: undefined,
      ringTimer: undefined,
      connectTimer: undefined,
      netTimer: undefined,
      lastBytes: 0,
      delayMs: undefined,
      delayAt: -Infinity,
      connectedAt: null,
      recorded: false,
      lostAt: null,
      fallbackTimer: undefined,
      relay: null,
      ...init,
    };
  }

  function teardown(m: Member): void {
    clearTimeout(m.ringTimer);
    clearTimeout(m.connectTimer);
    clearTimeout(m.fallbackTimer);
    clearInterval(m.netTimer);
    clearInterval(m.relay?.timer);
    m.relay?.player.close();
    m.relay = null;
    m.peer?.close();
    m.peer = null;
  }

  /**
   * The record of one person I rang, written once: answered (with the seconds from the moment the audio of that pair came up), or what `fallback` says
   * it was while they had not answered, or failed (they answered but the audio never came up).
   */
  function recordMember(c: Current, m: Member, fallback?: "noanswer" | "cancelled" | "declined"): void {
    if (!m.invited || m.recorded) return;
    m.recorded = true;
    const written = (outcome: CallOutcome, sec: number): void => {
      d.record(m.userId, outcome, sec, c.view.id);
      // The record is a message and goes with the network that may just have gone: say how it ended in a frame as well, and again on the next socket.
      const at = d.now();
      const data = `${outcome}:${sec}`;
      summaries = [...summaries.filter((s) => at - s.at < SUMMARY_KEEP_MS), { id: c.view.id, to: m.userId, data, at }];
      send({ id: c.view.id, to: m.userId, op: "summary", data });
    };
    if (m.connectedAt !== null) written("answered", Math.max(0, Math.floor((d.now() - m.connectedAt) / 1000)));
    else if (fallback) written(fallback, 0);
    else if (m.state === "connecting" || m.state === "failed") written("failed", 0);
  }

  /**
   * Releases everything of the current call. `reason` shows how it ended for a moment; without one the screen clears at once. The people I rang who are
   * still in it leave their record here (`opts.record` is what it was for those who had not answered). `opts.silent` writes none (signing out; the
   * server refused the invite; the records were written as each person left).
   */
  function finish(reason?: CallReason, opts: { record?: "noanswer" | "cancelled" | "declined"; silent?: boolean } = {}): void {
    const c = cur;
    if (!c) return;
    cur = null;
    counter++;
    clearTimeout(c.ringTimer);
    if (c.keepTimer) d.touch(null); // it was reported as a call that is on: say that it is over
    clearInterval(c.keepTimer);
    d.ring(false);
    d.ringback(false);
    for (const m of c.members.values()) {
      if (!opts.silent) recordMember(c, m, opts.record);
      teardown(m);
    }
    c.capture?.stop();
    c.capture = null;
    for (const t of c.mic?.getTracks() ?? []) t.stop();
    clearTimeout(endedTimer);
    if (reason) {
      d.show({ ...c.view, phase: "ended", reason, members: [] });
      endedTimer = setTimeout(() => d.show(null), ENDED_MS);
    } else d.show(null);
  }

  /** What the server is told about this call with the touch (for the administrator's list): who is in it, and whether any pair goes over the server. */
  const report = (c: Current) => ({ id: c.view.id, with: [...c.members.keys()], relay: [...c.members.values()].some((m) => !!m.relay) });

  function send(frame: Record<string, unknown>): boolean {
    return d.send({ t: "call", ...frame });
  }
  const sendTo = (c: Current, userId: string, op: string, data?: string, extra: Record<string, unknown> = {}): boolean => {
    // Somebody who is not my contact only takes the frames of this call from me with the pass for the two of us.
    const pass = c.roster.get(userId)?.pass;
    return send({ id: c.view.id, to: userId, op, ...(data !== undefined ? { data } : {}), ...(pass ? { pass: [pass] } : {}), ...extra });
  };

  /** Local candidates go out once the invite / offer / answer of that pair has, in order. */
  function sendCandidate(c: Current, m: Member, json: string): void {
    if (m.outbox) m.outbox.push(json);
    else sendTo(c, m.userId, "ice", json);
  }
  function flushOutbox(c: Current, m: Member): void {
    const queued = m.outbox ?? [];
    m.outbox = null;
    for (const json of queued) sendTo(c, m.userId, "ice", json);
  }

  /** Is anybody left whom the call can still be with? (A person who has not said anything, and whom I did not ring, is not counted.) */
  const anyoneLeft = (c: Current): boolean => [...c.members.values()].some((m) => m.state !== "failed" && (m.state !== "waiting" || m.joined));

  /** A person's part of the call is over. The call goes on with the others, and ends when nobody is left. */
  function dropMember(c: Current, m: Member, why: Why, refusedAs?: CallReason): void {
    if (cur !== c || c.members.get(m.userId) !== m) return;
    c.members.delete(m.userId);
    if (why !== "refused") recordMember(c, m, why === "noanswer" || why === "declined" ? why : undefined);
    // The call I was rung for ended because the network went: the caller's record may not reach me for a while, so I note it myself.
    if (why === "network" && !m.invited && m.userId === c.inviter && m.connectedAt !== null) {
      d.localRecord?.(m.userId, c.view.id, "answered", Math.max(0, Math.floor((d.now() - m.connectedAt) / 1000)));
    }
    teardown(m);
    if (!anyoneLeft(c)) {
      // Those who are left (only people the path to whom failed) leave their records now; when nobody is, they were written as each one left.
      const failedLeft = [...c.members.values()].some((x) => x.state === "failed");
      finish(why === "refused" ? (refusedAs ?? "failed") : failedLeft ? "failed" : LAST[why], { silent: c.members.size === 0 });
    }
    else show();
  }

  /** The other person's part of the call is over (their `end`, or the record they left of it). */
  function peerEnded(c: Current, m: Member, from: string): void {
    if (m.state === "ringing" && m.invited) dropMember(c, m, "noanswer"); // an `end` before they answered is a call that was not taken up
    else if (c.view.dir === "in" && c.view.phase === "ringing" && from === c.inviter) finish("missed"); // they gave up while I was deciding
    else dropMember(c, m, "ended");
  }

  /** The path to one person could not be made in time. The call goes on with the others; this person stays on the screen as not connected. */
  function failPair(c: Current, m: Member): void {
    if (cur !== c || c.members.get(m.userId) !== m || m.state === "connected") return;
    teardown(m);
    m.state = "failed";
    if (!anyoneLeft(c)) finish("failed");
    else show();
  }

  function armConnect(c: Current, m: Member): void {
    clearTimeout(m.connectTimer);
    clearTimeout(m.fallbackTimer);
    m.connectTimer = setTimeout(() => failPair(c, m), CONNECT_MS);
    if (!m.relay) m.fallbackTimer = setTimeout(() => cur === c && c.members.get(m.userId) === m && m.state === "connecting" && switchToRelay(c, m), RELAY_AFTER_MS);
  }

  /** The audio of a pair is up (directly, or the first piece of theirs arrived over the server). */
  function connected(c: Current, m: Member): void {
    clearTimeout(m.connectTimer);
    clearTimeout(m.fallbackTimer);
    m.fallbackTimer = undefined;
    m.lostAt = null;
    m.state = "connected";
    m.connectedAt ??= d.now();
    if (c.view.phase !== "active") {
      clearTimeout(c.ringTimer);
      d.ringback(false);
      patchView({ phase: "active", startedAt: d.now() });
      d.touch(report(c));
      clearInterval(c.keepTimer);
      c.keepTimer = setInterval(() => d.touch(report(c)), KEEPALIVE_MS);
    } else show();
  }

  /** `again`: I hear nothing from them, so they should look at their microphone and their connection, not only take my new ticket. */
  function sendRelay(c: Current, m: Member, again = false): void {
    if (!m.relay) return;
    m.relay.sentAt = d.now();
    sendTo(c, m.userId, "relay", again ? "again" : undefined);
  }

  /** The pieces of my voice go to everybody who relays and has given me a ticket, in one frame. */
  function startCapture(c: Current): void {
    if (c.capture || !c.mic || !d.relay) return;
    c.chunkAt = d.now();
    c.capture = d.relay.capture(c.mic, (data) => {
      if (cur !== c) return;
      c.chunkAt = d.now();
      const k = [...c.members.values()].map((m) => m.relay?.ticket).filter(Boolean);
      if (k.length) d.send({ t: "a", k, c: c.view.id, s: ++c.seq, d: data });
    });
  }

  /**
   * Starts the capture afresh: a phone that was put away or took another call can leave it dead without saying so. A microphone that the system
   * has taken away is asked for again.
   */
  function restartCapture(c: Current): void {
    if (cur !== c || !c.capture || c.reopening) return;
    c.capture.stop();
    c.capture = null;
    const again = () => {
      startCapture(c);
      (c.capture as ReturnType<RelayAudio["capture"]> | null)?.force();
    };
    const tracks = c.mic?.getAudioTracks() ?? [];
    if (!tracks.length || !tracks.every((t) => t.readyState === "ended")) return again();
    c.reopening = true;
    d.microphone()
      .then((mic) => {
        if (cur !== c) return mic.getTracks().forEach((t) => t.stop());
        for (const t of mic.getAudioTracks()) t.enabled = !c.view.muted;
        c.mic = mic;
        c.reopening = false;
        again();
      })
      .catch(() => {
        c.reopening = false;
        if (cur === c) again(); // asked again when this one stays silent
      });
  }

  /** Sends this pair's audio over the server from now on. False when that is not possible (then the pair goes on, or fails, as before). */
  function switchToRelay(c: Current, m: Member): boolean {
    if (cur !== c || c.members.get(m.userId) !== m) return false;
    if (m.relay) return true;
    if (!d.relay?.offered() || !d.relay.supported() || !c.mic) return false;
    clearTimeout(m.fallbackTimer);
    clearInterval(m.netTimer);
    m.peer?.close();
    m.peer = null;
    const relay: NonNullable<Member["relay"]> = (m.relay = { player: d.relay.player(), ticket: "", heardAt: null, sentAt: 0, tries: 0, seq: 0, timer: undefined });
    m.stream = relay.player.stream;
    m.state = "connecting";
    m.delayMs = undefined; // the direct path's figure says nothing about this one
    m.delayAt = -Infinity;
    // Said at once, and "waiting" until their side has answered with a ticket (a page that was not reloaded never does).
    const status = () => ({ conn: m.state, ice: "", path: "relay" as const, flowing: relay.heardAt !== null && d.now() - relay.heardAt < 2 * NET_POLL_MS, waiting: !relay.ticket, ...(m.delayMs !== undefined && !stale() ? { delayMs: m.delayMs } : {}) });
    const stale = () => relay.heardAt !== null && d.now() - relay.heardAt > RELAY_STALE_MS;
    m.net = status();
    clearTimeout(m.connectTimer); // from here the rule is NETWORK_LOST_MS without their voice
    const since = m.lostAt ?? d.now();
    sendRelay(c, m);
    let polls = 0;
    relay.timer = setInterval(() => {
      if (cur !== c || m.relay !== relay) return;
      d.relay?.resume?.();
      if (d.now() - (relay.heardAt ?? since) >= NETWORK_LOST_MS) {
        sendTo(c, m.userId, "end"); // lost if it is my network that is gone: they come to the same end by themselves
        dropMember(c, m, "network");
        return;
      }
      if (c.capture && (d.now() - c.chunkAt >= CAPTURE_STALE_MS || c.mic?.getAudioTracks().some((t) => t.readyState === "ended"))) restartCapture(c);
      // Nothing from them: a new ticket for them, and a look at my own socket (with the direct connection closed, nothing else would notice that
      // it is dead, after a change of network for one).
      const broken = relay.heardAt === null || stale();
      if (d.now() - relay.sentAt >= (broken ? Math.min(RELAY_RETRY_MS * 2 ** relay.tries, RELAY_RETRY_MAX_MS) : RELAY_RENEW_MS)) {
        if (broken) {
          relay.tries++;
          d.pathLost?.();
        }
        sendRelay(c, m, broken && relay.ticket !== "");
      }
      // A probe over the same way the voice takes: "?<my time>", which their page sends straight back as "!<my time>".
      if (relay.ticket && d.now() - m.delayAt >= DELAY_EVERY_MS) {
        m.delayAt = d.now();
        d.send({ t: "a", k: [relay.ticket], c: c.view.id, s: 0, d: `?${d.now()}` });
      }
      if (++polls % 2 === 0) {
        m.net = status();
        show();
      }
    }, NET_POLL_MS / 2);
    show();
    return true;
  }

  /** Starts polling how the media path to one person is doing (a peer that cannot say is not polled). */
  function watchNet(c: Current, m: Member): void {
    const peer = m.peer;
    if (!peer?.diagnose) return;
    clearInterval(m.netTimer);
    m.netTimer = setInterval(() => {
      peer
        .diagnose?.()
        .then((n) => {
          if (cur !== c || c.members.get(m.userId) !== m) return;
          const flowing = n.bytesIn > m.lastBytes;
          m.lastBytes = n.bytesIn;
          if (n.delayMs !== undefined && d.now() - m.delayAt >= DELAY_EVERY_MS) {
            m.delayMs = n.delayMs;
            m.delayAt = d.now();
          }
          m.net = { conn: n.conn, ice: n.ice, path: n.path, flowing, ...(m.delayMs !== undefined ? { delayMs: m.delayMs } : {}) };
          show();
        })
        .catch(() => {});
    }, NET_POLL_MS);
  }

  function events(c: Current, m: Member): PeerEvents {
    const live = () => cur === c && c.members.get(m.userId) === m;
    return {
      onCandidate: (json) => live() && sendCandidate(c, m, json),
      onRemoteStream: (stream) => {
        if (!live()) return;
        m.stream = stream;
        show();
      },
      onConnected: () => live() && connected(c, m),
      onLost: () => {
        if (!live()) return;
        d.pathLost?.();
        m.lostAt ??= d.now();
        m.fallbackTimer ??= setTimeout(() => {
          m.fallbackTimer = undefined;
          if (live()) switchToRelay(c, m);
        }, RELAY_AFTER_MS);
      },
      onFailed: () => {
        if (!live() || switchToRelay(c, m)) return;
        sendTo(c, m.userId, "end");
        dropMember(c, m, m.connectedAt === null ? "failed" : "network");
      },
      onRenegotiate: (offer) => live() && sendTo(c, m.userId, "offer", offer),
    };
  }

  /** The microphone and the ICE servers, for a call that is being made or answered. Null when the call was ended meanwhile (the microphone is released). */
  async function prepare(c: Current): Promise<{ ice: IceServer[]; mic: MediaStream } | null> {
    const token = c.token;
    let mic: MediaStream;
    try {
      mic = await d.microphone();
    } catch (e) {
      if (cur === c && c.token === token) finish(e instanceof MicError ? e.reason : "mic_failed");
      return null;
    }
    // Without the ICE answer the call still tries direct paths with what the browser knows.
    const ice = await d.iceServers().catch((): IceServer[] => []);
    if (cur !== c || c.token !== token) {
      for (const t of mic.getTracks()) t.stop();
      return null;
    }
    c.mic = mic;
    c.ice = ice;
    return { ice, mic };
  }

  function newCurrent(userId: string, dir: "out" | "in", id: string): Current {
    clearTimeout(endedTimer);
    return {
      view: { id, userId, dir, phase: dir === "out" ? "calling" : "ringing", muted: false, startedAt: null, members: [] },
      token: ++counter,
      mic: null,
      ice: [],
      members: new Map(),
      joined: false,
      inviter: "",
      offer: "",
      lastInvite: "",
      ringTimer: undefined,
      keepTimer: undefined,
      capture: null,
      seq: 0,
      chunkAt: 0,
      reopening: false,
      host: "",
      removed: new Set(),
      roster: new Map(),
      earlyJoins: new Set(),
      announced: new Set(),
    };
  }

  /**
   * A person brought into the call by somebody who is linked to both of us (the server names them, with the pass for the pair). When they are not my contact
   * they are kept by name and pass, taken in like anybody else, and (when I am in) told that I am: they are heard like everybody in the call.
   */
  function addSeen(c: Current, n: unknown): void {
    const w = n as { userId?: unknown; handle?: unknown; aliased?: unknown; pass?: unknown } | null;
    if (!w || typeof w.userId !== "string" || typeof w.handle !== "string" || !w.handle || w.handle.length > 64 || typeof w.pass !== "string") return;
    const id = w.userId;
    if (id === d.myId() || c.removed.has(id) || d.isContact(id)) return;
    // Told of again (they left and come back, or a new pass): the pass is taken anew and they are taken in as before.
    c.roster.set(id, { handle: w.handle, ...(w.aliased === true ? { aliased: true } : {}), pass: w.pass });
    const m = know(c, id);
    if (!m) {
      c.roster.delete(id);
      return;
    }
    if (c.earlyJoins.delete(id)) m.joined = true;
    if (c.joined && !m.told) {
      sendTo(c, id, "join");
      m.told = true;
    }
    maybeConnect(c, m);
    show();
  }

  /** Somebody who is in this call as far as I know (a person I am told of, or who says `join`). Null when I would not take them (not my contact, no room). */
  function know(c: Current, userId: string): Member | null {
    const have = c.members.get(userId);
    if (have) return have;
    if (!userId || userId === d.myId() || c.removed.has(userId) || !(d.isContact(userId) || c.roster.has(userId)) || c.members.size >= CALL_MAX_PEOPLE - 1) return null;
    const m = newMember(userId, "waiting");
    c.members.set(userId, m);
    return m;
  }

  /**
   * Rings one person: makes the peer and its offer and sends the invite (with the names of the others in the call, so that they connect to them once they
   * answer). "sent", "stale" (the call or the person was gone meanwhile: nothing was sent) or "unreachable" (the socket is not open). Throws when the
   * offer could not be made.
   */
  async function inviteMember(c: Current, m: Member): Promise<"sent" | "stale" | "unreachable"> {
    if (!c.mic) return "stale";
    const peer = d.makePeer(c.ice, c.mic, events(c, m), true);
    m.peer = peer;
    watchNet(c, m);
    const others = [...c.members.keys()].filter((k) => k !== m.userId);
    const offer = withHost(await peer.offer(), c.host);
    if (cur !== c || c.members.get(m.userId) !== m) return "stale";
    if (!sendTo(c, m.userId, "invite", offer, others.length ? { with: others } : {})) return "unreachable";
    c.lastInvite = m.userId;
    if (c.view.phase === "calling") d.ringback(true);
    flushOutbox(c, m);
    m.ringTimer = setTimeout(() => {
      if (cur !== c || m.state !== "ringing") return;
      sendTo(c, m.userId, "end");
      dropMember(c, m, "noanswer");
    }, RING_MS);
    return "sent";
  }

  /**
   * A person has become part of the call as I see it: the others in it hear their name (`seen`), and they hear the others'. Each is told by a person who has
   * them as a contact, so the server can say the name to somebody who has no contact with them; it is shown, but there is no audio between two people who
   * are not contacts.
   */
  function announce(c: Current, m: Member): void {
    // Only the host vouches (the server names a person only for somebody who may start calls of several people, and only for their own contacts).
    if (!c.view.host || !c.joined || c.announced.has(m.userId)) return;
    c.announced.add(m.userId);
    for (const o of c.members.values()) {
      if (o === m || !o.joined) continue;
      // The passes for both ends go with it: the server names a person to somebody only when the sender is linked to both.
      const passes = [c.roster.get(o.userId)?.pass, c.roster.get(m.userId)?.pass].filter(Boolean);
      const extra = passes.length ? { pass: passes } : {};
      sendTo(c, o.userId, "seen", `+${m.userId}`, extra);
      sendTo(c, m.userId, "seen", `+${o.userId}`, extra);
    }
  }

  /** Both of us are in the call and there is no connection yet: the one with the smaller user id offers (no ring), the other waits for it. */
  function maybeConnect(c: Current, m: Member): void {
    if (cur !== c || !c.joined || !m.joined || m.peer || m.state !== "waiting") return;
    const me = d.myId();
    if (!me || me > m.userId || !c.mic) return;
    m.state = "connecting";
    armConnect(c, m);
    const peer = (m.peer = d.makePeer(c.ice, c.mic, events(c, m), true));
    watchNet(c, m);
    show();
    peer
      .offer()
      .then((offer) => {
        if (cur !== c || c.members.get(m.userId) !== m) return;
        sendTo(c, m.userId, "offer", offer);
        flushOutbox(c, m);
      })
      .catch(() => m.relay || failPair(c, m));
  }

  const api = {
    /** Is there a call going on (ringing, connecting or active)? */
    busy: (): boolean => cur !== null,

    /** Starts a call to a contact. Resolves when the invite is out (or the call has failed and says so). */
    async start(userId: string): Promise<void> {
      if (cur) return;
      d.relay?.prime();
      const c = (cur = newCurrent(userId, "out", d.newId()));
      c.joined = true;
      c.host = d.myId();
      c.view.host = true;
      const m = newMember(userId, "ringing", { invited: true, joined: false });
      c.members.set(userId, m);
      show();
      const got = await prepare(c);
      if (!got) return;
      try {
        const sent = await inviteMember(c, m);
        if (sent === "unreachable") finish("unreachable");
      } catch {
        if (cur === c) finish("failed");
      }
    },

    /** Rings one more contact into the call I am in (only while there is room: four people at most). The server refuses it to anybody who may not call. */
    async add(userId: string): Promise<void> {
      const c = cur;
      // Only the host rings people into a call (so the host is linked to everybody in it and can always take anybody out).
      if (!c || !c.view.host || !c.joined || !c.mic || c.view.phase === "ringing" || c.view.phase === "ended") return;
      if (c.members.has(userId) || c.members.size >= CALL_MAX_PEOPLE - 1 || userId === d.myId() || !d.isContact(userId)) return;
      if (c.removed.has(userId)) {
        if (!c.view.host) return; // only the host lets somebody back
        c.removed.delete(userId);
        for (const other of c.members.values()) sendTo(c, other.userId, "remove", `+${userId}`);
      }
      const m = newMember(userId, "ringing", { invited: true });
      c.members.set(userId, m);
      show();
      const quiet = () => {
        if (cur !== c || c.members.get(userId) !== m) return;
        c.members.delete(userId);
        teardown(m);
        show();
      };
      try {
        if ((await inviteMember(c, m)) === "unreachable") quiet();
      } catch {
        quiet();
      }
    },

    /** The callee accepts. */
    async answer(): Promise<void> {
      const c = cur;
      if (!c || c.view.dir !== "in" || c.view.phase !== "ringing") return;
      const inviter = c.members.get(c.inviter);
      if (!inviter) return;
      d.relay?.prime();
      clearTimeout(c.ringTimer);
      d.ring(false);
      patchView({ phase: "connecting" });
      const got = await prepare(c);
      if (!got) {
        // The microphone failed after answering: the call ends (the person did answer, so this tells the caller nothing new).
        sendTo(c, inviter.userId, "end");
        return;
      }
      try {
        inviter.state = "connecting";
        armConnect(c, inviter);
        const peer = (inviter.peer = d.makePeer(got.ice, got.mic, events(c, inviter), false));
        watchNet(c, inviter);
        const answer = await peer.accept(c.offer);
        if (cur !== c) return;
        sendTo(c, inviter.userId, "answer", answer);
        flushOutbox(c, inviter);
        for (const json of inviter.early.splice(0)) await peer.addCandidate(json);
        // Now I am in: the others in the call (told of by the invite, or who spoke up while I decided) hear it, and the pairs are made.
        c.joined = true;
        for (const m of [...c.members.values()]) {
          if (m === inviter) continue;
          sendTo(c, m.userId, "join");
          m.told = true;
          maybeConnect(c, m);
        }
      } catch {
        if (cur === c) {
          sendTo(c, inviter.userId, "end");
          finish("failed");
        }
      }
    },

    /** The callee refuses: the caller is told at once (that ring ends), the ring stops and the screen clears. */
    decline(): void {
      const c = cur;
      if (!c || c.view.dir !== "in" || c.view.phase !== "ringing") return;
      sendTo(c, c.inviter, "decline");
      finish();
    },

    /** Hang up, or cancel a call that is still ringing: everybody I am in touch with is told. */
    hangUp(): void {
      const c = cur;
      if (!c) return;
      if (c.view.phase === "ended") return;
      for (const m of c.members.values()) if (m.invited || m.joined || m.told || m.peer) sendTo(c, m.userId, "end");
      finish(undefined, { record: "cancelled" });
    },

    /** The host takes one person out of the call (somebody still ringing included). */
    remove(userId: string): void {
      const c = cur;
      const m = c?.members.get(userId);
      if (!c || !c.view.host || !m || c.view.phase === "ended") return;
      for (const other of c.members.values()) sendTo(c, other.userId, "remove", userId);
      sendTo(c, userId, "end"); // a client that does not know `remove` leaves on this
      c.removed.add(userId);
      if (m.state === "ringing") recordMember(c, m, "cancelled");
      dropMember(c, m, "ended");
    },

    /** The host ends the call for everybody. */
    endForAll(): void {
      const c = cur;
      if (!c || !c.view.host || c.view.phase === "ended") return;
      for (const m of c.members.values()) sendTo(c, m.userId, "remove", "*");
      api.hangUp();
    },

    setMuted(muted: boolean): void {
      if (!cur) return;
      for (const m of cur.members.values()) m.peer?.setMuted(muted);
      for (const t of cur.mic?.getAudioTracks() ?? []) t.enabled = !muted;
      patchView({ muted });
    },

    /**
     * The record of a call, as it reached me from `from`. A caller that ended its side wrote it; if its `end` was lost (its network was gone just then), this is
     * what lets me see that the call is over. Only a record of the very call that is on counts: an older one, which may arrive late, changes nothing.
     */
    onRecord(from: string, callId: string): void {
      const c = cur;
      if (!c || !callId || c.view.id !== callId || c.removed.has(from)) return;
      const m = c.members.get(from);
      if (m) peerEnded(c, m, from);
    },

    /** Drops the call without telling anybody (the person signed out, the socket is gone). */
    reset(): void {
      summaries = [];
      finish(undefined, { silent: true });
      clearTimeout(endedTimer);
    },

    /** The chat socket is up again: it is a new connection, so everybody who sends to me over the server needs a new ticket for it. */
    socketOpened(): void {
      // How my last calls ended is said again: the socket they went over may have been a dead one. Once, and only for a few minutes.
      const at = d.now();
      const again = summaries.filter((s) => at - s.at < SUMMARY_KEEP_MS);
      summaries = [];
      for (const s of again) send({ id: s.id, to: s.to, op: "summary", data: s.data });
      const c = cur;
      if (!c) return;
      for (const m of c.members.values()) sendRelay(c, m);
    },

    /** An `a` frame: a piece of somebody's voice that came over the server. */
    onAudio(f: Frame): void {
      const c = cur;
      if (!c || f.c !== c.view.id || typeof f.from !== "string" || typeof f.d !== "string") return;
      const m = c.members.get(f.from);
      const relay = m?.relay;
      if (!m || !relay) return;
      if (f.d.startsWith("?")) {
        if (relay.ticket) d.send({ t: "a", k: [relay.ticket], c: c.view.id, s: 0, d: `!${f.d.slice(1, 20)}` });
        return;
      }
      if (f.d.startsWith("!")) {
        const rtt = d.now() - Number(f.d.slice(1));
        if (rtt >= 0 && rtt < 60_000) m.delayMs = Math.round(rtt / 2 + CAPTURE_DELAY_MS + (relay.player.wait?.() ?? 0) * 1000);
        return;
      }
      const seq = Number(f.s) || 0;
      if (seq <= relay.seq && relay.seq - seq < 20) return; // late or twice: what came after it is already playing
      relay.seq = seq;
      relay.heardAt = d.now();
      relay.tries = 0;
      relay.player.push(f.d);
      if (m.state !== "connected") connected(c, m);
    },

    /** A `call` frame from the server. */
    onFrame(f: Frame): void {
      const op = String(f.op ?? "");
      const id = String(f.id ?? "");
      const from = typeof f.from === "string" ? f.from : "";
      const data = typeof f.data === "string" ? f.data : "";

      // The server ends every call (an administrator did, for a fault): it looks like a lost network and leaves nothing in the chat.
      // Only the server sends it (a frame that was relayed from a person always has `from`, and the server relays no `halt`).
      if (op === "halt") {
        if (!from && cur) finish("network", { silent: true });
        return;
      }

      // How a call of theirs ended, said by the caller (it may have lost its network and be unable to send the record yet). Only a note on this device,
      // and only if the chat has no record of that call a few seconds later (the client decides); nothing is sent back, so nothing is revealed.
      if (op === "summary") {
        const s = parseSummary(data);
        if (!from || !id || !s || !d.isContact(from) || cur?.view.id === id) return;
        d.localRecord?.(from, id, s.outcome, s.sec);
        return;
      }

      if (op === "invite") {
        if (!from || !id || !data || !d.isContact(from)) return;
        // A browser that cannot take a call does not ring: the person could not answer it, and the caller must not learn why (or that anybody is here).
        if (!d.supported()) return;
        // Already on a call: nothing is sent back (the caller must not learn that I am here and busy); it shows up as a missed call from their record.
        // One case is not "busy": we are ringing each other at the same moment. Both would ring out for nothing, so both sides apply the same rule: the call
        // of the person with the smaller user id stays. The other side gives up its own call (no record: it was never meant to be one) and answers that call at
        // once, as the person was trying to talk to them anyway. The side that stays ignores the other's invite, so only one call ever connects.
        let crossed = false;
        if (cur) {
          const mine = cur;
          const me = d.myId();
          const only = mine.members.size === 1 ? [...mine.members.keys()][0] : "";
          const crossing = mine.view.dir === "out" && mine.view.phase === "calling" && only === from && mine.view.id !== id;
          if (!crossing || !me || me < from) return;
          finish(undefined, { silent: true });
          crossed = true;
        }
        const c = (cur = newCurrent(from, "in", id));
        c.inviter = from;
        c.offer = data;
        c.host = hostOf(data) || from;
        c.members.set(from, newMember(from, "waiting", { joined: true })); // their candidates for me wait until my answer is out (the outbox)
        // The others who are in the call: after answering I connect to each of them.
        // Those I have no contact with come named, with the pass for each of us (the inviter vouches for them).
        if (Array.isArray(f.who)) for (const n of f.who) addSeen(c, n);
        if (Array.isArray(f.with)) for (const w of f.with) if (typeof w === "string" && w !== from) know(c, w);
        show();
        if (crossed) {
          void api.answer();
          return;
        }
        d.ring(true);
        d.notify(from);
        c.ringTimer = setTimeout(() => {
          if (cur !== c || c.view.phase !== "ringing") return;
          finish("missed");
        }, RING_MS);
        return;
      }

      const c = cur;
      if (!c || c.view.id !== id) {
        // Somebody still relaying in a call I have left (I signed out, or loaded the page again): tell them it is over.
        if (op === "relay" && from && id && d.isContact(from)) send({ id, to: from, op: "end" });
        return;
      }

      if (op === "failed") {
        // The server did not relay my invite (or a later frame): only the refusal of an invite that nobody has answered is taken. It does not say whom the
        // invite went to; it is the last one I sent.
        if (f.reason === "limit") return; // the month's relay allowance is used up: it says nothing about an invite
        const m = c.members.get(c.lastInvite);
        if (m && m.invited && m.state === "ringing") dropMember(c, m, "refused", FAILED[String(f.reason ?? "")] ?? "failed");
        return;
      }
      if (!from) return;

      if (op === "remove") {
        if (from !== c.host || !data) return;
        if (data === "*" || data === d.myId()) {
          // I leave: those I am with (and anybody I was ringing into it) hear that I am gone.
          for (const m of c.members.values()) if (m.invited || m.joined || m.told || m.peer) sendTo(c, m.userId, "end");
          finish(data === "*" ? "host_ended" : "removed", { record: "cancelled" });
        } else if (data.startsWith("+")) c.removed.delete(data.slice(1));
        else {
          c.removed.add(data);
          const gone = c.members.get(data);
          if (gone) {
            sendTo(c, data, "end");
            dropMember(c, gone, "ended");
          }
        }
        return;
      }
      if (c.removed.has(from)) return;

      if (op === "join") {
        // "I am in the call." A person I do not know yet is taken in when they are my contact and there is room.
        const m = know(c, from);
        if (!m) {
          if (!d.isContact(from)) c.earlyJoins.add(from); // somebody I am about to be told of
          return;
        }
        if (m.invited && m.state === "ringing") return;
        m.joined = true;
        if (c.joined && !m.told) {
          sendTo(c, from, "join"); // they may not have heard that I am in
          m.told = true;
        }
        announce(c, m);
        maybeConnect(c, m);
        return;
      }

      const m = c.members.get(from);
      if (!m) return;

      if (op === "relay") {
        // They send to me over the server, or want to: do the same, and keep the ticket for their socket.
        const ticket = typeof f.k === "string" ? f.k : "";
        if (!ticket || !c.joined || m.state === "ringing") return;
        const had = m.relay;
        m.joined = true;
        if (!switchToRelay(c, m) || !m.relay) return;
        const fresh = m.relay.ticket !== ticket;
        m.relay.ticket = ticket;
        // They hear nothing from me: whatever of mine stopped, start it again, and see that my connection is alive.
        if (data === "again" && had) {
          if (d.now() - c.chunkAt >= RELAY_ECHO_MS) restartCapture(c);
          else c.capture?.force();
          d.pathLost?.();
        }
        if (had && d.now() - m.relay.sentAt > RELAY_ECHO_MS) sendRelay(c, m);
        startCapture(c);
        if (fresh) c.capture?.force();
        return;
      }

      if (op === "answer") {
        if (m.state === "ringing" && m.invited) {
          clearTimeout(m.ringTimer);
          m.joined = true;
          announce(c, m);
          m.state = "connecting";
          armConnect(c, m);
          if (c.view.phase === "calling") {
            d.ringback(false); // somebody answered: the tone stops
            patchView({ phase: "connecting" });
          } else show();
        }
        if (m.peer && data)
          m.peer.setAnswer(data).catch(() => {
            if (cur === c && c.members.get(m.userId) === m && !m.relay) {
              sendTo(c, m.userId, "end");
              dropMember(c, m, "failed");
            }
          });
      } else if (op === "seen") {
        if (data.length < 2) return;
        if (data[0] === "+") addSeen(c, f.who);
      } else if (op === "offer") {
        // A connection between two people who are both in the call (or a restart of a lost path): answer it. Before I am in, there is nothing to answer.
        if (!c.joined || !data) return;
        m.joined = true;
        if (m.peer) {
          const peer = m.peer;
          peer
            .accept(data)
            .then((answer) => cur === c && c.members.get(m.userId) === m && sendTo(c, m.userId, "answer", answer))
            .catch(() => {});
          return;
        }
        if (m.state !== "waiting" || !c.mic) return;
        m.state = "connecting";
        armConnect(c, m);
        const peer = (m.peer = d.makePeer(c.ice, c.mic, events(c, m), false));
        watchNet(c, m);
        show();
        peer
          .accept(data)
          .then(async (answer) => {
            if (cur !== c || c.members.get(m.userId) !== m) return;
            sendTo(c, m.userId, "answer", answer);
            flushOutbox(c, m);
            for (const json of m.early.splice(0)) await peer.addCandidate(json);
          })
          .catch(() => m.relay || failPair(c, m));
      } else if (op === "ice") {
        if (!data) return;
        if (m.peer) void m.peer.addCandidate(data);
        else m.early.push(data);
      } else if (op === "decline") {
        // The callee refused while it rang: that ring ends now and the record says it was declined.
        if (m.invited && m.state === "ringing") dropMember(c, m, "declined");
      } else if (op === "end") peerEnded(c, m, from);
    },
  };
  return api;
}

export type CallFlow = ReturnType<typeof createCallFlow>;
