import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { NotebookPanel } from "../components/NotebookPanel";
import { NOTE_TOAST_MS } from "../notebook";
import { NOTE_TEXT_MAX, clipNote, noteTextSize, openNote, sealNote } from "../crypto/notebook";
import { setLang } from "../lang";
import { ApiError } from "../net/api";
import { initialState, patch, useChat, type Contact } from "../store";

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), put: vi.fn(), del: vi.fn() }));
vi.mock("../client", async (orig) => ({ ...(await orig<typeof import("../client")>()), rawApi: () => api }));

const KEY = new Uint8Array(32).fill(7);
const CONV = "conv1";
const contact: Contact = { userId: "peer", handle: "peer", role: "user", convId: CONV, key: KEY };

describe("the sealing of the text", () => {
  it("opens only as the chat and version it was sealed for", async () => {
    const ct = await sealNote(KEY, CONV, 3, "内容");
    expect(await openNote(KEY, CONV, 3, ct)).toBe("内容");
    await expect(openNote(KEY, CONV, 2, ct)).rejects.toThrow(); // an older version
    await expect(openNote(KEY, "conv2", 3, ct)).rejects.toThrow(); // another chat
    await expect(openNote(new Uint8Array(32), CONV, 3, ct)).rejects.toThrow(); // another key
  });

  it("seals the text itself: no wrapper, so an empty text is 0 characters", async () => {
    expect(noteTextSize("")).toBe(0);
    expect(await openNote(KEY, CONV, 1, await sealNote(KEY, CONV, 1, ""))).toBe("");
  });

  it("the limit is 1024 characters: a Chinese character or an emoji counts as one", async () => {
    expect(NOTE_TEXT_MAX).toBe(1024);
    expect(noteTextSize("你好👍a")).toBe(4);
    expect(Array.from(clipNote("汉".repeat(1100))).length).toBe(1024);
    await expect(sealNote(KEY, CONV, 1, "汉".repeat(1024))).resolves.toBeTruthy();
    await expect(sealNote(KEY, CONV, 1, "汉".repeat(1025))).rejects.toThrow();
  });

  it("a full Chinese text is about 4150 characters sealed, a full emoji text the most (5522), both under the server's 5600", async () => {
    const zh = await sealNote(KEY, CONV, 1, "汉".repeat(1024));
    const emoji = await sealNote(KEY, CONV, 1, "👍".repeat(1024));
    expect(zh).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(zh.length).toBe(4156);
    expect(emoji.length).toBe(5522);
    expect(emoji.length).toBeLessThanOrEqual(5600);
  });
});

describe("the notebook in the contact panel", () => {
  const seal = (version: number, text: string) => sealNote(KEY, CONV, version, text);
  beforeEach(async () => {
    setLang("zh");
    Object.values(api).forEach((f) => f.mockReset());
    useChat.setState({ ...initialState, phase: "ready", me: { userId: "me", handle: "me", role: "user", publicKey: "" }, contacts: [contact] });
    api.get.mockResolvedValue({ note: { version: 2, ct: await seal(2, "牛奶、鸡蛋"), by: "peer", at: 1 }, lock: null });
    api.post.mockResolvedValue({ expiresAt: Date.now() + 45_000 });
    api.del.mockResolvedValue({});
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it("shows the one page, decrypted, with no button to read again by hand", async () => {
    render(<NotebookPanel contact={contact} />);
    expect(await screen.findByText("牛奶、鸡蛋")).toBeTruthy();
    expect(screen.getByText("共享笔记本")).toBeTruthy();
    expect(screen.queryByText("重新读取")).toBeNull();
    expect(screen.queryByText(/共用/)).toBeNull();
  });

  it("an empty notebook says so", async () => {
    api.get.mockResolvedValue({ note: null, lock: null });
    render(<NotebookPanel contact={contact} />);
    expect(await screen.findByText("还没有内容。点“修改”开始写。")).toBeTruthy();
  });

  it("while the other person edits the text can be read but not edited; when they save it changes by itself and 'updated' shows beside the title, then goes", async () => {
    api.get.mockResolvedValueOnce({ note: (await api.get()).note, lock: { holder: "peer", expiresAt: Date.now() + 40_000 } });
    render(<NotebookPanel contact={contact} />);
    expect(await screen.findByText("牛奶、鸡蛋")).toBeTruthy();
    expect(screen.getByText("对方正在修改")).toBeTruthy();
    expect((screen.getByText("修改") as HTMLButtonElement).disabled).toBe(true);
    api.get.mockResolvedValue({ note: { version: 3, ct: await seal(3, "牛奶和面包"), by: "peer", at: 2 }, lock: null });
    act(() => patch({ noteLocks: { [CONV]: null }, noteEvent: { conv: CONV, n: 1 } }));
    expect(await screen.findByText("牛奶和面包")).toBeTruthy();
    expect(screen.getByText("对方已更新")).toBeTruthy(); // beside the title
    expect(screen.queryByText("对方正在修改")).toBeNull();
    expect((screen.getByText("修改") as HTMLButtonElement).disabled).toBe(false);
  });

  it("'the other person updated it' goes away after a few seconds", async () => {
    render(<NotebookPanel contact={contact} />);
    await screen.findByText("牛奶、鸡蛋");
    vi.useFakeTimers();
    act(() => patch({ noteEvent: { conv: CONV, n: 1 } }));
    expect(screen.getByText("对方已更新")).toBeTruthy();
    act(() => void vi.advanceTimersByTime(NOTE_TOAST_MS + 100));
    expect(screen.queryByText("对方已更新")).toBeNull();
  });

  it("editing takes the lock, saves the sealed text at the next version, and gives the lock up", async () => {
    api.put.mockResolvedValue({ version: 3 });
    render(<NotebookPanel contact={contact} />);
    await screen.findByText("牛奶、鸡蛋");
    fireEvent.click(screen.getByText("修改"));
    await screen.findByText("保存");
    expect(api.post).toHaveBeenCalledWith(`/notes/${CONV}/lock`, {});
    fireEvent.change(screen.getByLabelText("共享笔记本", { selector: "textarea" }), { target: { value: "牛奶和鸡蛋" } });
    fireEvent.click(screen.getByText("保存"));
    await waitFor(() => expect(api.put).toHaveBeenCalled());
    const [path, body] = api.put.mock.calls[0] as [string, { baseVersion: number; ct: string }];
    expect(path).toBe(`/notes/${CONV}`);
    expect(body.baseVersion).toBe(2);
    expect(await openNote(KEY, CONV, 3, body.ct)).toBe("牛奶和鸡蛋");
    await waitFor(() => expect(api.del).toHaveBeenCalledWith(`/notes/${CONV}/lock`));
  });

  it("more than the limit is cut to 1024 characters, and the counter counts characters", async () => {
    render(<NotebookPanel contact={contact} />);
    await screen.findByText("牛奶、鸡蛋");
    fireEvent.click(screen.getByText("修改"));
    await screen.findByText("保存");
    fireEvent.change(screen.getByLabelText("共享笔记本", { selector: "textarea" }), { target: { value: "汉".repeat(1100) } });
    expect(screen.getByText("1024 / 1024")).toBeTruthy(); // the text field keeps 1024 characters
    expect((screen.getByText("保存") as HTMLButtonElement).disabled).toBe(false);
  });

  it("when the other person holds the lock the edit does not start and says why", async () => {
    api.post.mockRejectedValue(new ApiError(409, "conflict", { reason: "locked", expiresAt: Date.now() + 30_000 }));
    render(<NotebookPanel contact={contact} />);
    await screen.findByText("牛奶、鸡蛋");
    fireEvent.click(screen.getByText("修改"));
    expect(await screen.findByText("对方正在修改笔记本,请稍后再试。")).toBeTruthy();
    expect(screen.queryByText("保存")).toBeNull();
  });

  it("a stale save offers 'keep mine' and 'use theirs'; keeping mine saves again on the stored version", async () => {
    api.put.mockRejectedValueOnce(new ApiError(409, "conflict", { version: 3, ct: await seal(3, "对方的") })).mockResolvedValueOnce({ version: 4 });
    render(<NotebookPanel contact={contact} />);
    await screen.findByText("牛奶、鸡蛋");
    fireEvent.click(screen.getByText("修改"));
    fireEvent.click(await screen.findByText("保存"));
    expect(await screen.findByText("对方在这期间改过")).toBeTruthy();
    fireEvent.click(screen.getByText("保留我的"));
    await waitFor(() => expect(api.put).toHaveBeenCalledTimes(2));
    expect((api.put.mock.calls[1] as [string, { baseVersion: number }])[1].baseVersion).toBe(3);
  });

  it("'use theirs' puts the stored text in the editor", async () => {
    api.put.mockRejectedValueOnce(new ApiError(409, "conflict", { version: 3, ct: await seal(3, "对方的") }));
    render(<NotebookPanel contact={contact} />);
    await screen.findByText("牛奶、鸡蛋");
    fireEvent.click(screen.getByText("修改"));
    fireEvent.click(await screen.findByText("保存"));
    fireEvent.click(await screen.findByText("用对方的"));
    await waitFor(() => expect((screen.getByLabelText("共享笔记本", { selector: "textarea" }) as HTMLTextAreaElement).value).toBe("对方的"));
  });

  it("leaving the panel while editing gives the lock up", async () => {
    const view = render(<NotebookPanel contact={contact} />);
    await screen.findByText("牛奶、鸡蛋");
    fireEvent.click(screen.getByText("修改"));
    await screen.findByText("保存");
    view.unmount();
    await waitFor(() => expect(api.del).toHaveBeenCalledWith(`/notes/${CONV}/lock`));
  });
});
