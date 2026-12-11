/**
 * The layer's only link to hokago: the main API over HTTP, through the
 * generated contract client. Every piece of state here is an in-memory,
 * losable cache — a restart just re-exchanges tokens and refetches.
 */
import { createHokagoClient } from "@hokago/contract/client";
import { config } from "./config.js";

export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/**
 * Upstream status → what the Jellyfin client sees. The API's own 429 (our
 * per-session budget) and any 5xx/network trouble become 503: the client
 * backs off, and the main server is never the one degrading.
 */
export function mapUpstreamStatus(status: number): number {
  if (status === 401 || status === 403 || status === 404 || status === 400 || status === 416) return status;
  return 503;
}

async function timedFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  try {
    return await fetch(input, { ...init, signal: AbortSignal.timeout(config.upstreamTimeoutMs) });
  } catch (e) {
    throw new HttpError(503, `hokago api unreachable: ${String(e).slice(0, 200)}`);
  }
}

export type Api = ReturnType<typeof createHokagoClient>;

const anon: Api = createHokagoClient(config.apiUrl, { fetch: timedFetch });

/** Unwrap an openapi-fetch result or throw the mapped HttpError. */
export function ok<T>(res: { data?: T; response: Response }): T {
  if (res.response.ok && res.data !== undefined) return res.data;
  throw new HttpError(mapUpstreamStatus(res.response.status), `hokago api ${res.response.status} ${res.response.url}`);
}

export interface UserContext {
  /** The Jellyfin AccessToken (hokago scoped opaque token). */
  token: string;
  /** Short-lived scoped JWT for API calls. */
  accessToken: string;
  sessionId: string;
  accountId: string;
  username: string;
  profileId: string;
  profileName: string;
  api: Api;
}

const MAX_CONTEXTS = 10_000;
const contexts = new Map<string, { ctx: UserContext; expires: number }>();
// Tokens the API just rejected — don't hammer it with a revoked/garbage token
// a client keeps retrying.
const rejected = new Map<string, number>();
const REJECT_TTL_MS = 30_000;

function apiFor(accessToken: string): Api {
  return createHokagoClient(config.apiUrl, {
    fetch: (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init);
      req.headers.set("authorization", `Bearer ${accessToken}`);
      return timedFetch(req);
    },
  });
}

function bounded<K, V>(map: Map<K, V>, max: number): void {
  while (map.size > max) {
    const first = map.keys().next();
    if (first.done) break;
    map.delete(first.value);
  }
}

export async function resolveUser(token: string): Promise<UserContext> {
  const now = Date.now();
  const hit = contexts.get(token);
  if (hit && hit.expires > now) return hit.ctx;
  const until = rejected.get(token);
  if (until && until > now) throw new HttpError(401, "token rejected");

  const res = await anon.POST("/auth/jellyfin/token", { body: { token } });
  if (res.response.status === 401) {
    rejected.set(token, now + REJECT_TTL_MS);
    bounded(rejected, MAX_CONTEXTS);
    contexts.delete(token);
    throw new HttpError(401, "token invalid or revoked");
  }
  const data = ok(res);
  const ctx: UserContext = { token, ...data, api: apiFor(data.accessToken) };
  // Renew a minute before the JWT expires.
  contexts.set(token, { ctx, expires: now + Math.max(30, data.expiresInSec - 60) * 1000 });
  bounded(contexts, MAX_CONTEXTS);
  return ctx;
}

/** Most recently resolved live token, if any — for public lookups (untagged image requests). */
export function anyKnownToken(): string | undefined {
  let last: string | undefined;
  const now = Date.now();
  for (const [token, v] of contexts) if (v.expires > now) last = token;
  return last;
}

/** Forget a token's cached JWT (after a 401 from the API — revoked, or a stale JWT). */
export function dropUser(token: string): void {
  contexts.delete(token);
}

/**
 * Run `fn` as the token's user. A 401 with a cached JWT can mean the JWT
 * outlived its session check or the server's signing key changed: drop it,
 * re-exchange once, retry once. A second 401 is final (token revoked).
 */
export async function asUser<T>(token: string, fn: (ctx: UserContext) => Promise<T>): Promise<T> {
  const ctx = await resolveUser(token);
  try {
    return await fn(ctx);
  } catch (e) {
    if (!(e instanceof HttpError) || e.status !== 401) throw e;
    dropUser(token);
    return fn(await resolveUser(token));
  }
}

// ── Hot-GET cache, per token ───────────────────────────────────────────────
const MAX_CACHE = 2_000;
const cache = new Map<string, { value: unknown; expires: number }>();

export async function cached<T>(ctx: UserContext, key: string, fn: () => Promise<T>): Promise<T> {
  const k = `${ctx.token}\u0000${key}`;
  const now = Date.now();
  const hit = cache.get(k);
  if (hit && hit.expires > now) return hit.value as T;
  const value = await fn();
  cache.delete(k);
  cache.set(k, { value, expires: now + config.cacheTtlMs });
  bounded(cache, MAX_CACHE);
  return value;
}

/** After a write (progress, played mark) the token's cached reads are stale. */
export function invalidateUserCache(ctx: UserContext): void {
  const prefix = `${ctx.token}\u0000`;
  for (const k of cache.keys()) if (k.startsWith(prefix)) cache.delete(k);
}

export function cacheSize(): number {
  return cache.size;
}

/** Unauthenticated login relay. Forwards the client's IP (trusted by the API only with the shared secret). */
export async function login(body: {
  username: string;
  password: string;
  deviceId?: string;
  deviceName?: string;
  client?: string;
  clientIp: string;
}) {
  const headers: Record<string, string> = { "x-hokago-client-ip": body.clientIp };
  if (config.layerSecret) headers["x-hokago-layer-secret"] = config.layerSecret;
  const { clientIp: _ip, ...payload } = body;
  // 429 (brute-force limiter) maps to 503 like every other upstream throttle.
  return ok(await anon.POST("/auth/jellyfin/login", { body: payload, headers }));
}
