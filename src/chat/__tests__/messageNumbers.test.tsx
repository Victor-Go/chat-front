import { beforeEach, describe, expect, it } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { ManagementPage } from "../components/ManagementPage";
import { unlockedNow } from "../adminLock";
import { setLang } from "../lang";
import { PATH, go } from "../route";
import { initialState, useChat } from "../store";

beforeEach(() => {
  setLang("en");
  unlockedNow();
  useChat.setState({ ...initialState, phase: "ready", me: { userId: "a", handle: "victor", role: "admin", publicKey: "" }, title: "admin", permissions: ["status"] });
  go(PATH.managementPage("test"));
});

const run = (text: string) => {
  const box = screen.getByLabelText("Command");
  fireEvent.change(box, { target: { value: text } });
  fireEvent.keyDown(box, { key: "Enter" });
};

describe("the test switches", () => {
  it("are switched on and off by their commands", () => {
    render(<ManagementPage />);
    run("  activate userid ");
    expect(useChat.getState().userIds).toBe(true);
    run("deactivate userid");
    expect(useChat.getState().userIds).toBe(false);
    run("activate msg_number");
    expect(useChat.getState().msgNumbers).toBe(true);
    run("deactivate msg_number");
    expect(useChat.getState().msgNumbers).toBe(false);
  });

  it("gives no clue before something is on, ignores anything else, and tells upper from lower case", () => {
    const { container } = render(<ManagementPage />);
    run("activate userID");
    run("Activate msg_number");
    expect(useChat.getState().msgNumbers).toBe(false);
    expect(useChat.getState().userIds).toBe(false);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(container.textContent).not.toMatch(/msg_number|userid|activate/i);
    expect(container.querySelector("input")?.getAttribute("placeholder")).toBeNull();
  });
});
