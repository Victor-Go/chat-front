/// <reference types="node" />
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { showNotification } from "../notify";

const source = readFileSync(resolve(__dirname, "../../../public/chat/sw.js"), "utf8");
const code = source.replace(/^\s*\/\/.*$/gm, "");

type Tab = { url: string; focus: () => Promise<void> };
/** Runs the worker against a fake scope and clicks one notification. */
async function click(urls: string[], from?: string) {
  const handlers: Record<string, (event: unknown) => void> = {};
  const tabs: Tab[] = urls.map((url) => ({ url, focus: vi.fn(async () => {}) }));
  const openWindow = vi.fn(async () => {});
  const self = {
    addEventListener: (type: string, fn: (event: unknown) => void) => void (handlers[type] = fn),
    skipWaiting: vi.fn(),
    clients: { matchAll: async () => tabs, openWindow },
  };
  new Function("self", source)(self);
  const close = vi.fn();
  let done: Promise<unknown> = Promise.resolve();
  handlers.notificationclick({ notification: { close, data: from && { url: from } }, waitUntil: (p: Promise<unknown>) => void (done = p) });
  await done;
  expect(close).toHaveBeenCalled();
  return { handlers, tabs, openWindow };
}

describe("the notification worker (public/chat/sw.js)", () => {
  it("handles no requests and keeps nothing", async () => {
    const { handlers } = await click([]);
    expect(Object.keys(handlers).sort()).toEqual(["install", "notificationclick"]);
    for (const re of [/\bfetch\b/, /\bcaches\b/, /indexedDB/i, /importScripts/, /WebSocket|XMLHttpRequest|sendBeacon|EventSource/, /onfetch/]) {
      expect(code).not.toMatch(re);
    }
  });

  it("opens /chat/ when no chat tab is left", async () => {
    const { openWindow, tabs } = await click(["https://example.test/", "https://example.test/scan/"]);
    expect(openWindow).toHaveBeenCalledWith("/chat/");
    for (const t of tabs) expect(t.focus).not.toHaveBeenCalled();
  });

  it("goes back to the tab that showed it, or else to any chat tab", async () => {
    const urls = ["https://example.test/chat/", "https://example.test/chat/settings/"];
    const same = await click(urls, urls[1]);
    expect(same.tabs[1].focus).toHaveBeenCalled();
    expect(same.openWindow).not.toHaveBeenCalled();
    const moved = await click(urls, "https://example.test/chat/gone/");
    expect(moved.tabs[0].focus).toHaveBeenCalled();
  });
});

describe("showNotification", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    delete (navigator as { serviceWorker?: unknown }).serviceWorker;
  });
  const fakeContainer = (container: unknown) => Object.defineProperty(navigator, "serviceWorker", { value: container, configurable: true });

  it("shows it through the worker", async () => {
    const show = vi.fn(async () => {});
    const register = vi.fn(async () => ({}));
    const page = vi.fn();
    vi.stubGlobal("Notification", page);
    fakeContainer({ register, ready: Promise.resolve({ showNotification: show }) });
    await showNotification("title", "tag");
    expect(register).toHaveBeenCalledWith("/chat/sw.js", { scope: "/chat/", updateViaCache: "none" });
    expect(show).toHaveBeenCalledWith("title", { silent: false, tag: "tag", data: { url: location.href } });
    expect(page).not.toHaveBeenCalled();
  });

  it("uses the page's own notification without a worker, or when it cannot be installed", async () => {
    const page = vi.fn();
    vi.stubGlobal("Notification", page);
    await showNotification("a", "t");
    fakeContainer({ register: async () => Promise.reject(new Error("no")) });
    await showNotification("b", "t");
    expect(page.mock.calls.map((c) => c[0])).toEqual(["a", "b"]);
  });
});
