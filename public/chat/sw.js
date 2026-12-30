// Notifications only: phone browsers show a page's notification only through a worker, and a click has to open /chat/ even when the tab that
// showed it is gone. It has no fetch handler (no request of the page passes through it) and keeps nothing: no cache, no database, no network.

// A newer copy takes over at once: there is no state that an older one could be in the middle of.
self.addEventListener("install", () => self.skipWaiting());

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const from = event.notification.data?.url;
  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((windows) => {
      const chats = windows.filter((w) => new URL(w.url).pathname.startsWith("/chat/"));
      // The tab that showed it, if it is still on the same screen (two tabs may be two accounts); any chat tab otherwise.
      const tab = chats.find((w) => w.url === from) ?? chats[0];
      return tab ? tab.focus() : self.clients.openWindow("/chat/");
    }),
  );
});
