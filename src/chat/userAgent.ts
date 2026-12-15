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
