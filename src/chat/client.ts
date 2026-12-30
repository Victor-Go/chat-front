import type { Epochs } from "../lib/crypto/epochs";
import { randomBytes } from "../lib/crypto/secrets";
import { clientInfo } from "./clientInfo";
import { fromB64, toB64 } from "./crypto/b64";
import { openFavoriteBytes, openFavoriteText, sealFavoriteBytes, sealFavoriteText } from "./crypto/favorite";
import { generateIdentity, publicKeyOf, toEpochs } from "./crypto/keys";
import { KX_EPOCHS, unwrapKey, wrapKey } from "./crypto/kx";
import { decryptBytes, decryptMessage, encryptBytes, encryptMessage, epochOfCiphertext, fileBinding, thumbBinding, voiceBinding, type Binding, type Payload } from "./crypto/message";
import { PasswordFlow } from "./crypto/opaque";
import { newMasterKey, openRecord, sealRecord, unwrapMasterKey, wrapMasterKey } from "./crypto/vault";
import { Api, ApiError } from "./net/api";
import { CallPeer, callsSupported, openMicrophone, type IceServer } from "./net/call";
import { createCallFlow } from "./callFlow";
import { relayAudio } from "./net/relayAudio";
import { downloadBytes, uploadBytes, type UploadTarget } from "./net/blob";
import { getPreferredWs } from "./net/preferred";
import { ChatSocket, type Frame } from "./net/socket";
import { GROUP_MAX, nameText, patch, reset, useChat, type CallOutcome, type ChatState, type Contact, type Favorite, type Group, type Msg, type RequestItem, type ServerConfig } from "./store";
import { unlockedNow } from "./adminLock";
import { setLang, useLangStore } from "./lang";
import { mentionsHandle } from "./mentions";
import { parseCard, parseRemoved } from "./official";
import { playChime, startRinging, startRingback, stopRinging, stopRingback } from "./sound";
import { stripControls } from "./text";
import { canonicalHandle, cleanNick, NOTE_MAX } from "./validation";
import { compressImage, sniffFormat } from "./image";
import { Keeper, type ChatRow, type Kept, type KeptMessage, type Plan, type VaultRow } from "./lockbox/keeper";
import { fitsServer } from "./voice";
import { cleanFileName, FILE_MAX_BYTES, fitsFile } from "./attach";
import { canDelete, deletionOff, moderatesGroup, planDeleteBatches } from "./selection";
import { playVoice, stopVoice, stopVoiceIf } from "./voicePlayer";
import { registerCalls, tellTakeover, warnIfCallElsewhere } from "./tabCall";
import { Cancelled, cancelWork, solveInWorkers } from "./workers/client";
import type { Challenge } from "./workers/solve";

export { ApiError, Cancelled };
export const cancelWorkNow = cancelWork;

export type Step = "derive" | "pow" | "server" | "submit" | "create" | "vault";
export interface Progress {
  step: Step;
  /** 0..1 within the proof-of-work step. */
  fraction?: number;
  /** Difficulty multiplier from recent failed sign-ins; shown only when above 1. */
  multiplier?: number;
  /** "Step n of of", shown for sign-up only. */
  n?: number;
  of?: number;
}
export type OnProgress = (p: Progress) => void;

export interface SessionPayload {
  sessionToken: string;
  userId: string;
  handle: string;
  /** My code name, when I have one. */
  alias?: string;
  role: "admin" | "user";
  publicKey: string;
  wrappedMK: string;
  idleTimeoutMaxMs: number;
  /** The server's clock, to judge how far this device's is off. */
  serverTime?: number;
  /** What this account may do and its limits: the same object as in `GET /me` and in the "account" notice. */
  config?: Partial<ServerConfig>;
  /** From a password sign-in only: what registering for sign-in with a short code takes (once, for ten minutes). */
  enrollTicket?: string;
}

interface WireMessage {
  conv: string;
  seq: number;
  senderId: string;
  clientMsgId: string;
  epoch: number;
  gen: number;
  ct: string;
  serverTime: number;
  role: string;
  /** Set by the server on a message its sender deleted; ct and clientMsgId are then empty. */
  deleted?: boolean;
  /** Official messages only: they are plain (ct is empty) and carry a kind and its data. */
  kind?: string;
  data?: Record<string, unknown>;
}

type LockWhy = "expired" | "kicked" | "replaced";

/** Everything secret lives here, never in the React store, and is zeroed by lock(). */
const s = {
  api: null as Api | null,
  ws: null as ChatSocket | null,
  /** The pool of addresses of the live channel, most preferred first; empty: the API address with `/ws` (the simulator). */
  wsUrls: [] as string[],
  mk: null as Uint8Array | null,
  seed: null as Uint8Array | null,
  wrappedMK: "",
  epochs: null as Epochs | null,
  /** The id the next message epoch will get: an id below it that the table lacks was destroyed, one at or above it never existed. */
  nextEpoch: 0,
  fav: null as { current: number; constants: Map<number, string> } | null,
  versions: new Map<string, number>(),
  contactKeys: new Map<string, { key: Uint8Array; convId: string; nick?: string }>(),
  groupKeys: new Map<string, Map<number, Uint8Array>>(),
  lastSeq: new Map<string, number>(),
  /** When the configuration was last applied (ms since the epoch), so a reconnect does not ask for it again at once. */
  configAt: 0,
  /** Sequence numbers deleted this session, per conversation (numbers only, no content): a page fetched before the push arrived must not bring a message back. */
  tombs: new Map<string, Set<number>>(),
  /** Chats removed this session: the server deletes their favourites in the background (a few minutes), so a sync must not bring them back into view. */
  goneConvs: new Set<string>(),
  /** Bumped when a conversation's cache is replaced or dropped; a slower request that started before it is thrown away. */
  loadGen: new Map<string, number>(),
  sentRead: new Map<string, number>(),
  /** Per conversation: the read mark sent over the socket that the server has not yet confirmed (`readAck`), and the timer that sends it again. */
  readWait: new Map<string, { upTo: number; timer: ReturnType<typeof setTimeout> }>(),
  /** Per conversation: when the other side's read position was last asked for (ms). */
  peerAsked: new Map<string, number>(),
  /** When a read position was last sent for each conversation (ms): an unread count the server computed before that is stale. */
  readAt: new Map<string, number>(),
  autoBusy: new Set<string>(),
  /** Messages already sent again once after the server said their epoch is gone. */
  retried: new Set<string>(),
  /** Messages already sent again once after a "busy" answer. A resend by the person starts this over. */
  busyTried: new Set<string>(),
  /** Per message id: what sends it again (the whole path of a text, or of a recording or picture from where it stopped). Memory only. */
  resend: new Map<string, () => Promise<void>>(),
  /** Per message id: the timer that turns a message nobody answered into a failed one. */
  sendTimers: new Map<string, ReturnType<typeof setTimeout>>(),
  /** Decrypted recordings, by voice id: memory only, zeroed by lock(). */
  voice: new Map<string, Uint8Array>(),
  /** Decrypted pictures as blob URLs, by `imageKey` of their message: memory only, revoked by lock(). `imageLoads` are the downloads under way. */
  images: new Map<string, string>(),
  imageLoads: new Map<string, Promise<string | null>>(),
  lastTouch: 0,
  /** The ticket of this password sign-in, until it is used or the session ends. */
  enrollTicket: null as string | null,
  /** Called when this person's registration for a code is over (password changed, account deleted). */
  signInGone: (_userId: string) => {},
  signedOutByServer: (_userId: string) => {},
  /** What the registration for a code has to say to a sign-in with the password (codeLock.ts). */
  password: { deviceToKeep: (): string | undefined => undefined, signedIn: () => {} },
  /** The call id the server was last told this page is in (null: none), so that starting or leaving a call is reported at once. */
  reportedCall: null as string | null,
  notifyTitle: (_handle: string) => "",
  callTitle: (_handle: string) => "",
  lockNotice: (_why: LockWhy) => "",
  unreachable: () => {},
  /** The local data of a sign-in that is continued with a code (lockbox/); null for every other session. */
  keep: null as Keeper | null,
  /** True while an unlock shows lists that have not changed since they were kept. */
  fromKept: false,
  /** Per chat: the read of it that is under way. */
  syncing: new Map<string, Promise<boolean>>(),
  /** Per message id: what went out, kept until the server has given it a number. */
  outgoing: new Map<string, Pick<KeptMessage, "conv" | "epoch" | "gen" | "ct">>(),
};

/**
 * Why the server closed the socket for good. "session" is its word for a session that ran out (nobody heard from it, or its time is over):
 * nobody signed this person out, so what is kept for the unlock code stays.
 */
export const finalWhy = (reason: string): LockWhy => (reason === "session" ? "expired" : reason === "replaced" ? "replaced" : "kicked");

/** For the tests only: the module's state, so that a test can give it a key and a socket without running a sign-in. */
export const testHooks = { s, watchRecord };

export function configure(api: Api | null, wsUrls: string[] | null, texts: { notifyTitle: (handle: string) => string; callTitle?: (handle: string) => string; lockNotice: (why: LockWhy) => string; unreachable?: () => void }): void {
  s.api = api;
  s.wsUrls = [...(wsUrls ?? [])];
  s.unreachable = texts.unreachable ?? (() => {});
  if (api) api.onUnreachable = () => s.unreachable();
  s.notifyTitle = texts.notifyTitle;
  s.callTitle = texts.callTitle ?? texts.notifyTitle;
  s.lockNotice = texts.lockNotice;
  if (api) api.onUnauthorized = () => lock(s.lockNotice("expired"));
}

/** New addresses of the same server, taken on without ending the session; the open socket stays until it drops. */
export function updateLanes(apiBases: string[], wsUrls: string[]): void {
  s.api?.setBases(apiBases);
  // In place: the socket of a signed-in session holds this very list.
  if (wsUrls.length) s.wsUrls.splice(0, s.wsUrls.length, ...wsUrls);
}

const api = (): Api => {
  if (!s.api) throw new ApiError(0, "network");
  // Showing the signed-in view without a session (the page's code was swapped under it, say) must never look like a working one: sign out for real.
  if (!s.api.token && useChat.getState().phase === "ready") {
    lock(s.lockNotice("expired"));
    throw new ApiError(401, "unauthorized");
  }
  return s.api;
};
const me = () => {
  const m = useChat.getState().me;
  if (!m) throw new ApiError(401, "unauthorized");
  return m;
};
const newId = (): string => toB64(randomBytes(12));
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

// ---------- proof of work ----------
async function pow(action: string, subject: string, onProgress?: OnProgress): Promise<{ id: string; nonces: number[] }> {
  const c = await api().post<Challenge>("/pow/challenge", { action, subject });
  onProgress?.({ step: "pow", fraction: 0, multiplier: c.multiplier });
  const nonces = await solveInWorkers(c, (fraction) => onProgress?.({ step: "pow", fraction, multiplier: c.multiplier }));
  return { id: c.id, nonces };
}

// ---------- session ----------
const wrongPassword = (): ApiError => new ApiError(401, "unauthorized");

const SIGNUP_STEPS = 6;

export async function register(handle: string, password: string, inviteCode: string | undefined, onProgress: OnProgress): Promise<void> {
  const flow = new PasswordFlow(password);
  let kek: Uint8Array | null = null;
  const at = (n: number): OnProgress => (p) => onProgress({ ...p, n, of: SIGNUP_STEPS });
  try {
    const registrationRequest = await flow.startRegistration();
    const solution = await pow("register", canonicalHandle(handle), at(2));
    at(3)({ step: "submit" });
    const start = await api().post<{ regId: string; userId: string; registrationResponse: string }>("/auth/register/start", { handle, inviteCode, pow: solution, registrationRequest });
    at(4)({ step: "derive" });
    const done = await flow.finishRegistration(start.registrationResponse, start.userId);
    kek = done.kek;
    const identity = generateIdentity();
    const mk = newMasterKey();
    const wrappedMK = await wrapMasterKey(mk, kek);
    at(5)({ step: "create" });
    const session = await api().post<SessionPayload>("/auth/register/finish", { regId: start.regId, registrationRecord: done.registrationRecord, publicKey: identity.publicKey, wrappedMK, client: clientInfo() });
    s.password.signedIn();
    await establish(session, mk, identity.seed, at(6));
    s.enrollTicket = session.enrollTicket ?? null;
    patch({ welcome: true, offerCode: true });
  } finally {
    kek?.fill(0);
    flow.wipe();
  }
}

export async function login(handle: string, password: string, onProgress: OnProgress): Promise<void> {
  await warnIfCallElsewhere();
  const flow = new PasswordFlow(password);
  let kek: Uint8Array | null = null;
  try {
    const startLoginRequest = await flow.startLogin();
    const solution = await pow("login", canonicalHandle(handle), onProgress);
    onProgress({ step: "server" });
    const start = await api().post<{ loginId: string; userId: string; loginResponse: string }>("/auth/login/start", { handle, pow: solution, startLoginRequest });
    onProgress({ step: "derive" });
    const done = await flow.finishLogin(start.loginResponse, start.userId);
    // The library cannot open the envelope: the password is wrong (or the handle unknown, which looks the same). Nothing more is sent.
    if (!done) throw wrongPassword();
    kek = done.kek;
    onProgress({ step: "server" });
    tellTakeover(); // this sign-in ends the session of another tab of the browser
    const session = await api().post<SessionPayload>("/auth/login/finish", { loginId: start.loginId, finishLoginRequest: done.finishLoginRequest, keepDevice: s.password.deviceToKeep(), client: clientInfo() });
    const mk = await unwrapMasterKey(session.wrappedMK, kek);
    s.password.signedIn();
    await establish(session, mk, null, onProgress);
    s.enrollTicket = session.enrollTicket ?? null;
    patch({ offerCode: true });
  } finally {
    kek?.fill(0);
    flow.wipe();
  }
}

async function establish(session: SessionPayload, mk: Uint8Array, seed: Uint8Array | null, onProgress: OnProgress, kept?: Kept): Promise<void> {
  const a = api();
  a.token = session.sessionToken;
  s.keep?.lock();
  s.keep = kept ? newKeeper(kept) : null;
  s.mk = mk;
  s.wrappedMK = session.wrappedMK;
  patch({ phase: "busy", me: { userId: session.userId, handle: session.handle, ...(session.alias ? { alias: session.alias } : {}), role: session.role, publicKey: session.publicKey }, notice: null });
  onProgress({ step: "vault" });
  try {
    if (typeof session.serverTime === "number") patch({ clockSkew: session.serverTime - Date.now() });
    if (session.config) applyConfig(session.config);
    else await refreshMe();
    const keep = s.keep;
    const plan = keep ? await keep.plan() : null;
    if (!(kept?.info.epochs && applyEpochs(kept.info.epochs))) await refreshEpochs();
    if (seed) await putRecord("identity", { seed: toB64(seed) });
    if (keep && plan) await loadKeptVault(keep, plan);
    else await loadVault();
    if (!s.seed) throw new ApiError(0, "internal");
    if (publicKeyOf(s.seed) !== session.publicKey) throw new ApiError(0, "internal");
    // A socket of an earlier sign-in that is still winding down must not touch this one: no state, no frames, and above all no "kicked" lock.
    const mine = (): boolean => s.ws === sock;
    let firstOpen = true;
    const sock: ChatSocket = new ChatSocket({
      urls: s.wsUrls.length ? s.wsUrls : [a.base.replace(/^http/, "ws") + "/ws"],
      startIndex: getPreferredWs,
      onRoundFailed: () => s.unreachable(),
      getTicket: () => ticket(a),
      onFrame: (f) => mine() && void onFrame(f),
      onState: (socket) => {
        if (!mine()) return;
        patch({ socket });
        // Every time the socket comes up (first connection, reconnect, the two-hour roll-over) pushes may have been missed: read again.
        if (socket === "open") {
          if (!firstOpen) patch({ awsTick: useChat.getState().awsTick + 1 }); // a push may have been missed while the socket was down
          void resync(!firstOpen);
          callFlow.socketOpened();
          firstOpen = false;
        }
      },
      onFinal: (reason) => {
        if (!mine()) return;
        const why = finalWhy(reason);
        if (why !== "expired") s.signedOutByServer(session.userId);
        lock(s.lockNotice(why));
      },
    });
    s.ws = sock;
    if (keep && plan) await settleKept(keep, plan);
    else {
      await Promise.all([refreshContacts(true), refreshGroups(true), refreshAdmins(true).catch(() => {})]);
      await refreshUsage(true);
      await loadUnread().catch(() => {});
    }
    s.ws.start();
    unlockedNow(); // the server opens the management lock at sign-in too
    patch({ phase: "ready" });
  } catch (e) {
    lock(null);
    throw e;
  }
}

async function ticket(a: Api): Promise<string> {
  const keep = s.keep;
  const commit = keep?.commitBody();
  const r = await a.post<{ ticket: string; lockbox?: { n?: unknown } }>("/auth/ws-ticket", commit ? { lockbox: commit } : {});
  if (keep && typeof r.lockbox?.n === "number") void keep.committed(r.lockbox.n).catch(() => {});
  return r.ticket;
}

// ---------- local data (lockbox/): what a sign-in with a code keeps between unlocks ----------

const newKeeper = (kept: Kept): Keeper =>
  new Keeper(kept, { now: () => Date.now() + useChat.getState().clockSkew, retentionMs: () => useChat.getState().retentionDays * 86_400_000 });

/** For a host whose session outlived a lock of the screen (the app during a call): the data it has just opened again. */
export function attachLocalData(kept: Kept): void {
  s.keep?.lock();
  s.keep = newKeeper(kept);
  if (s.api?.token) void ticket(s.api).catch(() => {}); // only to confirm the share: the live connection is up already
}
/** For a host that hides the chats without ending the session: the keys of the local data go now. */
export function closeLocalData(): void {
  s.keep?.lock();
  s.keep = null;
}

/** One of the lists a sign-in reads: from the local data when an unlock found it unchanged, otherwise from the server, and kept. */
async function readList<T>(path: string, query = ""): Promise<T> {
  const keep = s.keep;
  if (keep && s.fromKept) {
    const kept = await keep.readList<T>(path);
    if (kept) return kept;
  }
  const r = await api().get<T>(path + query);
  keep?.keepList(path, r);
  return r;
}

async function loadKeptVault(keep: Keeper, plan: Plan): Promise<void> {
  const read = async (since: number) => {
    const r = await api().get<{ records: VaultRow[]; seq: number }>(`/vault?since=${since}`);
    await keep.applyVault(r.records, r.seq);
    return r.records;
  };
  if (plan.storageSince !== null) await read(plan.storageSince).then((records) => (plan.full ? openVault(records) : undefined));
  if (plan.full) return;
  await openVault(await keep.vault());
  if (!s.seed && plan.storageSince !== 0) await openVault(await read(0));
}

/** How many chats an unlock reads one by one for their unread counts before it asks the server for all the counts at once. */
const UNLOCK_CHAT_READS = 5;

/** The rest of an unlock: the lists, the unread counts, and which chats can be shown from what is kept. */
async function settleKept(keep: Keeper, plan: Plan): Promise<void> {
  s.fromKept = !plan.people;
  try {
    await Promise.all([refreshContacts(true), refreshGroups(true), refreshAdmins(true).catch(() => {})]);
    const usage = plan.full ? null : await keep.readList<NonNullable<ChatState["usage"]>>("/usage");
    if (usage) patch({ usage });
    else await refreshUsage(true);
  } finally {
    s.fromKept = false;
  }
  let rows = plan.rows;
  let counted = false;
  if (!rows || plan.full) {
    const r = await api().get<{ conversations: { conv: string; kind?: string; lastSeq: number; myRead: number; peerRead: number; unread?: number }[] }>("/conversations");
    counted = true;
    const official = r.conversations.find((c) => c.kind === "official")?.conv;
    patch({ ...(official ? { official } : {}), unread: Object.fromEntries(r.conversations.map((c) => [c.conv, c.unread ?? 0])) });
    rows ??= r.conversations.map((c): ChatRow => [c.conv, c.lastSeq, -1, c.myRead, c.peerRead]);
  }
  const official = rows.find((r) => r[0].startsWith("official:"))?.[0];
  if (official) patch({ official });
  const reads = { ...useChat.getState().reads };
  const behind: ChatRow[] = [];
  for (const row of rows) {
    const [conv, last, rev, , peer] = row;
    if (peer > 0) reads[conv] = Math.max(reads[conv] ?? 0, peer);
    const meta = await keep.chat(conv);
    if (meta && meta.last === last && meta.rev === rev) keep.markCurrent(conv);
    else behind.push(row);
  }
  patch({ reads });
  if (!counted) {
    const unread: Record<string, number> = {};
    const waiting = behind.filter(([, last, , mine]) => last > mine);
    if (waiting.length > UNLOCK_CHAT_READS) await loadUnread().catch(() => {});
    else {
      const ok = await Promise.all(waiting.map(([conv]) => syncChat(keep, conv)));
      if (ok.includes(false)) await loadUnread().catch(() => {});
      else {
        for (const [conv, last, , mine] of rows) unread[conv] = last > mine ? await keep.unread(conv, mine, me().userId) : 0;
        patch({ unread: { ...useChat.getState().unread, ...unread } });
      }
    }
  }
  await keep.settle(plan.rows).catch(() => {});
}

/** Brings what is kept of one chat up to what the server has. False when that was not possible; the caller reads the chat the ordinary way. */
function syncChat(keep: Keeper, conv: string): Promise<boolean> {
  const under = s.syncing.get(conv);
  if (under) return under;
  const work = (async () => {
    const path = `/messages?conv=${encodeURIComponent(conv)}&limit=${CACHE_MAX}`;
    for (let round = 0; round < 3; round++) {
      const missed = keep.missedCount(conv);
      let meta = await keep.chat(conv);
      for (let pages = 0; meta && pages < 10; pages++) {
        const r: HistoryPage = await api().get(`${path}&afterSeq=${meta.last}&sinceRev=${meta.rev}`);
        const official = conv.startsWith("official:");
        if (r.reset || !Array.isArray(r.changed) || typeof r.rev !== "number" || (official && r.changed.length > 0)) {
          meta = null;
          break;
        }
        if (r.changed.length > 0) forgetKept(conv, r.changed);
        const top = r.hasMore && r.messages.length > 0 ? r.messages[r.messages.length - 1].seq : r.lastSeq;
        await keep.append(conv, r.messages.map((w) => ({ ...w, conv })), top, r.rev);
        if (!r.hasMore) break;
        meta = pages === 9 ? null : await keep.chat(conv);
      }
      if (!meta) {
        const r = await api().get<HistoryPage>(path);
        await keep.replaceChat(conv, r.messages.map((w) => ({ ...w, conv })), r.lastSeq, r.rev ?? 0, r.hasMore);
      }
      if (s.keep !== keep) return false;
      if (keep.missedCount(conv) === missed) {
        keep.markCurrent(conv);
        return true;
      }
    }
    return false;
  })()
    .catch(() => false)
    .finally(() => s.syncing.delete(conv));
  s.syncing.set(conv, work);
  return work;
}

/**
 * A chat shown from the local data is compared with the server once the live connection is up: a message that arrived between the unlock's
 * answer and that connection was pushed to nobody. It is shown at once and read again only if the comparison found something.
 */
function verifyChat(keep: Keeper, conv: string): void {
  if (keep.isVerified(conv) || useChat.getState().socket !== "open") return;
  keep.markVerified(conv);
  void (async () => {
    const before = await keep.chat(conv);
    if (!(await syncChat(keep, conv))) return;
    const after = await keep.chat(conv);
    if (s.keep === keep && useChat.getState().activeConv === conv && (before?.last !== after?.last || before?.rev !== after?.rev)) await loadHistory(conv);
  })().catch(() => {});
}

/** Messages that are deleted: the kept copies become markers, and the kept bytes of their pictures and recordings go. */
function forgetKept(conv: string, seqs: readonly number[]): void {
  const keep = s.keep;
  if (!keep) return;
  void keep
    .deleted(conv, seqs)
    .then(async (was) => {
      const ids: string[] = [];
      for (const w of was) {
        if (typeof w.kind === "string") continue;
        const key = keyFor(conv, w.gen);
        if (!key) continue;
        try {
          const p = await decryptMessage(key, epochs(), w.ct, { conv, senderId: w.senderId, clientMsgId: w.clientMsgId, gen: w.gen });
          const id = p.k === "voice" ? p.voice.id : p.k === "image" ? p.image.id : ""; // a sent file's bytes are never kept
          if (id) ids.push(...blobIds(id));
        } catch {
          /* it does not open: its bytes go when room is needed */
        }
      }
      if (ids.length > 0) keep.dropBlobs(conv, ids);
    })
    .catch(() => {});
}
const blobIds = (id: string): string[] => [id, `${id}|thumb`, `${id}|picture`];

/** A message of mine that the server has given a number. */
function keepSent(id: string, seq: number, serverTime: number): void {
  const out = s.outgoing.get(id);
  s.outgoing.delete(id);
  if (out && s.keep && Number.isInteger(seq) && seq > 0) s.keep.live({ ...out, seq, serverTime, senderId: me().userId, clientMsgId: id, role: me().role });
}

/** For sign-in with a short code (codeLock.ts; the Android app has its own): the master key, and signing in with a session the server opened for a code. */
/** The server ended this page's live session: a sign-in elsewhere, a forced sign-out. */
export const onSignedOutByServer = (f: (userId: string) => void): void => {
  s.signedOutByServer = f;
};
export const onSignInGone = (f: (userId: string) => void): void => {
  s.signInGone = f;
};
export const onPasswordSignIn = (hooks: typeof s.password): void => {
  s.password = hooks;
};
/** A call of the sign-in with a code: no session is needed, and a 401 is about the code, not about a session. */
export const unlockRequest = <T>(path: string, body: unknown): Promise<T> => api().request<T>("POST", path, body, { keepSession: true });
/** What lets a registration for a code be made, besides the sign-in's ticket: the account password. */
export type EnrollBy = { password: string };
export async function enrollDevice(make: () => Promise<{ signKey: string; verifier: string; duressVerifier: string; days: number }>, by?: EnrollBy, onProgress?: OnProgress): Promise<{ deviceId: string; share: string; n?: number; expiresAt: number }> {
  // With the password, the message that proves it goes in the same request as the new values: the server checks and replaces in one step.
  let allow: Verification | { enrollTicket: string };
  if (by) allow = await beginVerify(by.password, "device", onProgress);
  else if (s.enrollTicket) allow = { enrollTicket: s.enrollTicket };
  else throw new ApiError(400, "pow_invalid");
  // Only now, with the password proved or a ticket at hand: making the body may replace the keys of the registration there is.
  const body = await make();
  try {
    const r = await api().request<{ deviceId: string; share: string; n?: number; expiresAt: number }>("POST", "/auth/device", { ...body, ...allow }, { keepSession: true });
    s.enrollTicket = null;
    return r;
  } catch (e) {
    // The server no longer takes the ticket (it lasts ten minutes): from here on the password is asked for.
    if ("enrollTicket" in allow && e instanceof ApiError && e.code === "pow_invalid") s.enrollTicket = null;
    throw e;
  }
}
export async function removeDevice(): Promise<void> {
  await api().request("DELETE", "/auth/device", undefined, { keepSession: true });
}
export const masterKey = (): Uint8Array | null => s.mk?.slice() ?? null;
export async function resume(session: SessionPayload, mk: Uint8Array, onProgress: OnProgress = () => {}, kept?: Kept): Promise<void> {
  api().token = session.sessionToken;
  await establish(session, mk, null, onProgress, kept);
}

/**
 * Wipes every key and message from memory and returns to the signed-out view. The session it held is ended on the server too (without waiting,
 * and also as the page is left): nothing here can use it again, so it must not stay alive for the server's idle time.
 */
export function lock(notice: string | null = null): void {
  if (s.api?.token) s.api.endSession(s.api.token);
  s.keep?.lock();
  s.keep = null;
  s.fromKept = false;
  s.syncing.clear();
  s.outgoing.clear();
  cancelWork();
  callFlow.reset(); // the microphone and the peer connection go with the session
  s.ws?.stop();
  s.ws = null;
  for (const b of [s.mk, s.seed]) b?.fill(0);
  for (const { key } of s.contactKeys.values()) key.fill(0);
  for (const m of s.groupKeys.values()) for (const k of m.values()) k.fill(0);
  s.mk = s.seed = null;
  s.epochs = null;
  s.nextEpoch = 0;
  s.fav = null;
  s.versions.clear();
  s.contactKeys.clear();
  s.groupKeys.clear();
  s.lastSeq.clear();
  s.configAt = 0;
  s.enrollTicket = null;
  s.tombs.clear();
  s.goneConvs.clear();
  s.loadGen.clear();
  s.sentRead.clear();
  clearReadWaits();
  s.peerAsked.clear();
  s.readAt.clear();
  s.autoBusy.clear();
  s.retried.clear();
  s.busyTried.clear();
  s.resend.clear();
  forgetCallRecords();
  for (const timer of s.sendTimers.values()) clearTimeout(timer);
  s.sendTimers.clear();
  stopVoice();
  for (const b of s.voice.values()) b.fill(0);
  s.voice.clear();
  for (const url of s.images.values()) URL.revokeObjectURL(url);
  s.images.clear();
  s.imageLoads.clear();
  if (s.api) s.api.token = null;
  reset(notice);
}

export async function logout(): Promise<void> {
  try {
    await s.api?.post("/auth/logout");
    if (s.api) s.api.token = null; // ended: lock() need not end it again
  } catch {
    /* the session is dropped locally either way */
  }
  lock(null);
}

/** Tells the server the user is active (at most once a minute), so its idle timer keeps running. */
export function touch(call?: { id: string; with: string[]; relay: boolean } | null): void {
  const t = Date.now();
  if (!s.api?.token) return;
  // `call` says which call this page is in (null: it left it), for the administrator's list of calls; a change of call is sent at once.
  const changed = call !== undefined && (call?.id ?? null) !== s.reportedCall;
  if (!changed && t - s.lastTouch < 60_000) return;
  s.lastTouch = t;
  if (call !== undefined) s.reportedCall = call?.id ?? null;
  void s.api.post("/session/touch", call === undefined ? undefined : { call }).catch(() => {});
}

// ---------- own account ----------
/** The configuration is read again on a reconnect only if it was not applied in the last half minute (a flapping connection must not ask every time). */
const CONFIG_FRESH_MS = 30_000;

/**
 * A message sent over the socket that nothing has answered for this long is shown as failed. The answer may only have been lost (the socket dropped, the
 * server was slow), so the person is offered "send again", which is safe: the server knows the message by its id and stores it once. If the answer
 * comes after all, the message turns into a sent one by itself.
 */
const SEND_TIMEOUT_MS = 15_000;
/** After a "busy" answer a message is sent again once, after this wait plus up to BUSY_JITTER_MS of chance, so that many people do not come back together. */
const BUSY_RETRY_MS = 1_500;
const BUSY_JITTER_MS = 1_500;
const busyPause = (): Promise<void> => new Promise((done) => setTimeout(done, BUSY_RETRY_MS + (randomBytes(2).reduce((n, b) => n * 256 + b, 0) / 65535) * BUSY_JITTER_MS));

function clearSendTimer(id: string): void {
  const timer = s.sendTimers.get(id);
  if (timer === undefined) return;
  clearTimeout(timer);
  s.sendTimers.delete(id);
}

/** Starts (or restarts) the wait for the server's answer to a message that went out over the socket. */
function armSendTimer(conv: string, id: string): void {
  clearSendTimer(id);
  s.sendTimers.set(
    id,
    setTimeout(() => {
      s.sendTimers.delete(id);
      const m = useChat.getState().messages[conv]?.find((x) => x.id === id && x.mine);
      if (m && m.status === "sending") addMessage(conv, { ...m, status: "failed" });
    }, SEND_TIMEOUT_MS),
  );
}

/** Applies what the server says this account may do, and its limits (sign-in answer, `GET /me` and the "account" notice all carry the same object). */
export function applyConfig(c: Partial<ServerConfig> | null | undefined): void {
  if (!c) return;
  const l = c.limits;
  const number = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
  patch({
    // Only the server says who may do what: a missing part is nothing, never what an earlier answer said (a title taken away must take the pages with it).
    title: typeof c.title === "string" ? c.title : "",
    permissions: Array.isArray(c.permissions) ? c.permissions.filter((p): p is string => typeof p === "string") : [],
    account: {
      contactsBlocked: c.contactsBlocked === true,
      globalContactsBlocked: c.globalContactsBlocked === true,
      // A server that does not say keeps the door open; the server refuses anyway and the reason is shown.
      canAddContacts: c.canAddContacts !== false,
      // Calling is off unless the server says so (an older server does not say).
      canCall: c.canCall === true,
      canConference: c.canConference === true,
    },
    // the microphone and picture buttons are not shown while the administrator has files switched off
    filesOff: c.files?.enabled === false,
    ...(number(l?.retentionDays) ? { retentionDays: l.retentionDays } : {}),
    ...(number(l?.groupMax) ? { groupMax: Math.min(GROUP_MAX, l.groupMax) } : {}),
    ...(number(l?.voiceMaxSec) ? { voiceMaxSec: l.voiceMaxSec } : {}),
    ...(number(l?.messageMaxChars) ? { messageMaxChars: l.messageMaxChars } : {}),
  });
  s.configAt = Date.now();
}

/** `GET /me`: the account's configuration. Called at sign-in when the answer lacks it, after a reconnect, and after a refusal that names a switch. */
export async function refreshMe(): Promise<void> {
  const r = await api().get<{ alias?: string; config?: Partial<ServerConfig> }>("/me");
  const mine = useChat.getState().me;
  // A code name is set by an administrator without telling me: it shows up here the next time the account is read.
  if (mine && (mine.alias ?? "") !== (r.alias ?? "")) patch({ me: { ...mine, alias: r.alias || undefined } });
  applyConfig(r.config);
}

/**
 * `GET /admins`: every administrator's title by user id, for the badge. Messages, contacts and group members carry only the class (`role`), never the title.
 * A failure keeps what is known; a title is only ever compared (never shown as it came), so an unknown one cannot do harm.
 */
/** `eventual`: the sign-in sync, where nothing has just been written, may be read with eventual consistency (half the cost on the server). */
export async function refreshAdmins(eventual = false): Promise<void> {
  const r = await readList<{ admins?: { userId?: unknown; handle?: unknown; title?: unknown; starter?: unknown }[] }>("/admins", eventual ? "?eventual=1" : "");
  const admins: Record<string, string> = Object.create(null);
  const adminList: { userId: string; handle: string; starter?: boolean }[] = [];
  for (const x of Array.isArray(r.admins) ? r.admins : []) {
    if (typeof x?.userId !== "string") continue;
    admins[x.userId] = typeof x.title === "string" ? x.title : "";
    if (typeof x.handle === "string") adminList.push({ userId: x.userId, handle: x.handle, ...(x.starter === true ? { starter: true } : {}) });
  }
  patch({ admins, adminList });
}

// ---------- epochs and vault ----------
interface EpochsWire {
  current: number;
  next: number;
  epochs: { id: number; constant: string }[];
  favorite: { current: number; epochs: { id: number; constant: string }[] };
}
/** False when `v` is not what `GET /epochs` answers. */
function applyEpochs(v: unknown): boolean {
  const r = v as EpochsWire;
  if (!r || !Array.isArray(r.epochs) || !Array.isArray(r.favorite?.epochs)) return false;
  s.epochs = toEpochs(r.epochs, r.current);
  s.nextEpoch = r.next;
  s.fav = { current: r.favorite.current, constants: new Map(r.favorite.epochs.map((e) => [e.id, e.constant])) };
  return true;
}
export async function refreshEpochs(): Promise<void> {
  applyEpochs(await api().get<EpochsWire>("/epochs"));
}
const epochs = (): Epochs => {
  if (!s.epochs) throw new ApiError(0, "internal");
  return s.epochs;
};

async function putRecord(id: string, value: unknown, fileId?: string): Promise<void> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const base = s.versions.get(id) ?? 0;
    const ciphertext = await sealRecord(s.mk!, me().userId, id, base + 1, value);
    try {
      const r = await api().put<{ version: number }>(`/vault/${encodeURIComponent(id)}`, { baseVersion: base, ciphertext, ...(fileId ? { fileId } : {}) });
      s.versions.set(id, r.version);
      s.keep?.keepRecord(id, r.version, ciphertext);
      return;
    } catch (e) {
      if (!(e instanceof ApiError) || e.code !== "conflict" || attempt === 1) throw e;
      s.versions.set(id, Number(e.extra.version ?? 0));
    }
  }
}

async function deleteRecord(id: string): Promise<void> {
  await api().del(`/vault/${encodeURIComponent(id)}`);
  s.versions.delete(id);
  s.keep?.dropRecord(id);
}

async function loadVault(): Promise<void> {
  await openVault((await api().get<{ records: VaultRow[] }>("/vault?since=0")).records);
}

async function openVault(records: VaultRow[]): Promise<void> {
  const userId = me().userId;
  const favorites: Favorite[] = [];
  for (const rec of records) {
    if (rec.deleted) continue;
    s.versions.set(rec.id, rec.version);
    try {
      const v = await openRecord<Record<string, unknown>>(s.mk!, userId, rec.id, rec.version, rec.ciphertext);
      if (rec.id === "identity") s.seed = fromB64(String(v.seed));
      else if (rec.id === "settings") {
        if (v.lang === "zh" || v.lang === "en") setLang(v.lang);
        if (typeof v.sound === "boolean") patch({ sound: v.sound });
        if (typeof v.notifyDismissed === "boolean") patch({ notifyDismissed: v.notifyDismissed });
      }
      else if (rec.id.startsWith("contact:")) s.contactKeys.set(rec.id.slice(8), { key: fromB64(String(v.key)), convId: String(v.convId), nick: typeof v.nick === "string" ? cleanNick(v.nick) || undefined : undefined });
      else if (rec.id.startsWith("group:")) {
        const keys = new Map<number, Uint8Array>();
        for (const [gen, k] of Object.entries(v.keys as Record<string, string>)) keys.set(Number(gen), fromB64(k));
        s.groupKeys.set(rec.id.slice(6), keys);
      } else if (rec.id.startsWith("fav:")) {
        // fav:<favourite epoch>:<id>: the epoch in the record id says which constant it was sealed under, without opening it.
        const tag = /^fav:(\d+):(.+)$/.exec(rec.id);
        if (tag) {
          const fav = await readFavorite(Number(tag[1]), tag[2], v);
          if (!s.goneConvs.has(fav.conv)) favorites.push(fav);
        }
      }
    } catch {
      /* a record that does not open is skipped, never fatal */
    }
  }
  patch({ favorites: favorites.sort((a, b) => b.savedAt - a.savedAt) });
}

interface FavoriteRecord {
  conv?: unknown;
  from?: unknown;
  time?: unknown;
  savedAt?: unknown;
  gen?: unknown;
  sealed?: unknown;
  text?: unknown;
  kind?: unknown;
  ms?: unknown;
  w?: unknown;
  h?: unknown;
  t?: unknown;
  size?: unknown;
}

/** A favourite from the vault: its text opens only while the favourite epoch it was sealed under still exists. */
async function readFavorite(epoch: number, id: string, v: FavoriteRecord): Promise<Favorite> {
  const kind = v.kind === "voice" || v.kind === "image" || v.kind === "file" || v.kind === "note" ? v.kind : "text";
  const base: Omit<Favorite, "text"> = {
    id, conv: String(v.conv ?? ""), from: String(v.from ?? ""), time: Number(v.time) || 0, savedAt: Number(v.savedAt) || 0, gen: epoch, kind,
    ...(kind === "voice" ? { ms: Number(v.ms) || 0 } : {}),
    ...(kind === "file" ? { size: Number(v.size) || 0 } : {}),
    ...(kind === "image" ? { w: Number(v.w) || 1, h: Number(v.h) || 1, ...(Number(v.t) > 0 ? { t: Number(v.t) } : {}) } : {}),
  };
  const constant = s.fav?.constants.get(epoch);
  if (typeof v.sealed === "string" && constant !== undefined && s.mk) {
    try {
      const text = await openFavoriteText(s.mk, { gen: epoch, constant }, me().userId, id, epoch, v.sealed);
      return { ...base, text: kind === "file" ? cleanFileName(text) : text };
    } catch {
      /* it does not open: shown as destroyed */
    }
  }
  return { ...base, text: null };
}

/** `fileId` is the upload of a voice message, picture or file saved with the favourite (protocol 10a); the record claims it. */
async function putFavorite(f: Favorite, fileId?: string): Promise<void> {
  const constant = s.fav?.constants.get(s.fav.current);
  if (f.text === null || !s.fav || constant === undefined || !s.mk) return;
  const archive = { gen: s.fav.current, constant };
  // A picture or recording seals an empty text: it is what shows whether the favourite epoch is still there (null text = destroyed).
  const sealed = await sealFavoriteText(s.mk, archive, me().userId, f.id, f.text);
  await putRecord(
    `fav:${archive.gen}:${f.id}`,
    { conv: f.conv, from: f.from, time: f.time, savedAt: f.savedAt, sealed, kind: f.kind ?? "text", ...(f.ms !== undefined ? { ms: f.ms } : {}), ...(f.w !== undefined ? { w: f.w, h: f.h } : {}), ...(f.t !== undefined ? { t: f.t } : {}), ...(f.size !== undefined ? { size: f.size } : {}) },
    fileId,
  );
}

// ---------- contacts ----------
interface WireRequest {
  id: string;
  status: string;
  createdAt: number;
  /** Set by the server for the starting contact with the first active admin; the new user's client accepts it at once. */
  auto?: boolean;
  /** Made with a contact card: it can be accepted whatever the contact switches say. */
  viaCard?: boolean;
  from: { userId: string; handle: string; aliased?: boolean; publicKey: string; role?: string };
  to: { userId: string; handle: string; aliased?: boolean; publicKey: string; role?: string };
  kx: string | null;
}

export async function refreshContacts(eventual = false): Promise<void> {
  const myId = me().userId;
  const reqs = (await readList<{ requests: WireRequest[] }>("/contacts/requests")).requests;
  for (const r of reqs) {
    if (r.from.userId === myId && r.status === "accepted" && r.kx) {
      try {
        const key = await unwrapKey(s.seed!, r.kx, KX_EPOCHS);
        const convId = (await api().get<{ contacts: { userId: string; convId: string }[] }>("/contacts")).contacts.find((c) => c.userId === r.to.userId)?.convId;
        if (convId) {
          await saveContactKey(r.to.userId, r.to.handle, convId, key);
          await api().post("/contacts/ack", { requestId: r.id });
        }
      } catch {
        /* the key exchange cannot be opened (retired epoch); the contact stays without a key */
      }
    }
  }
  const list = (await readList<{ contacts: { userId: string; handle: string; aliased?: boolean; alias?: string; role: string; convId: string; deleted?: boolean; lastAt?: number }[] }>("/contacts", eventual ? "?eventual=1" : "")).contacts;
  // The server says when each chat last had a message, which orders the list.
  for (const c of list) noteActive(c.convId, c.lastAt ?? 0);
  const contacts: Contact[] = list.map((c) => ({ ...c, key: s.contactKeys.get(c.userId)?.key ?? null, nick: s.contactKeys.get(c.userId)?.nick }));
  // A key saved before the server confirmed the contact has no conversation id yet; now that it is known it is written down.
  for (const c of contacts) {
    const k = s.contactKeys.get(c.userId);
    if (k && !c.deleted && k.convId !== c.convId) await saveContactKey(c.userId, c.handle, c.convId, k.key).catch(() => {});
  }
  const requests: RequestItem[] = reqs
    .filter((r) => r.status === "pending" && !r.auto)
    .map((r) => ({
      id: r.id,
      direction: r.to.userId === myId ? "in" : "out",
      status: r.status,
      user: r.to.userId === myId ? r.from : r.to,
      createdAt: r.createdAt,
      viaCard: r.viaCard === true,
    }));
  const before = useChat.getState().contacts.map((c) => c.convId);
  patch({ contacts, requests });
  forgetChats(before.filter((id) => !contacts.some((c) => c.convId === id)));
  // The starting contact with the admin: accepting it creates the chat key and wraps it to the admin, who picks it up on their next sign-in.
  for (const r of reqs) {
    if (!(r.auto && r.status === "pending" && r.to.userId === myId) || s.autoBusy.has(r.id)) continue;
    s.autoBusy.add(r.id);
    try {
      await acceptRequest(r.id);
    } catch {
      /* it is retried the next time contacts are refreshed */
    } finally {
      s.autoBusy.delete(r.id);
    }
  }
}

async function saveContactKey(userId: string, handle: string, convId: string, key: Uint8Array): Promise<void> {
  const nick = s.contactKeys.get(userId)?.nick; // rewriting the record must not lose the nickname
  s.contactKeys.set(userId, { key, convId, nick });
  await putRecord(`contact:${userId}`, { key: toB64(key), convId, handle, ...(nick ? { nick } : {}) });
}

/** Gives a contact a private nickname (at most NICK_MAX characters; empty clears it). Only the contact's record in this person's encrypted storage changes. */
export async function setContactNick(userId: string, text: string): Promise<void> {
  const k = s.contactKeys.get(userId);
  const c = useChat.getState().contacts.find((x) => x.userId === userId);
  if (!k || !c) throw new Error("no contact record");
  const nick = cleanNick(text) || undefined;
  await putRecord(`contact:${userId}`, { key: toB64(k.key), convId: k.convId, handle: c.handle, ...(nick ? { nick } : {}) });
  k.nick = nick;
  patch({ contacts: useChat.getState().contacts.map((x) => (x.userId === userId ? { ...x, nick } : x)) });
}

/** The refusals that mean the page's idea of "may I add contacts" is out of date: it is read again. */
const SWITCH_REASONS = new Set(["contacts_disabled", "self_blocked", "peer_blocked"]);
const staleSwitches = (e: unknown): void => {
  if (e instanceof ApiError && e.status === 403 && typeof e.extra.reason === "string" && SWITCH_REASONS.has(e.extra.reason)) void refreshMe().catch(() => {});
};

export async function requestContact(handle: string, onProgress: OnProgress): Promise<void> {
  const solution = await pow("contact", canonicalHandle(handle), onProgress);
  onProgress({ step: "server" });
  try {
    await api().post("/contacts/request", { toHandle: handle, pow: solution });
  } catch (e) {
    staleSwitches(e);
    throw e;
  }
  await refreshContacts();
}

/**
 * Taps an active contact card: the subject's current handle (they may have renamed), the usual work, then the request with the card's id.
 * It works whatever the contact switches say. On success the card shows as used at once; the server's `updated` frame confirms it.
 */
/** `POST /users/lookup`: the usual work, then the account with exactly this name. A name that does not exist is `404 not_found` with `reason: "handle"`. */
export async function lookupUser(handle: string, onProgress?: OnProgress): Promise<{ userId: string; handle?: string; role?: string }> {
  const solution = await pow("lookup", canonicalHandle(handle), onProgress);
  return api().post("/users/lookup", { handle, pow: solution });
}

/** A card the server says is dead (revoked, or the two are contacts already, or the subject is gone) shows as revoked at once, with the reason. */
const CARD_DEAD = new Set(["revoked_by_admin", "already_contacts", "account_deleted"]);
function cardRefused(m: Msg, e: unknown): void {
  const conv = useChat.getState().official;
  if (!conv || !(e instanceof ApiError)) return;
  const reason = typeof e.extra.reason === "string" ? e.extra.reason : "";
  if ((e.status === 409 && reason === "already_contacts") || (e.status === 403 && CARD_DEAD.has(reason))) {
    updateOfficial(conv, m.seq, "card", { ...m.data, state: "revoked", reason });
    if (reason === "already_contacts") void refreshContacts().catch(() => {});
  } else if (e.status === 409 && reason === "used") updateOfficial(conv, m.seq, "card", { ...m.data, state: "used" });
}

export async function requestViaCard(m: Msg, onProgress: OnProgress): Promise<void> {
  const card = m.kind === "card" ? parseCard(m.data) : null;
  if (!card || m.seq <= 0) throw new ApiError(0, "bad_request");
  const who = await api().get<{ handle?: string; deleted?: boolean }>(`/users/${encodeURIComponent(card.subjectId)}`);
  // A subject whose account is gone has no handle to ask for; the card is as good as dead.
  if (who.deleted || typeof who.handle !== "string" || !who.handle) throw new ApiError(404, "not_found", { reason: "handle" });
  // The subject is named by user id: the holder of a card must not need (or be told) the real username of somebody who has a code name.
  const solution = await pow("contact", card.subjectId, onProgress);
  onProgress({ step: "server" });
  try {
    await api().post("/contacts/request", { toUserId: card.subjectId, pow: solution, cardId: card.cardId });
  } catch (e) {
    cardRefused(m, e);
    throw e;
  }
  const conv = useChat.getState().official;
  if (conv) updateOfficial(conv, m.seq, "card", { ...m.data, state: "used" });
  await refreshContacts();
}

export async function acceptRequest(requestId: string): Promise<void> {
  const reqs = (await api().get<{ requests: WireRequest[] }>("/contacts/requests")).requests;
  const r = reqs.find((x) => x.id === requestId);
  if (!r) throw new ApiError(404, "not_found");
  // The key goes into the vault before the server hears of it, so no exit in between can leave a contact nobody can open. A second try
  // reuses the same key, which makes the whole step safe to repeat.
  const key = s.contactKeys.get(r.from.userId)?.key ?? randomBytes(32);
  await saveContactKey(r.from.userId, r.from.handle, s.contactKeys.get(r.from.userId)?.convId ?? "", key);
  const kx = await wrapKey(r.from.publicKey, key, KX_EPOCHS);
  let convId: string;
  try {
    convId = (await api().post<{ convId: string }>("/contacts/accept", { requestId, kx })).convId;
  } catch (e) {
    staleSwitches(e);
    throw e;
  }
  await saveContactKey(r.from.userId, r.from.handle, convId, key);
  await refreshContacts();
}

export async function declineRequest(requestId: string): Promise<void> {
  await api().post("/contacts/decline", { requestId });
  await refreshContacts();
}

export async function removeContact(userId: string): Promise<void> {
  await api().post("/contacts/remove", { userId });
  forgetContact(userId);
  // The server has already marked both people's saved copies deleted; this call only makes sure of it and drops the remembered version.
  await deleteRecord(`contact:${userId}`).catch(() => {});
  await refreshContacts();
}

/**
 * Destroys what this device holds of the chat with a contact who was removed (by this person or by the other one): the key is zeroed,
 * what was loaded of the chat and the favourites made from it are dropped. The saved copy of the key in the vault is the server's to
 * delete (it does so for both people when a contact is removed); a new chat starts from nothing, so it is not touched here.
 */
function forgetContact(userId: string): void {
  const st = useChat.getState();
  const convId = s.contactKeys.get(userId)?.convId || st.contacts.find((c) => c.userId === userId)?.convId || "";
  s.contactKeys.get(userId)?.key.fill(0);
  s.contactKeys.delete(userId);
  s.versions.delete(`contact:${userId}`);
  s.keep?.dropRecord(`contact:${userId}`);
  if (!convId) return;
  s.keep?.dropChat(convId);
  dropCached(convId);
  s.sentRead.delete(convId);
  clearReadWait(convId);
  s.tombs.delete(convId);
  s.goneConvs.add(convId);
  const messages = { ...useChat.getState().messages };
  delete messages[convId]; // even a message still being sent
  patch({ messages, favorites: useChat.getState().favorites.filter((f) => f.conv !== convId) });
}

// ---------- messages ----------
const keyFor = (conv: string, gen: number): Uint8Array | null => {
  const g = s.groupKeys.get(conv);
  if (g) return g.get(gen) ?? null;
  const peer = useChat.getState().contacts.find((c) => c.convId === conv);
  if (peer) return s.contactKeys.get(peer.userId)?.key ?? null;
  for (const c of s.contactKeys.values()) if (c.convId === conv) return c.key;
  return null;
};
const currentGen = (conv: string): number => useChat.getState().groups.find((g) => g.id === conv)?.gen ?? 0;

/** What is left of a deleted message: who and when, nothing else. It is told apart by its sequence number. */
const marker = (m: Pick<Msg, "seq" | "senderId" | "role" | "time" | "mine">): Msg => ({
  id: `deleted:${m.seq}`,
  seq: m.seq,
  senderId: m.senderId,
  role: m.role,
  time: m.time,
  mine: m.mine,
  payload: null,
  deleted: true,
  status: "sent",
});

async function toMsg(w: WireMessage, mine: boolean): Promise<Msg> {
  if (w.deleted || s.tombs.get(w.conv)?.has(w.seq)) return marker({ seq: w.seq, senderId: w.senderId, role: w.role, time: w.serverTime, mine });
  // An official message is plain and has no key, no epoch and no client id: it is never opened, only shown.
  if (typeof w.kind === "string") {
    return { id: `official:${w.seq}`, seq: w.seq, senderId: w.senderId, role: w.role, time: w.serverTime, mine: false, payload: null, kind: w.kind, data: isRecord(w.data) ? w.data : {}, status: "sent" };
  }
  let payload: Payload | null = null;
  let lost: Msg["lost"];
  const epoch = epochOfCiphertext(w.ct) ?? undefined;
  const key = keyFor(w.conv, w.gen);
  if (epoch !== undefined && !s.epochs?.labels.has(epoch) && epoch < s.nextEpoch) {
    lost = "destroyed"; // the server destroyed that epoch's constant: nothing can open it any more
  } else if (key) {
    const binding: Binding = { conv: w.conv, senderId: w.senderId, clientMsgId: w.clientMsgId, gen: w.gen };
    try {
      const p = await decryptMessage(key, epochs(), w.ct, binding);
      payload = p.k === "text" ? { ...p, text: stripControls(p.text) } : p;
      // The caller's record of a call that is still on here: its `end` did not reach me, and this does.
      if (!mine && p.k === "call" && p.call.id) callFlow.onRecord(w.senderId, p.call.id);
    } catch {
      lost = "unverified";
    }
  } else {
    lost = "unverified";
  }
  return { id: w.clientMsgId, seq: w.seq, senderId: w.senderId, role: w.role, time: w.serverTime, mine, payload, epoch, gen: w.gen, lost, status: "sent" };
}

/**
 * Whether this chat is on screen: the contacts part is showing, this chat is open in it and the page is visible. A window beside another one
 * still shows it, so the unread badge does not count messages that arrive meanwhile.
 */
export function isShowing(conv: string | null): boolean {
  if (!conv || document.hidden) return false;
  const st = useChat.getState();
  return st.section === "contacts" && st.activeConv === conv;
}

/**
 * Whether a person is reading this chat right now: it is on screen, the window has focus and the privacy cover is not up. Only then may a read
 * receipt go out; a chat that is merely visible (window without focus) sends none until focus returns.
 */
export function isLooking(conv: string | null): boolean {
  return isShowing(conv) && document.hasFocus() && !document.documentElement.hasAttribute("data-covered");
}

/** Returns true when the message was not in the list yet. */
function addMessage(conv: string, msg: Msg): boolean {
  if (msg.mine && msg.status !== "sending") clearSendTimer(msg.id); // answered (sent or failed): nothing left to wait for
  const st = useChat.getState();
  const list = st.messages[conv] ?? [];
  const i = list.findIndex((m) => m.id === msg.id && m.senderId === msg.senderId);
  const next = i >= 0 ? list.map((m, j) => (j === i ? msg : m)) : [...list, msg];
  next.sort((a, b) => (a.seq || Infinity) - (b.seq || Infinity) || a.time - b.time);
  patch({ messages: { ...st.messages, [conv]: next } });
  noteActive(conv, msg.time);
  // On screen means no badge (isShowing); a read receipt additionally needs focus (markRead). Anything else leaves it unread (and rings).
  if (i < 0 && !msg.mine && !isShowing(conv)) {
    patch({ unread: { ...useChat.getState().unread, [conv]: (st.unread[conv] ?? 0) + 1 } });
    // "@name " in a group message to me turns that group's badge red.
    const me = st.me;
    if (me && msg.payload?.k === "text" && !st.contacts.some((c) => c.convId === conv) && (mentionsHandle(msg.payload.text, me.handle) || (!!me.alias && mentionsHandle(msg.payload.text, me.alias)))) {
      patch({ mentions: { ...useChat.getState().mentions, [conv]: true } });
    }
    notifyIncoming(conv);
  }
  if (i < 0 && !msg.mine) markRead(conv);
  // A chat that is not open keeps only its newest messages.
  if (useChat.getState().activeConv !== conv) trimConversation(conv);
  return i < 0;
}

/** How long the message from another chat stays over the open one. */
export const POPUP_MS = 5000;

/** Shows a message that arrived in another chat while one is open (without a chat open, the list's badges already say it). A newer one takes its place. */
function popUp(conv: string, msg: Msg): void {
  const st = useChat.getState();
  if (document.hidden || st.section !== "contacts" || !st.activeConv || st.activeConv === conv) return;
  const popup = { conv, msg };
  patch({ popup });
  setTimeout(() => {
    if (useChat.getState().popup === popup) patch({ popup: null });
  }, POPUP_MS);
}

/** Remembers the newest message time of a conversation (the contact list is ordered by it). */
function noteActive(conv: string, time: number): void {
  const cur = useChat.getState().lastActive;
  if ((cur[conv] ?? 0) < time) patch({ lastActive: { ...cur, [conv]: time } });
}

/**
 * What the server counts as unread: messages other people wrote after my read position that have not expired or been deleted (never my own; at
 * most 100, shown as "99+"). One request covers every conversation. The server's number replaces the local one, so a deletion lowers the badge.
 */
async function loadUnread(): Promise<void> {
  const started = Date.now();
  const r = await api().get<{ conversations: { conv: string; kind?: string; unread?: number }[] }>("/conversations");
  const official = r.conversations.find((c) => c.kind === "official")?.conv;
  if (official && useChat.getState().official !== official) patch({ official });
  const st = useChat.getState();
  const looking = isShowing(st.activeConv) ? st.activeConv : null;
  const unread = { ...st.unread };
  const mentions = { ...st.mentions };
  for (const c of r.conversations) {
    // A server that does not count (older version) leaves the badge as it is rather than a guess.
    if (typeof c.unread !== "number") continue;
    // A read position sent after this request began is not in its answer: the number is stale, the local one (already lowered) stands.
    if ((s.readAt.get(c.conv) ?? 0) >= started && c.unread > (unread[c.conv] ?? 0)) continue;
    unread[c.conv] = c.conv === looking ? 0 : c.unread;
    if (unread[c.conv] === 0) mentions[c.conv] = false;
  }
  patch({ unread, mentions });
}

/** A page of older history: small, so a chat costs the server little; more come as the reader scrolls up. */
const PAGE = 20;
/** A chat keeps at most this many of its newest messages once it is left (and while it is not the open one). */
export const CACHE_MAX = 50;
interface HistoryPage {
  messages: WireMessage[];
  lastSeq: number;
  hasMore: boolean;
  peerRead?: number;
  /** How often messages of the chat were deleted or changed; with `sinceRev` in the request, which ones since, or that this is no longer known. */
  rev?: number;
  changed?: number[];
  reset?: boolean;
}

function wipeVoiceId(id: string): void {
  stopVoiceIf(id);
  s.voice.get(id)?.fill(0);
  s.voice.delete(id);
}
/** A picture is told apart by who sent it and the id the sender gave the message, which the optimistic and the stored message share. */
export const imageKey = (m: Pick<Msg, "senderId" | "id">): string => `${m.senderId}.${m.id}`;
function wipeImage(m: Msg): void {
  for (const key of [imageKey(m), "thumb:" + imageKey(m)]) {
    const url = s.images.get(key);
    if (url) URL.revokeObjectURL(url);
    s.images.delete(key);
    s.imageLoads.delete(key);
  }
}
const wipeVoice = (m: Msg): void => {
  if (m.payload?.k === "voice" && m.payload.voice.id) wipeVoiceId(m.payload.voice.id);
  if (m.payload?.k === "image") wipeImage(m);
};

/**
 * Puts `incoming` in place of the cached messages that `keep` does not keep. Nothing is appended: a message that was cached and is gone from the
 * answer (deleted, expired) is gone from the cache too. A message that is deleted now but was readable in the cache loses its recording (a favourite stays).
 * Does not touch unread counts, chimes or notifications: those belong to messages that arrive, not to messages that are read again.
 */
function replaceRange(conv: string, incoming: Msg[], keep: (m: Msg) => boolean): void {
  const st = useChat.getState();
  const cur = st.messages[conv] ?? [];
  const tomb = s.tombs.get(conv);
  const fresh = incoming.map((m) => (!m.deleted && m.seq > 0 && tomb?.has(m.seq) ? marker(m) : m));
  const bySeq = new Map(fresh.filter((m) => m.seq > 0).map((m) => [m.seq, m]));
  const seen = new Set(fresh.map((m) => `${m.senderId}.${m.id}`));
  const kept: Msg[] = [];
  for (const m of cur) {
    const now = m.seq > 0 ? bySeq.get(m.seq) : undefined;
    if (keep(m) && !now && !seen.has(`${m.senderId}.${m.id}`)) {
      kept.push(m);
      continue;
    }
    if (!now || now.deleted) wipeVoice(m);
  }
  const next = [...kept, ...fresh].sort((a, b) => (a.seq || Infinity) - (b.seq || Infinity) || a.time - b.time);
  patch({ messages: { ...st.messages, [conv]: next } });
  const newest = fresh.reduce((n, m) => Math.max(n, m.time), 0);
  if (newest > 0) noteActive(conv, newest);
}

/** Cuts a chat down to its newest messages; what was cut is still on the server, so "load earlier" is offered again. */
function trimConversation(conv: string): void {
  const st = useChat.getState();
  const cur = st.messages[conv];
  if (!cur) return;
  const seqs = cur.filter((m) => m.seq > 0).map((m) => m.seq).sort((a, b) => b - a);
  if (seqs.length <= CACHE_MAX) return;
  const cutoff = seqs[CACHE_MAX - 1];
  const next = cur.filter((m) => m.seq === 0 || m.seq >= cutoff);
  for (const m of cur) if (m.seq > 0 && m.seq < cutoff) wipeVoice(m);
  patch({ messages: { ...st.messages, [conv]: next }, olderMore: { ...st.olderMore, [conv]: true } });
}

/** Forgets everything loaded for a chat except what is still being sent; the next time it is opened it loads from the server again. */
function dropCached(conv: string): void {
  const st = useChat.getState();
  s.loadGen.set(conv, (s.loadGen.get(conv) ?? 0) + 1);
  s.lastSeq.delete(conv);
  const cur = st.messages[conv];
  if (!cur) return;
  for (const m of cur) if (m.seq > 0) wipeVoice(m);
  const pending = cur.filter((m) => m.seq === 0);
  const messages = { ...st.messages };
  if (pending.length > 0) messages[conv] = pending;
  else delete messages[conv];
  const olderMore = { ...st.olderMore };
  delete olderMore[conv];
  patch({ messages, olderMore });
}

/**
 * Reads the newest page of a chat and makes it the whole cache (older pages that were loaded go). Called when the chat is opened, after the
 * socket reconnects, and when a gap in the sequence shows that something was missed. A slower, older answer never overwrites a newer one.
 */
export async function loadHistory(conv: string): Promise<void> {
  const token = s.api?.token ?? null;
  const myId = me().userId;
  const gen = (s.loadGen.get(conv) ?? 0) + 1;
  s.loadGen.set(conv, gen);
  const keep = s.keep;
  let r: HistoryPage | null = null;
  if (keep && (keep.isCurrent(conv) || (await syncChat(keep, conv)))) {
    const kept = await keep.newest(conv, CACHE_MAX).catch(() => null);
    if (kept) {
      r = { messages: kept.messages, lastSeq: kept.last, hasMore: kept.hasMore };
      verifyChat(keep, conv);
    }
  }
  r ??= await api().get<HistoryPage>(`/messages?conv=${encodeURIComponent(conv)}&limit=${CACHE_MAX}`);
  const incoming = await Promise.all(r.messages.map((w) => toMsg({ ...w, conv }, w.senderId === myId)));
  if (!token || s.api?.token !== token || s.loadGen.get(conv) !== gen) return;
  replaceRange(conv, incoming, (m) => m.seq === 0 || m.seq > r.lastSeq);
  for (const m of incoming) if (m.payload?.k === "call" && m.payload.call.id) retireCallNote(conv, m.payload.call.id);
  // A declined request that was missed (offline, another device): the official conversation says so, and the list of requests is read again.
  if (incoming.some((m) => m.kind === "contact_declined")) void refreshContacts().catch(() => {});
  // A group that was dissolved while this device was away: the official conversation says so, and the list of groups is read again.
  if (incoming.some((m) => m.kind === "group_deleted")) void refreshGroups().catch(() => {});
  const st = useChat.getState();
  patch({
    olderMore: { ...st.olderMore, [conv]: r.hasMore },
    ...(r.peerRead !== undefined ? { reads: { ...st.reads, [conv]: Math.max(st.reads[conv] ?? 0, r.peerRead) } } : {}),
  });
  s.lastSeq.set(conv, Math.max(r.lastSeq, ...(useChat.getState().messages[conv] ?? []).map((m) => m.seq)));
}

/** Pages back: the newest messages older than the oldest one on screen. What the cache holds for that stretch is replaced by the answer. */
export async function loadOlder(conv: string): Promise<void> {
  const token = s.api?.token ?? null;
  const myId = me().userId;
  const oldest = (useChat.getState().messages[conv] ?? []).reduce((n, m) => (m.seq > 0 ? Math.min(n, m.seq) : n), Infinity);
  if (!Number.isFinite(oldest)) return;
  const gen = s.loadGen.get(conv) ?? 0;
  const keep = s.keep;
  const kept = keep?.isCurrent(conv) ? await keep.older(conv, oldest, PAGE).catch(() => null) : null;
  let r: HistoryPage;
  if (kept) r = { messages: kept.messages, lastSeq: 0, hasMore: kept.hasMore };
  else {
    r = await api().get<HistoryPage>(`/messages?conv=${encodeURIComponent(conv)}&beforeSeq=${oldest}&limit=${PAGE}`);
    if (keep?.isCurrent(conv)) void keep.extend(conv, r.messages.map((w) => ({ ...w, conv })), oldest, r.hasMore).catch(() => {});
  }
  const incoming = await Promise.all(r.messages.map((w) => toMsg({ ...w, conv }, w.senderId === myId)));
  // The chat was reloaded or dropped meanwhile (reconnect, sign-out): these older messages no longer belong to what is cached.
  if (!token || s.api?.token !== token || (s.loadGen.get(conv) ?? 0) !== gen) return;
  const lo = incoming.reduce((n, m) => Math.min(n, m.seq), oldest);
  replaceRange(conv, incoming, (m) => m.seq === 0 || m.seq < lo || m.seq >= oldest);
  patch({ olderMore: { ...useChat.getState().olderMore, [conv]: r.hasMore } });
}

/** After the socket is up: whatever it missed (deletions above all) is read again. A reconnect is treated like opening the chat again. */
async function resync(reconnected: boolean): Promise<void> {
  const active = useChat.getState().activeConv;
  if (reconnected) {
    // A read mark sent over the old connection may never have arrived: the open chat sends its position again.
    s.sentRead.clear();
    clearReadWaits();
    s.keep?.doubtAll();
    for (const conv of Object.keys(useChat.getState().messages)) if (conv !== active) dropCached(conv);
  }
  if (active) {
    await loadHistory(active).catch(() => {});
    markRead(active);
    // Whatever was asked before the connection dropped says nothing about now.
    s.peerAsked.delete(active);
    void checkPeerRead(active);
  }
  if (reconnected) {
    await loadUnread().catch(() => {});
    // A removal that happened while the socket was down arrives only as an official message that was never pushed here.
    await refreshContacts().catch(() => {});
    // An administrator made, deleted or retitled while the socket was down was never pushed here.
    await refreshAdmins().catch(() => {});
    // A change made while the socket was down was never pushed here.
    if (Date.now() - s.configAt > CONFIG_FRESH_MS) await refreshMe().catch(() => {});
  }
}

export async function openConversation(conv: string | null): Promise<void> {
  const st = useChat.getState();
  const left = st.activeConv;
  patch({ activeConv: conv });
  // Opening a chat in a page nobody sees (another tab) does not read it: the badge stays until they come back (resumeView).
  if (conv && isShowing(conv)) {
    const cur = useChat.getState();
    patch({ unread: { ...cur.unread, [conv]: 0 }, mentions: { ...cur.mentions, [conv]: false } });
  }
  // Leaving a chat drops everything older than its newest messages.
  if (left && left !== conv) trimConversation(left);
  if (conv) await loadHistory(conv).catch(() => {});
  markRead(conv);
  void checkPeerRead(conv);
}

/** The `updated` push: an official message changed (a card was used or revoked). The cached copy is replaced; one that is not cached loads fresh when the chat opens. */
function updateOfficial(conv: string, seq: number, kind: string, data: Record<string, unknown>): void {
  s.keep?.changed(conv, seq, kind, data);
  const st = useChat.getState();
  const cur = st.messages[conv];
  if (!cur?.some((m) => m.seq === seq && !m.deleted)) return;
  patch({ messages: { ...st.messages, [conv]: cur.map((m) => (m.seq === seq && !m.deleted ? { ...m, kind, data } : m)) } });
}

/** An official message says a contact is gone (removed me, or deleted their account): what this device holds of that chat is destroyed, and the list is read again. */
async function onContactRemoved(data: Record<string, unknown> | undefined): Promise<void> {
  const removed = parseRemoved(data);
  if (!removed) return;
  forgetContact(removed.userId);
  await refreshContacts().catch(() => {});
}

// ---------- deleting messages ----------
/**
 * Applies a deletion to the cache: the messages become bare markers, and a recording kept in memory goes with them. Favourites are the
 * reader's own copies and stay, whoever deleted the message. Safe to repeat. Works from sequence numbers, so it also serves the push, which names nothing else.
 */
function forgetDeleted(conv: string, seqs: readonly number[]): void {
  let tomb = s.tombs.get(conv);
  if (!tomb) s.tombs.set(conv, (tomb = new Set()));
  for (const n of seqs) tomb.add(n);
  forgetKept(conv, seqs);
  const st = useChat.getState();
  const cur = st.messages[conv];
  if (!cur) return;
  let changed = false;
  const next = cur.map((m) => {
    if (m.deleted || m.seq <= 0 || !tomb.has(m.seq)) return m;
    wipeVoice(m);
    changed = true;
    return marker(m);
  });
  if (changed) patch({ messages: { ...st.messages, [conv]: next } });
}

export interface DeleteOutcome {
  /** The numbers the server deleted: the screen follows these. */
  deleted: number[];
  /** Set when a request failed; the ones before it are done. */
  error: ApiError | null;
}

/** Deletes my own messages for everyone in the chat, in as many requests as the server's limits need (50 messages, 20 recordings each). */
export async function deleteMessages(conv: string, seqs: readonly number[]): Promise<DeleteOutcome> {
  const bySeq = new Map((useChat.getState().messages[conv] ?? []).map((m) => [m.seq, m]));
  const st = useChat.getState();
  const group = st.groups.find((g) => g.id === conv);
  const moderator = !!st.me && moderatesGroup(group, st.me.userId, st.permissions);
  const picked = seqs.map((n) => bySeq.get(n)).filter((m): m is Msg => m !== undefined && canDelete(m, moderator, deletionOff(group, st.me)));
  const deleted: number[] = [];
  for (const b of planDeleteBatches(picked)) {
    try {
      const r = await api().post<{ deleted: number[]; fileDeleted: string[] }>("/messages/delete", { conv, seqs: b.seqs, ...(b.fileIds.length > 0 ? { fileIds: b.fileIds } : {}) });
      forgetDeleted(conv, r.deleted);
      for (const id of r.fileDeleted) wipeVoiceId(id);
      deleted.push(...r.deleted);
    } catch (e) {
      return { deleted, error: e instanceof ApiError ? e : new ApiError(0, "internal") };
    }
  }
  return { deleted, error: null };
}

/**
 * After epochs are destroyed the messages sealed under them stay listed, with sender and time, but the text goes: any that is still in memory is
 * dropped too, so nothing readable outlives its epoch on screen. Messages of epochs that still exist are left alone.
 */
function forgetWiped(): void {
  const st = useChat.getState();
  const gone = (m: Msg) => m.payload !== null && m.epoch !== undefined && !s.epochs?.labels.has(m.epoch);
  const messages = Object.fromEntries(Object.entries(st.messages).map(([conv, list]) => [conv, list.map((m) => (gone(m) ? { ...m, payload: null, lost: "destroyed" as const } : m))]));
  const favorites = st.favorites.map((f) => (s.fav?.constants.has(f.gen) ? f : { ...f, text: null }));
  patch({ messages, favorites, popup: null });
}

/** Back on the page, or back on the contacts part: the open chat now counts as looked at. */
export function resumeView(): void {
  const st = useChat.getState();
  if (!st.activeConv || !isShowing(st.activeConv)) return;
  patch({ unread: { ...st.unread, [st.activeConv]: 0 }, mentions: { ...st.mentions, [st.activeConv]: false } });
  markRead(st.activeConv);
  void checkPeerRead(st.activeConv);
}

/** One look at a chat fires several events (visibility, focus, the cover lifting): the position is asked for once. */
export const PEER_READ_GAP_MS = 3000;

/**
 * A `read` push is sent once and can be lost, and a chat shown from the local data brings no position with it. So when the chat is looked at
 * and my newest message still shows as unread, the server is asked: nothing newer than that message is wanted, only `peerRead`.
 */
async function checkPeerRead(conv: string | null): Promise<void> {
  const client = s.api;
  const token = client?.token;
  const st = useChat.getState();
  if (!conv || !token || !isShowing(conv) || conv === st.official) return;
  const newest = (st.messages[conv] ?? []).reduce((n, m) => (m.mine && m.status === "sent" && !m.deleted ? Math.max(n, m.seq) : n), 0);
  if (newest <= (st.reads[conv] ?? 0) || Date.now() - (s.peerAsked.get(conv) ?? 0) < PEER_READ_GAP_MS) return;
  s.peerAsked.set(conv, Date.now());
  const r = await client.get<{ peerRead?: number }>(`/messages?conv=${encodeURIComponent(conv)}&afterSeq=${newest}&limit=1`).catch(() => null);
  const peer = r?.peerRead;
  if (s.api?.token !== token || typeof peer !== "number") return;
  const reads = useChat.getState().reads;
  if (peer > (reads[conv] ?? 0)) patch({ reads: { ...reads, [conv]: peer } });
}

/**
 * Tells the server that I have read everything up to the latest message, while I am looking at it. In a 1:1 chat the server passes this on
 * to the other person; in a group it only keeps my own position (so the unread count is right after the next sign-in) and shows it to nobody.
 */
export function markRead(conv: string | null): void {
  if (!conv || !s.api?.token || !isLooking(conv)) return;
  const st = useChat.getState();
  const upTo = (st.messages[conv] ?? []).reduce((n, m) => (m.mine ? n : Math.max(n, m.seq)), 0);
  // What is on screen and read counts as read here at once, whatever the server answers later; the tab title and the list use this same number.
  if ((st.unread[conv] ?? 0) > 0 || st.mentions[conv]) patch({ unread: { ...st.unread, [conv]: 0 }, mentions: { ...st.mentions, [conv]: false } });
  if (upTo <= (s.sentRead.get(conv) ?? 0)) return;
  s.sentRead.set(conv, upTo);
  s.readAt.set(conv, Date.now());
  // The official conversation always goes over HTTPS, where a refusal is seen and the mark is tried again next time.
  if (conv !== st.official && sendReadFrame(conv, upTo, READ_RETRIES)) return;
  postRead(conv, upTo);
}

/** How long a read mark sent over the socket waits for the server's `readAck`, and how many more times it is sent without one. */
export const READ_ACK_MS = 1000;
export const READ_RETRIES = 3;

function clearReadWait(conv: string): void {
  clearTimeout(s.readWait.get(conv)?.timer);
  s.readWait.delete(conv);
}

function clearReadWaits(): void {
  for (const conv of [...s.readWait.keys()]) clearReadWait(conv);
}

/** False when the socket is not open. A newer mark for the same chat takes the place of the one still waiting. */
function sendReadFrame(conv: string, upTo: number, retries: number): boolean {
  if (!s.ws?.send({ t: "read", conv, upTo })) return false;
  clearReadWait(conv);
  const timer = setTimeout(() => {
    s.readWait.delete(conv);
    if (retries > 0) {
      if (!sendReadFrame(conv, upTo, retries - 1)) postRead(conv, upTo);
    } else if (s.sentRead.get(conv) === upTo) s.sentRead.delete(conv); // given up: the next look at the chat sends it again
  }, READ_ACK_MS);
  s.readWait.set(conv, { upTo, timer });
  return true;
}

function postRead(conv: string, upTo: number): void {
  void s.api?.post("/conversations/read", { conv, upTo }).catch(() => {
    if (s.sentRead.get(conv) === upTo) s.sentRead.delete(conv);
  });
}

export async function sendText(conv: string, text: string): Promise<void> {
  const clean = text.trim();
  if (!clean || Array.from(clean).length > useChat.getState().messageMaxChars || conv === useChat.getState().official) return;
  await sendPlain(conv, { k: "text", text: clean, sentAt: Date.now() });
}

/** Seals and sends a message whose body needs no file (text, a call record): it shows at once, goes over the socket, and is sent again once if the epoch was replaced. */
async function sendPlain(conv: string, payload: Payload & { sentAt: number }): Promise<string> {
  const myId = me().userId;
  const gen = currentGen(conv);
  const key = keyFor(conv, gen);
  if (!key) throw new ApiError(0, "forbidden");
  const id = newId();
  const sentAt = payload.sentAt;
  const optimistic: Msg = { id, seq: 0, senderId: myId, role: me().role, time: sentAt, mine: true, payload, gen, status: "sending" };
  addMessage(conv, optimistic);
  // Kept for "send again" (resendMessage): the same id, so the server stores the message once however often it arrives.
  const run = async (): Promise<void> => {
    try {
      await transmit(conv, optimistic);
    } catch (e) {
      // The server no longer knows the epoch this was sealed with: ask for the current ones and send once more, freshly sealed.
      if (e instanceof ApiError && e.code === "gone" && !s.retried.has(id)) {
        s.retried.add(id);
        try {
          await refreshEpochs();
          await transmit(conv, optimistic);
          return;
        } catch {
          /* falls through to failed */
        }
      }
      // Busy: once more after a short wait (over the socket the same happens when the "busy" frame arrives, see onFrame).
      if (e instanceof ApiError && e.code === "busy" && !s.busyTried.has(id)) {
        s.busyTried.add(id);
        await busyPause();
        try {
          await transmit(conv, optimistic);
          return;
        } catch {
          /* falls through to failed */
        }
      }
      if (e instanceof ApiError && e.code === "monthly_limit") void refreshUsage();
      addMessage(conv, { ...optimistic, status: "failed" });
    }
  };
  s.resend.set(id, run);
  await run();
  return id;
}

/** How long a call record that could not be sent is tried again, and how often (a try needs the socket to be up). */
const RECORD_RETRY_MS = 10 * 60_000;
const RECORD_EVERY_MS = 5000;
/** How long after a call a note about it waits for the record to arrive before it is shown. */
export const CALL_NOTE_WAIT_MS = 8000;
const pendingRecords = new Map<string, { conv: string; until: number }>();
let recordTimer: ReturnType<typeof setInterval> | undefined;

/** A call record whose message has not been sent yet is sent again, with the same id, as soon as the socket is up (the call may have ended because the network went). */
function watchRecord(conv: string, id: string): void {
  pendingRecords.set(id, { conv, until: Date.now() + RECORD_RETRY_MS });
  recordTimer ??= setInterval(retryRecords, RECORD_EVERY_MS);
}

function retryRecords(): void {
  for (const [id, p] of pendingRecords) {
    const st = useChat.getState();
    const m = st.messages[p.conv]?.find((x) => x.id === id && x.mine);
    if (!m || m.status === "sent" || Date.now() > p.until) pendingRecords.delete(id);
    else if (m.status === "failed" && st.socket === "open") void resendMessage(p.conv, id);
  }
  if (pendingRecords.size === 0 && recordTimer !== undefined) {
    clearInterval(recordTimer);
    recordTimer = undefined;
  }
}

function forgetCallRecords(): void {
  pendingRecords.clear();
  clearInterval(recordTimer);
  recordTimer = undefined;
}

const callNoteId = (callId: string): string => `call-note:${callId}`;

/** Does the chat show something of this call already: its record, or a note about it? */
const holdsCall = (conv: string, callId: string): boolean => (useChat.getState().messages[conv] ?? []).some((m) => m.payload?.k === "call" && m.payload.call.id === callId);

/**
 * A note about a call on this device only (never stored, never sent): the caller could not send the record yet, but said how the call ended. It waits a
 * few seconds, because in the ordinary case the record is already on its way, and is shown only if the chat still has nothing of that call.
 */
function noteCall(userId: string, callId: string, outcome: CallOutcome, sec: number): void {
  const token = s.api?.token ?? null;
  const conv = useChat.getState().contacts.find((c) => c.userId === userId && !c.deleted)?.convId;
  if (!token || !conv) return;
  setTimeout(() => {
    if (s.api?.token !== token || holdsCall(conv, callId)) return;
    const st = useChat.getState();
    const time = Date.now() + st.clockSkew;
    addMessage(conv, { id: callNoteId(callId), seq: 0, senderId: userId, role: "user", time, mine: false, payload: { k: "call", call: { outcome, sec, id: callId }, sentAt: time }, status: "sent" });
  }, CALL_NOTE_WAIT_MS);
}

/** The record of a call has arrived: the note of this device about it goes (and what it added to the unread count). */
function retireCallNote(conv: string, callId: string): void {
  const st = useChat.getState();
  const list = st.messages[conv] ?? [];
  if (!list.some((m) => m.id === callNoteId(callId))) return;
  patch({ messages: { ...st.messages, [conv]: list.filter((m) => m.id !== callNoteId(callId)) }, unread: { ...st.unread, [conv]: Math.max(0, (st.unread[conv] ?? 0) - 1) } });
}

/**
 * Sends a message that failed again, with the same id. Safe to press twice, or when the first try did arrive after all: the server answers a repeated
 * id with the message it already has. Recordings and pictures continue from where they stopped (an upload that is done is not repeated).
 */
export async function resendMessage(conv: string, id: string): Promise<void> {
  const m = useChat.getState().messages[conv]?.find((x) => x.id === id && x.mine);
  const run = s.resend.get(id);
  if (!m || m.status !== "failed" || !run) return;
  s.retried.delete(id);
  s.busyTried.delete(id);
  addMessage(conv, { ...m, status: "sending" });
  await run();
}

/**
 * Sends a recording: the MP3 is sealed like a message body (bound to the message that will carry it), uploaded, and then a message with the
 * returned id and the duration goes out like text. A 403 from the upload means the administrator switched voice off.
 */
export const sendVoice = (conv: string, mp3: Uint8Array, ms: number): Promise<void> =>
  sendStored(conv, mp3, (storedId, sentAt) => ({ k: "voice", voice: { id: storedId, ms }, sentAt }));

/**
 * Sends a picture: it is shrunk to a PNG or JPEG that fits (image.ts), shown in the chat at once from the local copy, and then goes the way a recording
 * does (the server's voice storage holds any sealed bytes). Throws ImageError when the file cannot be used as a picture; resolves when the upload and
 * the send are over, whether or not they worked (a failure shows on the bubble).
 */
export async function sendImage(conv: string, file: Blob): Promise<void> {
  if (conv === useChat.getState().official) throw new ApiError(403, "forbidden", { reason: "official_readonly" });
  const img = await compressImage(file);
  await sendStored(
    conv,
    img.bytes,
    (storedId, sentAt, t) => ({ k: "image", image: { id: storedId, w: img.w, h: img.h, ...(t ? { t } : {}) }, sentAt }),
    (msgId) => s.images.set(imageKey({ senderId: me().userId, id: msgId }), URL.createObjectURL(new Blob([img.bytes as BlobPart], { type: img.type }))),
    img.thumb,
  );
}

/**
 * Sends a file as it is (up to 2 MB): sealed, uploaded, then the message with its name and size. Resolves like sendImage. `bytes` must fit
 * (fitsFile): the screens check before they read the file.
 */
export async function sendFile(conv: string, name: string, bytes: Uint8Array): Promise<void> {
  if (!fitsFile(bytes.length)) throw new ApiError(413, "too_large");
  const clean = cleanFileName(name);
  await sendStored(conv, bytes, (storedId, sentAt) => ({ k: "file", file: { id: storedId, name: clean, size: bytes.length }, sentAt }));
}

/** The two sealed parts of a stored picture are joined into one object: the preview first, then the picture (protocol section 10). */
const joinBytes = (a: Uint8Array, b: Uint8Array): Uint8Array => {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
};

/**
 * The common path of recordings and pictures: seal the bytes bound to the message that will carry them, upload them, then send the message.
 * `payloadOf` builds the message body (with "" as the stored id while it is not known; `t` is the length of the sealed preview when there is one);
 * `onId` runs once the message has its id, before it shows. A picture's small `thumb` is sealed on its own and goes first in the same object.
 */
async function sendStored(
  conv: string,
  bytes: Uint8Array,
  payloadOf: (storedId: string, sentAt: number, t?: number) => Payload,
  onId?: (msgId: string) => void,
  thumb?: Uint8Array,
): Promise<void> {
  if (conv === useChat.getState().official) throw new ApiError(403, "forbidden", { reason: "official_readonly" });
  const myId = me().userId;
  const gen = currentGen(conv);
  if (!keyFor(conv, gen)) throw new ApiError(0, "forbidden");
  const id = newId();
  const sentAt = Date.now();
  onId?.(id);
  // The bubble shows at once; it has no stored id to download from until the upload is done.
  const optimistic: Msg = { id, seq: 0, senderId: myId, role: me().role, time: sentAt, mine: true, payload: payloadOf("", sentAt), gen, status: "sending" };
  addMessage(conv, optimistic);
  // The message with its stored id once the upload is done: sending it again after a "busy" answer or a timeout sends only the message, not the file.
  let uploaded: Msg | null = null;
  const attempt = async (): Promise<void> => {
    if (!uploaded) {
      const key = keyFor(conv, gen);
      if (!key) throw new ApiError(0, "forbidden");
      const binding = { conv, senderId: myId, clientMsgId: id, gen };
      const isFile = optimistic.payload?.k === "file";
      const sealed = await encryptBytes(key, epochs(), bytes, isFile ? fileBinding(binding) : voiceBinding(binding));
      // The storage takes the raw ciphertext bytes, not their base64 text; the server is told how many to expect and signs exactly that.
      let raw = fromB64(sealed.ct);
      let t: number | undefined;
      if (thumb) {
        const head = fromB64((await encryptBytes(key, epochs(), thumb, thumbBinding(binding))).ct);
        t = head.length;
        raw = joinBytes(head, raw);
      }
      if (!isFile && !fitsServer(raw.length)) throw new ApiError(413, "too_large");
      const up = await api().post<{ fileId: string; upload: UploadTarget }>("/files", { conv, size: raw.length });
      await uploadBytes(up.upload, raw);
      uploaded = { ...optimistic, payload: payloadOf(up.fileId, sentAt, t) };
      addMessage(conv, uploaded);
    }
    await transmit(conv, uploaded);
  };
  // Kept for "send again" (resendMessage), like a text's.
  const run = async (): Promise<void> => {
    try {
      await attempt();
    } catch (e) {
      if (e instanceof ApiError && e.code === "gone" && !s.retried.has(id)) {
        s.retried.add(id);
        try {
          await refreshEpochs();
          uploaded = null; // sealed under an epoch the server no longer knows: sealed and uploaded again
          await attempt();
          return;
        } catch {
          /* falls through to failed */
        }
      }
      if (e instanceof ApiError && e.code === "busy" && !s.busyTried.has(id)) {
        s.busyTried.add(id);
        await busyPause();
        try {
          await attempt();
          return;
        } catch {
          /* falls through to failed */
        }
      }
      if (e instanceof ApiError && e.code === "monthly_limit") void refreshUsage();
      if (e instanceof ApiError && e.status === 403 && e.code === "forbidden" && e.extra.reason !== "official_readonly") patch({ filesOff: true });
      addMessage(conv, { ...(useChat.getState().messages[conv]?.find((x) => x.id === id && x.mine) ?? optimistic), status: "failed" });
    }
  };
  s.resend.set(id, run);
  await run();
}

/** Downloads, opens and plays a recording. The bytes stay in memory until the chat locks. Throws ApiError / CipherError for the caller to show. */
export async function playVoiceMessage(conv: string, m: Msg): Promise<void> {
  const p = m.payload;
  if (p?.k !== "voice" || !p.voice.id) return;
  const fileId = p.voice.id;
  let bytes = s.voice.get(fileId);
  if (!bytes) {
    const opened = await openStored(conv, m, fileId);
    if (!opened) return;
    bytes = opened;
    s.voice.set(fileId, bytes);
  }
  await playVoice(fileId, bytes);
}

/**
 * The bytes of a sent file, downloaded and opened on every call (they are not held, in memory or on the device). null when the file is gone or
 * does not open (the message is marked lost); throws ApiError when the download fails for another reason.
 */
export function fileBytes(conv: string, m: Msg): Promise<Uint8Array | null> {
  const p = m.payload;
  if (p?.k !== "file" || !p.file.id) return Promise.resolve(null);
  return openStored(conv, m, p.file.id);
}

/**
 * Downloads and opens the sealed bytes a message refers to (a recording, a picture or a sent file). Returns null after marking the message lost when they
 * are gone for good (retention, a wipe, a destroyed key) or do not open. Other failures (the network) throw ApiError for the caller to show.
 */
async function openStored(conv: string, m: Msg, storedId: string, part?: { t: number; of: "thumb" | "picture" }): Promise<Uint8Array | null> {
  const gen = m.gen ?? currentGen(conv);
  const key = keyFor(conv, gen);
  const epoch = m.epoch;
  const gone = epoch !== undefined && !s.epochs?.labels.has(epoch);
  if (!key || gone) {
    markLost(conv, m, gone && epoch !== undefined && epoch < s.nextEpoch ? "destroyed" : "unverified");
    return null;
  }
  let ct: string;
  const keptId = part ? `${storedId}|${part.of}` : storedId;
  const isFile = m.payload?.k === "file";
  const keep = isFile ? undefined : s.keep;
  try {
    let raw = (await keep?.blob(conv, keptId)) ?? null;
    if (!raw) {
      // A short-lived address for the raw ciphertext; 404 from either step (retention, wipe, an upload that never finished) is the same: gone.
      const { download } = await api().get<{ download: { url: string; expiresAt: number } }>(`/files/${encodeURIComponent(storedId)}`);
      raw = await downloadBytes(download.url, part ? (part.of === "thumb" ? { from: 0, to: part.t - 1 } : { from: part.t }) : undefined);
      keep?.keepBlob(conv, keptId, raw, part?.of === "thumb" || m.payload?.k === "voice");
    }
    ct = toB64(raw);
  } catch (e) {
    // Older than the retention period, or removed with a wipe: gone for good.
    if (e instanceof ApiError && (e.status === 404 || e.status === 410)) {
      markLost(conv, m, "destroyed");
      return null;
    }
    throw e;
  }
  try {
    const binding = { conv, senderId: m.senderId, clientMsgId: m.id, gen };
    return await decryptBytes(key, epochs(), ct, part?.of === "thumb" ? thumbBinding(binding) : isFile ? fileBinding(binding) : voiceBinding(binding));
  } catch {
    markLost(conv, m, "unverified");
    return null;
  }
}

/**
 * A blob URL of a picture message, downloaded and opened on the first call (the one I sent is there from the start). null when the picture is
 * gone or does not open (the message is marked lost). Throws ApiError when the download fails for another reason. The URL lives until lock().
 */
export function imageUrl(conv: string, m: Msg): Promise<string | null> {
  const p = m.payload;
  if (p?.k !== "image") return Promise.resolve(null);
  const have = s.images.get(imageKey(m));
  if (have) return Promise.resolve(have);
  // The bubble only needs the small preview, when the picture has one: the rest is fetched when the picture is opened (fullImageUrl).
  return p.image.t ? loadPicture(conv, m, "thumb:" + imageKey(m), { t: p.image.t, of: "thumb" }) : fullImageUrl(conv, m);
}

/** The whole picture of a picture message, as a blob URL: downloaded and opened on the first call (past the preview, when there is one). */
export function fullImageUrl(conv: string, m: Msg): Promise<string | null> {
  const p = m.payload;
  if (p?.k !== "image") return Promise.resolve(null);
  const key = imageKey(m);
  const have = s.images.get(key);
  if (have) return Promise.resolve(have);
  return loadPicture(conv, m, key, p.image.t ? { t: p.image.t, of: "picture" } : undefined);
}

function loadPicture(conv: string, m: Msg, key: string, part?: { t: number; of: "thumb" | "picture" }): Promise<string | null> {
  const p = m.payload;
  if (p?.k !== "image" || !p.image.id) return Promise.resolve(null);
  const have = s.images.get(key);
  if (have) return Promise.resolve(have);
  const under = s.imageLoads.get(key);
  if (under) return under;
  const load = (async () => {
    const bytes = await openStored(conv, m, p.image.id, part);
    if (!bytes) return null;
    const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type: sniffFormat(bytes) }));
    s.images.set(key, url);
    return url;
  })().finally(() => s.imageLoads.delete(key));
  s.imageLoads.set(key, load);
  return load;
}

function markLost(conv: string, m: Msg, lost: "destroyed" | "unverified"): void {
  addMessage(conv, { ...m, payload: null, lost });
}

/** Seals the message under the current epoch and sends it: over the socket when it is up (the answer arrives as a frame), else over HTTP. */
async function transmit(conv: string, m: Msg): Promise<void> {
  const gen = currentGen(conv);
  const key = keyFor(conv, gen);
  if (!key || !m.payload) throw new ApiError(0, "forbidden");
  const { epoch, ct } = await encryptMessage(key, epochs(), m.payload, { conv, senderId: m.senderId, clientMsgId: m.id, gen });
  const frame = { t: "send", conv, clientMsgId: m.id, epoch, gen, ct };
  if (s.keep) s.outgoing.set(m.id, { conv, epoch, gen, ct });
  if (s.ws?.send(frame)) {
    armSendTimer(conv, m.id); // the answer arrives as a frame; if it does not, the message is shown as failed and can be sent again
    return;
  }
  const r = await api().post<{ seq: number; used?: number }>("/messages", frame);
  addMessage(conv, { ...m, seq: r.seq, status: "sent" });
  keepSent(m.id, r.seq, Date.now() + useChat.getState().clockSkew);
  countSent(r.used);
}

export async function onFrame(f: Frame): Promise<void> {
  const myId = useChat.getState().me?.userId;
  if (!myId) return;
  if (f.t === "message") {
    const w = f as unknown as WireMessage;
    // Deleted before this push was handled (the delete push can overtake it): nothing to show, nothing to ring for.
    if (w.deleted || s.tombs.get(w.conv)?.has(w.seq)) return;
    if (s.keep) {
      const { t: _frame, ...kept } = w as WireMessage & { t?: string };
      s.keep.live(kept);
    }
    const official = typeof w.kind === "string";
    if (official && useChat.getState().official !== w.conv) patch({ official: w.conv });
    if (!official && !s.epochs?.labels.has(w.epoch)) await refreshEpochs().catch(() => {});
    if (!official && !keyFor(w.conv, w.gen) && s.groupKeys.has(w.conv)) await refreshGroups().catch(() => {});
    // A jump in the sequence means something was missed (the socket was down): load what is between.
    const known = s.lastSeq.get(w.conv);
    // Counted before the gap is filled: a gap load may bring this very message in, and it still has to be acted on once.
    const unseen = !(useChat.getState().messages[w.conv] ?? []).some((m) => m.seq === w.seq);
    if (known !== undefined && w.seq > known + 1) await loadHistory(w.conv).catch(() => {});
    const msg = await toMsg(w, w.senderId === myId);
    if (msg.payload?.k === "call" && msg.payload.call.id) retireCallNote(w.conv, msg.payload.call.id); // the record is here: this device's note about the call goes
    const isNew = addMessage(w.conv, msg);
    if (unseen && !msg.mine) popUp(w.conv, msg);
    // Only a chat that has been loaded keeps a position; for the others the first open loads the newest page itself.
    if (s.lastSeq.has(w.conv)) s.lastSeq.set(w.conv, Math.max(s.lastSeq.get(w.conv) ?? 0, w.seq));
    if (isNew && w.senderId !== myId && useChat.getState().sound) playChime();
    if (unseen && w.kind === "contact_removed") await onContactRemoved(w.data);
    // The request I made was declined: it is no longer waiting.
    if (unseen && w.kind === "contact_declined") await refreshContacts().catch(() => {});
    // A group I was in was dissolved: it is gone from the list (the `group_deleted` notice does the same for an open socket).
    if (unseen && w.kind === "group_deleted") await refreshGroups().catch(() => {});
  } else if (f.t === "updated") {
    if (typeof f.kind === "string" && isRecord(f.data) && Number.isInteger(f.seq)) {
      const conv = String(f.conv);
      updateOfficial(conv, Number(f.seq), f.kind, f.data);
      // An open, visible official conversation stays read through a change too.
      if (isShowing(conv)) {
        s.sentRead.delete(conv);
        markRead(conv);
      }
    }
  } else if (f.t === "deleted") {
    // Best effort on the server's side: this frame may never come, which is why the cache is read again on every open and reconnect.
    const conv = String(f.conv);
    const seqs = Array.isArray(f.seqs) ? f.seqs.filter((n): n is number => Number.isInteger(n) && n > 0) : [];
    if (seqs.length > 0) {
      forgetDeleted(conv, seqs);
      const popup = useChat.getState().popup;
      if (popup?.conv === conv && seqs.includes(popup.msg.seq)) patch({ popup: null });
      void loadUnread().catch(() => {});
    }
  } else if (f.t === "read") {
    const conv = String(f.conv);
    patch({ reads: { ...useChat.getState().reads, [conv]: Math.max(useChat.getState().reads[conv] ?? 0, Number(f.upTo) || 0) } });
  } else if (f.t === "readAck") {
    const conv = String(f.conv);
    const wait = s.readWait.get(conv);
    if (wait && Number(f.upTo) >= wait.upTo) clearReadWait(conv);
  } else if (f.t === "ack") {
    const conv = String(f.conv);
    const list = useChat.getState().messages[conv] ?? [];
    const m = list.find((x) => x.id === f.clientMsgId && x.mine);
    if (m) addMessage(conv, { ...m, seq: Number(f.seq), status: "sent" });
    keepSent(String(f.clientMsgId), Number(f.seq), typeof f.serverTime === "number" ? f.serverTime : Date.now() + useChat.getState().clockSkew);
    countSent(f.used);
  } else if (f.t === "error") {
    for (const [conv, list] of Object.entries(useChat.getState().messages)) {
      const m = list.find((x) => x.id === f.clientMsgId && x.mine && x.status === "sending");
      if (!m) continue;
      // Busy: once more after a short wait, then it is failed.
      const again = f.code === "busy" && !s.busyTried.has(m.id) ? s.resend.get(m.id) : undefined;
      if (again) {
        s.busyTried.add(m.id);
        const id = m.id;
        void busyPause().then(() => {
          if (useChat.getState().messages[conv]?.some((x) => x.id === id && x.mine && x.status === "sending")) void again();
        });
        continue;
      }
      if (f.code === "gone" && !s.retried.has(m.id)) {
        s.retried.add(m.id);
        try {
          await refreshEpochs();
          await transmit(conv, m);
          continue;
        } catch {
          /* falls through to failed */
        }
      }
      addMessage(conv, { ...m, status: "failed" });
    }
    if (f.code === "monthly_limit") void refreshUsage();
  } else if (f.t === "a") {
    callFlow.onAudio(f);
  } else if (f.t === "call") {
    callFlow.onFrame(f);
  } else if (f.t === "notice") {
    const kind = String(f.kind);
    // (A removed contact is no longer a notice: it arrives as a `contact_removed` official message.)
    if (kind === "contact_request" || kind === "contact_accepted") await refreshContacts().catch(() => {});
    // A code name was set or changed for somebody this person shows. Everybody in a group gets this at the same moment, so each waits a random
    // moment (up to PEOPLE_JITTER_MS) and reads with the cheaper eventual reads: the server's database is small and a burst of full reads would throttle it.
    else if (kind === "people") setTimeout(() => void Promise.all([refreshContacts(true), refreshGroups(true), refreshMe()].map((p) => p.catch(() => {}))), (randomBytes(2).reduce((n, b) => n * 256 + b, 0) / 65535) * PEOPLE_JITTER_MS);
    else if (kind === "account") {
      if (isRecord(f.config)) applyConfig(f.config as Partial<ServerConfig>);
      else await refreshMe().catch(() => {});
    }
    else if (kind === "group_event" || kind === "group_deleted") await refreshGroups().catch(() => {});
    else if (kind === "admins") await refreshAdmins().catch(() => {});
    else if (kind === "note" && typeof f.conv === "string") {
      patch({ noteEvent: { conv: f.conv, n: (useChat.getState().noteEvent?.n ?? 0) + 1 } });
    } else if (kind === "note_lock" && typeof f.conv === "string") {
      const locks = useChat.getState().noteLocks;
      patch({ noteLocks: { ...locks, [f.conv]: typeof f.holder === "string" && typeof f.expiresAt === "number" ? { holder: f.holder, expiresAt: f.expiresAt } : null } });
    }
    else if (kind === "aws") patch({ awsTick: useChat.getState().awsTick + 1 });
    else if (kind === "epochs") await refreshEpochs().catch(() => {});
    else if (kind === "wiped") {
      await refreshEpochs().catch(() => {});
      forgetWiped();
    }
  }
}

// ---------- voice calls (callFlow.ts; protocol section 9b of the chat server) ----------
function notifyCall(userId: string): void {
  if (!notificationsSupported() || Notification.permission !== "granted" || !(document.hidden || !document.hasFocus())) return;
  const who = useChat.getState().contacts.find((c) => c.userId === userId);
  const handle = who ? nameText(who.handle, who.aliased) : "";
  try {
    new Notification(s.callTitle(handle), { silent: false, tag: "call" });
  } catch {
    /* some platforms only allow notifications from a service worker */
  }
}

/** Does the server forward audio for pairs with no direct path? (It says so with the ICE servers.) */
let serverRelays = false;
/**
 * After a change of network, or when the page comes back, the socket may be dead without knowing it, or waiting to try again: it is asked (and
 * replaced if it does not answer), or tried at once.
 */
function refreshSocket(): void {
  s.ws?.check();
}
if (typeof window !== "undefined") {
  window.addEventListener("online", refreshSocket);
  (navigator as { connection?: EventTarget }).connection?.addEventListener?.("change", refreshSocket);
  document.addEventListener("visibilitychange", () => document.visibilityState === "visible" && refreshSocket());
}

const callFlow = createCallFlow({
  send: (frame) => s.ws?.send(frame) ?? false,
  iceServers: async () => {
    const r = await api().get<{ iceServers: IceServer[]; relay?: boolean }>("/calls/ice");
    serverRelays = r.relay === true;
    return r.iceServers;
  },
  relay: Object.assign(Object.create(relayAudio) as typeof relayAudio, { offered: () => serverRelays }),
  pathLost: refreshSocket,
  microphone: openMicrophone,
  makePeer: (ice, mic, ev, offerer) => new CallPeer(ice, mic, ev, offerer),
  show: (call) => patch({ call }),
  touch,
  ring: (on) => (on ? startRinging() : stopRinging()),
  ringback: (on) => (on ? startRingback() : stopRingback()),
  record: (userId, outcome, sec, callId) => {
    // The record goes to the chat with this person; a failure to send it shows as a failed message there, like any other, and is sent again by itself
    // once the socket is up (a call that ended because the network went has nothing to send it with at that moment).
    const conv = useChat.getState().contacts.find((c) => c.userId === userId)?.convId;
    if (conv) void sendPlain(conv, { k: "call", call: { outcome, sec, id: callId }, sentAt: Date.now() }).then((id) => watchRecord(conv, id), () => {});
  },
  localRecord: noteCall,
  notify: notifyCall,
  isContact: (userId) => useChat.getState().contacts.some((c) => c.userId === userId && !c.deleted),
  myId: () => useChat.getState().me?.userId ?? "",
  supported: callsSupported,
  newId: () => toB64(randomBytes(16)),
  now: () => Date.now(),
});

/** Calls a contact (only when `account.canCall`: the server refuses anybody else). */
export function startCall(userId: string): Promise<void> {
  return useChat.getState().account.canCall ? callFlow.start(userId) : Promise.resolve();
}
/** Rings one more contact into the call I am in (four people at most; the server refuses it to anybody who may not call). */
export const addToCall = (userId: string): Promise<void> => (useChat.getState().account.canConference ? callFlow.add(userId) : Promise.resolve());
export const answerCall = (): Promise<void> => callFlow.answer();
export const declineCall = (): void => callFlow.decline();
export const hangUpCall = (): void => callFlow.hangUp();
/** Only the person who started the call: takes somebody out of it, or ends it for everybody. */
export const removeFromCall = (userId: string): void => callFlow.remove(userId);
export const endCallForAll = (): void => callFlow.endForAll();
export const setCallMuted = (muted: boolean): void => callFlow.setMuted(muted);
/** Is a call going on? The idle timer does not sign anybody out in the middle of one. */
export const callInProgress = (): boolean => callFlow.busy();
registerCalls(callInProgress, hangUpCall);

/** How long a "people" notice waits, at most, before the page reads names again (spreads the reads of a whole group). */
const PEOPLE_JITTER_MS = 3000;

// ---------- notifications ----------
export const notificationsSupported = (): boolean => typeof Notification !== "undefined";
export async function enableNotifications(): Promise<NotificationPermission> {
  return notificationsSupported() ? Notification.requestPermission() : "denied";
}
function notifyIncoming(conv: string): void {
  // Only when the page is not being looked at: in another tab, minimised, or behind another window.
  if (!notificationsSupported() || Notification.permission !== "granted" || !(document.hidden || !document.hasFocus())) return;
  const st = useChat.getState();
  const contact = st.contacts.find((c) => c.convId === conv);
  const name = contact ? nameText(contact.handle, contact.aliased) : (st.groups.find((g) => g.id === conv)?.name ?? "");
  try {
    // Only who wrote, never the text.
    new Notification(s.notifyTitle(name), { silent: false, tag: conv });
  } catch {
    /* some platforms only allow notifications from a service worker */
  }
}

// ---------- groups ----------
type WireGroup = Omit<Group, "keys"> & { lastAt?: number };

export async function refreshGroups(eventual = false): Promise<void> {
  const list = (await readList<{ groups: WireGroup[] }>("/groups", eventual ? "?eventual=1" : "")).groups;
  const groups: Group[] = [];
  for (const g of list) {
    noteActive(g.id, g.lastAt ?? 0);
    let keys = s.groupKeys.get(g.id);
    if (!keys) s.groupKeys.set(g.id, (keys = new Map()));
    const missing = !keys.has(g.gen);
    if (missing) {
      try {
        const r = await api().get<{ keys: { gen: number; wrap: string }[] }>(`/groups/${g.id}/keys`);
        let changed = false;
        for (const k of r.keys) {
          if (keys.has(k.gen)) continue;
          keys.set(k.gen, await unwrapKey(s.seed!, k.wrap, KX_EPOCHS));
          changed = true;
        }
        if (changed) await saveGroupKeys(g.id);
      } catch {
        /* keys the exchange can no longer open stay missing */
      }
    }
    groups.push({ ...g, keys });
  }
  const before = useChat.getState().groups.map((g) => g.id);
  patch({ groups });
  forgetChats(before.filter((id) => !groups.some((g) => g.id === id)));
}

/** A group I was removed from (or a contact that is gone) leaves no badge, draft or open chat behind. */
function forgetChats(gone: string[]): void {
  if (gone.length === 0) return;
  for (const conv of gone) s.keep?.dropChat(conv);
  const st = useChat.getState();
  const drop = <T,>(r: Record<string, T>): Record<string, T> => Object.fromEntries(Object.entries(r).filter(([k]) => !gone.includes(k)));
  patch({
    unread: drop(st.unread),
    mentions: drop(st.mentions),
    drafts: drop(st.drafts),
    activeConv: st.activeConv && gone.includes(st.activeConv) ? null : st.activeConv,
  });
}

const saveGroupKeys = (gid: string): Promise<void> =>
  putRecord(`group:${gid}`, { keys: Object.fromEntries([...(s.groupKeys.get(gid) ?? [])].map(([gen, k]) => [gen, toB64(k)])) });

export async function createGroup(name: string): Promise<void> {
  // The server keeps a copy of the key wrapped to my own public key, so if the vault write below never happens the next sign-in recovers it.
  const key = randomBytes(32);
  const selfWrap = await wrapKey(me().publicKey, key, KX_EPOCHS);
  const g = await api().post<WireGroup>("/groups", { name, selfWrap });
  s.groupKeys.set(g.id, new Map([[1, key]]));
  await saveGroupKeys(g.id);
  await refreshGroups();
}

const publicKeyOfUser = async (userId: string): Promise<string> => (await api().get<{ publicKey: string }>(`/users/${userId}`)).publicKey;

/** The admin invites someone by username: the person is added at once and gets the group key wrapped to their identity. */
export async function inviteToGroup(gid: string, handle: string): Promise<string> {
  const solution = await pow("lookup", canonicalHandle(handle));
  const u = await api().post<{ userId: string; publicKey: string; handle?: string; aliased?: boolean }>("/users/lookup", { handle, pow: solution });
  await addMember(gid, u.userId, u.publicKey);
  return nameText(u.handle ?? handle, u.aliased);
}

async function addMember(gid: string, userId: string, publicKey?: string): Promise<void> {
  const g = useChat.getState().groups.find((x) => x.id === gid);
  const key = g && s.groupKeys.get(gid)?.get(g.gen);
  if (!g || !key) throw new ApiError(0, "forbidden");
  const wrap = await wrapKey(publicKey ?? (await publicKeyOfUser(userId)), key, KX_EPOCHS);
  await api().post(`/groups/${gid}/members`, { userId, wrap });
  await refreshGroups();
}

/** Starts generation gen+1 and wraps its key for everyone who stays (the owner keeps it in the vault). */
async function rotate(gid: string, exclude: string | null, endpoint: "kick" | "rekey"): Promise<void> {
  const g = useChat.getState().groups.find((x) => x.id === gid);
  if (!g) throw new ApiError(404, "not_found");
  const key = randomBytes(32);
  const gen = g.gen + 1;
  const wraps: { userId: string; wrap: string }[] = [];
  for (const m of g.members) {
    if (m.userId === g.ownerId || m.userId === exclude) continue;
    wraps.push({ userId: m.userId, wrap: await wrapKey(await publicKeyOfUser(m.userId), key, KX_EPOCHS) });
  }
  // The owner's own copy (`selfWrap`) is for the owner's identity key. An administrator who is only a member does this for the owner: their own copy
  // is then one of `wraps` (the server wants one for every member but the owner).
  const selfWrap = await wrapKey(g.ownerId === me().userId ? me().publicKey : await publicKeyOfUser(g.ownerId), key, KX_EPOCHS);
  // Vault first, then the server: a crash in between leaves an unused key behind, never a group generation nobody can open.
  let keys = s.groupKeys.get(gid);
  if (!keys) s.groupKeys.set(gid, (keys = new Map()));
  keys.set(gen, key);
  await saveGroupKeys(gid);
  try {
    await api().post(`/groups/${gid}/${endpoint}`, { gen, wraps, selfWrap, ...(exclude ? { userId: exclude } : {}) });
  } catch (e) {
    keys.delete(gen);
    await saveGroupKeys(gid).catch(() => {});
    throw e;
  }
  await refreshGroups();
}
export const kickMember = (gid: string, userId: string): Promise<void> => rotate(gid, userId, "kick");
export const rekeyGroup = (gid: string): Promise<void> => rotate(gid, null, "rekey");

export async function leaveGroup(gid: string): Promise<void> {
  await api().post(`/groups/${gid}/leave`);
  s.groupKeys.delete(gid);
  await deleteRecord(`group:${gid}`).catch(() => {});
  await refreshGroups();
}
export async function transferGroup(gid: string, userId: string): Promise<void> {
  // Stepping down: every key generation I hold is wrapped to my own public key on the server, so I stay able to recover them as a member.
  const keys = s.groupKeys.get(gid);
  if (!keys || keys.size === 0) throw new ApiError(0, "forbidden");
  const selfWraps: { gen: number; wrap: string }[] = [];
  for (const [gen, key] of keys) selfWraps.push({ gen, wrap: await wrapKey(me().publicKey, key, KX_EPOCHS) });
  await api().post(`/groups/${gid}/transfer`, { userId, selfWraps });
  await refreshGroups();
}
/** Mutes (or unmutes) one member, or the whole group when `userId` is left out. The owner and administrators can never be muted. */
export async function muteGroup(gid: string, muted: boolean, userId?: string): Promise<void> {
  await api().post(`/groups/${gid}/mute`, userId ? { muted, userId } : { muted });
  await refreshGroups();
}
/** Whether ordinary members may delete their own messages in the group. */
export async function setMemberDelete(gid: string, allowed: boolean): Promise<void> {
  await api().post(`/groups/${gid}/member-delete`, { allowed });
  await refreshGroups();
}
/** An administrator who is a member makes themselves the owner. Nothing is re-keyed: a member already holds the current key. */
export async function takeOverGroup(gid: string): Promise<void> {
  await api().post(`/groups/${gid}/take-over`);
  await refreshGroups();
}
export async function deleteGroup(gid: string): Promise<void> {
  await api().del(`/groups/${gid}`);
  s.groupKeys.delete(gid);
  await deleteRecord(`group:${gid}`).catch(() => {});
  await refreshGroups();
}

// ---------- favourites ----------
export async function addFavorite(conv: string, msg: Msg, from: string): Promise<void> {
  const p = msg.payload;
  if (!p || p.k === "call") return; // a call record is not something to keep
  const id = `${conv}.${msg.id}`.slice(0, 70);
  const base = { id, conv, from, time: msg.time, savedAt: Date.now(), gen: s.fav?.current ?? 0 };
  let fav: Favorite;
  if (p.k === "text") {
    fav = { ...base, text: p.text, kind: "text" };
    await putFavorite(fav);
  } else {
    const storedId = p.k === "voice" ? p.voice.id : p.k === "image" ? p.image.id : p.file.id;
    if (!storedId) return; // still uploading: there is nothing to copy yet
    // A file's name is sealed as its text, so it goes with the favourite epoch like any text.
    fav =
      p.k === "voice"
        ? { ...base, text: "", kind: "voice", ms: p.voice.ms }
        : p.k === "image"
          ? { ...base, text: "", kind: "image", w: p.image.w, h: p.image.h }
          : { ...base, text: p.file.name, kind: "file", size: p.file.size };
    const constant = s.fav?.constants.get(s.fav.current);
    if (!s.fav || constant === undefined || !s.mk) throw new ApiError(0, "unavailable");
    const archive = { gen: s.fav.current, constant };
    // The chat's copy expires and its keys are destroyed, so the bytes are opened here and sealed again under the favourite's own key and epoch.
    // A picture with a preview keeps both parts (the favourites page shows the preview and fetches the picture when it is opened).
    const t = p.k === "image" ? p.image.t : undefined;
    const bytes = await openStored(conv, msg, storedId, t ? { t, of: "picture" } : undefined);
    if (!bytes) throw new ApiError(404, "not_found");
    let raw = await sealFavoriteBytes(s.mk, archive, me().userId, id, bytes);
    if (t) {
      const preview = await openStored(conv, msg, storedId, { t, of: "thumb" });
      if (!preview) throw new ApiError(404, "not_found");
      const head = await sealFavoriteBytes(s.mk, archive, me().userId, thumbId(id), preview);
      raw = joinBytes(head, raw);
      fav = { ...fav, t: head.length };
    }
    if (p.k === "file" ? raw.length > FILE_MAX_BYTES + 1024 : !fitsServer(raw.length)) throw new ApiError(413, "too_large");
    const up = await api().post<{ fileId: string; upload: UploadTarget }>("/favorites/files", { size: raw.length });
    await uploadBytes(up.upload, raw);
    await putFavorite(fav, up.fileId);
    wipeFavoriteCache(id);
  }
  patch({ favorites: [fav, ...useChat.getState().favorites.filter((f) => f.id !== fav.id)] });
  void refreshUsage();
}
/** Writes a note of the person's own into the favourites (protocol 9: a favourite with no chat, so removing a contact never takes it). */
export async function addNote(text: string): Promise<void> {
  const body = Array.from(text.trim()).slice(0, NOTE_MAX).join("");
  if (!body) return;
  const bytes = randomBytes(8);
  const id = `note-${Array.from(bytes, (b) => (b % 36).toString(36)).join("")}`;
  const now = Date.now();
  const fav: Favorite = { id, conv: "", from: me().handle, text: body, time: now, savedAt: now, gen: s.fav?.current ?? 0, kind: "note" };
  await putFavorite(fav);
  patch({ favorites: [fav, ...useChat.getState().favorites] });
  void refreshUsage();
}
/**
 * Changes the text of a note of one's own. Only notes can be edited (a saved chat message is a copy of what was said and stays as it was). The record keeps its
 * name, so it stays sealed under the favourite epoch it was made in; a note whose epoch is destroyed cannot be opened and so not edited either.
 */
export async function editNote(id: string, text: string): Promise<void> {
  const f = useChat.getState().favorites.find((x) => x.id === id);
  const body = Array.from(text.trim()).slice(0, NOTE_MAX).join("");
  const constant = f ? s.fav?.constants.get(f.gen) : undefined;
  if (!f || f.kind !== "note" || f.text === null || !body || constant === undefined || !s.mk) throw new ApiError(0, "unavailable");
  const sealed = await sealFavoriteText(s.mk, { gen: f.gen, constant }, me().userId, id, body);
  await putRecord(`fav:${f.gen}:${id}`, { conv: "", from: f.from, time: f.time, savedAt: f.savedAt, editedAt: Date.now(), sealed, kind: "note" });
  patch({ favorites: useChat.getState().favorites.map((x) => (x.id === id ? { ...x, text: body } : x)) });
}
export async function removeFavorite(id: string): Promise<void> {
  const f = useChat.getState().favorites.find((x) => x.id === id);
  if (f) await deleteRecord(`fav:${f.gen}:${id}`);
  if (f) s.keep?.dropBlobs("", ["all", "thumb", "picture"].map((p) => `${f.gen}:${id}|${p}`));
  wipeFavoriteCache(id);
  patch({ favorites: useChat.getState().favorites.filter((f) => f.id !== id) });
  void refreshUsage();
}

/** The opened file of a favourite is kept in memory under this key (the maps of opened voice and picture files), until the chat locks or the favourite goes. */
const favKey = (id: string): string => `fav:${id}`;
/** The name a favourite's preview is sealed under: bound to the favourite like its picture, and never interchangeable with it. */
const thumbId = (id: string): string => `${id}#t`;
function wipeFavoriteCache(id: string): void {
  stopVoiceIf(favKey(id));
  s.voice.get(favKey(id))?.fill(0);
  s.voice.delete(favKey(id));
  for (const key of [favKey(id), "thumb:" + favKey(id)]) {
    const url = s.images.get(key);
    if (url) URL.revokeObjectURL(url);
    s.images.delete(key);
    s.imageLoads.delete(key);
  }
}

/**
 * Downloads and opens the voice message or picture saved with a favourite: a short-lived address (owner only), the raw ciphertext, opened with the
 * favourite's own key. Returns null when it is gone for good (the favourite epoch was destroyed, or the object is gone) or does not open.
 */
async function openFavoriteFile(f: Favorite, part?: "thumb" | "picture"): Promise<Uint8Array | null> {
  const constant = s.fav?.constants.get(f.gen);
  if (constant === undefined || !s.mk) return null;
  // With a preview, `t` bytes at the start are the preview and the rest is the picture; only the part asked for is downloaded.
  const span = f.t && part ? (part === "thumb" ? { from: 0, to: f.t - 1 } : { from: f.t }) : undefined;
  let raw: Uint8Array;
  const keptId = `${f.gen}:${f.id}|${span ? part : "all"}`;
  const keep = f.kind === "file" ? undefined : s.keep; // a file's bytes are not kept on the device
  try {
    const kept = (await keep?.blob("", keptId)) ?? null;
    if (kept) raw = kept;
    else {
      const { download } = await api().get<{ download: { url: string; expiresAt: number } }>(`/favorites/${encodeURIComponent(`fav:${f.gen}:${f.id}`)}/file`);
      raw = await downloadBytes(download.url, span);
      keep?.keepBlob("", keptId, raw, part === "thumb" || f.kind === "voice");
    }
  } catch (e) {
    if (e instanceof ApiError && (e.status === 404 || e.status === 410)) return null;
    throw e;
  }
  try {
    return await openFavoriteBytes(s.mk, { gen: f.gen, constant }, me().userId, span && part === "thumb" ? thumbId(f.id) : f.id, f.gen, raw);
  } catch {
    return null;
  }
}

/** The bytes of a file saved as a favourite, to be saved by the person; null when they are gone for good. */
export function favoriteFileBytes(f: Favorite): Promise<Uint8Array | null> {
  return openFavoriteFile(f);
}

/** Plays the recording saved with a favourite. Throws ApiError for the caller to show; false when it cannot be opened (gone). */
export async function playFavoriteVoice(f: Favorite): Promise<boolean> {
  if (f.kind !== "voice") return false;
  let bytes = s.voice.get(favKey(f.id));
  if (!bytes) {
    const opened = await openFavoriteFile(f);
    if (!opened) return false;
    bytes = opened;
    s.voice.set(favKey(f.id), bytes);
  }
  await playVoice(favKey(f.id), bytes);
  return true;
}

/** A blob URL of the picture saved with a favourite (opened on the first call, kept until lock()); null when it is gone. */
export function favoriteImageUrl(f: Favorite): Promise<string | null> {
  if (f.kind !== "image") return Promise.resolve(null);
  if (s.images.has(favKey(f.id))) return Promise.resolve(s.images.get(favKey(f.id)) ?? null);
  // The list only needs the small preview, when there is one: the picture itself is fetched when it is opened (favoriteFullImageUrl).
  return f.t ? loadFavoritePicture(f, "thumb:" + favKey(f.id), "thumb") : favoriteFullImageUrl(f);
}

/** The whole picture saved with a favourite, as a blob URL (past the preview, when there is one). */
export function favoriteFullImageUrl(f: Favorite): Promise<string | null> {
  if (f.kind !== "image") return Promise.resolve(null);
  return loadFavoritePicture(f, favKey(f.id), f.t ? "picture" : undefined);
}

function loadFavoritePicture(f: Favorite, key: string, part?: "thumb" | "picture"): Promise<string | null> {
  const have = s.images.get(key);
  if (have) return Promise.resolve(have);
  const under = s.imageLoads.get(key);
  if (under) return under;
  const load = (async () => {
    const bytes = await openFavoriteFile(f, part);
    if (!bytes) return null;
    const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type: sniffFormat(bytes) }));
    s.images.set(key, url);
    return url;
  })().finally(() => s.imageLoads.delete(key));
  s.imageLoads.set(key, load);
  return load;
}

// ---------- account settings ----------
/** The chosen language follows the account (encrypted in the vault); nothing is stored in the browser. */
const saveSettings = (): Promise<void> =>
  putRecord("settings", { lang: useLangStore.getState().lang, sound: useChat.getState().sound, notifyDismissed: useChat.getState().notifyDismissed }).catch(() => {});

export async function saveLanguage(lang: "zh" | "en"): Promise<void> {
  setLang(lang);
  await saveSettings();
}

export async function dismissNotifyPrompt(): Promise<void> {
  patch({ notifyDismissed: true });
  await saveSettings();
}

export async function setSoundEnabled(on: boolean): Promise<void> {
  patch({ sound: on });
  if (on) playChime();
  await saveSettings();
}

export async function changeHandle(handle: string, onProgress: OnProgress): Promise<void> {
  const solution = await pow("rename", me().userId, onProgress);
  const r = await api().post<{ handle: string }>("/auth/handle", { handle, pow: solution });
  patch({ me: { ...me(), handle: r.handle } });
}

interface Verification {
  verifyId: string;
  finishLoginRequest: string;
}

/** The password, up to the message that proves it, which is not sent yet. A wrong password stops here. */
async function beginVerify(password: string, purpose: "password" | "delete" | "unlock" | "wipeall" | "device", onProgress?: OnProgress): Promise<Verification> {
  const flow = new PasswordFlow(password);
  try {
    const startLoginRequest = await flow.startLogin();
    const solution = await pow(purpose, me().userId, onProgress);
    onProgress?.({ step: "server" });
    const start = await api().request<{ verifyId: string; userId: string; loginResponse: string }>("POST", "/auth/verify/start", { purpose, pow: solution, startLoginRequest }, { keepSession: true });
    onProgress?.({ step: "derive" });
    const done = await flow.finishLogin(start.loginResponse, start.userId);
    if (!done) throw wrongPassword();
    done.kek.fill(0);
    onProgress?.({ step: "server" });
    return { verifyId: start.verifyId, finishLoginRequest: done.finishLoginRequest };
  } finally {
    flow.wipe();
  }
}

/** For the actions that take a one-time proof in place of the password (opaque.md): the message goes to `verify/finish`, which answers with it. */
async function stepUp(password: string, purpose: "password" | "delete" | "unlock" | "wipeall", onProgress?: OnProgress): Promise<string> {
  const v = await beginVerify(password, purpose, onProgress);
  const r = await api().request<{ proof: string }>("POST", "/auth/verify/finish", v, { keepSession: true });
  return r.proof;
}

export async function changePassword(current: string, next: string, onProgress?: OnProgress): Promise<void> {
  const proof = await stepUp(current, "password", onProgress);
  const flow = new PasswordFlow(next);
  let kek: Uint8Array | null = null;
  try {
    const registrationRequest = await flow.startRegistration();
    onProgress?.({ step: "server" });
    const start = await api().request<{ pwId: string; registrationResponse: string }>("POST", "/auth/password/start", { proof, registrationRequest }, { keepSession: true });
    onProgress?.({ step: "derive" });
    const done = await flow.finishRegistration(start.registrationResponse, me().userId);
    kek = done.kek;
    const wrappedMK = await wrapMasterKey(s.mk!, kek);
    onProgress?.({ step: "server" });
    await api().request("POST", "/auth/password/finish", { pwId: start.pwId, registrationRecord: done.registrationRecord, wrappedMK }, { keepSession: true });
    s.wrappedMK = wrappedMK;
    s.enrollTicket = null;
    s.signInGone(me().userId); // the server has ended the registration for a code
  } finally {
    kek?.fill(0);
    flow.wipe();
  }
}

/** Opens the management lock again (the server checks the password and the work; it enforces the lock, not this page). */
export async function unlockAdmin(password: string, onProgress?: OnProgress): Promise<void> {
  const proof = await stepUp(password, "unlock", onProgress);
  await api().request("POST", "/admin/unlock", { proof }, { keepSession: true });
}

export async function deleteAccount(password: string, onProgress?: OnProgress): Promise<void> {
  const proof = await stepUp(password, "delete", onProgress);
  await api().request("POST", "/auth/delete", { proof }, { keepSession: true });
  s.signInGone(me().userId);
  lock(null);
}

/** An administrator sets (or, with "", clears) a person's code name; nobody is told. Errors: `alias_taken`, `handle_reserved`, `bad_request`, `stepup_required`. */
export async function adminSetAlias(userId: string, alias: string): Promise<string> {
  const r = await api().post<{ alias?: string }>(`/admin/users/${encodeURIComponent(userId)}/alias`, { alias });
  const next = r.alias ?? alias;
  const st = useChat.getState();
  patch({
    contacts: st.contacts.map((c) => (c.userId === userId ? { ...c, alias: next || undefined } : c)),
    groups: st.groups.map((g) => ({ ...g, members: g.members.map((x) => (x.userId === userId ? { ...x, alias: next || undefined } : x)) })),
  });
  return next;
}

/** The administrator deletes someone: the handle is typed out and sent along, and the server checks it again. */
export async function adminDeleteUser(userId: string, handle: string, onProgress?: OnProgress): Promise<void> {
  const solution = await pow("userdelete", userId, onProgress);
  await api().post(`/admin/users/${userId}/delete`, { confirmHandle: handle, pow: solution });
}

/** Erases everything on the server, the administrator included. Every session ends with it, so the page returns to the sign-in. */
export async function wipeEverything(password: string, onProgress?: OnProgress): Promise<void> {
  const proof = await stepUp(password, "wipeall", onProgress);
  await api().request("POST", "/admin/wipe-all", { confirm: "WIPE ALL", proof }, { keepSession: true });
  lock(s.lockNotice("kicked"));
}

/** The acknowledgement of a message says how many this person has sent this month: the counter follows it, with no request of its own. */
function countSent(used: unknown): void {
  const usage = useChat.getState().usage;
  if (usage && typeof used === "number" && Number.isFinite(used)) patch({ usage: { ...usage, used } });
}

/** Read when the "Me" pages open, after a sign-in and after a `monthly_limit` (never after every message: it reads all of the person's favourites). */
export async function refreshUsage(eventual = false): Promise<void> {
  try {
    patch({ usage: await readList<NonNullable<ChatState["usage"]>>("/usage", eventual ? "?eventual=1" : "") });
  } catch {
    /* the count is only shown, never needed */
  }
}

export const rawApi = (): Api => api();

// In development a hot update of this module would leave the old and the new copy sharing one signed-in screen: reload the page instead.
import.meta.hot?.accept(() => window.location.reload());
