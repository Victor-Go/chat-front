// Shows a system notification, through the notification worker (public/chat/sw.js) where the browser has one. This file is the only one that
// may name it (guards.test.ts). The worker is registered at the first notification, so a person who never turns them on never gets one.

const SCRIPT = "/chat/sw.js";
const SCOPE = "/chat/";

/** The active registration, or null where there is no worker (an old browser, some private windows) or it could not be installed. */
async function worker(): Promise<ServiceWorkerRegistration | null> {
  const container = (navigator as { serviceWorker?: ServiceWorkerContainer }).serviceWorker;
  if (!container) return null;
  try {
    await container.register(SCRIPT, { scope: SCOPE, updateViaCache: "none" });
    return await container.ready;
  } catch {
    return null;
  }
}

/** The caller has checked the permission. */
export async function showNotification(title: string, tag: string): Promise<void> {
  const options = { silent: false, tag };
  try {
    const registration = await worker();
    if (registration) return await registration.showNotification(title, { ...options, data: { url: location.href } });
  } catch {
    /* fall back to the page's own notification */
  }
  try {
    new Notification(title, options);
  } catch {
    /* some platforms only allow notifications from a worker */
  }
}
