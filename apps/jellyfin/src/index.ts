/**
 * hokago's Jellyfin-compatible API, for Infuse.
 *
 * A pure, stateless translator: it speaks Jellyfin to the client and talks
 * ONLY to the main hokago API over HTTP (generated contract client) with
 * scoped tokens the API treats as untrusted. No database, no queue, no media
 * files, no config dir — every bit of state is an in-memory cache, so a
 * crash or restart loses nothing. Its failure mode is being slow or 503ing;
 * it can't hurt the main server or write data the API doesn't allow.
 */
import Fastify, { type FastifyError } from "fastify";
import { config } from "./config.js";
import { HttpError, cacheSize } from "./upstream.js";
import { redactUrl } from "./http.js";
import { registerSystemRoutes } from "./routes-system.js";
import { registerLibraryRoutes } from "./routes-library.js";
import { registerPlaybackRoutes } from "./routes-playback.js";

// Same HOKAGO_TRUST_PROXY semantics as the API: behind a reverse proxy the
// real Infuse IP is in X-Forwarded-For (forwarded to the API on login).
function trustProxySetting(): boolean | number | string[] {
  const raw = process.env.HOKAGO_TRUST_PROXY;
  if (!raw || raw === "false") return false;
  if (raw === "true") return true;
  if (/^\d+$/.test(raw)) return Number(raw);
  return raw.split(",").map((s) => s.trim()).filter(Boolean);
}

if (config.port === null) {
  // Switched off (HOKAGO_JELLYFIN_PORT=off). Stay alive without listening so a
  // `restart: unless-stopped` container doesn't crash-loop.
  console.log("hokago jellyfin layer disabled (HOKAGO_JELLYFIN_PORT=off) — not listening");
  setInterval(() => {}, 1 << 30);
} else {
  await start(config.port);
}

async function start(port: number): Promise<void> {
  const app = Fastify({
    // Stream/image/subtitle URLs carry the never-expiring token as ?api_key=
    // (Jellyfin convention); the default request serializer would write it
    // to the container logs on every request.
    logger: {
      serializers: {
        req: (req) => ({ method: req.method, url: redactUrl(req.url), remoteAddress: req.ip }),
      },
    },
    // Jellyfin clients vary URL casing (/Users vs /users, /Items vs /items).
    caseSensitive: false,
    ignoreTrailingSlash: true,
    trustProxy: trustProxySetting(),
  });

  // Jellyfin clients POST JSON with odd or missing content types and empty
  // bodies; parse leniently instead of 400ing.
  app.removeAllContentTypeParsers();
  app.addContentTypeParser("*", { parseAs: "string", bodyLimit: 1024 * 1024 }, (_req, body, done) => {
    const text = typeof body === "string" ? body.trim() : "";
    if (!text) return done(null, {});
    try {
      done(null, JSON.parse(text));
    } catch {
      done(null, {});
    }
  });

  // ── Load shedding: bounded in-flight requests (streams included) ─────────
  let inFlight = 0;
  app.addHook("onRequest", async (req, reply) => {
    if (inFlight >= config.maxInFlight) {
      reply.header("retry-after", "2");
      return reply.code(503).send({ error: "busy" });
    }
    inFlight += 1;
    let released = false;
    reply.raw.once("close", () => {
      if (!released) {
        released = true;
        inFlight -= 1;
      }
    });
    void req;
  });

  // ── Unknown routes: 404, counted — how we learn what Infuse wants next ───
  const unknownRoutes = new Map<string, number>();
  app.setNotFoundHandler(async (req, reply) => {
    const path = (req.url.split("?")[0] ?? "/")
      .toLowerCase()
      .split("/")
      .map((seg) => (/^[0-9a-f]{32}$|^[0-9a-f-]{36}$|^\d+$/.test(seg) ? "{id}" : seg))
      .join("/");
    const key = `${req.method} ${path}`;
    const n = (unknownRoutes.get(key) ?? 0) + 1;
    unknownRoutes.set(key, n);
    if (unknownRoutes.size > 1000) unknownRoutes.delete(unknownRoutes.keys().next().value!);
    req.log.warn({ route: key, count: n }, "jellyfin: unknown route");
    return reply.code(404).send({ error: "not found" });
  });

  app.get("/hokago/status", async () => ({
    ok: true,
    version: config.version,
    inFlight,
    maxInFlight: config.maxInFlight,
    cacheEntries: cacheSize(),
    uptimeSec: Math.round(process.uptime()),
    unknownRoutes: Object.fromEntries([...unknownRoutes.entries()].sort((a, b) => b[1] - a[1])),
  }));

  app.setErrorHandler(async (err: FastifyError | HttpError, req, reply) => {
    if (err instanceof HttpError) {
      if (err.status >= 500) req.log.warn({ err: err.message }, "jellyfin: upstream degraded");
      if (err.status === 503) reply.header("retry-after", "5");
      return reply.code(err.status).send({ error: err.message });
    }
    const status = (err as FastifyError).statusCode;
    if (status && status < 500) return reply.code(status).send({ error: err.message });
    req.log.error({ err }, "jellyfin: unhandled error");
    return reply.code(500).send({ error: "internal error" });
  });

  registerSystemRoutes(app);
  registerLibraryRoutes(app);
  registerPlaybackRoutes(app);

  await app.listen({ port, host: "0.0.0.0" });
  app.log.info({ api: config.apiUrl }, "hokago jellyfin layer up");

  const shutdown = async () => {
    await app.close().catch(() => {});
    process.exit(0);
  };
  process.on("SIGTERM", () => void shutdown());
  process.on("SIGINT", () => void shutdown());
}
