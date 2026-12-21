import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { OpenInBrowser } from "../components/OpenInBrowser";
import { setLang } from "../lang";
import { inAppBrowser } from "../userAgent";

const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko)";
const ANDROID = "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko)";

describe("an app's own browser", () => {
  it.each([
    ["WeChat", `${ANDROID} Version/4.0 Chrome/116.0 Mobile Safari/537.36 XWEB/1160065 MMWEBSDK/20231202 MicroMessenger/8.0.47 WeChat/arm64 Weixin NetType/WIFI`],
    ["WeChat", `${IPHONE} Mobile/15E148 MicroMessenger/8.0.49(0x18003131) NetType/4G Language/zh_CN`],
    ["WeCom", `${IPHONE} Mobile/15E148 wxwork/4.1.20 MicroMessenger/7.0.1`],
    ["QQ", `${IPHONE} Mobile/15E148 QQ/8.9.78.612 V1_IPH_SQ_8.9.78_1_APP_A Pixel/1170`],
    ["Weibo", `${IPHONE} Mobile/15E148 Weibo (iPhone14,2__weibo__13.0.0__iphone__os17.4)`],
    ["Alipay", `${IPHONE} Mobile/15E148 AlipayClient/10.5.30 Language/zh-Hans`],
    ["DingTalk", `${ANDROID} Chrome/110.0 Mobile Safari/537.36 AliApp(DingTalk/7.5.0)`],
    ["Douyin", `${ANDROID} Chrome/110.0 Mobile Safari/537.36 aweme_230200 JsSdk/1.0`],
    ["TikTok", `${ANDROID} Chrome/110.0 Mobile Safari/537.36 trill_300000 musical_ly_31.0.0 BytedanceWebview/d8a21c6`],
    ["Facebook", `${IPHONE} Mobile/15E148 [FBAN/FBIOS;FBAV/450.0.0.38.108;FBBV/565]`],
    ["Instagram", `${ANDROID} Chrome/110.0 Mobile Safari/537.36 Instagram 310.0.0.37.109 Android`],
    ["LINE", `${IPHONE} Mobile/15E148 Safari Line/13.7.0`],
    ["X", `${IPHONE} Mobile/15E148 Safari/604.1 Twitter for iPhone`],
  ])("is named: %s", (name, ua) => {
    expect(inAppBrowser(ua)).toBe(name);
  });

  it("is caught without a name from what an embedded view sends", () => {
    // Android's WebView.
    expect(inAppBrowser(`${ANDROID} Version/4.0 Chrome/125.0 Mobile Safari/537.36`.replace("Pixel 8)", "Pixel 8; wv)"))).toBe("");
    // An iPhone's WKWebView: "Mobile/" without "Safari/".
    expect(inAppBrowser(`${IPHONE} Mobile/15E148`)).toBe("");
  });

  it("serves the browsers a person chooses", () => {
    const served = [
      `${IPHONE} Version/17.4 Mobile/15E148 Safari/604.1`,
      `${IPHONE} CriOS/125.0.6422.80 Mobile/15E148 Safari/604.1`,
      `${IPHONE} EdgiOS/125.0.2535.60 Version/17.0 Mobile/15E148 Safari/605.1.15`,
      `${IPHONE} FxiOS/126.0 Mobile/15E148 Safari/605.1.15`,
      `${ANDROID} Chrome/125.0.0.0 Mobile Safari/537.36`,
      `${ANDROID} Chrome/125.0.0.0 Mobile Safari/537.36 EdgA/125.0.2535.51`,
      `${ANDROID} Chrome/125.0.0.0 Mobile Safari/537.36 OPR/80.0`,
      "Mozilla/5.0 (Android 14; Mobile; rv:126.0) Gecko/126.0 Firefox/126.0",
      "Mozilla/5.0 (Linux; Android 14; SAMSUNG SM-S911B) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/24.0 Chrome/117.0.0.0 Mobile Safari/537.36",
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36 Edg/125.0.0.0",
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15",
      "Mozilla/5.0 (X11; Linux x86_64; rv:126.0) Gecko/20100101 Firefox/126.0",
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) QQBrowser/12.0 MQQBrowser/12.0 Chrome/110.0 Safari/537.36",
    ];
    for (const ua of served) expect(inAppBrowser(ua), ua).toBeNull();
    expect(inAppBrowser(undefined)).toBeNull();
    expect(inAppBrowser("")).toBeNull();
  });

  it("serves a page opened from the home screen, which has no Safari token", () => {
    const ua = `${IPHONE} Mobile/15E148`;
    expect(inAppBrowser(ua)).toBe("");
    expect(inAppBrowser(ua, true)).toBeNull();
  });
});

describe("the page shown in an app's own browser", () => {
  afterEach(cleanup);

  it("asks for Edge or Chrome and names the app", () => {
    setLang("zh");
    render(<OpenInBrowser app="WeChat" />);
    expect(screen.getByText("请在 Edge 或 Chrome 浏览器中打开")).toBeTruthy();
    expect(screen.getByText("检测到:微信")).toBeTruthy();
    expect(screen.getByRole("button", { name: "复制链接" })).toBeTruthy();
  });

  it("says so for an app it has no name for", () => {
    setLang("en");
    render(<OpenInBrowser app="" />);
    expect(screen.getByText("Open this page in Edge or Chrome")).toBeTruthy();
    expect(screen.getByText("Detected: an app's built-in browser")).toBeTruthy();
  });
});
