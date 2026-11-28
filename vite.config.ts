import { defineConfig, loadEnv, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'
import { fileURLToPath } from 'node:url'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { connectSrc, unusableEndpoints } from './src/chat/csp.ts'
import { CHAT_PATHS } from './src/chat/paths.ts'

// The build is one folder, dist/chat/ (pages, scripts, styles, icons, the signed address list), so a host copies that folder to /chat and
// nothing else: GitHub Pages (Victor-Go.github.io) and the two Vercel sites each run this build and put dist/chat at their /chat.

// The dev server injects inline scripts (React refresh preamble) that the page's CSP forbids, so the CSP meta is dropped for `vite dev` only.
const devWithoutCsp = (): Plugin => ({
  name: 'dev-without-csp',
  apply: 'serve',
  transformIndexHtml(html) {
    return html.replace(/<meta\s+http-equiv="Content-Security-Policy"[\s\S]*?\/>/, '')
  },
})

// Static hosts redirect /chat and /chat/settings to their trailing-slash form; dev and preview do the same, and / opens the chat.
const trailingSlash = (): Plugin => {
  const redirect = (req: { url?: string }, res: { statusCode: number; setHeader(k: string, v: string): void; end(): void }, next: () => void) => {
    const [path, query = ''] = (req.url ?? '').split('?')
    const target = path === '/' ? '/chat/' : CHAT_PATHS.map((p) => p.slice(0, -1)).includes(path) ? path + '/' : ''
    if (target) {
      res.statusCode = 301
      res.setHeader('Location', target + (query ? '?' + query : ''))
      res.end()
      return
    }
    next()
  }
  return {
    name: 'trailing-slash',
    configureServer: (server) => void server.middlewares.use(redirect),
    configurePreviewServer: (server) => void server.middlewares.use(redirect),
  }
}

// Every screen of /chat has its own address, but the host is static (a reload or a shared link at /chat/settings/ must not be a 404):
// each address is served by the one app page. Dev and preview rewrite the request; the build writes a copy of the page into each folder.
const chatScreens = (): Plugin => {
  const rewrite = (req: { url?: string }, _res: unknown, next: () => void) => {
    const [path, query = ''] = (req.url ?? '').split('?')
    if (CHAT_PATHS.includes(path) && path !== '/chat/') req.url = '/chat/' + (query ? '?' + query : '')
    next()
  }
  let outDir = 'dist'
  return {
    name: 'chat-screens',
    configResolved(config) {
      outDir = resolve(config.root, config.build.outDir)
    },
    configureServer: (server) => void server.middlewares.use(rewrite),
    configurePreviewServer: (server) => void server.middlewares.use(rewrite),
    writeBundle() {
      const page = readFileSync(join(outDir, 'chat', 'index.html'))
      for (const path of CHAT_PATHS) {
        if (path === '/chat/') continue
        const dir = join(outDir, path)
        mkdirSync(dir, { recursive: true })
        writeFileSync(join(dir, 'index.html'), page)
      }
    },
  }
}

// The chat pages may talk only to the server given at build time (VITE_CHAT_API / VITE_CHAT_WS, each one address or a comma-separated pool:
// every address of a pool goes into connect-src) and to the storage origin that holds files (voice recordings and pictures)
// (VITE_CHAT_FILES_ORIGIN, the server's Terraform output `files_origin`); without them connect-src stays 'none'.
// Nothing about the server is hard-coded in the sources. An entry the page would refuse (a typo, http://) is named in the build log,
// because it would otherwise silently shrink the pool.
const chatConnectSrc = (): Plugin => {
  let value = "'none'"
  return {
    name: 'chat-connect-src',
    apply: 'build',
    configResolved(config) {
      const env = loadEnv(config.mode, config.envDir || config.root, 'VITE_CHAT_')
      // Only a build that has the public key for the signed address list gets its sources and name families into the CSP.
      const signed = env.VITE_CHAT_ENDPOINTS_KEY
        ? { sources: env.VITE_CHAT_ENDPOINTS_SOURCES || '/chat/endpoints.json', hosts: env.VITE_CHAT_ENDPOINT_HOSTS }
        : undefined
      value = connectSrc(env.VITE_CHAT_API, env.VITE_CHAT_WS, env.VITE_CHAT_FILES_ORIGIN, signed)
      for (const [name, kind] of [['VITE_CHAT_API', 'http'], ['VITE_CHAT_WS', 'ws']] as const) {
        const bad = unusableEndpoints(env[name], kind)
        if (bad.length) config.logger.warn(`${name}: not usable and left out: ${bad.join(', ')}`)
      }
    },
    transformIndexHtml: {
      order: 'post',
      handler: (html) => html.replace('__CHAT_CONNECT__', value),
    },
  }
}

// The commit shown in the page: CHAT_COMMIT when a host builds this repository inside its own pipeline (its GITHUB_SHA is the host's commit),
// otherwise this repository's own GITHUB_SHA.
const commit = (process.env.CHAT_COMMIT || process.env.GITHUB_SHA || 'dev').slice(0, 7)

// https://vite.dev/config/
export default defineConfig({
  define: { __CHAT_COMMIT__: JSON.stringify(commit) },
  plugins: [react(), devWithoutCsp(), trailingSlash(), chatScreens(), chatConnectSrc()],
  build: {
    // Every file of the build lives under /chat/, so a host can take the one folder.
    assetsDir: 'chat/assets',
    // The polyfill issues network requests for modulepreload links, which the CSP forbids; every supported browser has native modulepreload.
    modulePreload: { polyfill: false },
    rollupOptions: {
      input: {
        chat: fileURLToPath(new URL('./chat/index.html', import.meta.url)),
      },
    },
  },
  server: {
    port: 3000,
    headers: {
      'Cross-Origin-Opener-Policy': 'unsafe-none',
    },
  },
  preview: {
    port: 3000,
  },
})
