import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { Conversation } from "../components/Conversation";
import { ImageError } from "../image";
import { setLang } from "../lang";
import { initialState, useChat } from "../store";

const sendImage = vi.hoisted(() => vi.fn(async (_conv: string, _file: Blob) => {}));
const sendFile = vi.hoisted(() => vi.fn(async (_conv: string, _name: string, _bytes: Uint8Array) => {}));
vi.mock("../client", async (orig) => ({ ...(await orig<typeof import("../client")>()), sendImage, sendText, sendFile }));
const sendText = vi.hoisted(() => vi.fn(async (..._args: unknown[]) => {}));
const startRecording = vi.hoisted(() => vi.fn(async () => ({ cancel() {}, finish: async () => null })));
vi.mock("../voice", async (orig) => ({ ...(await orig<typeof import("../voice")>()), voiceSupported: () => true, startRecording }));

const CONV = "c1";
const openMenu = () => fireEvent.click(screen.getByLabelText("更多"));

beforeEach(() => {
  setLang("zh");
  sendImage.mockClear();
  sendFile.mockClear();
  startRecording.mockClear();
  useChat.setState({
    ...initialState,
    phase: "ready",
    me: { userId: "me", handle: "me", role: "user", publicKey: "" },
    contacts: [{ userId: "peer", handle: "peer", role: "user", convId: CONV, key: new Uint8Array(32) }],
    activeConv: CONV,
    messages: { [CONV]: [] },
  });
});
afterEach(() => vi.unstubAllGlobals());

describe("the composer's buttons", () => {
  it("shows emoji, \"+\" and send beside the text box; picture, file and voice are behind \"+\"", () => {
    render(<Conversation />);
    expect(screen.getByLabelText("表情")).toBeTruthy();
    expect(screen.getByLabelText("更多")).toBeTruthy();
    expect(screen.getByLabelText("发送")).toBeTruthy();
    for (const label of ["录制语音", "发送图片", "发送文件"]) expect(screen.queryByLabelText(label)).toBeNull();
    openMenu();
    for (const label of ["录制语音", "发送图片", "发送文件"]) expect(screen.getByLabelText(label)).toBeTruthy();
  });

  it("marks \"+\" to be hidden on a phone while there is text in the box", () => {
    render(<Conversation />);
    const box = screen.getByPlaceholderText("输入消息");
    expect(screen.getByLabelText("更多").classList.contains("ch-plus-typing")).toBe(false);
    fireEvent.change(box, { target: { value: "好" } });
    expect(screen.getByLabelText("更多").classList.contains("ch-plus-typing")).toBe(true);
    fireEvent.change(box, { target: { value: "" } });
    expect(screen.getByLabelText("更多").classList.contains("ch-plus-typing")).toBe(false);
  });

  it("opens the emoji grid from its own button, in place of the menu, and an emoji lands in the text box", () => {
    render(<Conversation />);
    openMenu();
    fireEvent.click(screen.getByLabelText("表情"));
    expect(screen.queryByRole("group", { name: "更多" })).toBeNull();
    const grid = screen.getByRole("group", { name: "表情" });
    fireEvent.pointerDown(grid.querySelector(".ch-emoji-item") as HTMLElement);
    expect((screen.getByPlaceholderText("输入消息") as HTMLTextAreaElement).value).toBe("👌");
  });

  it("sends the picked file at once and shows nothing in a panel", async () => {
    render(<Conversation />);
    const file = new File(["x"], "a.png", { type: "image/png" });
    fireEvent.change(screen.getByTestId("image-input"), { target: { files: [file] } });
    await waitFor(() => expect(sendImage).toHaveBeenCalledWith(CONV, file));
  });
});

describe("the file button", () => {
  it("sends the picked file under its name, and refuses one over 2 MB", async () => {
    render(<Conversation />);
    fireEvent.change(screen.getByTestId("file-input"), { target: { files: [new File(["abc"], "a.txt")] } });
    await waitFor(() => expect(sendFile).toHaveBeenCalledWith(CONV, "a.txt", new Uint8Array([97, 98, 99])));
    sendFile.mockClear();
    fireEvent.change(screen.getByTestId("file-input"), { target: { files: [new File([new Uint8Array(2_000_001)], "big.bin")] } });
    await waitFor(() => expect(screen.getByText("文件不能超过 2 MB。")).toBeTruthy());
    expect(sendFile).not.toHaveBeenCalled();
  });

  it("sends a picture chosen as a file as a picture message", async () => {
    render(<Conversation />);
    const file = new File([new Uint8Array(3_000_000)], "photo.png", { type: "image/png" });
    fireEvent.change(screen.getByTestId("file-input"), { target: { files: [file] } });
    await waitFor(() => expect(sendImage).toHaveBeenCalledWith(CONV, file));
    expect(sendFile).not.toHaveBeenCalled();
  });

  it("sends a picture the browser cannot draw as a file", async () => {
    sendImage.mockRejectedValueOnce(new ImageError("unreadable"));
    render(<Conversation />);
    fireEvent.change(screen.getByTestId("file-input"), { target: { files: [new File(["<s/>"], "a.svg", { type: "image/svg+xml" })] } });
    await waitFor(() => expect(sendFile).toHaveBeenCalledWith(CONV, "a.svg", new Uint8Array([60, 115, 47, 62])));
  });

  it("asks before sending a dropped file", async () => {
    render(<Conversation />);
    const file = new File(["abc"], "notes.txt");
    fireEvent.drop(screen.getByRole("region"), { dataTransfer: { types: ["Files"], files: [file], items: [] } });
    expect(screen.getByText("发送这个文件?")).toBeTruthy();
    expect(sendFile).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText("发送", { selector: "button" }));
    await waitFor(() => expect(sendFile).toHaveBeenCalled());
  });
});

describe("the \"+\" panel", () => {
  it("closes the panel and starts recording when voice is chosen", async () => {
    render(<Conversation />);
    fireEvent.click(screen.getByLabelText("更多"));
    fireEvent.click(screen.getByLabelText("录制语音"));
    expect(screen.queryByRole("group", { name: "更多" })).toBeNull();
    await waitFor(() => expect(startRecording).toHaveBeenCalledTimes(1));
    expect(await screen.findByRole("group", { name: "正在录音" })).toBeTruthy();
  });

  it("shows the recording bar the moment voice is chosen, while the microphone is still opening, so the row changes once", async () => {
    let open!: (r: { cancel(): void; finish: () => Promise<null> }) => void;
    startRecording.mockImplementationOnce(() => new Promise((resolve) => (open = resolve)) as ReturnType<typeof startRecording>);
    render(<Conversation />);
    fireEvent.click(screen.getByLabelText("更多"));
    fireEvent.click(screen.getByLabelText("录制语音"));
    // not yet recording, but already the bar: no text box, no "+", and nothing to send yet
    expect(screen.getByRole("group", { name: "正在录音" })).toBeTruthy();
    expect(screen.queryByPlaceholderText("输入消息")).toBeNull();
    expect(screen.queryByLabelText("更多")).toBeNull();
    expect((screen.getByLabelText("发送语音") as HTMLButtonElement).disabled).toBe(true);
    await act(async () => open({ cancel() {}, finish: async () => null }));
    expect(screen.getByRole("group", { name: "正在录音" })).toBeTruthy(); // the same bar goes on
  });

  it.each([
    ["NotFoundError", /没有找到可用的麦克风/],
    ["NotReadableError", /正被其他程序占用/],
    ["AbortError", /无法录音或播放语音/],
  ])("says which problem it was when the microphone cannot be opened: %s", async (name, text) => {
    startRecording.mockRejectedValueOnce(new DOMException("x", name));
    render(<Conversation />);
    fireEvent.click(screen.getByLabelText("更多"));
    fireEvent.click(screen.getByLabelText("录制语音"));
    await waitFor(() => expect(screen.getByText(text)).toBeTruthy());
  });

  it("says the recording could not be processed when it was made but cannot become a message", async () => {
    startRecording.mockResolvedValueOnce({
      cancel() {},
      finish: async () => {
        throw new Error("encoder");
      },
    });
    render(<Conversation />);
    fireEvent.click(screen.getByLabelText("更多"));
    fireEvent.click(screen.getByLabelText("录制语音"));
    const send = (await screen.findByLabelText("发送语音")) as HTMLButtonElement;
    await waitFor(() => expect(send.disabled).toBe(false), { timeout: 3000 });
    fireEvent.click(send);
    await waitFor(() => expect(screen.getByText(/无法处理成语音消息/)).toBeTruthy());
  });

  it("goes back to the text box with a message when the microphone is refused", async () => {
    startRecording.mockRejectedValueOnce(new DOMException("no", "NotAllowedError"));
    render(<Conversation />);
    fireEvent.click(screen.getByLabelText("更多"));
    fireEvent.click(screen.getByLabelText("录制语音"));
    expect(screen.getByRole("group", { name: "正在录音" })).toBeTruthy();
    await waitFor(() => expect(screen.getByPlaceholderText("输入消息")).toBeTruthy());
    expect(screen.getByText(/无法使用麦克风/)).toBeTruthy();
  });

  it("lets go of a microphone that opens after the recording bar was cancelled", async () => {
    const cancel = vi.fn();
    let open!: (r: { cancel(): void; finish: () => Promise<null> }) => void;
    startRecording.mockImplementationOnce(() => new Promise((resolve) => (open = resolve)) as ReturnType<typeof startRecording>);
    render(<Conversation />);
    fireEvent.click(screen.getByLabelText("更多"));
    fireEvent.click(screen.getByLabelText("录制语音"));
    fireEvent.click(screen.getByLabelText("取消录音"));
    expect(screen.getByPlaceholderText("输入消息")).toBeTruthy();
    await act(async () => open({ cancel, finish: async () => null }));
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(screen.getByPlaceholderText("输入消息")).toBeTruthy(); // and no recording bar comes back
  });

  it("keeps the panel open while the picture is on its way and closes it when that is over", async () => {
    let done!: () => void;
    sendImage.mockImplementationOnce(() => new Promise<void>((resolve) => (done = resolve)));
    render(<Conversation />);
    fireEvent.click(screen.getByLabelText("更多"));
    const file = new File(["x"], "a.png", { type: "image/png" });
    fireEvent.change(screen.getByTestId("image-input"), { target: { files: [file] } });
    await waitFor(() => expect(sendImage).toHaveBeenCalledWith(CONV, file));
    // a tap elsewhere, Escape and the "+" itself leave it open
    fireEvent.pointerDown(document.body);
    fireEvent.keyDown(document, { key: "Escape" });
    fireEvent.click(screen.getByRole("button", { name: "更多" }));
    expect(screen.getByRole("group", { name: "更多" })).toBeTruthy();
    expect(screen.getByLabelText("发送图片").getAttribute("aria-busy")).toBe("true");
    await act(async () => done());
    await waitFor(() => expect(screen.queryByRole("group", { name: "更多" })).toBeNull());
  });

  it("closes the panel after a failure too, and says why", async () => {
    sendImage.mockRejectedValueOnce(Object.assign(new Error("unreadable"), { name: "ImageError" }));
    render(<Conversation />);
    fireEvent.click(screen.getByLabelText("更多"));
    fireEvent.change(screen.getByTestId("image-input"), { target: { files: [new File(["x"], "a.txt")] } });
    await waitFor(() => expect(screen.queryByRole("group", { name: "更多" })).toBeNull());
    expect(screen.getByText("无法发送或显示这张图片。")).toBeTruthy();
  });

  it("asks before sending a pasted picture, with the focus on send so that Enter sends it", async () => {
    vi.stubGlobal("URL", Object.assign(URL, { createObjectURL: () => "blob:x", revokeObjectURL: () => {} }));
    render(<Conversation />);
    const file = new File(["x"], "a.png", { type: "image/png" });
    fireEvent.paste(screen.getByPlaceholderText("输入消息"), { clipboardData: { files: [file] } });
    const send = within(screen.getByRole("dialog")).getByRole("button", { name: "发送" });
    expect(document.activeElement).toBe(send);
    expect(sendImage).not.toHaveBeenCalled();
    fireEvent.click(send); // what Enter does on a focused button
    await waitFor(() => expect(sendImage).toHaveBeenCalledWith(CONV, file));
  });

  it("sends the picture on Alt+S, wherever the focus is in the dialog", async () => {
    vi.stubGlobal("URL", Object.assign(URL, { createObjectURL: () => "blob:x", revokeObjectURL: () => {} }));
    render(<Conversation />);
    const file = new File(["x"], "a.png", { type: "image/png" });
    fireEvent.paste(screen.getByPlaceholderText("输入消息"), { clipboardData: { files: [file] } });
    const cancel = within(screen.getByRole("dialog")).getByRole("button", { name: "取消" });
    cancel.focus();
    fireEvent.keyDown(cancel, { key: "s", code: "KeyS", altKey: true });
    await waitFor(() => expect(sendImage).toHaveBeenCalledWith(CONV, file));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(sendImage).toHaveBeenCalledTimes(1);
  });

  it("sends the typed text on Alt+S, but not on a plain S or with AltGr", () => {
    render(<Conversation />);
    const box = screen.getByPlaceholderText("输入消息");
    fireEvent.change(box, { target: { value: "好" } });
    fireEvent.keyDown(box, { key: "s", code: "KeyS" });
    fireEvent.keyDown(box, { key: "s", code: "KeyS", altKey: true, ctrlKey: true });
    expect(sendText).not.toHaveBeenCalled();
    fireEvent.keyDown(box, { key: "s", code: "KeyS", altKey: true });
    expect(sendText).toHaveBeenCalledTimes(1);
  });

  it("is not there when the administrator has switched files off (pictures and recordings share that switch)", () => {
    useChat.setState({ filesOff: true });
    render(<Conversation />);
    expect(screen.queryByLabelText("更多")).toBeNull();
    expect(screen.getByLabelText("表情")).toBeTruthy();
  });
});

describe("the call button", () => {
  beforeEach(() => {
    vi.stubGlobal("RTCPeerConnection", class {});
    vi.stubGlobal("navigator", { ...navigator, mediaDevices: { getUserMedia: async () => ({}) } });
  });

  it("is not there for an account that may not call (the default)", () => {
    render(<Conversation />);
    expect(screen.queryByLabelText("语音通话")).toBeNull();
  });

  it("is there once the server allows calling, and is off while a call is on", () => {
    useChat.setState({ account: { ...useChat.getState().account, canCall: true } });
    render(<Conversation />);
    expect((screen.getByLabelText("语音通话") as HTMLButtonElement).disabled).toBe(false);
    act(() => useChat.setState({ call: { id: "x", userId: "peer", dir: "out", phase: "calling", muted: false, startedAt: null, members: [] } }));
    expect((screen.getByLabelText("语音通话") as HTMLButtonElement).disabled).toBe(true);
  });
});

describe("the call button in a browser that cannot call", () => {
  it("is not shown even for an account that may call", () => {
    useChat.setState({ account: { ...useChat.getState().account, canCall: true } });
    render(<Conversation />); // jsdom has no RTCPeerConnection or microphone: like an old or embedded browser
    expect(screen.queryByLabelText("语音通话")).toBeNull();
  });
});
