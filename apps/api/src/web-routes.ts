import { existsSync, statSync } from "node:fs";
import path from "node:path";

import type { ZodFastifyInstance } from "./fastify-zod.js";

/**
 * Serves the built SPA from the API container (Immich's `IMMICH_WEB_ROOT`
 * model) — one server, no nginx, no proxy. Enabled only when
 * HOKAGO_WEB_ROOT points at the baked-in `apps/web/dist`; in dev the vite
 * server on the host plays this role instead.
 *
 * Registered AFTER every API route: exact/param routes win in Fastify's
 * radix tree, so the wildcard here only ever sees paths the API doesn't own.
 * Real files (hashed assets) are served as-is; anything else falls through
 * to index.html — the SPA deep-link behavior the nginx `try_files` used to
 * provide. COOP/COEP are the JASSUB contract (must be same-origin); the
 * old nginx proxy duplicated these headers, here they live next to the code
 * that needs them.
 */
const SPA_PATHS_SHADOWED_BY_API = new Set(["/downloads"]);

/** A top-level browser navigation, not fetch()/XHR. */
export function isPageLoad(headers: Record<string, string | string[] | undefined>): boolean {
  const mode = headers["sec-fetch-mode"];
  if (typeof mode === "string") return mode === "navigate";
  const accept = headers.accept;
  return typeof accept === "string" && accept.startsWith("text/html");
}

export async function registerWebRoutes(app: ZodFastifyInstance): Promise<void> {
  const webRoot = process.env.HOKAGO_WEB_ROOT;
  if (!webRoot) return;

  // SPA pages whose path is also an exact API route (GET /downloads lists
  // downloads). A browser *page load* of one gets the app; fetches still get
  // the API. Without this, reloading the Downloads page shows raw JSON.
  app.addHook("onRequest", async (req, reply) => {
    if (req.method !== "GET" || !SPA_PATHS_SHADOWED_BY_API.has(req.url.split("?")[0]!) || !isPageLoad(req.headers)) return;
    reply.header("Cross-Origin-Opener-Policy", "same-origin");
    reply.header("Cross-Origin-Embedder-Policy", "require-corp");
    return reply.sendFile("index.html", webRoot, { maxAge: 0 });
  });

  app.get<{ Params: { "*": string } }>("/*", async (req, reply) => {
    const rel = decodeURIComponent(req.params["*"] ?? "");
    const filePath = path.join(webRoot, rel === "" ? "index.html" : rel);
    // Guard against path traversal above webRoot (vite hashes make this
    // purely defensive, but a `/../../` should never escape the root).
    if (!filePath.startsWith(webRoot)) {
      return reply.code(404).send({ error: "not found" });
    }

    reply.header("Cross-Origin-Opener-Policy", "same-origin");
    reply.header("Cross-Origin-Embedder-Policy", "require-corp");

    const target = existsSync(filePath) && statSync(filePath).isFile() ? filePath : path.join(webRoot, "index.html");
    // @fastify/static's maxAge is in MILLISECONDS — 31_536_000 here was 8.7 hours.
    // Hashed assets never change: a year, immutable.
    const asset = rel.startsWith("assets/") && target === filePath;
    return reply.sendFile(path.basename(target), path.dirname(target), {
      maxAge: asset ? 365 * 24 * 3600 * 1000 : 0,
      immutable: asset,
    });
  });
}
