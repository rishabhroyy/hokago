import type { FastifyRequest } from "fastify";
import { readClientAuth, type ClientAuth } from "./auth-header.js";
import { config } from "./config.js";
import { HttpError, asUser, cached, ok, type UserContext } from "./upstream.js";
import type { CatalogQuery } from "./items-query.js";
import type { CatalogItem, CatalogItemDetail, LibrarySummary } from "./wire.js";

export function clientAuth(req: FastifyRequest): ClientAuth {
  return readClientAuth(req.headers, req.query);
}

export function requireToken(req: FastifyRequest): string {
  const token = clientAuth(req).token;
  if (!token) throw new HttpError(401, "missing token");
  return token;
}

/** Run as the request's Jellyfin user (token → scoped hokago session). */
export function withUser<T>(req: FastifyRequest, fn: (ctx: UserContext) => Promise<T>): Promise<T> {
  return asUser(requireToken(req), fn);
}

/** API page cap per call (the contract's max for /catalog/items). */
const API_PAGE = 500;

/** /catalog/items, walking API pages when a client asks for more than one page holds. */
export async function fetchCatalog(ctx: UserContext, q: CatalogQuery): Promise<{ items: CatalogItem[]; total: number }> {
  return cached(ctx, `items:${JSON.stringify(q)}`, async () => {
    const items: CatalogItem[] = [];
    let total = 0;
    let offset = q.offset;
    const want = Math.min(q.limit, config.maxPageSize);
    while (items.length < want) {
      const limit = Math.min(API_PAGE, want - items.length);
      const page = ok(
        await ctx.api.GET("/catalog/items", {
          params: { query: { ...q, offset, limit, profileId: ctx.profileId } },
        }),
      );
      total = page.total;
      items.push(...page.items);
      offset += page.items.length;
      if (page.items.length < limit || offset >= total) break;
    }
    return { items, total };
  });
}

export async function fetchDetail(ctx: UserContext, id: string): Promise<CatalogItemDetail> {
  return cached(ctx, `detail:${id}`, async () =>
    ok(await ctx.api.GET("/catalog/items/{id}", { params: { path: { id }, query: { profileId: ctx.profileId } } })),
  );
}

export async function fetchLibraries(ctx: UserContext): Promise<LibrarySummary[]> {
  return cached(ctx, "libraries", async () => ok(await ctx.api.GET("/libraries")));
}

/** Series rows for the episodes/seasons on a page (for parent image tags). */
export async function fetchParents(ctx: UserContext, items: CatalogItem[]): Promise<Map<string, CatalogItem>> {
  const have = new Map(items.map((i) => [i.id, i]));
  const missing = [...new Set(items.map((i) => i.seriesId).filter((s): s is string => !!s && !have.has(s)))];
  const out = new Map<string, CatalogItem>();
  for (const i of items) if (i.kind === "SERIES") out.set(i.id, i);
  if (missing.length === 0) return out;
  const res = await fetchCatalog(ctx, {
    ids: missing.slice(0, 200).join(","),
    recursive: "true",
    sort: "name",
    order: "asc",
    offset: 0,
    limit: 200,
  });
  for (const s of res.items) out.set(s.id, s);
  return out;
}

/** The real client IP (Infuse), as the API should see it for login rate limiting. */
export function realClientIp(req: FastifyRequest): string {
  return req.ip ?? "unknown";
}

/** Strips token-bearing query params (api_key/ApiKey, any case) from a URL for logging. */
export function redactUrl(url: string): string {
  return url.replace(/([?&](?:api_?key|token)=)[^&]*/gi, "$1[redacted]");
}
