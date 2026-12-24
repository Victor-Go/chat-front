import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { clientInfo } from "../clientInfo";
import { ManagementPage } from "../components/ManagementPage";
import { unlockedNow } from "../adminLock";
import { setLang } from "../lang";
import { PATH, go } from "../route";
import { initialState, useChat } from "../store";
import { describeAgent } from "../userAgent";

const answers = vi.hoisted(() => ({ users: [] as unknown[] }));
vi.mock("../client", async (orig) => ({
  ...(await orig<typeof import("../client")>()),
  rawApi: () => ({ get: () => Promise.resolve({ total: answers.users.length, users: answers.users }), post: () => Promise.resolve({}) }),
}));

const CHROME = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

describe("describeAgent", () => {
  it.each([
    [CHROME, "Chrome 131", "Windows"],
    [CHROME + " Edg/131.0.0.0", "Edge 131", "Windows"],
    ["Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15", "Safari 18", "macOS"],
    ["Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/131.0 Mobile/15E148 Safari/604.1", "Chrome 131", "iOS 18"],
    ["Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36", "Chrome 131", "Android"],
    ["Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0", "Firefox 133", "Linux"],
    ["Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Mobile Safari/537.36 MicroMessenger/8.0.50", "WeChat 8", "Android 14"],
    ["okhttp/4.12.0", "", ""],
    [undefined, "", ""],
  ])("reads %s", (ua, browser, system) => {
    expect(describeAgent(ua)).toEqual({ browser, system });
  });
});

describe("clientInfo", () => {
  it("says which client this is, and nothing it was not asked for", () => {
    const info = clientInfo();
    expect(Object.keys(info).sort()).toEqual(["lang", "screen", "type", "tz", "version"]);
    expect(info.type).toBe("web");
    expect(info.screen).toMatch(/^\d+x\d+$/);
  });
});

describe("the sign-in records on a person's page", () => {
  const user = { userId: "u2", handle: "bob", role: "user", title: "", createdAt: 1, lastLoginAt: 1, lastActiveAt: 1, loginCount: 1, failedCount: 0, suspended: false, contactsBlocked: false };
  const open = async (ips: unknown[], more: object = {}) => {
    answers.users = [{ ...user, ips, ...more }];
    go(PATH.managementPage("users"));
    await new Promise((r) => setTimeout(r, 300)); // leaving a page of the previous test goes back through the history, which takes a moment
    render(<ManagementPage />);
    fireEvent.click(await screen.findByText("@bob"));
    await screen.findByText("Sign-in records");
  };

  beforeEach(() => {
    setLang("en");
    unlockedNow();
    useChat.setState({ ...initialState, phase: "ready", me: { userId: "a", handle: "victor", role: "admin", publicKey: "" }, title: "admin", permissions: ["users.read"] });
  });

  it("shows the browser, system, client, language and time zone, and the raw agent once opened", async () => {
    await open([{ ip: "10.0.0.1", at: 1, ua: CHROME, type: "web", version: "abc1234", lang: "zh-CN", tz: "Asia/Shanghai", screen: "1920x1080", country: "DE" }]);
    expect(screen.getByText("Chrome 131 · Windows")).toBeTruthy();
    expect(screen.getByText("Web abc1234 · zh-CN · Asia/Shanghai")).toBeTruthy();
    expect(screen.queryByText(CHROME)).toBeNull();
    fireEvent.click(screen.getByText("10.0.0.1"));
    expect(screen.getByText(CHROME)).toBeTruthy();
    expect(screen.getByText("1920x1080 · DE")).toBeTruthy();
  });

  it("shows the latest unlock apart from the sign-ins", async () => {
    await open([{ ip: "10.0.0.1", at: 1 }], { lastUnlock: { ip: "10.0.0.2", at: 2, type: "web", version: "1.9.2" } });
    expect(screen.getByText("Latest unlock")).toBeTruthy();
    expect(screen.getByText("10.0.0.2")).toBeTruthy();
    expect(screen.getByText("10.0.0.1")).toBeTruthy();
  });

  it("shows the phone's system and model", async () => {
    await open([{ ip: "10.0.0.1", at: 1, ua: "okhttp/4.12.0", type: "android", version: "1.4.0", os: "15", model: "Pixel 9" }]);
    expect(screen.getByText("Android 15 · Pixel 9")).toBeTruthy();
    expect(screen.getByText("Android 1.4.0 · – · –")).toBeTruthy();
  });

  it("shows a dash for what an old record lacks, and one address twice", async () => {
    await open([{ ip: "10.0.0.1", at: 2 }, { ip: "10.0.0.1", at: 1, ua: "x" }]);
    expect(screen.getAllByText("10.0.0.1")).toHaveLength(2);
    expect(screen.getAllByText("– · – · –")).toHaveLength(2);
  });
});
