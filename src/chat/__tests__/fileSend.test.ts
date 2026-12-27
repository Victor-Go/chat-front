import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Api } from "../net/api";
import { generateIdentity } from "../crypto/keys";
import { acceptRequest, configure, deleteMessages, fileBytes, lock, refreshEpochs, sendFile } from "../client";
import { cleanFileName, FILE_MAX_BYTES } from "../attach";
import { initialState, useChat } from "../store";

// No master key in this test (no sign-in): the vault records the client writes are not sealed, the server mock just takes them.
vi.mock("../crypto/vault", async (orig) => ({ ...(await orig<typeof import("../crypto/vault")>()), sealRecord: vi.fn(async () => "sealed") }));

const ME = "me";
const CONV = "conv1";

let stored: { url: string; init: RequestInit } | null;
let fetchMock: ReturnType<typeof vi.fn>;

async function signedIn(post: (path: string, body?: unknown) => unknown) {
  const peer = generateIdentity();
  const g = vi.fn(async (path: string) => {
    if (path === "/epochs") return { current: 3, next: 4, epochs: [{ id: 3, constant: "week_three" }], favorite: { current: 1, epochs: [] } };
    if (path === "/contacts/requests") {
      return { requests: [{ id: "r1", status: "pending", createdAt: 1, from: { userId: "peer", handle: "peer", publicKey: peer.publicKey }, to: { userId: ME, handle: "me", publicKey: "" }, kx: null }] };
    }
    if (path === "/contacts") return { contacts: [{ userId: "peer", handle: "peer", role: "user", convId: CONV }] };
    return {};
  });
  const p = vi.fn(async (path: string, body?: unknown) => {
    if (path === "/contacts/accept") return { convId: CONV };
    if (path === "/messages") return { seq: 1 };
    return post(path, body);
  });
  const api = { token: "t", base: "http://x", get: g, post: p, put: vi.fn(async () => ({ version: 1 })), del: vi.fn(), request: vi.fn(), endSession: vi.fn(), onUnauthorized: null } as unknown as Api;
  configure(api, null, { notifyTitle: () => "", lockNotice: () => "" });
  useChat.setState({ ...initialState, sound: false, phase: "ready", me: { userId: ME, handle: "me", role: "user", publicKey: "" } });
  await refreshEpochs();
  await acceptRequest("r1");
  return { post: p, get: g };
}

const grant = (path: string) => {
  if (path === "/files") return { fileId: "f1", upload: { url: "https://store.example/put?sig=abc", method: "PUT", headers: { "content-type": "application/octet-stream" } } };
  if (path === "/messages/delete") return { deleted: [1], fileDeleted: ["f1"] };
  return {};
};
const sample = Uint8Array.from({ length: 3000 }, (_, i) => (i * 7) % 256);

beforeEach(() => {
  lock(null);
  stored = null;
  fetchMock = vi.fn(async (url: string, init: RequestInit) => {
    if (init.method === "PUT") stored = { url, init };
    return new Response(init.method === "PUT" ? null : (stored!.init.body as BodyInit), { status: 200 });
  });
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

const download = (path: string) => (path === "/files/f1" ? { download: { url: "https://store.example/get?sig=1", expiresAt: Date.now() + 60_000 } } : undefined);

describe("sending a file", () => {
  it("uploads the sealed bytes, sends the name and size, and the same bytes come back on download", async () => {
    const { post, get } = await signedIn(grant);
    await sendFile(CONV, "..\\dir\\report\u202Efdp.exe", sample);
    const asked = post.mock.calls.find(([path]) => path === "/files")!;
    expect((asked[1] as { size: number }).size).toBe((stored!.init.body as Uint8Array).length);
    const m = useChat.getState().messages[CONV].at(-1)!;
    expect(m).toMatchObject({ status: "sent", payload: { k: "file", file: { id: "f1", name: "reportfdp.exe", size: 3000 } } });
    const real = get.getMockImplementation()!;
    get.mockImplementation(async (path: string) => (download(path) ?? real(path)) as never);
    expect(await fileBytes(CONV, m)).toEqual(sample);
  });

  it("refuses a file over 2 MB without asking the server", async () => {
    const { post } = await signedIn(grant);
    await expect(sendFile(CONV, "big.bin", new Uint8Array(FILE_MAX_BYTES + 1))).rejects.toMatchObject({ code: "too_large" });
    expect(post.mock.calls.some(([path]) => path === "/files")).toBe(false);
  });

  it("is deleted together with its object", async () => {
    const { post } = await signedIn(grant);
    await sendFile(CONV, "a.txt", sample);
    await deleteMessages(CONV, [1]);
    expect(post.mock.calls.find(([path]) => path === "/messages/delete")![1]).toEqual({ conv: CONV, seqs: [1], fileIds: ["f1"] });
  });
});

describe("the name of a received file", () => {
  it("is made safe to show and to save", () => {
    expect(cleanFileName("../../etc/passwd")).toBe("passwd");
    expect(cleanFileName(".hidden")).toBe("hidden");
    expect(cleanFileName("a<b>:c?.txt")).toBe("a_b__c_.txt");
    expect(cleanFileName("\u0000 \u200B")).toBe("file");
    const long = cleanFileName("x".repeat(500) + ".pdf");
    expect([long.length, long.endsWith(".pdf")]).toEqual([200, true]);
  });
});
