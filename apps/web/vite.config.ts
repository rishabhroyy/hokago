import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { mockApi } from "./mock/plugin";

// HOKAGO_MOCK=1 (`pnpm dev:web:mock`): serve API_PATHS from mock/fixtures.ts
// instead of proxying — frontend work with no docker stack running.
const MOCK = process.env.HOKAGO_MOCK === "1";
const API_ORIGIN = process.env.HOKAGO_API_ORIGIN ?? "http://localhost:3000";

// : require-corp is the default; toggling HOKAGO_COEP=credentialless
// switches the fallback on so both can be demonstrated against the same page.
const coep = process.env.HOKAGO_COEP === "credentialless" ? "credentialless" : "require-corp";
const isolationHeaders = {
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Embedder-Policy": coep,
};

// Everything apps/api serves that this page needs — proxied so the browser
// sees them as same-origin, mirroring the production reverse-proxy topology
// (/: "the browser only ever loads fonts/artwork from our own origin").
const API_PATHS = [
  "/playback",
  "/media-files",
  "/fonts",
  "/artwork",
  "/avatars",
  "/health",
  "/auth",
  "/setup",
  "/profiles",
  "/continue-watching",
  "/libraries",
  "/media-items",
  "/home",
  "/external-artwork",
  "/watch-state",
  "/parties",
  "/downloads",
  "/acquire",
  "/metadata",
  "/admin/queues",
  "/admin-api",
];

const publicDir = path.resolve(import.meta.dirname, "public");
function publicFiles(dir = publicDir): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    return statSync(full).isDirectory() ? publicFiles(full) : [path.relative(publicDir, full)];
  });
}

/**
 * Emits dist/sw.js from sw/sw.js with this build's precache list and a
 * version hash baked in — the offline app shell, no workbox. Build only:
 * a service worker in dev would cache Vite's on-demand module graph.
 */
function offlineShell(): Plugin {
  return {
    name: "hokago-offline-shell",
    apply: "build",
    generateBundle(_options, bundle) {
      const built = Object.keys(bundle).filter((f) => !f.endsWith(".map"));
      const pub = publicFiles();
      // index.html isn't in the bundle yet: vite's html plugin emits it after
      // this hook, so the shell must be listed explicitly or offline loads fail.
      const urls = [...new Set(["/index.html", ...[...built, ...pub].map((f) => `/${f.split(path.sep).join("/")}`)])].sort();
      const hash = createHash("sha256");
      for (const f of built) {
        const out = bundle[f];
        hash.update(f).update(out.type === "chunk" ? out.code : typeof out.source === "string" ? out.source : Buffer.from(out.source));
      }
      for (const f of pub) hash.update(f).update(readFileSync(path.join(publicDir, f)));
      const source = readFileSync(path.resolve(import.meta.dirname, "sw/sw.js"), "utf8")
        .replace('const VERSION = "__VERSION__";', `const VERSION = "${hash.digest("hex").slice(0, 16)}";`)
        .replace("const PRECACHE = __PRECACHE__;", `const PRECACHE = ${JSON.stringify(urls)};`);
      if (source.includes("__PRECACHE__;") || source.includes('"__VERSION__"')) this.error("sw/sw.js placeholders not filled");
      this.emitFile({ type: "asset", fileName: "sw.js", source });
    },
  };
}

export default defineConfig({
  plugins: [react(), tailwindcss(), offlineShell(), MOCK && mockApi(API_PATHS)],
  // The OPFS download writer is an ES-module worker that imports shared logic.
  worker: { format: "es" },
  server: {
    headers: isolationHeaders,
    proxy: MOCK
      ? undefined
      : {
          ...Object.fromEntries(API_PATHS.map((p) => [p, { target: API_ORIGIN, changeOrigin: true }])),
          // /downloads is both a page and an API route: page loads get the app.
          "/downloads": {
            target: API_ORIGIN,
            changeOrigin: true,
            bypass: (req) => (req.headers["sec-fetch-mode"] === "navigate" ? "/index.html" : undefined),
          },
          "/ws": { target: API_ORIGIN.replace("http", "ws"), ws: true, changeOrigin: true },
        },
  },
  // `HOKAGO_MOCK=1 vite preview`: the production build (service worker
  // included) against the mock API — the offline shell is testable without docker.
  preview: { headers: isolationHeaders },
});
