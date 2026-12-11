/**
 * Playback: PlaybackInfo (direct play only), byte streaming, subtitles,
 * progress reporting and played marks. Every write goes to the main API,
 * which owns all state; the session map here is a losable cache — after a
 * restart the next progress report just opens a fresh PlaybackSession.
 */
import { randomBytes } from "node:crypto";
import { Readable } from "node:stream";
import type { ReadableStream as WebReadableStream } from "node:stream/web";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { config } from "./config.js";
import { externalSubtitleAt, mediaSourceDto, sidecarMime, userDataDto } from "./dto.js";
import { fetchCatalog, fetchDetail, withUser } from "./http.js";
import { ticksToMs, toUuid } from "./ids.js";
import { queryParam } from "./auth-header.js";
import { HttpError, invalidateUserCache, mapUpstreamStatus, ok, type UserContext } from "./upstream.js";

// ── Jellyfin play reports → hokago PlaybackSessions ─────────────────────────
// Keyed by token + item: one install plays one item at a time, and Infuse
// doesn't always echo a PlaySessionId.
interface Live {
  sessionId: string;
  touched: number;
}
const live = new Map<string, Live>();
const LIVE_TTL_MS = 6 * 60 * 60 * 1000;

function liveKey(ctx: UserContext, itemId: string): string {
  return `${ctx.token}\u0000${itemId}`;
}

function sweepLive(): void {
  const cutoff = Date.now() - LIVE_TTL_MS;
  for (const [k, v] of live) if (v.touched < cutoff) live.delete(k);
}

// The API forces DIRECT_PLAY for scoped tokens and ignores this profile; it
// only has to satisfy the request schema.
const DIRECT_PLAY_PROFILE = {
  supportedContainers: ["*"],
  supportedVideoCodecs: ["*"],
  supportedAudioCodecs: ["*"],
  subtitleMode: "external" as const,
  enableDirectPlay: true,
};

async function primaryFileId(ctx: UserContext, itemId: string, mediaSourceId: string | null): Promise<string> {
  const item = await fetchDetail(ctx, itemId);
  // A MediaSourceId must be one of this item's files: streaming B's file
  // under A's id would also mis-attribute the PlaybackSession.
  const src = mediaSourceId ? item.sources.find((s) => s.mediaFileId === mediaSourceId) : item.sources[0];
  if (!src) throw new HttpError(404, "no playable file");
  return src.mediaFileId;
}

async function startSession(ctx: UserContext, itemId: string, mediaSourceId: string | null): Promise<string> {
  const mediaFileId = await primaryFileId(ctx, itemId, mediaSourceId);
  const res = ok(
    await ctx.api.POST("/playback/start", {
      body: { profileId: ctx.profileId, mediaItemId: itemId, mediaFileId, deviceProfile: DIRECT_PLAY_PROFILE },
    }),
  );
  live.set(liveKey(ctx, itemId), { sessionId: res.sessionId, touched: Date.now() });
  sweepLive();
  return res.sessionId;
}

async function heartbeat(ctx: UserContext, sessionId: string, positionMs: number): Promise<number> {
  const res = await ctx.api.POST("/playback/{sessionId}/heartbeat", {
    params: { path: { sessionId } },
    body: { positionMs },
  });
  return res.response.status;
}

interface PlayReport {
  ItemId?: string;
  MediaSourceId?: string;
  PositionTicks?: number;
}

function reportOf(req: FastifyRequest): { itemId: string; mediaSourceId: string | null; positionMs: number | null } {
  const b = (req.body ?? {}) as PlayReport;
  const itemId = toUuid(b.ItemId ?? queryParam(req.query, "ItemId"));
  if (!itemId) throw new HttpError(400, "ItemId required");
  const ticks = b.PositionTicks ?? (queryParam(req.query, "PositionTicks") ? Number(queryParam(req.query, "PositionTicks")) : undefined);
  return {
    itemId,
    mediaSourceId: toUuid(b.MediaSourceId ?? queryParam(req.query, "MediaSourceId")),
    positionMs: ticks == null ? null : ticksToMs(ticks),
  };
}

/** Report a position, opening (or re-opening, after a reap/restart) the session as needed. */
async function progress(ctx: UserContext, r: { itemId: string; mediaSourceId: string | null; positionMs: number | null }) {
  const key = liveKey(ctx, r.itemId);
  let sessionId = live.get(key)?.sessionId ?? (await startSession(ctx, r.itemId, r.mediaSourceId));
  if (r.positionMs != null) {
    let status = await heartbeat(ctx, sessionId, r.positionMs);
    if (status === 404) {
      // Reaped by the API's idle sweep (long pause) — reopen and report again.
      sessionId = await startSession(ctx, r.itemId, r.mediaSourceId);
      status = await heartbeat(ctx, sessionId, r.positionMs);
    }
    if (status >= 400) throw new HttpError(mapUpstreamStatus(status), "heartbeat failed");
  }
  const entry = live.get(key);
  if (entry) entry.touched = Date.now();
  invalidateUserCache(ctx);
  return sessionId;
}

// ── Byte streaming ─────────────────────────────────────────────────────────
const PASS_HEADERS = ["content-type", "content-length", "content-range", "accept-ranges", "last-modified", "etag"];

/**
 * Pipe an API byte route to the client: Range/If-Range forwarded, status and
 * range headers passed back, upstream aborted the moment the client goes away.
 */
async function proxyBytes(
  req: FastifyRequest,
  reply: FastifyReply,
  ctx: UserContext,
  path: string,
  extraHeaders: Record<string, string> = {},
): Promise<FastifyReply> {
  const abort = new AbortController();
  const onClose = () => abort.abort();
  req.raw.once("close", onClose);
  const headers: Record<string, string> = { authorization: `Bearer ${ctx.accessToken}` };
  for (const h of ["range", "if-range"]) {
    const v = req.headers[h];
    if (typeof v === "string") headers[h] = v;
  }
  let res: Response;
  try {
    res = await fetch(`${config.apiUrl}${path}`, { method: req.method === "HEAD" ? "HEAD" : "GET", headers, signal: abort.signal });
  } catch (e) {
    req.raw.off("close", onClose);
    throw new HttpError(503, `upstream stream failed: ${String(e).slice(0, 200)}`);
  }
  if (!res.ok && res.status !== 206) {
    req.raw.off("close", onClose);
    if (res.status === 401) throw new HttpError(401, "unauthorized");
    if (res.status === 416) {
      const cr = res.headers.get("content-range");
      if (cr) reply.header("content-range", cr);
      return reply.code(416).send();
    }
    throw new HttpError(mapUpstreamStatus(res.status), `upstream ${res.status}`);
  }
  reply.code(res.status);
  for (const h of PASS_HEADERS) {
    const v = res.headers.get(h);
    if (v) reply.header(h, v);
  }
  for (const [k, v] of Object.entries(extraHeaders)) reply.header(k, v);
  if (req.method === "HEAD" || !res.body) return reply.send();
  const body = Readable.fromWeb(res.body as WebReadableStream);
  body.on("error", () => {}); // client abort → upstream abort → stream error; nothing to report
  reply.raw.once("close", () => {
    req.raw.off("close", onClose);
    if (!reply.raw.writableFinished) abort.abort();
  });
  return reply.send(body);
}

async function stream(req: FastifyRequest, reply: FastifyReply) {
  const { itemId: rawId } = req.params as { itemId: string };
  const itemId = toUuid(rawId);
  if (!itemId) throw new HttpError(404, "bad id");
  const mediaSourceId = toUuid(queryParam(req.query, "MediaSourceId"));
  const download = req.url.toLowerCase().includes("/download");
  return withUser(req, async (ctx) => {
    const fileId = await primaryFileId(ctx, itemId, mediaSourceId);
    let extra: Record<string, string> = {};
    if (download) {
      const item = await fetchDetail(ctx, itemId);
      const name = item.sources.find((s) => s.mediaFileId === fileId)?.fileName ?? "download";
      extra = { "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(name)}` };
    }
    return proxyBytes(req, reply, ctx, `/media-files/${fileId}/direct`, extra);
  });
}

async function subtitle(req: FastifyRequest, reply: FastifyReply) {
  const p = req.params as { itemId: string; sourceId: string; index: string };
  const itemId = toUuid(p.itemId);
  const sourceId = toUuid(p.sourceId);
  const index = Number(p.index);
  if (!itemId || !sourceId || !Number.isInteger(index)) throw new HttpError(404, "bad id");
  return withUser(req, async (ctx) => {
    const item = await fetchDetail(ctx, itemId);
    const source = item.sources.find((s) => s.mediaFileId === sourceId);
    if (!source) throw new HttpError(404, "no such source");
    const track =
      externalSubtitleAt(source, index) ?? source.subtitleTracks.find((t) => t.streamIndex === index && !t.requiresBurnIn) ?? null;
    if (!track) throw new HttpError(404, "no such subtitle");
    // Sidecars come back byte-for-byte; embedded tracks are converted to ASS.
    const mime = track.external ? sidecarMime(track.format) : "text/x-ssa";
    return proxyBytes(req, reply, ctx, `/media-files/${source.mediaFileId}/subtitle-tracks/${track.id}`, { "content-type": mime });
  });
}

// ── Played / unplayed ──────────────────────────────────────────────────────
async function setWatched(ctx: UserContext, itemId: string, watched: boolean): Promise<void> {
  const mark = async (id: string) =>
    ok(await ctx.api.POST("/watch-state/{mediaItemId}", { params: { path: { mediaItemId: id } }, body: { profileId: ctx.profileId, watched } }));
  const item = await fetchDetail(ctx, itemId);
  if (item.kind === "SERIES" || item.kind === "SEASON") {
    // A show/season mark is a mark on every episode below it (plus the container row).
    const { items } = await fetchCatalog(ctx, {
      parentId: itemId,
      recursive: "true",
      kinds: "EPISODE",
      sort: "episode",
      order: "asc",
      offset: 0,
      limit: config.maxPageSize,
    });
    const queue = items.map((i) => i.id);
    await Promise.all(
      Array.from({ length: 4 }, async () => {
        for (let id = queue.shift(); id; id = queue.shift()) await mark(id);
      }),
    );
  }
  await mark(itemId);
  invalidateUserCache(ctx);
}

async function userDataFor(ctx: UserContext, itemId: string) {
  const item = await fetchDetail(ctx, itemId);
  return userDataDto(item.id, item.userData, item.runtimeMs);
}

export function registerPlaybackRoutes(app: FastifyInstance): void {
  const playbackInfo = async (req: FastifyRequest) => {
    const itemId = toUuid((req.params as { itemId: string }).itemId);
    if (!itemId) throw new HttpError(404, "bad id");
    const wanted = toUuid(queryParam(req.query, "MediaSourceId") ?? (req.body as { MediaSourceId?: string } | undefined)?.MediaSourceId);
    return withUser(req, async (ctx) => {
      const item = await fetchDetail(ctx, itemId);
      const sources = item.sources.filter((s) => !wanted || s.mediaFileId === wanted);
      if (sources.length === 0) throw new HttpError(404, "no playable file");
      return {
        MediaSources: sources.map((s) => mediaSourceDto(item, s, ctx.token)),
        PlaySessionId: randomBytes(16).toString("hex"),
      };
    });
  };
  app.get("/Items/:itemId/PlaybackInfo", playbackInfo);
  app.post("/Items/:itemId/PlaybackInfo", playbackInfo);

  // `stream`, `stream.mkv`, `stream.mp4`, … — one route, the suffix is cosmetic.
  app.route({
    method: ["GET", "HEAD"],
    url: "/Videos/:itemId/:file",
    handler: async (req, reply) => {
      const file = (req.params as { file: string }).file.toLowerCase();
      if (file !== "stream" && !file.startsWith("stream.")) throw new HttpError(404, "not found");
      return stream(req, reply);
    },
  });
  app.route({ method: ["GET", "HEAD"], url: "/Items/:itemId/Download", handler: stream });

  app.get("/Videos/:itemId/:sourceId/Subtitles/:index/:file", subtitle);
  app.get("/Videos/:itemId/:sourceId/Subtitles/:index/:startTicks/:file", subtitle);

  app.post("/Sessions/Playing", async (req, reply) => {
    const r = reportOf(req);
    await withUser(req, async (ctx) => {
      // A new "Playing" always opens a fresh session (a replay is a new play).
      live.delete(liveKey(ctx, r.itemId));
      // A start report at 0 carries no progress — don't let it clobber the
      // stored resume point before the player has even seeked to it.
      await progress(ctx, { ...r, positionMs: r.positionMs ? r.positionMs : null });
    });
    return reply.code(204).send();
  });

  app.post("/Sessions/Playing/Progress", async (req, reply) => {
    const r = reportOf(req);
    await withUser(req, (ctx) => progress(ctx, r));
    return reply.code(204).send();
  });
  app.post("/Sessions/Playing/Ping", async (_req, reply) => reply.code(204).send());

  app.post("/Sessions/Playing/Stopped", async (req, reply) => {
    const r = reportOf(req);
    await withUser(req, async (ctx) => {
      const sessionId = await progress(ctx, r);
      await ctx.api.POST("/playback/{sessionId}/stop", { params: { path: { sessionId } } });
      live.delete(liveKey(ctx, r.itemId));
      invalidateUserCache(ctx);
    });
    return reply.code(204).send();
  });

  const played = (watched: boolean) => async (req: FastifyRequest) => {
    const itemId = toUuid((req.params as { itemId: string }).itemId);
    if (!itemId) throw new HttpError(404, "bad id");
    return withUser(req, async (ctx) => {
      await setWatched(ctx, itemId, watched);
      return userDataFor(ctx, itemId);
    });
  };
  app.post("/Users/:userId/PlayedItems/:itemId", played(true));
  app.delete("/Users/:userId/PlayedItems/:itemId", played(false));
  app.post("/UserPlayedItems/:itemId", played(true));
  app.delete("/UserPlayedItems/:itemId", played(false));

  // Favorites and ratings don't exist in hokago: answer with the unchanged
  // user data (IsFavorite stays false) and mutate nothing.
  const noop = async (req: FastifyRequest) => {
    const itemId = toUuid((req.params as { itemId: string }).itemId);
    if (!itemId) throw new HttpError(404, "bad id");
    return withUser(req, (ctx) => userDataFor(ctx, itemId));
  };
  for (const url of [
    "/Users/:userId/FavoriteItems/:itemId",
    "/UserFavoriteItems/:itemId",
    "/Users/:userId/Items/:itemId/Rating",
    "/UserItems/:itemId/Rating",
  ]) {
    app.post(url, noop);
    app.delete(url, noop);
  }
  app.get("/UserItems/:itemId/UserData", noop);
  app.get("/Users/:userId/Items/:itemId/UserData", noop);
}
