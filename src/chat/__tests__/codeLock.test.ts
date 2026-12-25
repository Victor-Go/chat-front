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
let gone: (userId: string) => void = () => {};
let kicked: (userId: string) => void = () => {};
let password = { deviceToKeep: (): string | undefined => undefined, signedIn: () => {} };
const removed = vi.fn(async () => {});
const locked = vi.fn();
let disk: { deviceId: string } | null = null;

vi.mock("../codeStore", () => ({
  readStored: async () => disk,
  writeStored: async (value: { deviceId: string } | null) => {
    disk = value;
  },
}));

vi.mock("../client", () => ({
  lock: () => locked(),
  masterKey: () => mk.slice(),
  onSignInGone: (f: (userId: string) => void) => {
    gone = f;
  },
  onSignedOutByServer: (f: (userId: string) => void) => {
    kicked = f;
  },
  onPasswordSignIn: (hooks: typeof password) => {
    password = hooks;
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
let callElsewhere = false;
let warned = false;
vi.mock("../tabCall", async () => {
  const { ApiError: Err } = await import("../net/api");
  return {
    tellTakeover: () => {},
    // The same rule as the real one: said once, the same attempt goes through the second time.
    warnIfCallElsewhere: async () => {
      if (callElsewhere && !warned) {
        warned = true;
        throw new Err(0, "conflict", { reason: "call_elsewhere" });
      }
      warned = false;
    },
  };
});
vi.mock("../workers/client", () => ({
  solveInWorkers: async () => {
    calls.push({ path: "solved", body: {} });
    return [1];
  },
}));

const lockModule = await import("../codeLock");
const { derSignature, enroll, forget, load, unlock, useCodeLock, choosePassword, giveUp, signOut } = lockModule;
const share = "c2hhcmVzaGFyZXNoYXJlc2hhcmVzaGFyZXNoYXJlc2g";
const sent = () => calls.filter((c) => c.path === "/auth/device/unlock").map((c) => c.body);
const gone410 = (reason?: string) => () => {
  throw new ApiError(410, "device_revoked" as never, reason ? { reason } : {});
};

beforeEach(async () => {
  forget();
  choosePassword(false);
  calls.length = 0;
  resumed = null;
  removed.mockClear();
  locked.mockClear();
  useChat.setState({ ...initialState, phase: "ready", me: { userId: "u1", handle: "u1", role: "user", publicKey: "" } });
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

  it("says so first when another tab is on a call, and sends nothing until the same code is tried again", async () => {
    answer = () => ({ k: "ok", share, session: {} });
    callElsewhere = true;
    const first = await unlock("482915", {});
    expect(first).toMatchObject({ kind: "retry" });
    expect((first as { error: ApiError }).error.extra.reason).toBe("call_elsewhere");
    expect(sent()).toEqual([]);
    expect(await unlock(null, {})).toEqual({ kind: "ok" });
    expect(sent()).toHaveLength(1);
    callElsewhere = false;
  });

  it("does not open the box with another share", async () => {
    answer = () => ({ k: "ok", share: "b3RoZXJvdGhlcm90aGVyb3RoZXJvdGhlcm90aGVyb3Q", session: {} });
    expect(await unlock("482915", {})).toEqual({ kind: "gone", reason: "ended" });
    expect(resumed).toBeNull();
  });

  it("tells the other tabs it takes the session only once the proof of work is done", async () => {
    const post = vi.spyOn(BroadcastChannel.prototype, "postMessage").mockImplementation((m) => {
      if (m === "taking") calls.push({ path: "taking", body: {} });
    });
    answer = () => ({ k: "ok", share, session: {} });
    await unlock("482915", {});
    post.mockRestore();
    expect(calls.map((c) => c.path).filter((p) => p !== "/pow/challenge")).toEqual(["solved", "taking", "/auth/device/unlock"]);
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

  it("is stored, so another tab or a reload asks for the code", async () => {
    expect(disk?.deviceId).toBe("dev1");
    useCodeLock.setState({ loaded: false, stored: false, registered: false });
    await load();
    expect(useCodeLock.getState()).toMatchObject({ loaded: true, stored: true, registered: true });
  });

  it("is left alone by a one-time sign-in, which names it to the server and does not take it along when it signs out", async () => {
    expect(password.deviceToKeep()).toBe("dev1");
    password.signedIn();
    expect(useCodeLock.getState()).toMatchObject({ stored: true, registered: false });
    await signOut();
    expect(removed).not.toHaveBeenCalled();
    expect(disk?.deviceId).toBe("dev1");
  });

  it("stays while the person looks at the sign-in page", () => {
    choosePassword(true);
    expect(useCodeLock.getState().registered).toBe(false);
    choosePassword(false);
    expect(useCodeLock.getState().registered).toBe(true);
  });

  it("is deleted when the person gives the code up for the password, and the sign-in does not ask for it to be kept", async () => {
    await giveUp();
    expect(disk).toBeNull();
    expect(useCodeLock.getState()).toMatchObject({ stored: false, registered: false });
    expect(password.deviceToKeep()).toBeUndefined();
  });

  it("is deleted when the server signs this person out, and asks for the password at once", async () => {
    kicked("somebody-else");
    expect(useCodeLock.getState().registered).toBe(true);
    kicked("u1");
    expect(useCodeLock.getState().registered).toBe(false);
    await vi.waitFor(() => expect(disk).toBeNull());
  });

  it("stays when the session was taken over by another tab of this browser", async () => {
    const other = new BroadcastChannel("chat-code");
    other.postMessage("taking");
    await new Promise((r) => setTimeout(r, 100));
    other.close();
    kicked("u1");
    expect(useCodeLock.getState().registered).toBe(true);
    expect(disk?.deviceId).toBe("dev1");
  });

  it("ended from another tab locks this one: a kept sign-in does not become a one-time one", async () => {
    await load();
    expect(locked).not.toHaveBeenCalled();
    disk = null;
    await load();
    expect(locked).toHaveBeenCalledTimes(1);
  });

  it("does not delete a newer registration another tab has stored", async () => {
    answer = () => {
      disk = { ...disk!, deviceId: "dev2" };
      throw new ApiError(410, "device_revoked" as never);
    };
    expect((await unlock("482915", {})).kind).toBe("gone");
    expect(disk?.deviceId).toBe("dev2");
  });

  it("is dropped when this person's registration is over for good, and taken off the account when the person signs out", async () => {
    gone("somebody-else");
    expect(useCodeLock.getState().registered).toBe(true);
    gone("u1");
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
