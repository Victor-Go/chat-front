// @vitest-environment node
/// <reference types="node" />
import { beforeEach, describe, expect, it, vi } from "vitest";
import { verify } from "node:crypto";
import { fromB64 } from "../crypto/b64";
import { ApiError } from "../net/api";
import { initialState, useChat } from "../store";

const mk = new Uint8Array(32).fill(7);
const calls: { path: string; body: Record<string, unknown> }[] = [];
let answer: () => unknown = () => ({});
let resumed: Uint8Array | null = null;
let enrolled: Record<string, unknown> = {};
let gone: () => void = () => {};
const removed = vi.fn(async () => {});

vi.mock("../client", () => ({
  masterKey: () => mk.slice(),
  onSignInGone: (f: () => void) => {
    gone = f;
  },
  logout: async () => {},
  removeDevice: () => removed(),
  enrollDevice: async (make: () => Promise<Record<string, unknown>>) => {
    enrolled = await make();
    return { deviceId: "dev1", share: "c2hhcmVzaGFyZXNoYXJlc2hhcmVzaGFyZXNoYXJlc2g", expiresAt: 5_000_000_000_000 };
  },
  resume: async (_session: unknown, key: Uint8Array) => {
    resumed = key.slice();
  },
  unlockRequest: async (path: string, body: Record<string, unknown>) => {
    calls.push({ path, body });
    if (path === "/pow/challenge") return { id: "pow1" };
    return answer();
  },
}));
vi.mock("../workers/client", () => ({ solveInWorkers: async () => [1] }));

const lockModule = await import("../codeLock");
const { derSignature, enroll, forget, unlock, useCodeLock, signOut } = lockModule;
const share = "c2hhcmVzaGFyZXNoYXJlc2hhcmVzaGFyZXNoYXJlc2g";
const sent = () => calls.filter((c) => c.path === "/auth/device/unlock").map((c) => c.body);
const gone410 = (reason?: string) => () => {
  throw new ApiError(410, "device_revoked" as never, reason ? { reason } : {});
};

beforeEach(async () => {
  forget();
  calls.length = 0;
  resumed = null;
  removed.mockClear();
  useChat.setState({ ...initialState, phase: "ready" });
  await enroll("482915", "730164", 7);
});

describe("sign-in with a short code", () => {
  it("registers with two different values and no code on the wire", () => {
    expect(enrolled.verifier).not.toBe(enrolled.duressVerifier);
    expect(JSON.stringify(enrolled)).not.toContain("482915");
    expect(JSON.stringify(enrolled)).not.toContain("730164");
    expect(useCodeLock.getState().registered).toBe(true);
  });

  it("signs the request so the server can check it, and opens the box with the share", async () => {
    answer = () => ({ k: "ok", share, session: {} });
    expect(await unlock("482915", {})).toEqual({ kind: "ok" });
    const body = sent()[0];
    expect(body.verifier).toBe(enrolled.verifier);
    const message = Buffer.from(`chat-unlock-v1\ndev1\npow1\n${body.attemptId}\n${body.verifier}`);
    expect(verify("sha256", message, { key: Buffer.from(fromB64(enrolled.signKey as string)), format: "der", type: "spki" }, Buffer.from(fromB64(body.signature as string)))).toBe(true);
    expect(resumed).toEqual(mk);
  });

  it("does not open the box with another share", async () => {
    answer = () => ({ k: "ok", share: "b3RoZXJvdGhlcm90aGVyb3RoZXJvdGhlcm90aGVyb3Q", session: {} });
    expect(await unlock("482915", {})).toEqual({ kind: "gone", reason: "ended" });
    expect(resumed).toBeNull();
  });

  it("keeps the registration after a wrong code", async () => {
    answer = () => {
      throw new ApiError(401, "unlock_wrong" as never, { attemptsLeft: 2 });
    };
    expect(await unlock("111222", {})).toEqual({ kind: "wrong", attemptsLeft: 2 });
    expect(useCodeLock.getState().registered).toBe(true);
  });

  it.each([
    ["attempts", "attempts"],
    ["expired", "expired"],
    [undefined, "ended"],
  ])("drops the registration when the server says it is over (%s)", async (reason, shown) => {
    answer = gone410(reason);
    expect(await unlock("482915", {})).toEqual({ kind: "gone", reason: shown });
    expect(useCodeLock.getState().registered).toBe(false);
  });

  it("drops the registration on the duress code", async () => {
    answer = () => ({ k: "wiped" });
    expect(await unlock("730164", {})).toEqual({ kind: "gone", reason: "duress" });
    expect(sent()[0].verifier).toBe(enrolled.duressVerifier);
    expect(useCodeLock.getState().registered).toBe(false);
  });

  it("sends the same attempt again after no answer, and a new one for a new entry", async () => {
    answer = () => {
      throw new ApiError(0, "network");
    };
    expect((await unlock("482915", {})).kind).toBe("retry");
    expect((await unlock(null, {})).kind).toBe("retry");
    expect((await unlock("482915", {})).kind).toBe("retry");
    const [a, b, c] = sent();
    expect(b.attemptId).toBe(a.attemptId);
    expect(c.attemptId).not.toBe(a.attemptId);
  });

  it("is dropped when the sign-in is over for good, and taken off the account when the person signs out", async () => {
    gone();
    expect(useCodeLock.getState().registered).toBe(false);
    await enroll("482915", null, 1);
    await signOut();
    expect(removed).toHaveBeenCalledTimes(1);
    expect(useCodeLock.getState().registered).toBe(false);
  });

  it("encodes a signature as DER", () => {
    const raw = new Uint8Array(64);
    raw[31] = 1;
    raw[32] = 0x80;
    expect([...derSignature(raw)]).toEqual([0x30, 38, 2, 1, 1, 2, 33, 0, 0x80, ...new Array(31).fill(0)]);
  });
});
