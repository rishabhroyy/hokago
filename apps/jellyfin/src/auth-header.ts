/**
 * Jellyfin client identity + token, from whichever of the many places a
 * client puts it:
 *   Authorization: MediaBrowser Client="Infuse", Device="Apple TV", DeviceId="…", Version="…", Token="…"
 *   X-Emby-Authorization: (same format)
 *   X-Emby-Token / X-MediaBrowser-Token: <token>
 *   ?api_key= / ?ApiKey= (stream and image URLs)
 */

export interface ClientAuth {
  client?: string;
  device?: string;
  deviceId?: string;
  version?: string;
  token?: string;
}

/** Parse `MediaBrowser k="v", k2="v2"` (also tolerates the `Emby` scheme and unquoted values). */
export function parseMediaBrowserHeader(value: string | undefined): ClientAuth {
  if (!value) return {};
  const m = /^\s*(?:MediaBrowser|Emby)\s+(.*)$/i.exec(value);
  if (!m) return {};
  const out: Record<string, string> = {};
  const re = /([A-Za-z]+)\s*=\s*(?:"([^"]*)"|([^,\s]*))/g;
  for (const kv of m[1]!.matchAll(re)) {
    const raw = kv[2] ?? kv[3] ?? "";
    let v = raw;
    try {
      v = decodeURIComponent(raw);
    } catch {
      // not URI-encoded — keep as is
    }
    out[kv[1]!.toLowerCase()] = v;
  }
  return {
    client: out.client || undefined,
    device: out.device || undefined,
    deviceId: out.deviceid || undefined,
    version: out.version || undefined,
    token: out.token || undefined,
  };
}

function header(headers: Record<string, string | string[] | undefined>, name: string): string | undefined {
  const v = headers[name];
  return Array.isArray(v) ? v[0] : v;
}

/** Query lookup with case-insensitive keys (Jellyfin clients vary casing). */
export function queryParam(query: unknown, name: string): string | undefined {
  if (!query || typeof query !== "object") return undefined;
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(query as Record<string, unknown>)) {
    if (k.toLowerCase() === lower) {
      if (Array.isArray(v)) return typeof v[0] === "string" ? v[0] : undefined;
      return typeof v === "string" ? v : undefined;
    }
  }
  return undefined;
}

export function readClientAuth(headers: Record<string, string | string[] | undefined>, query: unknown): ClientAuth {
  const fromAuth = parseMediaBrowserHeader(header(headers, "authorization"));
  const fromEmby = parseMediaBrowserHeader(header(headers, "x-emby-authorization"));
  const merged: ClientAuth = { ...fromEmby, ...stripUndefined(fromAuth) };
  merged.token =
    fromAuth.token ??
    fromEmby.token ??
    header(headers, "x-emby-token") ??
    header(headers, "x-mediabrowser-token") ??
    queryParam(query, "api_key") ??
    queryParam(query, "ApiKey") ??
    undefined;
  if (merged.token === "") merged.token = undefined;
  return merged;
}

function stripUndefined(o: ClientAuth): ClientAuth {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as ClientAuth;
}
