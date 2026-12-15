/** One sign-in record as management lists it (what is unknown is left out), and the lines shown for it. */
import { describeAgent } from "./userAgent";

export interface SignIn {
  ip: string;
  at: number;
  ua?: string;
  country?: string;
  type?: "web" | "android";
  version?: string;
  lang?: string;
  tz?: string;
  screen?: string;
  os?: string;
  model?: string;
}

const NONE = "–";

/** An address can be listed once per client. */
export const signInKey = (x: SignIn): string => `${x.ip}\n${x.type ?? ""}\n${x.ua ?? ""}`;

/** "Chrome 131 · Windows", or for the app "Android 15 · Pixel 9". */
export function signInDevice(x: SignIn): string {
  const { browser, system } = describeAgent(x.ua);
  const parts = x.type === "android" ? [x.os ? `Android ${x.os}` : "Android", x.model] : [browser, system];
  return parts.filter(Boolean).join(" · ") || NONE;
}

export function signInClient(x: SignIn): string {
  const client = x.type ? `${x.type === "web" ? "Web" : "Android"}${x.version ? ` ${x.version}` : ""}` : NONE;
  return [client, x.lang || NONE, x.tz || NONE].join(" · ");
}

export function signInMore(x: SignIn): string {
  return [x.screen || NONE, x.country || NONE].join(" · ");
}
