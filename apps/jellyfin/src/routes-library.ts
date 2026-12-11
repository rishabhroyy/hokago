/** Browsing: views, item lists, detail, latest/resume/next-up, seasons/episodes, images. */
import { Readable } from "node:stream";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { CatalogItem, LibrarySummary } from "./wire.js";
import { config, serverId } from "./config.js";
import { artworkFor, itemDto, libraryViewDto, virtualFolderDto } from "./dto.js";
import { fetchCatalog, fetchDetail, fetchLibraries, fetchParents, withUser, clientAuth } from "./http.js";
import { artworkIdFromTag, toUuid } from "./ids.js";
import { mapItemsQuery, parseKinds } from "./items-query.js";
import { queryParam } from "./auth-header.js";
import { HttpError, cached, ok, resolveUser, mapUpstreamStatus, type UserContext } from "./upstream.js";
import type { JfBaseItem, JfQueryResult } from "./types.js";

function result<T>(items: T[], total: number, start: number): JfQueryResult<T> {
  return { Items: items, TotalRecordCount: total, StartIndex: start };
}

async function toDtos(ctx: UserContext, items: CatalogItem[]): Promise<JfBaseItem[]> {
  const parents = await fetchParents(ctx, items);
  return items.map((i) => itemDto(i, { serverId, token: ctx.token, parents }));
}

async function libraryCounts(ctx: UserContext, libraryId: string): Promise<{ movies: number; series: number }> {
  const count = async (kinds: string) =>
    (await fetchCatalog(ctx, { libraryId, kinds, sort: "name", order: "asc", offset: 0, limit: 1 })).total;
  const [movies, series] = await Promise.all([count("MOVIE"), count("SERIES")]);
  return { movies, series };
}

async function viewOf(ctx: UserContext, lib: LibrarySummary): Promise<JfBaseItem> {
  return libraryViewDto(lib, serverId, await libraryCounts(ctx, lib.id));
}

async function views(ctx: UserContext): Promise<JfBaseItem[]> {
  const libs = await fetchLibraries(ctx);
  return Promise.all(libs.map((l) => viewOf(ctx, l)));
}

function limitOf(req: FastifyRequest, fallback: number, max: number): number {
  const n = Number(queryParam(req.query, "Limit"));
  return Number.isFinite(n) && n > 0 ? Math.min(n, max) : fallback;
}

function startOf(req: FastifyRequest): number {
  return Math.max(0, Number(queryParam(req.query, "StartIndex") ?? 0) || 0);
}

function wantsSources(req: FastifyRequest): "true" | undefined {
  const f = (queryParam(req.query, "Fields") ?? "").toLowerCase();
  return f.includes("mediasources") || f.includes("mediastreams") ? "true" : undefined;
}

async function listItems(req: FastifyRequest) {
  return withUser(req, async (ctx) => {
    const libs = await fetchLibraries(ctx);
    const libIds = new Set(libs.map((l) => l.id));
    const p = (n: string) => queryParam(req.query, n);
    // No parent, not recursive, no ids/search: the user's root — its children are the views.
    if (!p("ParentId") && p("Recursive")?.toLowerCase() !== "true" && !p("Ids") && !p("SearchTerm")) {
      const v = await views(ctx);
      return result(v, v.length, 0);
    }
    const mapped = mapItemsQuery(req.query, libIds, config.maxPageSize);
    if (mapped.empty) return result([], 0, mapped.query.offset);
    const { items, total } = await fetchCatalog(ctx, mapped.query);
    return result(await toDtos(ctx, items), total, mapped.query.offset);
  });
}

async function itemDetail(req: FastifyRequest) {
  const id = toUuid((req.params as { itemId: string }).itemId);
  if (!id) throw new HttpError(404, "bad id");
  return withUser(req, async (ctx) => {
    const lib = (await fetchLibraries(ctx)).find((l) => l.id === id);
    if (lib) return viewOf(ctx, lib);
    const item = await fetchDetail(ctx, id);
    const parents = await fetchParents(ctx, [item]);
    return itemDto(item, { serverId, token: ctx.token, parents });
  });
}

/**
 * Image bytes, proxied from the API's public artwork route (our origin
 * either way). A request carrying our `tag` resolves with no lookup at all;
 * without one we need the item's artwork list via the caller's own token
 * (no token → 404).
 */
async function image(req: FastifyRequest, reply: FastifyReply) {
  const { itemId, type, index } = req.params as { itemId: string; type: string; index?: string };
  let artworkId = artworkIdFromTag(queryParam(req.query, "tag"));
  if (!artworkId) {
    const id = toUuid(itemId);
    if (!id) throw new HttpError(404, "bad id");
    // Only the caller's own token: borrowing another user's session would let
    // anonymous callers probe which item ids exist.
    const token = clientAuth(req).token;
    if (!token) throw new HttpError(404, "no image");
    const ctx = await resolveUser(token);
    const item = await fetchDetail(ctx, id).catch(() => null);
    const art = item ? artworkFor(item, type, Number(index ?? 0) || 0) : null;
    if (!art) throw new HttpError(404, "no image");
    artworkId = art.id;
  }
  const res = await fetch(`${config.apiUrl}/artwork/${artworkId}`, { signal: AbortSignal.timeout(config.upstreamTimeoutMs) }).catch(
    () => null,
  );
  if (!res || !res.ok || !res.body) throw new HttpError(res ? mapUpstreamStatus(res.status) : 503, "artwork unavailable");
  reply.header("content-type", res.headers.get("content-type") ?? "image/jpeg");
  const len = res.headers.get("content-length");
  if (len) reply.header("content-length", len);
  // A tagged URL names immutable bytes (the tag changes with the content hash).
  reply.header("cache-control", queryParam(req.query, "tag") ? "public, max-age=31536000, immutable" : "public, max-age=3600");
  return reply.send(Readable.fromWeb(res.body as import("node:stream/web").ReadableStream));
}

export function registerLibraryRoutes(app: FastifyInstance): void {
  app.get("/UserViews", async (req) =>
    withUser(req, async (ctx) => {
      const v = await views(ctx);
      return result(v, v.length, 0);
    }),
  );
  app.get("/Users/:userId/Views", async (req) =>
    withUser(req, async (ctx) => {
      const v = await views(ctx);
      return result(v, v.length, 0);
    }),
  );
  app.get("/Library/VirtualFolders", async (req) => withUser(req, async (ctx) => (await views(ctx)).map(virtualFolderDto)));
  app.get("/Library/MediaFolders", async (req) =>
    withUser(req, async (ctx) => {
      const v = await views(ctx);
      return result(v, v.length, 0);
    }),
  );
  // Intro/outro markers (skip intro). hokago has no segments yet (a later
  // build-order step): an empty list, not a 404, is the honest answer.
  app.get("/MediaSegments/:itemId", async (req) => withUser(req, async () => result([], 0, 0)));
  app.get("/UserViews/GroupingOptions", async () => []);
  app.get("/Users/:userId/GroupingOptions", async () => []);

  app.get("/Items", listItems);
  app.get("/Users/:userId/Items", listItems);

  const latest = async (req: FastifyRequest) =>
    withUser(req, async (ctx) => {
      const parent = toUuid(queryParam(req.query, "ParentId"));
      const { kinds, empty } = parseKinds(queryParam(req.query, "IncludeItemTypes"));
      if (empty) return [];
      const res = await cached(ctx, `latest:${parent}:${limitOf(req, 20, 100)}:${wantsSources(req) ?? ""}`, async () =>
        ok(
          await ctx.api.GET("/catalog/latest", {
            params: {
              query: {
                profileId: ctx.profileId,
                ...(parent ? { libraryId: parent } : {}),
                limit: limitOf(req, 20, 100),
                ...(wantsSources(req) ? { sources: "true" as const } : {}),
              },
            },
          }),
        ),
      );
      // Latest collapses episodes into their series; a type filter applies to that result.
      const items = kinds.length
        ? res.items.filter((i) => kinds.includes(i.kind) || (i.kind === "SERIES" && kinds.includes("EPISODE")))
        : res.items;
      return toDtos(ctx, items);
    });
  app.get("/Users/:userId/Items/Latest", latest);
  app.get("/Items/Latest", latest);

  const resume = async (req: FastifyRequest) =>
    withUser(req, async (ctx) => {
      const start = startOf(req);
      const limit = limitOf(req, 50, 200);
      const { kinds, empty } = parseKinds(queryParam(req.query, "IncludeItemTypes"));
      if (empty) return result([], 0, start);
      const res = await cached(ctx, `resume:${start}:${limit}:${kinds}:${wantsSources(req) ?? ""}`, async () =>
        ok(
          await ctx.api.GET("/catalog/resume", {
            params: {
              query: {
                profileId: ctx.profileId,
                offset: start,
                limit,
                ...(kinds.length ? { kinds: kinds.join(",") } : {}),
                ...(wantsSources(req) ? { sources: "true" as const } : {}),
              },
            },
          }),
        ),
      );
      return result(await toDtos(ctx, res.items), res.total, start);
    });
  app.get("/Users/:userId/Items/Resume", resume);
  app.get("/UserItems/Resume", resume);

  app.get("/Shows/NextUp", async (req) =>
    withUser(req, async (ctx) => {
      const start = startOf(req);
      const limit = limitOf(req, 50, 200);
      const seriesId = toUuid(queryParam(req.query, "SeriesId"));
      const res = await cached(ctx, `nextup:${seriesId}:${start}:${limit}:${wantsSources(req) ?? ""}`, async () =>
        ok(
          await ctx.api.GET("/catalog/next-up", {
            params: {
              query: {
                profileId: ctx.profileId,
                offset: start,
                limit,
                ...(seriesId ? { seriesId } : {}),
                ...(wantsSources(req) ? { sources: "true" as const } : {}),
              },
            },
          }),
        ),
      );
      return result(await toDtos(ctx, res.items), res.total, start);
    }),
  );

  app.get("/Shows/:seriesId/Seasons", async (req) =>
    withUser(req, async (ctx) => {
      const seriesId = toUuid((req.params as { seriesId: string }).seriesId);
      if (!seriesId) throw new HttpError(404, "bad id");
      const { items, total } = await fetchCatalog(ctx, {
        parentId: seriesId,
        kinds: "SEASON",
        sort: "episode",
        order: "asc",
        offset: 0,
        limit: config.maxPageSize,
      });
      return result(await toDtos(ctx, items), total, 0);
    }),
  );

  app.get("/Shows/:seriesId/Episodes", async (req) =>
    withUser(req, async (ctx) => {
      const seriesId = toUuid((req.params as { seriesId: string }).seriesId);
      if (!seriesId) throw new HttpError(404, "bad id");
      const seasonId = toUuid(queryParam(req.query, "SeasonId"));
      const seasonNo = queryParam(req.query, "Season");
      const start = startOf(req);
      const { items } = await fetchCatalog(ctx, {
        ...(seasonId ? { parentId: seasonId } : { parentId: seriesId, recursive: "true" as const }),
        kinds: "EPISODE",
        sort: "episode",
        order: "asc",
        offset: 0,
        limit: config.maxPageSize,
        ...(wantsSources(req) ? { sources: "true" as const } : {}),
      });
      const filtered = seasonNo !== undefined ? items.filter((i) => i.seasonNumber === Number(seasonNo)) : items;
      const page = filtered.slice(start, start + limitOf(req, config.maxPageSize, config.maxPageSize));
      return result(await toDtos(ctx, page), filtered.length, start);
    }),
  );

  app.get("/Items/:itemId", itemDetail);
  app.get("/Users/:userId/Items/:itemId", itemDetail);

  app.get("/Items/:itemId/Images/:type", image);
  app.get("/Items/:itemId/Images/:type/:index", image);

  // Not supported: similar/special features/intros/local trailers/theme media — empty answers keep Infuse happy.
  for (const url of ["/Items/:itemId/Similar", "/Movies/:itemId/Similar", "/Shows/:itemId/Similar"]) {
    app.get(url, async () => result([], 0, 0));
  }
  app.get("/Users/:userId/Items/:itemId/SpecialFeatures", async () => []);
  app.get("/Items/:itemId/SpecialFeatures", async () => []);
  app.get("/Users/:userId/Items/:itemId/Intros", async () => result([], 0, 0));
  app.get("/Items/:itemId/Intros", async () => result([], 0, 0));
  app.get("/Users/:userId/Items/:itemId/LocalTrailers", async () => []);
  app.get("/Items/:itemId/LocalTrailers", async () => []);
  app.get("/Items/:itemId/ThemeMedia", async () => ({
    ThemeVideosResult: result([], 0, 0),
    ThemeSongsResult: result([], 0, 0),
    SoundtrackSongsResult: result([], 0, 0),
  }));
}
