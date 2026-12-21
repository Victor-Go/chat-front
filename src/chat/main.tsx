import { createRoot } from "react-dom/client";
import "./chat.css";
import "./app.css";
import "./ios.css";
import { OpenInBrowser } from "./components/OpenInBrowser";
import { inAppBrowser } from "./userAgent";

/** How long the page waits for the signed address list before it is drawn with the build's own addresses. */
const ENDPOINTS_WAIT_MS = 2500;

/** Opened from the home screen: the system's own browser engine, on its own. */
const standalone = (navigator as { standalone?: boolean }).standalone === true || matchMedia("(display-mode: standalone)").matches;
const insideApp = inAppBrowser(navigator.userAgent, standalone);

// An app's own browser is not served (the app can read and change the page): the page only tells the person to open it in Edge or Chrome.
// The application itself is not even loaded there (no keys, no address list, no connection).
if (insideApp !== null) {
  createRoot(document.getElementById("root")!).render(<OpenInBrowser app={insideApp} />);
} else {
  void Promise.all([import("./App"), import("./net/endpoints")]).then(([{ App }, { refreshEndpoints }]) =>
    // The pools are read when the app is built, so the signed list (if the build has a key for it) has to be in before that. It is a small file
    // from the page's own host, so this is normally instant; a source that does not answer holds the page up for the wait above at most.
    Promise.race([refreshEndpoints(), new Promise<void>((resolve) => setTimeout(resolve, ENDPOINTS_WAIT_MS))])
      .catch(() => undefined)
      .then(() => createRoot(document.getElementById("root")!).render(<App />)),
  );
}
