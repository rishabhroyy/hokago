/**
 * Default-deny capability rules for scoped access tokens (Session.scope).
 *
 * The only scope today is "jellyfin": tokens held by the Jellyfin
 * compatibility layer (apps/jellyfin), which the API treats as untrusted.
 * Enforcement is by HTTP method + *route pattern* (Fastify's
 * `routeOptions.url`, e.g. "/playback/:sessionId/heartbeat"), so a route
 * added in the future is denied for writes until it is explicitly listed
 * here — this is an allowlist, never a denylist.
 */

export const JELLYFIN_SCOPE = "jellyfin";

/** The complete set of writes a jellyfin-scoped token may make. */
const JELLYFIN_WRITES: ReadonlySet<string> = new Set([
  // Playback session lifecycle — forced to DIRECT_PLAY for scoped tokens.
  "POST /playback/start",
  "POST /playback/:sessionId/heartbeat",
  "POST /playback/:sessionId/stop",
  // Explicit watched / unwatched mark for one item.
  "POST /watch-state/:mediaItemId",
]);

/**
 * Read surfaces a scoped token never gets even though they're GETs: admin
 * (any), the live WebSocket channels, the acquire/download pipeline and the
 * provider-search/proxy routes (they fan out to the internet on demand).
 */
const JELLYFIN_DENIED_READ_PREFIXES = [
  "/admin",
  "/ws/",
  "/acquire",
  "/downloads",
  "/metadata/",
  "/setup",
];

const READ_METHODS = new Set(["GET", "HEAD"]);

/**
 * Whether a request with the given scope may reach `method routeUrl`.
 * Unknown scopes are denied outright. `routeUrl` is the matched route
 * pattern; undefined (no route matched — a 404 anyway) is only allowed for
 * reads.
 */
export function scopeAllowsRoute(scope: string, method: string, routeUrl: string | undefined): boolean {
  if (scope !== JELLYFIN_SCOPE) return false;
  const m = method.toUpperCase();
  if (m === "OPTIONS") return true;
  if (READ_METHODS.has(m)) {
    if (routeUrl === undefined) return true;
    return !JELLYFIN_DENIED_READ_PREFIXES.some((p) => routeUrl === p.replace(/\/$/, "") || routeUrl.startsWith(p));
  }
  if (routeUrl === undefined) return false;
  return JELLYFIN_WRITES.has(`${m} ${routeUrl}`);
}

/**
 * A scoped token acts as exactly one profile. Any `profileId` a request
 * carries — path param, query string or JSON body — must be that profile.
 * Returns false on a mismatch (the request must be refused).
 */
export function scopeProfileMatches(
  boundProfileId: string,
  sources: { params?: unknown; query?: unknown; body?: unknown },
): boolean {
  for (const src of [sources.params, sources.query, sources.body]) {
    if (src && typeof src === "object" && "profileId" in src) {
      const v = (src as { profileId?: unknown }).profileId;
      if (v !== undefined && v !== null && v !== boundProfileId) return false;
    }
  }
  return true;
}
