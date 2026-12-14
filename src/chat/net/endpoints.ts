import { builtPools, getConfig, setPools, signedSeq } from "../config";
import { hostMatches, parseEndpoints, unusableEndpoints } from "../csp";

/**
 * The signed address list: a way to move the pages to new server addresses without rebuilding them.
 *
 * `endpoints.json` sits next to every copy of the page (`/chat/endpoints.json`):
 *   { "v": 1, "seq": 7, "api": ["https://api.example.com"], "ws": ["wss://ws.example.com"], "sig": "<base64>" }
 * `sig` is an Ed25519 signature, by a key whose public half is in the build (`VITE_CHAT_ENDPOINTS_KEY`), over `canonical()`. The private key never
 * leaves the operator, so whoever controls a copy of the page, or the network between the page and its files, cannot point it elsewhere. Of the
 * lists that verify, the one with the highest `seq` wins. Its addresses go in front of the build's own, which stay as the fallback behind them.
 *
 * Three limits keep it from widening what the page can reach: the page's CSP only allows the families of names named at build time
 * (`VITE_CHAT_ENDPOINT_HOSTS`, e.g. `*.example.com`), an address outside them is dropped here too, and the page stores nothing (memory only).
 *
 * The phone app has no CSP and cannot be redeployed, so it differs in two ways: a signed address may be any host (`anyHost`), and the list
 * with the highest `seq` is kept on the phone (`store`) and checked again when read. It can also be given a list by hand, as one line of
 * base64 (`importEndpoints`), which the management page makes (`makeEndpointText`).
 */

export interface SignedEndpoints {
  seq: number;
  api: string[];
  ws: string[];
}

/** A list together with its signature: what a file, a stored copy and a pasted line hold. */
export interface SignedFile extends SignedEndpoints {
  v: 1;
  sig: string;
}

/** Where a client that can keep the list keeps it. */
export interface EndpointStore {
  load(): Promise<string | null>;
  save(text: string): Promise<unknown>;
}

/** The exact text that is signed: one unambiguous line per field, so no two different lists can have the same text. */
export function canonical(e: SignedEndpoints): string {
  return ["chat-endpoints-v1", String(e.seq), e.api.join(","), e.ws.join(",")].join("\n");
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const strings = (v: unknown): string[] | null => (Array.isArray(v) && v.length <= 32 && v.every((x) => typeof x === "string" && x.length <= 300) ? (v as string[]) : null);

const fromB64 = (s: string): Uint8Array => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

/** The signed list if its signature verifies, else null. Never throws: a bad file is the same as no file. */
export async function verifyEndpoints(json: unknown, publicKeyB64: string, subtle: SubtleCrypto | undefined = globalThis.crypto?.subtle): Promise<SignedEndpoints | null> {
  try {
    if (!subtle || !isRecord(json) || json.v !== 1) return null;
    const api = strings(json.api);
    const ws = strings(json.ws);
    if (!api || !ws || !Number.isSafeInteger(json.seq) || (json.seq as number) < 0 || typeof json.sig !== "string" || json.sig.length > 200) return null;
    // A comma would let one entry pass as two in the signed text.
    if ([...api, ...ws].some((x) => /[,\n]/.test(x))) return null;
    const list: SignedEndpoints = { seq: json.seq as number, api, ws };
    const key = await subtle.importKey("raw", fromB64(publicKeyB64) as BufferSource, { name: "Ed25519" }, false, ["verify"]);
    const ok = await subtle.verify({ name: "Ed25519" }, key, fromB64(json.sig) as BufferSource, new TextEncoder().encode(canonical(list)) as BufferSource);
    return ok ? list : null;
  } catch {
    return null;
  }
}

export interface EndpointDeps {
  fetchImpl?: typeof fetch;
  subtle?: SubtleCrypto;
  timeoutMs?: number;
  /** The page's own origin, to turn a path into an address (default: where the page is). */
  origin?: string;
  /** A signed address may be any host, not only the families the build names (the phone app). */
  anyHost?: boolean;
  store?: EndpointStore;
}

const fileOf = (l: SignedEndpoints, sig: string): SignedFile => ({ v: 1, seq: l.seq, api: l.api, ws: l.ws, sig });

async function readFile(json: unknown, publicKeyB64: string, subtle?: SubtleCrypto): Promise<SignedFile | null> {
  const list = await verifyEndpoints(json, publicKeyB64, subtle);
  return list ? fileOf(list, (json as { sig: string }).sig) : null;
}

/** The best verified list among the sources (all asked at once), or null. */
export async function fetchSigned(sources: string[], publicKeyB64: string, deps: EndpointDeps = {}): Promise<SignedFile | null> {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const origin = deps.origin ?? location.origin;
  const one = async (url: string): Promise<SignedFile | null> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), deps.timeoutMs ?? 2000);
    try {
      const res = await fetchImpl(url, {
        method: "GET",
        credentials: "omit",
        cache: "no-cache",
        referrerPolicy: "no-referrer",
        signal: controller.signal,
      });
      if (!res.ok) return null;
      return await readFile(await res.json(), publicKeyB64, deps.subtle);
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  };
  const urls = [...new Set(sources.map((s) => new URL(s, origin).href))]; // the page's own path and its absolute form are one file
  const found = (await Promise.all(urls.map(one))).filter((x): x is SignedFile => x !== null);
  return found.length ? found.reduce((best, e) => (e.seq > best.seq ? e : best)) : null;
}

/** The signed addresses that the build allows (a family of names it named, or a host it already carries; any with `anyHost`), in the order given, then the build's own. */
export function mergePool(signed: string[], built: string[], kind: "http" | "ws", families: string[], anyHost = false): string[] {
  const known = new Set(built.map((u) => new URL(u).hostname));
  const allowed = parseEndpoints(signed.join(","), kind).filter((u) => {
    const host = new URL(u).hostname;
    return anyHost || known.has(host) || hostMatches(host, families);
  });
  return [...new Set([...allowed, ...built])];
}

const listeners = new Set<() => void>();

/** Called when the addresses in use have changed, for whoever read them once and holds on to them. */
export function onPoolsChanged(run: () => void): () => void {
  listeners.add(run);
  return () => void listeners.delete(run);
}

/** Puts a verified list in front of the build's own addresses, unless a newer one is in use. */
function applyList(list: SignedEndpoints, families: string[], anyHost: boolean): boolean {
  if (list.seq < signedSeq()) return false;
  const inUse = (): string => {
    const { api, ws } = getConfig();
    return JSON.stringify([api, ws]);
  };
  const before = inUse();
  const built = builtPools();
  setPools({
    api: mergePool(list.api, built.api, "http", families, anyHost),
    ws: mergePool(list.ws, built.ws, "ws", families, anyHost),
    seq: list.seq,
  });
  if (inUse() !== before) listeners.forEach((run) => run());
  return true;
}

async function keep(store: EndpointStore | undefined, file: SignedFile): Promise<void> {
  await store?.save(JSON.stringify(file)).catch(() => undefined);
}

/**
 * Called before the page is drawn, and by the app again when the server cannot be reached: takes the stored list (if any), then fetches the
 * signed list, and puts the addresses of the newest that verifies in front of the build's. Does nothing in a build without a public key.
 */
export async function refreshEndpoints(deps: EndpointDeps = {}): Promise<void> {
  const { signed } = getConfig();
  if (!signed) return;
  const anyHost = deps.anyHost === true;
  if (deps.store) {
    const text = await deps.store.load().catch(() => null);
    let json: unknown = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      /* a damaged copy is no copy */
    }
    const saved = json ? await readFile(json, signed.key, deps.subtle) : null;
    if (saved) applyList(saved, signed.hosts, anyHost);
  }
  if (signed.sources.length === 0) return;
  const found = await fetchSigned(signed.sources, signed.key, deps);
  if (found && applyList(found, signed.hosts, anyHost)) await keep(deps.store, found);
}

/** The longest pasted line that is looked at. */
const TEXT_MAX = 20_000;

export type ImportResult = "ok" | "invalid" | "old";

/** A list given by hand. Line breaks and spaces that a chat program added do not matter. */
export async function importEndpoints(text: string, deps: EndpointDeps = {}): Promise<ImportResult> {
  const { signed } = getConfig();
  const line = text.replace(/\s+/g, "");
  if (!signed || !line || line.length > TEXT_MAX) return "invalid";
  let json: unknown;
  try {
    json = JSON.parse(atob(line));
  } catch {
    return "invalid";
  }
  const file = await readFile(json, signed.key, deps.subtle);
  if (!file) return "invalid";
  if (!applyList(file, signed.hosts, deps.anyHost === true)) return "old";
  await keep(deps.store, file);
  return "ok";
}

export type MakeResult =
  | { ok: true; text: string; seq: number }
  /** `api` / `ws`: an address is missing or unusable. `key`: not an Ed25519 private key file, or no Ed25519 here. `wrongKey`: clients do not trust it. */
  | { ok: false; why: "api" | "ws" | "key" | "wrongKey" };

/**
 * Signs a list with the operator's private key (the text of the PEM file) and gives the line to hand to people. The key is used here and
 * nowhere else: it is not stored and not sent. `seq` is the time, so that the newest list wins.
 */
export async function makeEndpointText(
  input: { api: string; ws: string; privateKey: string; now?: number },
  subtle: SubtleCrypto | undefined = globalThis.crypto?.subtle,
): Promise<MakeResult> {
  const pool = (raw: string, kind: "http" | "ws"): string[] | null => {
    const out = parseEndpoints(raw, kind);
    return out.length === 0 || out.length > 32 || unusableEndpoints(raw, kind).length ? null : out;
  };
  const api = pool(input.api, "http");
  if (!api) return { ok: false, why: "api" };
  const ws = pool(input.ws, "ws");
  if (!ws) return { ok: false, why: "ws" };
  const list: SignedEndpoints = { seq: Math.floor((input.now ?? Date.now()) / 1000), api, ws };
  let sig: string;
  try {
    const der = fromB64(input.privateKey.replace(/-----[^-]+-----/g, "").replace(/\s+/g, ""));
    const key = await subtle!.importKey("pkcs8", der as BufferSource, { name: "Ed25519" }, false, ["sign"]);
    const bytes = await subtle!.sign({ name: "Ed25519" }, key, new TextEncoder().encode(canonical(list)) as BufferSource);
    sig = btoa(String.fromCharCode(...new Uint8Array(bytes)));
  } catch {
    return { ok: false, why: "key" };
  }
  const file = fileOf(list, sig);
  const trusted = getConfig().signed?.key;
  if (trusted && !(await verifyEndpoints(file, trusted, subtle))) return { ok: false, why: "wrongKey" };
  return { ok: true, text: btoa(JSON.stringify(file)), seq: list.seq };
}
