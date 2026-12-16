import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { CodeUnlock } from "../components/CodeLock";
import { setLang } from "../lang";

const unlock = vi.hoisted(() => vi.fn<(...args: unknown[]) => Promise<{ kind: "ok" }>>());
vi.mock("../codeLock", async (orig) => ({ ...(await orig<typeof import("../codeLock")>()), unlock, prepare: () => {} }));

beforeEach(() => {
  setLang("zh");
  unlock.mockReset();
  unlock.mockResolvedValue({ kind: "ok" });
  render(<CodeUnlock />);
});
afterEach(cleanup);

describe("the locked page", () => {
  it("sends the code once six keys of the keypad are pressed, erased digits left out", async () => {
    for (const d of "4827") fireEvent.click(screen.getByLabelText(d));
    fireEvent.click(screen.getByLabelText("删除"));
    for (const d of "91") fireEvent.click(screen.getByLabelText(d));
    expect(unlock).not.toHaveBeenCalled();
    fireEvent.click(screen.getByLabelText("5"));
    await waitFor(() => expect(unlock).toHaveBeenCalledTimes(1));
    expect(unlock.mock.calls[0][0]).toBe("482915");
  });

  it("keeps all six circles filled while the code is checked", async () => {
    unlock.mockReturnValue(new Promise(() => {}));
    for (const key of "482915") fireEvent.keyDown(window, { key });
    await waitFor(() => expect(unlock).toHaveBeenCalledTimes(1));
    expect(document.querySelectorAll(".ch-code-dots i.on")).toHaveLength(6);
  });

  it("takes the digits of a keyboard", async () => {
    for (const key of "482915") fireEvent.keyDown(window, { key });
    await waitFor(() => expect(unlock).toHaveBeenCalledTimes(1));
    expect(unlock.mock.calls[0][0]).toBe("482915");
  });
});
