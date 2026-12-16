import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { CodeReset } from "../components/CodeLock";
import { setLang } from "../lang";
import { ApiError } from "../net/api";

const prove = vi.hoisted(() => vi.fn<(password: string) => Promise<string>>());
const enroll = vi.hoisted(() => vi.fn<(...args: unknown[]) => Promise<void>>());
vi.mock("../client", async (orig) => ({ ...(await orig<typeof import("../client")>()), proveForDevice: prove }));
vi.mock("../codeLock", async (orig) => ({ ...(await orig<typeof import("../codeLock")>()), enroll }));

const done = vi.fn();
beforeEach(() => {
  setLang("zh");
  prove.mockReset();
  enroll.mockReset();
  done.mockReset();
  render(<CodeReset onDone={done} />);
});
afterEach(cleanup);

const type = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
const check = async () => {
  type("输入账号密码", "the long password");
  fireEvent.click(screen.getByText("继续"));
  await screen.findByLabelText("六位密码");
};
const codes = () => {
  type("六位密码", "482915");
  type("再输一次六位密码", "482915");
};

describe("setting the codes again", () => {
  it("shows nothing but the account password at first", () => {
    expect(screen.getByLabelText("输入账号密码")).toBeTruthy();
    expect(screen.queryByLabelText("六位密码")).toBeNull();
    expect(screen.queryByLabelText("紧急密码（可选）")).toBeNull();
  });

  it("stays on that step when the password is wrong", async () => {
    prove.mockRejectedValue(new ApiError(401, "unauthorized"));
    type("输入账号密码", "nope");
    fireEvent.click(screen.getByText("继续"));
    await screen.findByText("当前密码不正确。");
    expect(screen.queryByLabelText("六位密码")).toBeNull();
    expect(enroll).not.toHaveBeenCalled();
  });

  it("saves with the proof, asking for the password once, and offers no term", async () => {
    prove.mockResolvedValue("p1");
    enroll.mockResolvedValue();
    await check();
    expect(screen.getByText("留空会清除紧急密码")).toBeTruthy();
    expect(screen.queryByRole("radio")).toBeNull();
    codes();
    fireEvent.click(screen.getByText("保存"));
    await waitFor(() => expect(done).toHaveBeenCalled());
    expect(prove).toHaveBeenCalledTimes(1);
    expect(enroll).toHaveBeenCalledWith("482915", null, 1, { proof: "p1" });
  });

  it("saves both codes in one request", async () => {
    prove.mockResolvedValue("p1");
    enroll.mockResolvedValue();
    await check();
    codes();
    type("紧急密码（可选）", "730164");
    type("再输一次紧急密码", "730164");
    fireEvent.click(screen.getByText("保存"));
    await waitFor(() => expect(done).toHaveBeenCalled());
    expect(enroll).toHaveBeenCalledTimes(1);
    expect(enroll).toHaveBeenCalledWith("482915", "730164", 1, { proof: "p1" });
  });

  it("asks for the password again when the proof has expired, and keeps what was typed", async () => {
    prove.mockResolvedValueOnce("p1").mockResolvedValueOnce("p2");
    enroll.mockRejectedValueOnce(new ApiError(400, "pow_invalid")).mockResolvedValue();
    await check();
    codes();
    fireEvent.click(screen.getByText("保存"));
    await screen.findByText("验证已过期，请重新输入账号密码");
    expect(screen.queryByLabelText("六位密码")).toBeNull();
    await check();
    expect((screen.getByLabelText("六位密码") as HTMLInputElement).value).toBe("482915");
    fireEvent.click(screen.getByText("保存"));
    await waitFor(() => expect(done).toHaveBeenCalled());
    expect(enroll).toHaveBeenLastCalledWith("482915", null, 1, { proof: "p2" });
  });

  it("does not spend the proof on codes that break the rules", async () => {
    prove.mockResolvedValue("p1");
    await check();
    type("六位密码", "123456");
    type("再输一次六位密码", "123456");
    fireEvent.click(screen.getByText("保存"));
    await screen.findByText("这个密码太容易猜到");
    expect(enroll).not.toHaveBeenCalled();
  });
});
