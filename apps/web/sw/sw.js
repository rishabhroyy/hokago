/* hokago offline app shell — hand-written service worker, no workbox.
 *
 * Built into dist/sw.js by the offlineShell plugin in vite.config.ts, which
 * replaces __VERSION__ (a hash of this build) and __PRECACHE__ (every file of
 * the build: index.html, hashed JS/CSS, lazy chunks, workers, wasm, icons).
 *
 * Strategy, and why:
 *  - install: precache the WHOLE build, not runtime-cache-as-you-go. A lazy
 *    chunk (admin, the player, JASSUB's wasm) first needed while offline
 *    would otherwise be missing; the build is a few MB, fetched once per
 *    release.
 *  - navigations: network first (always the fresh index.html while the
 *    server is up). Offline, a slow/unreachable server, or an error status
 *    (an SPA route sharing an API prefix like /downloads) → cached shell.
 *  - precached files: cache first (hashed names never change content).
 *  - UI fonts (/fonts list + /fonts/<hash> files): the self-hosted fonts
 *    the app and subtitles render with. Files are hash-addressed and
 *    immutable → cache first; the list → network first, cache fallback.
 *  - artwork: network as usual; only when that fails, the copy the page
 *    saved into `hokago-artwork` for a downloaded title (offline.ts) — so
 *    posters still show offline. The SW never adds to that cache itself.
 *  - everything else — API, media, /health, download artifacts — is never
 *    touched: straight to the network, never cached.
 *
 * Every response served from a cache gets COOP/COEP re-applied: JASSUB needs
 * a cross-origin-isolated page (SharedArrayBuffer), and a document the SW
 * serves only carries the headers on the SW's own Response. Values mirror
 * apps/api/src/web-routes.ts.
 */
const VERSION = "__VERSION__";
const PRECACHE = __PRECACHE__;
const SHELL = `hokago-shell-${VERSION}`;
const FONTS = "hokago-fonts";
const ARTWORK = "hokago-artwork";
// Short on purpose: past it a live-but-slow server just gets the cached shell (same app).
const NAV_TIMEOUT_MS = 1500;
// A server powered off behind a VPN (tailscale) doesn't refuse connections —
// fetch just hangs. Anything with a cached fallback gives up after this.
const FALLBACK_TIMEOUT_MS = 1500;
const withTimeout = (request, ms) => fetch(request, { signal: AbortSignal.timeout(ms) });
// Caches from the old "offline looks like online" mode: deleted on activate.
const RETIRED = ["hokago-artwork-seen", "hokago-offline-data"];
const PRECACHED = new Set(PRECACHE);

function isolated(res) {
  const headers = new Headers(res.headers);
  headers.set("Cross-Origin-Opener-Policy", "same-origin");
  headers.set("Cross-Origin-Embedder-Policy", "require-corp");
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}

async function cacheFonts() {
  const cache = await caches.open(FONTS);
  const res = await fetch("/fonts", { cache: "no-store" });
  if (!res.ok) return;
  await cache.put("/fonts", res.clone());
  const fonts = await res.json();
  await Promise.all(
    fonts.map(async (f) => {
      if (await cache.match(f.url)) return;
      const r = await fetch(f.url);
      if (r.ok) await cache.put(f.url, r);
    }),
  );
}

self.addEventListener("install", (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(SHELL);
      await cache.addAll(PRECACHE.map((url) => new Request(url, { cache: "reload" })));
      await cacheFonts().catch(() => {}); // best-effort: the server may be mid-restart
      await self.skipWaiting();
    })(),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      for (const key of await caches.keys()) {
        if ((key.startsWith("hokago-shell-") && key !== SHELL) || RETIRED.includes(key)) await caches.delete(key);
      }
      await self.clients.claim();
    })(),
  );
});

async function shell() {
  const cached = await caches.match("/index.html", { cacheName: SHELL });
  return cached ? isolated(cached) : Response.error();
}

// When the server last failed to answer (a page load, the font list, a poster);
// cleared by any answer. While it's recent, cached copies are served without
// waiting on the network again, and the page skips its own boot check
// (main.tsx asks "nav-fell-back").
let serverDownAt = 0;
const serverDown = () => self.navigator.onLine === false || Date.now() - serverDownAt < 30_000;
const track = (p) =>
  p.then(
    (res) => ((serverDownAt = 0), res),
    (err) => {
      serverDownAt = Date.now();
      throw err;
    },
  );
self.addEventListener("message", (event) => {
  if (event.data === "nav-fell-back") event.ports[0]?.postMessage(serverDown());
});

async function navigate(request) {
  const fallback = () => {
    serverDownAt = Date.now();
    return shell();
  };
  // Known down (link off, or the server just failed to answer): the shell now.
  // A background request still notices the server coming back; the 30 s
  // window isn't extended by these, so the network gets tried again after it.
  if (serverDown()) {
    track(fetch(request)).catch(() => {});
    return shell();
  }
  try {
    const res = await Promise.race([
      fetch(request),
      new Promise((_, reject) => setTimeout(() => reject(new Error("timeout")), NAV_TIMEOUT_MS)),
    ]);
    // Only a 2xx HTML document is a page. Anything else (an API route that
    // shares a page's path, like /downloads, or a proxy's 502 while hokago
    // is down) gets the cached shell instead.
    serverDownAt = 0;
    if (res.ok && (res.headers.get("content-type") ?? "").includes("text/html")) return res;
    // A navigation redirect (e.g. SSO/forward-auth bouncing to its login
    // page) arrives as an opaqueredirect: hand it back so the browser follows
    // it. Swapping in the cached shell would trap the user in a dead app.
    if (res.type === "opaqueredirect") return res;
  } catch {
    // offline / server unreachable
  }
  return fallback();
}

async function cacheFirst(request, cacheName) {
  const cache = await caches.open(cacheName);
  // ignoreVary: module scripts are requested with an Origin header the
  // precache request didn't carry; a Vary: Origin response would never match.
  const hit = await cache.match(request, { ignoreVary: true });
  if (hit) return isolated(hit);
  const res = await fetch(request);
  if (res.ok && cacheName === FONTS) await cache.put(request, res.clone());
  return res;
}

async function fontList(request) {
  const cache = await caches.open(FONTS);
  try {
    if (serverDown()) throw new Error("offline");
    // Boot waits on this list: same short deadline as the page itself.
    const res = await track(withTimeout(request, NAV_TIMEOUT_MS));
    if (res.ok) await cache.put("/fonts", res.clone());
    return res;
  } catch {
    const hit = await cache.match("/fonts");
    return hit ? isolated(hit) : new Response("[]", { headers: { "Content-Type": "application/json" } });
  }
}

async function artwork(event) {
  const request = event.request;
  const cached = () => caches.match(request, { cacheName: ARTWORK });
  const network = track(fetch(request));
  network.catch(() => {});
  if (serverDown()) {
    // Known down: the saved copy now, or a miss now — never a request left
    // hanging on a dead server (with tailscale they never settle). The fetch
    // above still runs and notices recovery.
    const hit = await cached();
    return hit ? isolated(hit) : new Response(null, { status: 404 });
  }
  // A hung server (see FALLBACK_TIMEOUT_MS) shouldn't leave a download's
  // poster blank: after the deadline a cached copy wins; with none, keep waiting.
  const slow = new Promise((resolve) => setTimeout(resolve, FALLBACK_TIMEOUT_MS)).then(cached).then((hit) => {
    if (!hit) return network;
    serverDownAt = Date.now(); // hung, not refused: still counts as down
    return isolated(hit);
  });
  try {
    return await Promise.race([network, slow]);
  } catch (err) {
    const hit = await cached();
    if (hit) return isolated(hit);
    throw err;
  }
}

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  if (request.mode === "navigate") return event.respondWith(navigate(request));
  if (PRECACHED.has(url.pathname)) return event.respondWith(cacheFirst(request, SHELL));
  if (url.pathname === "/fonts") return event.respondWith(fontList(request));
  if (/^\/fonts\/[^/]+$/.test(url.pathname)) return event.respondWith(cacheFirst(request, FONTS));
  if (url.pathname.startsWith("/artwork/")) return event.respondWith(artwork(event));
  // API, media, downloads: not ours to cache.
});
