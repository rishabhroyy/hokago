import { createHash, randomBytes } from "node:crypto";
import { argon2id, argon2Verify } from "hash-wasm";
import fastifyJwt from "@fastify/jwt";
import { PrismaClient } from "@hokago/db";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { RateLimiter } from "./rate-limit.js";
import { scopeAllowsRoute, scopeProfileMatches } from "./scope-guard.js";

// Pure-WASM argon2id (hash-wasm), not the native `argon2` package — avoids a
// node-gyp dependency that would complicate multi-arch Docker builds.
const ARGON2_SALT_BYTES = 16;
const ARGON2_OUTPUT_BYTES = 32;

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(ARGON2_SALT_BYTES);
  return argon2id({
    password,
    salt,
    parallelism: 1,
    iterations: 3,
    memorySize: 19456, // ~19MB, OWASP argon2id minimum recommendation
    hashLength: ARGON2_OUTPUT_BYTES,
    outputType: "encoded",
  });
}

export async function verifyPassword(hash: string, password: string): Promise<boolean> {
  return argon2Verify({ hash, password });
}

// Refresh tokens are high-entropy random values, not user-chosen secrets —
// a fast hash is fine for at-rest storage/lookup ('s `refresh_token_hash`).
export function generateOpaqueToken(): string {
  return randomBytes(32).toString("base64url");
}

export function hashOpaqueToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export const ACCESS_TOKEN_TTL = "15m";
export const REFRESH_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
// Media-routes access cookie: <video>/<img>/etc. can't attach an Authorization
// header, so the web app mirrors the access JWT into a cookie (SameSite=Lax —
// cross-site subresource requests never carry it) and every same-origin
// element request authenticates like any fetch.
export const ACCESS_TOKEN_COOKIE = "hokago_access";

export interface AccessTokenPayload {
  accountId: string;
  isAdmin: boolean;
  /** Session row backing this token — lets the guard re-check revocation/disable live. */
  sessionId?: string;
  /** Restricted session kind (Session.scope) — see scope-guard.ts. Absent = full token. */
  scope?: string;
  /** The one profile a scoped token acts as. */
  profileId?: string;
}

declare module "fastify" {
  interface FastifyRequest {
    accountId?: string;
    isAdmin?: boolean;
    /** Set for scoped tokens (e.g. "jellyfin"); undefined for normal sessions. */
    scope?: string;
    /** The profile a scoped token is bound to. */
    scopeProfileId?: string;
  }
}

declare module "@fastify/jwt" {
  interface FastifyJWT {
    payload: AccessTokenPayload;
  }
}

function cookieToken(req: FastifyRequest): string | null {
  const cookie = req.headers.cookie
    ?.split(";")
    .map((c) => c.trim())
    .find((c) => c.startsWith(`${ACCESS_TOKEN_COOKIE}=`));
  return cookie ? decodeURIComponent(cookie.slice(ACCESS_TOKEN_COOKIE.length + 1)) : null;
}

// The JWT carries accountId/isAdmin frozen at sign time (15m TTL), so a
// revoked session or a disabled account would otherwise keep API access until
// the token expires. Re-check both against the DB on every authenticated
// request, via a short-TTL in-memory cache (segment/media routes authenticate
// every few seconds per stream — a point query per request would hammer the DB
// for no real win). Revoke/logout call invalidateSessionLiveness to make the
// kill immediate.
const db = new PrismaClient();
const LIVENESS_TTL_MS = 30_000;
interface Liveness {
  accountDisabled: boolean;
  revoked: boolean;
}
const livenessCache = new Map<string, { value: Liveness; expires: number }>();

export async function sessionIsLive(sessionId: string): Promise<boolean> {
  const now = Date.now();
  const cached = livenessCache.get(sessionId);
  if (cached && cached.expires > now) {
    return !cached.value.accountDisabled && !cached.value.revoked;
  }
  const session = await db.session.findUnique({
    where: { id: sessionId },
    select: { revokedAt: true, account: { select: { disabled: true } } },
  });
  const value: Liveness = {
    // A missing session is a revoked session.
    accountDisabled: session?.account.disabled ?? true,
    revoked: !session || session.revokedAt !== null,
  };
  livenessCache.set(sessionId, { value, expires: now + LIVENESS_TTL_MS });
  return !value.accountDisabled && !value.revoked;
}

/** Drop the cached liveness verdict so a revocation takes effect immediately. */
export function invalidateSessionLiveness(sessionId: string): void {
  livenessCache.delete(sessionId);
}

/**
 * End an account's scoped (Jellyfin) sessions. They never expire on their
 * own, so every password change (own or admin reset) must call this.
 */
export async function revokeScopedSessions(accountId: string): Promise<void> {
  const scoped = await db.session.findMany({
    where: { accountId, scope: { not: null }, revokedAt: null },
    select: { id: true },
  });
  if (scoped.length === 0) return;
  await db.session.updateMany({ where: { id: { in: scoped.map((s) => s.id) } }, data: { revokedAt: new Date() } });
  for (const s of scoped) invalidateSessionLiveness(s.id);
}

// JWT signing secret resolution, immich-style: env wins when set, otherwise
// a random secret is generated and persisted in server_settings on first
// boot (read back on every later boot). This is what lets a drop-in install
// run with zero configuration AND zero known published defaults — the
// "set HOKAGO_JWT_SECRET yourself" step doesn't exist. A multi-replica
// deployment should pin the env var so every instance signs identically.
export async function resolveJwtSecret(
  app: FastifyInstance,
  db: PrismaClient,
): Promise<string> {
  const fromEnv = process.env.HOKAGO_JWT_SECRET;
  if (fromEnv) {
    app.log.info("JWT signing key from HOKAGO_JWT_SECRET env");
    return fromEnv;
  }
  const row = await db.serverSetting.findUnique({
    where: { id: "singleton" },
    select: { jwtSecret: true },
  });
  if (row?.jwtSecret) return row.jwtSecret;
  // No env and no persisted secret — generate one and claim the slot
  // atomically. The row may already exist with a null secret (the wizard's
  // lazy singleton-upsert, or a pre-secret install), so updateMany gated on
  // `jwtSecret: null` is the claim; only when the row is entirely missing
  // does create run. Raced boots converge on the winner's secret.
  const secret = randomBytes(32).toString("hex");
  const claimed = await db.serverSetting.updateMany({
    where: { id: "singleton", jwtSecret: null },
    data: { jwtSecret: secret },
  });
  if (claimed.count === 1) {
    app.log.info(
      "HOKAGO_JWT_SECRET unset — generated a random signing secret and stored it in server_settings; HOKAGO_JWT_SECRET env overrides it when set",
    );
    return secret;
  }
  try {
    await db.serverSetting.create({ data: { id: "singleton", jwtSecret: secret } });
  } catch {
    const settled = await db.serverSetting.findUnique({
      where: { id: "singleton" },
      select: { jwtSecret: true },
    });
    if (settled?.jwtSecret) return settled.jwtSecret;
    throw new Error("could not persist an auto-generated jwt secret");
  }
  return secret;
}

// Scoped (Jellyfin-layer) requests get their own, lower request budget per
// session — a misbehaving or hostile layer can at worst slow itself down,
// never starve normal web users (who never touch this limiter).
const scopedLimiter = new RateLimiter(60_000, Number(process.env.HOKAGO_JELLYFIN_RATE_LIMIT ?? 1200));

// One verification per request: the scope guard hook and `authenticate` both
// need the token payload, so resolve it once and memoize it on the request.
const resolvedPayload = new WeakMap<FastifyRequest, AccessTokenPayload | null>();

async function resolvePayload(app: FastifyInstance, req: FastifyRequest): Promise<AccessTokenPayload | null> {
  if (resolvedPayload.has(req)) return resolvedPayload.get(req)!;
  // jwtVerify reads the Authorization header; the cookie token verifies
  // via the same secret. Try the header first (fetch client), fall back
  // to the cookie (media elements).
  let payload: AccessTokenPayload | null = null;
  try {
    if (req.headers.authorization) payload = await req.jwtVerify<AccessTokenPayload>();
  } catch {
    // Header auth failed (missing/expired) — try the media cookie next.
  }
  if (!payload) {
    const token = cookieToken(req);
    if (token) {
      try {
        payload = app.jwt.verify<AccessTokenPayload>(token);
      } catch {
        payload = null;
      }
    }
  }
  resolvedPayload.set(req, payload);
  return payload;
}

export async function registerAuth(app: FastifyInstance): Promise<void> {
  const secret = await resolveJwtSecret(app, db);
  await app.register(fastifyJwt, {
    secret,
    sign: { expiresIn: ACCESS_TOKEN_TTL },
  });

  // Scope guard: runs for EVERY route (authenticated or not) before any
  // route-level preHandler. A scoped token reaching a route outside its
  // allowlist is refused here, so a future route — even one doing its own
  // auth — is default-denied for scoped tokens. WS routes authenticate via
  // ?token=, so that is checked too. Body/query are parsed by now (preHandler
  // runs after validation), which is what lets the profile binding inspect them.
  app.addHook("preHandler", async (req, reply) => {
    let payload = await resolvePayload(app, req);
    const wsToken = (req.query as { token?: unknown } | undefined)?.token;
    if (!payload?.scope && typeof wsToken === "string") {
      try {
        payload = app.jwt.verify<AccessTokenPayload>(wsToken);
      } catch {
        payload = null;
      }
    }
    if (!payload?.scope) return;
    if (!scopeAllowsRoute(payload.scope, req.method, req.routeOptions.url)) {
      return reply.code(403).send({ error: "not permitted for this token" });
    }
    if (!payload.profileId || !scopeProfileMatches(payload.profileId, req)) {
      return reply.code(403).send({ error: "not permitted for this profile" });
    }
    if (!scopedLimiter.hit(payload.sessionId ?? payload.accountId)) {
      return reply.code(429).send({ error: "too many requests" });
    }
  });

  app.decorate("authenticate", async (req: FastifyRequest, reply: FastifyReply) => {
    try {
      const payload = await resolvePayload(app, req);
      if (!payload) throw new Error("no valid token");
      // Re-check the session+account live state carried by the token. Tokens
      // minted before sessionId existed (rolling deploys, old sessions) skip
      // the check until their next refresh re-mints with a sessionId.
      if (payload.sessionId && !(await sessionIsLive(payload.sessionId))) {
        reply.code(401).send({ error: "unauthorized" });
        return;
      }
      req.accountId = payload.accountId;
      // A scoped token is never admin, whatever the account is.
      req.isAdmin = payload.scope ? false : payload.isAdmin;
      if (payload.scope) {
        // A scoped token without a live session behind it is never honored.
        if (!payload.sessionId || !payload.profileId) throw new Error("malformed scoped token");
        req.scope = payload.scope;
        req.scopeProfileId = payload.profileId;
      }
    } catch {
      reply.code(401).send({ error: "unauthorized" });
    }
  });

  app.decorate("requireAdmin", async (req: FastifyRequest, reply: FastifyReply) => {
    if (!req.isAdmin) reply.code(403).send({ error: "admin only" });
  });
}

declare module "fastify" {
  interface FastifyInstance {
    authenticate: (req: FastifyRequest, reply: FastifyReply) => Promise<void>;
    requireAdmin: (req: FastifyRequest, reply: FastifyReply) => Promise<void>;
  }
}
