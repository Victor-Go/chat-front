/**
 * What a signed-in client keeps in the local data store, in the client's own terms: the lists it reads at sign-in, the records of the encrypted
 * storage, messages as they came from the server (ciphertext) and the sealed bytes of pictures and recordings. Everything here is a cache of
 * the server: a failure to read or write it costs a request, never the person's work.
 */
import { OpenBox, type Op, type Store } from "./box";

/** A chat as an unlock describes it: id, last message number, revision, my read position, the others' read position. */
export type ChatRow = [conv: string, lastSeq: number, rev: number, myRead: number, peerRead: number];

/** The part of an unlock's answer that is for a client which keeps local data. */
export interface UnlockInfo {
  n: number;
  next: { n: number; share: string };
  chg: string;
  chats?: ChatRow[];
  epochs?: unknown;
}

/** A message as the server sends and stores it. */
export interface KeptMessage {
  conv: string;
  seq: number;
  senderId: string;
  clientMsgId: string;
  epoch: number;
  gen: number;
  ct: string;
  serverTime: number;
  role: string;
  deleted?: boolean;
  kind?: string;
  data?: Record<string, unknown>;
}

/** What is held of one chat: every message the server has with a number from `low` to `last`, as of revision `rev`. */
export interface ChatMeta {
  low: number;
  last: number;
  rev: number;
  /** The server has messages older than `low`. */
  hasMore: boolean;
}

export interface VaultRow {
  id: string;
  version: number;
  ciphertext: string;
  deleted?: boolean;
}

interface State {
  chg: string;
  fullAt: number;
  vseq: number;
  rows: ChatRow[];
}

/** What an unlock has to read from the server. */
export interface Plan {
  full: boolean;
  people: boolean;
  /** Read the encrypted storage from this sequence number on; null: nothing to read. */
  storageSince: number | null;
  /** The chats as they are now; null when the answer did not say. */
  rows: ChatRow[] | null;
}

/** What the platform hands to the client after an unlock. */
export interface Kept {
  info: UnlockInfo;
  box: OpenBox;
  /** Sent with the next ticket request, so that the staged share becomes the current one; null when there is nothing to confirm. */
  commit: { deviceId: string; n: number; proof: string } | null;
  /** The server has confirmed share `n`. */
  committed: (n: number) => Promise<void>;
  /** The most bytes of pictures and recordings kept on this device. */
  mediaMax: number;
  /** Called once, when the client locks. */
  released: () => void;
}

export const CHAT_MAX = 500;
const FULL_EVERY_MS = 12 * 3600_000;

interface BlobInfo {
  group: string;
  size: number;
  used: number;
  /** When the bytes were kept. */
  at: number;
  /** Previews and recordings outlast whole pictures when room is needed. */
  small: boolean;
}

export class Keeper {
  private readonly kept: Kept;
  private readonly box: OpenBox;
  private readonly now: () => number;
  private readonly retentionMs: () => number;
  private state: State | null = null;
  private plan_: Plan | null = null;
  private vseq = 0;
  private commitBody_: Kept["commit"];
  private queue: Promise<unknown> = Promise.resolve();
  private readonly chats = new Map<string, ChatMeta>();
  /** Chats whose kept messages are known to be what the server has. */
  private readonly current = new Set<string>();
  /**
   * Chats that have been compared with the server since the live connection came up. What an unlock found current may have missed a message
   * in the moment between the unlock's answer and that connection.
   */
  private readonly verified = new Set<string>();
  /** Bumped by every message that arrives for a chat which is not current: a read of that chat that was under way is not the last word. */
  private readonly missed = new Map<string, number>();
  private blobs: Map<string, BlobInfo> | null = null;

  constructor(kept: Kept, clock: { now: () => number; retentionMs: () => number }) {
    this.kept = kept;
    this.box = kept.box;
    this.now = clock.now;
    this.retentionMs = clock.retentionMs;
    this.commitBody_ = kept.commit;
  }

  /** One piece of work at a time: what is kept is read, changed and written back. */
  private run<T>(work: () => Promise<T>): Promise<T> {
    const next = this.queue.then(work, work);
    this.queue = next.catch(() => {});
    return next;
  }

  lock(): void {
    this.box.lock();
    this.current.clear();
    this.verified.clear();
    this.chats.clear();
    this.kept.released();
  }

  // ---------- the share ----------

  commitBody(): Kept["commit"] {
    return this.commitBody_;
  }
  async committed(n: number): Promise<void> {
    if (this.commitBody_?.n !== n) return;
    await this.kept.committed(n);
    this.commitBody_ = null;
  }

  // ---------- what an unlock has to read ----------

  get info(): UnlockInfo {
    return this.kept.info;
  }

  plan(): Promise<Plan> {
    return this.run(async () => {
      let state = this.box.fresh ? null : await this.box.get<State>("meta", "state");
      const now = this.now();
      const full = !state || typeof state.chg !== "string" || !(now - state.fullAt < FULL_EVERY_MS) || now < state.fullAt;
      if (full) {
        // The lists and the records are read again as a whole. Messages and files stay: each chat is brought up to date by its revision.
        if (!this.box.fresh) await this.box.commit([{ delGroup: "vault", group: "" }, { delGroup: "get", group: "" }]);
        state = null;
      }
      this.state = state;
      this.vseq = state?.vseq ?? 0;
      const [people, storage, chats] = this.kept.info.chg.split(".");
      const had = state?.chg.split(".");
      const rows = this.kept.info.chats ?? (had && had[2] === chats ? (state?.rows ?? null) : null);
      this.plan_ = {
        full,
        people: full || had?.[0] !== people,
        storageSince: full ? 0 : had?.[1] !== storage ? this.vseq : null,
        rows,
      };
      return this.plan_;
    });
  }

  /** Everything the plan asked for has been read and kept: from now on the change number of this unlock is what this device holds. */
  settle(rows: ChatRow[] | null): Promise<void> {
    return this.run(async () => {
      const plan = this.plan_;
      if (!plan) return;
      const known = rows ?? plan.rows;
      const ops: Op[] = [{ put: "meta", id: "state", value: { chg: this.kept.info.chg, fullAt: plan.full ? this.now() : (this.state?.fullAt ?? this.now()), vseq: this.vseq, rows: known ?? [] } satisfies State }];
      if (known) {
        const alive = new Set(known.map((r) => r[0]));
        for (const { id } of await this.box.list<ChatMeta>("chat")) if (!alive.has(id)) ops.push(...(await this.dropOps(id)));
      }
      // What is past the retention period goes now, whether or not its chat is opened again. (A favourite's file has no chat and no period.)
      for (const { id } of await this.box.list<ChatMeta>("chat")) await this.messages(id);
      const oldest = this.now() - this.retentionMs();
      const index = await this.index();
      for (const [key, b] of index) {
        if (b.group === "" || !(b.at < oldest)) continue;
        index.delete(key);
        ops.push({ del: "blob", group: b.group, id: (JSON.parse(key) as [string, string])[1] }, { del: "blobix", id: key });
      }
      await this.box.commit(ops);
    });
  }

  // ---------- answers to the GETs of a sign-in ----------

  readList<T>(path: string): Promise<T | null> {
    return this.run(() => this.box.get<T>("get", path)).catch(() => null);
  }
  keepList(path: string, value: unknown): void {
    void this.run(() => this.box.commit([{ put: "get", id: path, value }])).catch(() => {});
  }

  // ---------- records of the encrypted storage ----------

  vault(): Promise<VaultRow[]> {
    return this.run(async () => (await this.box.list<VaultRow>("vault")).map((r) => r.value));
  }
  applyVault(records: VaultRow[], seq: number): Promise<void> {
    return this.run(async () => {
      await this.box.commit(records.map((r): Op => (r.deleted ? { del: "vault", id: r.id } : { put: "vault", id: r.id, value: { id: r.id, version: r.version, ciphertext: r.ciphertext } })));
      this.vseq = seq;
    });
  }
  keepRecord(id: string, version: number, ciphertext: string): void {
    void this.run(() => this.box.commit([{ put: "vault", id, value: { id, version, ciphertext } }])).catch(() => {});
  }
  dropRecord(id: string): void {
    void this.run(() => this.box.commit([{ del: "vault", id }])).catch(() => {});
  }

  // ---------- messages ----------

  private async meta(conv: string): Promise<ChatMeta | null> {
    const have = this.chats.get(conv);
    if (have) return have;
    const stored = await this.box.get<ChatMeta>("chat", conv);
    if (stored) this.chats.set(conv, stored);
    return stored;
  }

  chat(conv: string): Promise<ChatMeta | null> {
    return this.run(() => this.meta(conv)).catch(() => null);
  }

  isCurrent(conv: string): boolean {
    return this.current.has(conv);
  }
  markCurrent(conv: string): void {
    this.current.add(conv);
  }
  isVerified(conv: string): boolean {
    return this.verified.has(conv);
  }
  markVerified(conv: string): void {
    this.verified.add(conv);
  }
  /** Nothing is known to be current any more (the live connection was down). */
  doubtAll(): void {
    this.current.clear();
    this.verified.clear();
  }
  missedCount(conv: string): number {
    return this.missed.get(conv) ?? 0;
  }

  private async messages(conv: string): Promise<KeptMessage[]> {
    const oldest = this.now() - this.retentionMs();
    const all = (await this.box.list<KeptMessage>("msg", conv)).map((r) => r.value);
    const gone = all.filter((m) => m.serverTime < oldest);
    if (gone.length > 0) await this.box.commit(gone.map((m): Op => ({ del: "msg", group: conv, id: String(m.seq) })));
    return all.filter((m) => m.serverTime >= oldest).sort((a, b) => a.seq - b.seq);
  }

  /** The newest `count` kept messages of a chat, oldest first, and whether there are older ones (here or on the server). */
  newest(conv: string, count: number): Promise<{ messages: KeptMessage[]; last: number; hasMore: boolean } | null> {
    return this.run(async () => {
      const meta = await this.meta(conv);
      if (!meta) return null;
      const all = await this.messages(conv);
      return { messages: all.slice(-count), last: meta.last, hasMore: meta.hasMore || all.length > count };
    });
  }

  /** The newest `count` kept messages older than `before`; null when what is kept cannot answer that, and the server must. */
  older(conv: string, before: number, count: number): Promise<{ messages: KeptMessage[]; hasMore: boolean } | null> {
    return this.run(async () => {
      const meta = await this.meta(conv);
      if (!meta || before < meta.low) return null;
      const all = (await this.messages(conv)).filter((m) => m.seq < before);
      if (all.length >= count) return { messages: all.slice(-count), hasMore: meta.hasMore || all.length > count };
      return meta.hasMore ? null : { messages: all, hasMore: false };
    });
  }

  /** How many kept messages from other people lie after `myRead` (at most 100, as the server counts). */
  unread(conv: string, myRead: number, me: string): Promise<number> {
    return this.run(async () => Math.min(100, (await this.messages(conv)).filter((m) => m.seq > myRead && m.senderId !== me && !m.deleted).length));
  }

  private put(conv: string, messages: KeptMessage[], meta: ChatMeta, before: Op[] = []): Promise<void> {
    const ops: Op[] = [...before, ...messages.map((m): Op => ({ put: "msg", group: conv, id: String(m.seq), value: { ...m, conv } })), { put: "chat", id: conv, value: meta }];
    return this.box.commit(ops).then(() => void this.chats.set(conv, meta));
  }

  private async trim(conv: string): Promise<void> {
    const meta = await this.meta(conv);
    if (!meta || meta.last - meta.low < CHAT_MAX + 50) return;
    const all = await this.messages(conv);
    if (all.length <= CHAT_MAX) return;
    const cut = all.slice(0, all.length - CHAT_MAX);
    await this.put(conv, [], { ...meta, low: all[cut.length].seq, hasMore: true }, cut.map((m): Op => ({ del: "msg", group: conv, id: String(m.seq) })));
  }

  /** The newest page from the server becomes all that is kept of the chat. */
  replaceChat(conv: string, messages: KeptMessage[], last: number, rev: number, hasMore: boolean): Promise<void> {
    return this.run(() => {
      this.chats.delete(conv);
      const low = messages.reduce((n, m) => Math.min(n, m.seq), last + 1);
      return this.put(conv, messages, { low, last, rev, hasMore }, [{ delGroup: "msg", group: conv }]);
    });
  }

  /** Messages newer than what is kept, read from the server in order. */
  append(conv: string, messages: KeptMessage[], last: number, rev: number): Promise<void> {
    return this.run(async () => {
      const meta = await this.meta(conv);
      if (!meta) return;
      const top = messages.reduce((n, m) => Math.max(n, m.seq), meta.last);
      await this.put(conv, messages, { ...meta, last: Math.max(top, last), rev });
      await this.trim(conv);
    });
  }

  /** An older page read from the server, kept when it joins what is already here and there is room. */
  extend(conv: string, messages: KeptMessage[], before: number, hasMore: boolean): Promise<void> {
    return this.run(async () => {
      const meta = await this.meta(conv);
      if (!meta || messages.length === 0 || before !== meta.low) return;
      if ((await this.messages(conv)).length + messages.length > CHAT_MAX) return;
      await this.put(conv, messages, { ...meta, low: messages.reduce((n, m) => Math.min(n, m.seq), meta.low), hasMore });
    });
  }

  /** A message that arrived live, or one of mine that the server has acknowledged. */
  live(message: KeptMessage): void {
    const conv = message.conv;
    if (!this.current.has(conv)) {
      this.missed.set(conv, this.missedCount(conv) + 1);
      return;
    }
    void this.run(async () => {
      const meta = await this.meta(conv);
      if (!meta || message.seq <= meta.last) return;
      if (message.seq !== meta.last + 1) {
        this.current.delete(conv);
        return;
      }
      await this.put(conv, [message], { ...meta, last: message.seq });
      await this.trim(conv);
    }).catch(() => void this.current.delete(conv));
  }

  /** Messages that were deleted: only who and when stays. Answers them as they were, for whatever else was kept of them. */
  deleted(conv: string, seqs: readonly number[]): Promise<KeptMessage[]> {
    return this.run(async () => {
      const ops: Op[] = [];
      const was: KeptMessage[] = [];
      for (const seq of seqs) {
        const m = await this.box.get<KeptMessage>("msg", String(seq), conv);
        if (!m || m.deleted) continue;
        was.push(m);
        ops.push({ put: "msg", group: conv, id: String(seq), value: { conv, seq, senderId: m.senderId, role: m.role, serverTime: m.serverTime, clientMsgId: "", epoch: 0, gen: 0, ct: "", deleted: true } satisfies KeptMessage });
      }
      await this.box.commit(ops);
      return was;
    });
  }

  /** An official message that changed. */
  changed(conv: string, seq: number, kind: string, data: Record<string, unknown>): void {
    void this.run(async () => {
      const m = await this.box.get<KeptMessage>("msg", String(seq), conv);
      if (m && !m.deleted) await this.box.commit([{ put: "msg", group: conv, id: String(seq), value: { ...m, kind, data } }]);
    }).catch(() => void this.current.delete(conv));
  }

  private async dropOps(conv: string): Promise<Op[]> {
    this.chats.delete(conv);
    this.current.delete(conv);
    const ops: Op[] = [{ delGroup: "msg", group: conv }, { del: "chat", id: conv }, { delGroup: "blob", group: conv }];
    const index = await this.index();
    for (const [id, b] of index) {
      if (b.group !== conv) continue;
      index.delete(id);
      ops.push({ del: "blobix", id });
    }
    return ops;
  }

  /** The chat is gone for this person: everything kept of it goes. */
  dropChat(conv: string): void {
    void this.run(async () => this.box.commit(await this.dropOps(conv))).catch(() => {});
  }

  // ---------- sealed bytes of pictures and recordings ----------

  private async index(): Promise<Map<string, BlobInfo>> {
    this.blobs ??= new Map((await this.box.list<BlobInfo>("blobix")).map((r) => [r.id, r.value]));
    return this.blobs;
  }
  private static blobKey(group: string, id: string): string {
    return JSON.stringify([group, id]);
  }

  blob(group: string, id: string): Promise<Uint8Array | null> {
    return this.run(async () => {
      const key = Keeper.blobKey(group, id);
      const info = (await this.index()).get(key);
      if (!info) return null;
      const bytes = await this.box.getBytes("blob", id, group);
      if (bytes) {
        info.used = this.now();
        void this.run(() => this.box.commit([{ put: "blobix", id: key, value: info }])).catch(() => {});
      }
      return bytes;
    }).catch(() => null);
  }

  keepBlob(group: string, id: string, bytes: Uint8Array, small: boolean): void {
    void this.run(async () => {
      const index = await this.index();
      const key = Keeper.blobKey(group, id);
      const ops: Op[] = [];
      const evicted: string[] = [];
      let total = bytes.length;
      for (const [k, b] of index) if (k !== key) total += b.size;
      if (total > this.kept.mediaMax) {
        const order = [...index].filter(([k]) => k !== key).sort(([, a], [, b]) => Number(a.small) - Number(b.small) || a.used - b.used);
        for (const [k, b] of order) {
          if (total <= this.kept.mediaMax) break;
          total -= b.size;
          const [g, i] = JSON.parse(k) as [string, string];
          ops.push({ del: "blob", group: g, id: i }, { del: "blobix", id: k });
          evicted.push(k);
        }
      }
      if (total > this.kept.mediaMax) return;
      const info: BlobInfo = { group, size: bytes.length, used: this.now(), at: this.now(), small };
      ops.push({ putBytes: "blob", group, id, bytes }, { put: "blobix", id: key, value: info });
      await this.box.commit(ops);
      for (const k of evicted) index.delete(k);
      index.set(key, info);
    }).catch(() => {});
  }

  dropBlobs(group: string, ids: readonly string[]): void {
    void this.run(async () => {
      const index = await this.index();
      const ops: Op[] = [];
      for (const id of ids) {
        const key = Keeper.blobKey(group, id);
        if (index.delete(key)) ops.push({ del: "blob", group, id }, { del: "blobix", id: key });
      }
      await this.box.commit(ops);
    }).catch(() => {});
  }

  /** For tests: resolves when everything asked for so far has been written or has failed. */
  idle(): Promise<void> {
    return this.run(async () => {}).then(() => this.run(async () => {}));
  }
}

/** A store that lives as long as the page: for a device whose real one cannot be used right now. */
export function memoryStore(): Store {
  const rows = new Map<string, Uint8Array>();
  return {
    get: async (key) => rows.get(key)?.slice() ?? null,
    list: async (prefix) => [...rows].filter(([k]) => k.startsWith(prefix)).map(([k, v]) => [k, v.slice()]),
    write: async (_owner, puts, deletes, prefixes = []) => {
      for (const p of prefixes) for (const k of [...rows.keys()]) if (k.startsWith(p)) rows.delete(k);
      for (const k of deletes) rows.delete(k);
      for (const [k, v] of puts) rows.set(k, v.slice());
    },
    reset: async () => rows.clear(),
    wipe: async () => rows.clear(),
  };
}
