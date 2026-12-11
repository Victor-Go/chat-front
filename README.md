# chat-front

The web client of a private, end-to-end encrypted chat: text, voice messages, images, groups, favourites and voice calls. React 19 + TypeScript + Vite, no backend code here. The server design is in [chat-server-aws-design](https://github.com/Victor-Go/chat-server-aws-design).

## What it does in the browser

- **All cryptography is client-side.** OPAQUE sign-in (the password never leaves the browser), X-Wing (X25519 + ML-KEM-768) identity keys, AES-256-GCM with a fresh HKDF subkey per message, an encrypted per-user vault. Keys live in memory only: nothing in cookies, `localStorage`, IndexedDB or the Cache API. The one exception is chosen by the person after signing in: to stay signed in over a reload, `sessionStorage` keeps the master key sealed with a key that only the server holds, until the idle time or the session ends (`src/chat/resume.ts`).
- **Lane failover.** The API and WebSocket addresses are pools. The client probes them, uses the first that answers, and moves on by itself when one stops answering. A signed address list (`/chat/endpoints.json`, Ed25519) moves users to new addresses without a rebuild.
- **Safe resends.** Every message carries a client id; resending after a lost answer never duplicates it.
- **Strict CSP.** `connect-src` is written at build time from the configured addresses; nothing else can be reached.
- **Voice and pictures** are encrypted before upload and go straight to object storage on short-lived signed URLs. Voice calls are WebRTC, browser to browser.

## Build

```bash
npm ci
npm run dev        # http://localhost:3000/chat/
npm run test:run
npm run lint
npm run build      # everything lands in dist/chat/
```

The build output is **one folder, `dist/chat/`**: pages, scripts, styles, icons and the signed address list. A host serves it at `/chat`.

Build-time settings (all optional; without the first two the page says the server is not configured):

| Variable | Meaning |
|---|---|
| `VITE_CHAT_API` | HTTPS API address, or several separated by commas (first preferred) |
| `VITE_CHAT_WS` | WebSocket address or pool |
| `VITE_CHAT_FILES_ORIGIN` | Origin of the file storage (for the CSP) |
| `VITE_CHAT_ENDPOINTS_KEY` | Public key of the signed address list |
| `VITE_CHAT_ENDPOINTS_SOURCES` | Where to fetch the signed list (default `/chat/endpoints.json`) |
| `VITE_CHAT_ENDPOINT_HOSTS` | Name families an address in the list may use (`*.example.com`) |
| `CHAT_COMMIT` | Commit shown in the page when a host builds this repository in its own pipeline |

## Where it is deployed

Three sites carry the same build at `/chat`, each building this repository's `main`:

| Site | How |
|---|---|
| GitHub Pages (`Victor-Go/Victor-Go.github.io`) | its deploy workflow checks this repository out, builds it and adds `dist/chat` |
| Two Vercel sites | `scripts/sync-chat.mjs` in each site clones this repository before `next build` and copies `dist/chat` to `public/chat` |

A push to `main` here runs the checks and then asks all three to deploy again (`.github/workflows/ci.yml`; each site needs its secret, otherwise it picks the change up at its own next deploy).

## Signed address list

```bash
node scripts/chat-endpoints.mjs sign <private-key.pem> --api https://a,https://b --ws wss://a,wss://b
node scripts/chat-endpoints.mjs verify <public-key>
```

The private key stays offline. Commit `public/chat/endpoints.json` and push; every copy serves the new list after its next deploy, and the page reads the newest list from all copies.

## Layout

| Path | |
|---|---|
| `chat/index.html` | the page and its CSP |
| `src/chat/` | the app: screens, client, network, crypto, voice, calls |
| `src/lib/crypto/` | shared primitives: AEAD, encodings, X-Wing KEM, secret handling, password strength |
| `public/chat/` | manifest, icon, signed address list |
| `scripts/chat-endpoints.mjs` | signs and verifies the address list |

## License

MIT
