import { describe, expect, it } from "vitest";
import { isIOS, isWeChat } from "../userAgent";

describe("WeChat's own browser", () => {
  it("is recognised from its user agent", () => {
    expect(isWeChat("Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/116.0 Mobile Safari/537.36 XWEB/1160065 MMWEBSDK/20231202 MMWEBID/1136 MicroMessenger/8.0.47.2560(0x2800303B) WeChat/arm64 Weixin NetType/WIFI Language/zh_CN")).toBe(true);
    expect(isWeChat("Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 MicroMessenger/8.0.49(0x18003131) NetType/4G Language/zh_CN")).toBe(true);
  });

  it("leaves the phone's own browsers alone", () => {
    expect(isWeChat("Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1")).toBe(false);
    expect(isWeChat("Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Mobile Safari/537.36")).toBe(false);
    expect(isWeChat(undefined)).toBe(false);
  });

  it("tells an iPhone from an Android phone", () => {
    expect(isIOS("Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) MicroMessenger/8.0.49")).toBe(true);
    expect(isIOS("Mozilla/5.0 (iPad; CPU OS 17_4 like Mac OS X) MicroMessenger/8.0.49")).toBe(true);
    expect(isIOS("Mozilla/5.0 (Linux; Android 14; Pixel 8) MicroMessenger/8.0.50")).toBe(false);
    expect(isIOS(undefined)).toBe(false);
  });
});
