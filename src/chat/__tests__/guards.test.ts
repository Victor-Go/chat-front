// @vitest-environment node
/// <reference types="node" />
import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve, dirname, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { FORBIDDEN, findForbidden } from "../../lib/__tests__/forbidden";

const here = dirname(fileURLToPath(import.meta.url));
const chatDir = resolve(here, "..");
const srcDir = resolve(chatDir, "..");
const netDir = join(chatDir, "net");

/** Network APIs are allowed, but only inside src/chat/net. */
const NETWORK = new Set(["fetch", "WebSocket", "XMLHttpRequest", "sendBeacon", "EventSource"]);

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) return name === "__tests__" ? [] : walk(p);
    return /\.(ts|tsx|css|html)$/.test(name) ? [p] : [];
  });
}

describe("static source guard for src/chat", () => {
  const files = walk(chatDir);

  it("finds source files to scan", () => {
    expect(files.length).toBeGreaterThan(5);
  });

  it("stores nothing but the registration for a code (codeStore.ts) and the encrypted local data (lockbox/idb.ts): no cookies, web storage, other IndexedDB, caches, service workers (but the notification one, registered by notify.ts) or history state", () => {
    // route.ts alone may call pushState / replaceState: every screen has an address so the back gesture works. Only an opaque key and a
    // depth go into the entry; the session lives in memory, and moving between addresses never reloads the page.
    const hits = files.flatMap((f) =>
      findForbidden(readFileSync(f, "utf8"))
        .filter((label) => !NETWORK.has(label) && !((label === "replaceState" || label === "pushState") && f === join(chatDir, "route.ts")) && !(label === "indexedDB" && (f === join(chatDir, "codeStore.ts") || f === join(chatDir, "lockbox", "idb.ts"))) && !(label === "serviceWorker" && f === join(chatDir, "notify.ts")))
        .map((h) => `${relative(srcDir, f)}: ${h}`),
    );
    expect(hits).toEqual([]);
  });

  it("uses the network only from src/chat/net", () => {
    const hits = files
      .filter((f) => !f.startsWith(netDir + sep))
      .flatMap((f) =>
        findForbidden(readFileSync(f, "utf8"))
          .filter((label) => NETWORK.has(label))
          .map((h) => `${relative(srcDir, f)}: ${h}`),
      );
    expect(hits).toEqual([]);
  });

  it("forbids the storage names", () => {
    const labels = FORBIDDEN.map((f) => f.label);
    for (const k of ["document.cookie", "localStorage", "sessionStorage", "indexedDB", "caches", "serviceWorker", "console.log", "Math.random"]) {
      expect(labels).toContain(k);
    }
  });

  it("imports only from itself and the shared crypto and isolation helpers", () => {
    const importRe = /(?:from\s+|import\s*\(\s*|import\s+)["']([^"']+)["']/g;
    const offenders: string[] = [];
    for (const f of files.filter((x) => /\.tsx?$/.test(x))) {
      for (const m of readFileSync(f, "utf8").matchAll(importRe)) {
        const spec = m[1];
        if (spec.startsWith("@/") || spec.startsWith("src/")) offenders.push(`${relative(srcDir, f)} -> ${spec}`);
        if (!spec.startsWith(".")) continue;
        const rel = relative(srcDir, resolve(dirname(f), spec.replace(/\?.*$/, "")));
        const inChat = rel === "chat" || rel.startsWith("chat" + sep);
        const okLib = rel === join("lib", "isolation") || rel.startsWith(join("lib", "crypto") + sep);
        if (!inChat && !okLib) offenders.push(`${relative(srcDir, f)} -> ${spec}`);
      }
    }
    expect(offenders).toEqual([]);
  });
});
