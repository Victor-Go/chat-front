import { afterEach, describe, expect, it, vi } from "vitest";
import { configure, lock } from "../client";
import { Api } from "../net/api";

const texts = { notifyTitle: (h: string) => h, lockNotice: () => "locked" };

afterEach(() => {
  vi.unstubAllGlobals();
  configure(null, null, texts);
});

describe("locking ends the session on the server too", () => {
  it("sends POST /auth/logout for the token, kept alive past the page, and forgets the token", () => {
    const fetch = vi.fn(async () => new Response("{}"));
    vi.stubGlobal("fetch", fetch);
    const api = new Api(["https://api.example"]);
    configure(api, null, texts);
    api.token = "tok";
    lock(null);
    expect(fetch).toHaveBeenCalledOnce();
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://api.example/auth/logout");
    expect(init.method).toBe("POST");
    expect(init.keepalive).toBe(true);
    expect(init.credentials).toBe("omit");
    expect((init.headers as Record<string, string>).authorization).toBe("Bearer tok");
    expect(api.token).toBeNull();
  });

  it("sends nothing when there is no session (signed out already)", () => {
    const fetch = vi.fn(async () => new Response("{}"));
    vi.stubGlobal("fetch", fetch);
    configure(new Api(["https://api.example"]), null, texts);
    lock(null);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("a failed request changes nothing (the server's idle time ends the session)", () => {
    vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new Error("offline"))));
    const api = new Api(["https://api.example"]);
    configure(api, null, texts);
    api.token = "tok";
    expect(() => lock(null)).not.toThrow();
    expect(api.token).toBeNull();
  });
});
