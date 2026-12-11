import { createHash } from "node:crypto";

function int(name: string, fallback: number): number {
  const raw = process.env[name];
  const n = raw ? Number(raw) : NaN;
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/**
 * HOKAGO_JELLYFIN_PORT: unset or empty → 8096 (Jellyfin's default, what
 * Infuse probes) — the layer is on by default. "off" or "0" → disabled: the
 * process stays up but never listens (so a `restart: unless-stopped`
 * container doesn't crash-loop). Anything else is the listen port.
 */
function portSetting(): number | null {
  const raw = (process.env.HOKAGO_JELLYFIN_PORT ?? "").trim().toLowerCase();
  if (raw === "") return 8096;
  if (raw === "off" || raw === "0" || raw === "false") return null;
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 && n < 65536 ? n : 8096;
}

/** Everything the layer knows comes from env — it has no config dir and no database. */
export const config = {
  /** Listen port, or null when the layer is switched off. */
  port: portSetting(),
  /** The main hokago API, reached over HTTP only. */
  apiUrl: (process.env.HOKAGO_API_URL ?? "http://localhost:3000").replace(/\/$/, ""),
  /** Shared with the API so it trusts the client IP we forward on login (optional). */
  layerSecret: process.env.HOKAGO_JELLYFIN_SECRET || undefined,
  serverName: process.env.HOKAGO_JELLYFIN_SERVER_NAME || "hokago",
  /** Requests handled at once (streams included); above it → 503. */
  maxInFlight: int("HOKAGO_JELLYFIN_MAX_INFLIGHT", 128),
  /** Hot-GET cache TTL, per token. */
  cacheTtlMs: int("HOKAGO_JELLYFIN_CACHE_TTL_MS", 10_000),
  /** Upper bound on items in one Items response, whatever Limit the client asks for. */
  maxPageSize: int("HOKAGO_JELLYFIN_MAX_PAGE", 1000),
  /** Upstream API call timeout (JSON calls; streams are not timed out). */
  /** Login attempts per client IP per 15 min, checked here before the API's own limiters. */
  loginRateLimit: int("HOKAGO_JELLYFIN_LOGIN_RATE_LIMIT", 10),
  upstreamTimeoutMs: int("HOKAGO_JELLYFIN_UPSTREAM_TIMEOUT_MS", 15_000),
  version: process.env.HOKAGO_VERSION || "dev",
};

/**
 * Stable server id. Infuse keys its library cache on it, so it must survive
 * restarts with no stored state: derived from the server name unless pinned.
 */
export const serverId =
  process.env.HOKAGO_JELLYFIN_SERVER_ID?.replace(/-/g, "").toLowerCase() ||
  createHash("md5").update(`hokago-jellyfin:${config.serverName}`).digest("hex");

/** The Jellyfin server version we claim — new enough for Infuse's modern endpoints (/UserViews, /UserPlayedItems). */
export const JELLYFIN_VERSION = "10.10.7";
