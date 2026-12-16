import { probePool } from "./health";
import { WEB_VERSION } from "../version";

let version = WEB_VERSION;
/** For a host that is not the web page (the Android app): the version its requests carry. */
export const setClientVersion = (v: string): void => {
  version = v;
};

/** Error codes of protocol section 3, plus two the client makes up for failures before any reply. */
export type ErrorCode =
  | "bad_request" | "unauthorized" | "forbidden" | "not_found" | "conflict" | "rate_limited" | "busy"
  | "pow_required" | "pow_invalid" | "invite_required" | "invite_invalid" | "handle_taken" | "alias_taken" | "handle_reserved"
  | "weak_request" | "too_large" | "gone" | "protocol_unsupported" | "stepup_required" | "internal"
  | "network" | "timeout" | "monthly_limit" | "unavailable" | "favorites_full" | "file_quota" | "favorite_file_quota";

export class ApiError extends Error {
  readonly status: number;
  readonly code: ErrorCode;
  readonly extra: Record<string, unknown>;

  constructor(status: number, code: ErrorCode, extra: Record<string, unknown> = {}) {
    super(code);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

const REQUEST_TIMEOUT_MS = 20_000;

/**
 * Thin JSON client. Bearer token only; never cookies, never a referrer, never cached.
 *
 * It takes a pool of addresses of the same server, most preferred first. Before the first request (and again after a request failed
 * to reach any server) `probePool` picks the first address that answers `/health`; every request then goes to that one. A read (GET) that
 * could not reach the server is repeated once on the address picked next. A write is never repeated on another address (it may have
 * arrived), the error is the answer as before, but the next call already uses the address that works. The choice lives in memory only.
 */
export class Api {
  token: string | null = null;
  /** Called when the server says the session is gone, so the app can lock. */
  onUnauthorized: (() => void) | null = null;

  /** Called when a request reached no server: the addresses may have moved. */
  onUnreachable: (() => void) | null = null;

  private bases: string[];
  private active = 0;
  /** The pool probe of the moment (shared by every request that waits for it); null when the choice must be made again. */
  private choice: Promise<void> | null = null;
  private readonly probe: typeof probePool;

  constructor(bases: string | string[], probe: typeof probePool = probePool) {
    this.bases = typeof bases === "string" ? [bases] : [...bases];
    this.probe = probe;
  }

  /** The address requests go to now. */
  get base(): string {
    return this.bases[this.active];
  }

  /** Another pool for the same server (a newer signed list). The session goes on. */
  setBases(bases: string[]): void {
    if (bases.length === 0) return;
    this.bases = [...bases];
    this.active = 0;
    this.choice = null;
  }

  private choose(): Promise<void> {
    if (this.bases.length < 2) return Promise.resolve();
    const asked = this.bases;
    this.choice ??= this.probe(asked).then(({ index }) => {
      if (this.bases === asked) this.active = index;
    });
    return this.choice;
  }

  /** `keepSession`: a 401 here means a wrong password for this one action, not an ended session. */
  async request<T>(method: string, path: string, body?: unknown, opts: { keepSession?: boolean } = {}): Promise<T> {
    await this.choose();
    try {
      return await this.attempt<T>(method, path, body, opts);
    } catch (e) {
      // Status 0 is "no answer at all" (network, timeout): that is when another address may help. Any answer, even an error, is the server's.
      if (!(e instanceof ApiError) || e.status !== 0) throw e;
      this.onUnreachable?.();
      if (this.bases.length < 2) throw e;
      this.choice = null;
      await this.choose();
      if (method !== "GET") throw e;
      return await this.attempt<T>(method, path, body, opts);
    }
  }

  private async attempt<T>(method: string, path: string, body: unknown, opts: { keepSession?: boolean }): Promise<T> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    let res: Response;
    try {
      res = await fetch(this.base + path, {
        method,
        credentials: "omit",
        cache: "no-store",
        referrerPolicy: "no-referrer",
        signal: controller.signal,
        headers: {
          "x-chat-version": version,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
          ...(this.token ? { authorization: `Bearer ${this.token}` } : {}),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch {
      throw new ApiError(0, controller.signal.aborted ? "timeout" : "network");
    } finally {
      clearTimeout(timer);
    }
    let json: unknown = {};
    try {
      json = await res.json();
    } catch {
      if (res.ok) throw new ApiError(res.status, "internal");
    }
    if (!res.ok) {
      const e = (json as { error?: { code?: ErrorCode } & Record<string, unknown> }).error ?? {};
      const { code, ...extra } = e;
      if (res.status === 401 && this.token && !opts.keepSession) this.onUnauthorized?.();
      throw new ApiError(res.status, code ?? "internal", extra);
    }
    return json as T;
  }

  /**
   * `POST /auth/logout` for this token, without waiting for the answer and without the 401 handling: for a page that has just locked or is
   * being left. `keepalive` lets it outlive the page where the browser allows that. Nothing depends on it arriving: the server's idle time
   * ends the session anyway.
   */
  endSession(token: string): void {
    try {
      void fetch(this.base + "/auth/logout", {
        method: "POST",
        credentials: "omit",
        cache: "no-store",
        referrerPolicy: "no-referrer",
        keepalive: true,
        headers: { "x-chat-version": version, "content-type": "application/json", authorization: `Bearer ${token}` },
        body: "{}",
      }).catch(() => {});
    } catch {
      /* no fetch here: the session ends at its idle time */
    }
  }

  get = <T>(path: string) => this.request<T>("GET", path);
  post = <T>(path: string, body: unknown = {}) => this.request<T>("POST", path, body);
  put = <T>(path: string, body: unknown) => this.request<T>("PUT", path, body);
  /** A DELETE may carry a body (the shared notebook's `{baseVersion}`). */
  del = <T>(path: string, body?: unknown) => this.request<T>("DELETE", path, body);
}
