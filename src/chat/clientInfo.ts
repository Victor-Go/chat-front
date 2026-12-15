/** What this client says about itself at a sign-in, for the account's sign-in records. The Android app puts its own in this module's place. */
export interface ClientInfo {
  type: "web" | "android";
  version: string;
  lang: string;
  tz: string;
  screen: string;
  os?: string;
  model?: string;
}

export function clientInfo(): ClientInfo {
  return {
    type: "web",
    version: __CHAT_COMMIT__,
    lang: navigator.language,
    tz: Intl.DateTimeFormat().resolvedOptions().timeZone,
    screen: `${window.screen.width}x${window.screen.height}`,
  };
}
