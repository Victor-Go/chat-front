import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { CodeReset } from "../components/CodeLock";
import { setLang } from "../lang";
import { ApiError } from "../net/api";

const enroll = vi.hoisted(() => vi.fn<(...args: unknown[]) => Promise<void>>());
vi.mock("../codeLock", async (orig) => ({ ...(await orig<typeof import("../codeLock")>()), enroll }));

const done = vi.fn();
beforeEach(() => {
  setLang("zh");
  enroll.mockReset();
  done.mockReset();
  render(<CodeReset onDone={done} />);
});
afterEach(cleanup);

const type = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
const fill = () => {
  type("账号密码", "the long password");
  type("六位密码", "482915");
  type("再输一次六位密码", "482915");
};
const save = () => fireEvent.click(screen.getByText("保存"));

describe("setting the codes again", () => {
  it("is one page: the account password, then both codes, and no term", () => {
    expect(screen.getByLabelText("账号密码")).toBeTruthy();
    expect(screen.getByLabelText("六位密码")).toBeTruthy();
    expect(screen.getByLabelText("紧急密码（可选）")).toBeTruthy();
    expect(screen.getByText("留空会清除紧急密码")).toBeTruthy();
    expect(screen.queryByRole("radio")).toBeNull();
  });

  it("saves the password and both codes in one call", async () => {
    enroll.mockResolvedValue();
    fill();
    type("紧急密码（可选）", "730164");
    type("再输一次紧急密码", "730164");
    save();
    await waitFor(() => expect(done).toHaveBeenCalled());
    expect(enroll).toHaveBeenCalledTimes(1);
    expect(enroll.mock.calls[0].slice(0, 4)).toEqual(["482915", "730164", 1, { password: "the long password" }]);
  });

  it("sends no duress code when the field is empty", async () => {
    enroll.mockResolvedValue();
    fill();
    save();
    await waitFor(() => expect(done).toHaveBeenCalled());
    expect(enroll.mock.calls[0][1]).toBeNull();
  });

  it("stays, with what was typed, when the password is wrong", async () => {
    enroll.mockRejectedValue(new ApiError(401, "unauthorized"));
    fill();
    save();
    await screen.findByText("当前密码不正确。");
    expect(done).not.toHaveBeenCalled();
    expect((screen.getByLabelText("六位密码") as HTMLInputElement).value).toBe("482915");
  });

  it("sends nothing while the codes break the rules", async () => {
    type("账号密码", "the long password");
    type("六位密码", "123456");
    type("再输一次六位密码", "123456");
    save();
    await screen.findByText("这个密码太容易猜到");
    expect(enroll).not.toHaveBeenCalled();
  });
});
