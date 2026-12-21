/** The browser and system named by a user agent, as far as it says; "" for what it does not. */
const BROWSERS: [string, RegExp][] = [
  ["WeChat", /MicroMessenger\/(\d+)/],
  ["Edge", /Edg(?:e|A|iOS)?\/(\d+)/],
  ["Opera", /(?:OPR|OPiOS)\/(\d+)/],
  ["Samsung Internet", /SamsungBrowser\/(\d+)/],
  ["Firefox", /(?:Firefox|FxiOS)\/(\d+)/],
  ["Chrome", /(?:Chrome|CriOS)\/(\d+)/],
  ["Safari", /Version\/(\d+)[\d.]*.*Safari\//],
];

const SYSTEMS: [string, RegExp][] = [
  ["Windows", /Windows NT/],
  ["iOS", /(?:iPhone|CPU) OS (\d+)/],
  // Browsers that hold back the version send "Android 10; K" for every phone.
  ["Android", /Android(?! 10; K\b) (\d+)/],
  ["Android", /Android/],
  ["ChromeOS", /CrOS/],
  ["macOS", /Mac OS X/],
  ["Linux", /Linux/],
];

function first(table: [string, RegExp][], ua: string): string {
  for (const [name, re] of table) {
    const m = re.exec(ua);
    if (m) return m[1] ? `${name} ${m[1]}` : name;
  }
  return "";
}

export function describeAgent(ua: string | undefined): { browser: string; system: string } {
  return { browser: first(BROWSERS, ua ?? ""), system: first(SYSTEMS, ua ?? "") };
}

/**
 * Apps that open a page in a browser of their own. The app around such a browser can read and change the page and what is typed into it,
 * so the page is not served there. The names are what the user agent says; they are shown to the person (see inAppNames in i18nApp.ts).
 */
const IN_APP: [string, RegExp][] = [
  ["WeCom", /wxwork/i],
  ["WeChat", /MicroMessenger/i],
  ["QQ", /\bQQ\/\d/],
  ["Weibo", /__weibo__|\bWeibo\b/i],
  ["Alipay", /AlipayClient/i],
  ["DingTalk", /DingTalk/i],
  ["Feishu", /\bLark\/\d|Feishu/i],
  ["Douyin", /aweme|Douyin/i],
  ["TikTok", /musical_ly|BytedanceWebview|\btrill\b|TikTok/i],
  ["Xiaohongshu", /xhsdiscover|XiaoHongShu/i],
  ["Kuaishou", /Kwai|Kuaishou/i],
  ["Taobao", /AliApp\(/],
  ["Baidu", /baiduboxapp/i],
  ["Facebook", /FBAN|FBAV|FB_IAB|FBIOS/],
  ["Instagram", /Instagram/i],
  ["LINE", /\bLine\/\d/],
  ["Snapchat", /Snapchat/i],
  ["X", /Twitter/i],
  ["LinkedIn", /LinkedInApp/i],
  ["Pinterest", /Pinterest\//i],
  ["KakaoTalk", /KAKAOTALK/i],
  ["Naver", /NAVER\(inapp/i],
  ["Zalo", /\bZalo\b/i],
  ["Discord", /\bDiscord\b/i],
];

/**
 * The app whose own browser this is, "" for one that is an in-app browser without a name we know, null for a browser that is served.
 * Named apps are matched on any system. Unnamed ones are told apart by what only an embedded view sends: Android's WebView has "; wv)" in
 * its user agent, and an iPhone's WKWebView has "Mobile/" but no "Safari/" (every browser on the iPhone, Safari and the others, has it).
 * A page opened from the home screen (`standalone`) also has no "Safari/" but runs in the system's own browser engine, isolated from every
 * other app, so it is always served.
 */
export function inAppBrowser(ua: string | undefined, standalone = false): string | null {
  if (standalone) return null;
  const s = ua ?? "";
  for (const [name, re] of IN_APP) if (re.test(s)) return name;
  if (/Android/.test(s) && /;\s*wv\)/.test(s)) return "";
  if (/iPhone|iPod|iPad/.test(s) && /Mobile\//.test(s) && !/Safari\//.test(s)) return "";
  return null;
}
