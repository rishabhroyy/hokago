import path from "node:path";
import { PrismaClient, type Prisma } from "@hokago/db";
import {
  CatalogItemsQuery,
  CatalogItemsResponse,
  CatalogItemDetail,
  CatalogItemParams,
  CatalogItemQuery,
  CatalogLatestQuery,
  CatalogResumeQuery,
  CatalogNextUpQuery,
  NotFoundError,
  type CatalogItem,
  type CatalogMediaSource,
  type CatalogSort,
} from "@hokago/contract/catalog";
import { normalizeContainer } from "@hokago/ffmpeg/device-profile";
import type { ZodFastifyInstance } from "./fastify-zod.js";
import { loadContinueWatching } from "./continue-watching.js";
import { loadItemFiles, loadFilesForItems, type ItemFile } from "./item-files.js";

const db = new PrismaClient();

type Kind = "MOVIE" | "SERIES" | "SEASON" | "EPISODE";
const KINDS = new Set<string>(["MOVIE", "SERIES", "SEASON", "EPISODE"]);

const catalogSelect = {
  id: true,
  kind: true,
  libraryId: true,
  parentId: true,
  title: true,
  sortTitle: true,
  originalTitle: true,
  overview: true,
  year: true,
  rating: true,
  genres: true,
  studio: true,
  runtimeMs: true,
  seasonNumber: true,
  episodeNumber: true,
  premieredAt: true,
  createdAt: true,
  extra: true,
  artwork: { select: { id: true, kind: true, hash: true, priority: true, width: true, height: true } },
  files: { select: { id: true }, orderBy: { createdAt: "asc" as const }, take: 1 },
  _count: { select: { children: true } },
  parent: {
    select: {
      id: true,
      kind: true,
      title: true,
      parent: { select: { id: true, kind: true, title: true } },
    },
  },
} satisfies Prisma.MediaItemSelect;

type CatalogRow = Prisma.MediaItemGetPayload<{ select: typeof catalogSelect }>;

/** Profile-scoped user data for a page of items, incl. series/season rollups. */
async function loadUserData(profileId: string, rows: CatalogRow[]): Promise<Map<string, CatalogItem["userData"]>> {
  const ids = rows.map((r) => r.id);
  const containers = rows.filter((r) => r.kind === "SERIES" || r.kind === "SEASON").map((r) => r.id);
  const episodes = containers.length
    ? await db.mediaItem.findMany({
        where: {
          kind: "EPISODE",
          OR: [{ parentId: { in: containers } }, { parent: { parentId: { in: containers } } }],
        },
        select: { id: true, parentId: true, parent: { select: { parentId: true } } },
      })
    : [];
  const states = await db.playbackState.findMany({
    where: { profileId, mediaItemId: { in: [...ids, ...episodes.map((e) => e.id)] } },
    select: { mediaItemId: true, watched: true, positionMs: true, durationMs: true, playCount: true, lastWatchedAt: true },
  });
  const stateById = new Map(states.map((s) => [s.mediaItemId, s]));

  const rollup = new Map<string, { total: number; watched: number }>();
  for (const ep of episodes) {
    const watched = stateById.get(ep.id)?.watched ?? false;
    for (const owner of [ep.parentId, ep.parent?.parentId]) {
      if (!owner || !containers.includes(owner)) continue;
      const r = rollup.get(owner) ?? { total: 0, watched: 0 };
      r.total += 1;
      if (watched) r.watched += 1;
      rollup.set(owner, r);
    }
  }

  const out = new Map<string, CatalogItem["userData"]>();
  for (const row of rows) {
    const s = stateById.get(row.id);
    const roll = rollup.get(row.id);
    const isContainer = row.kind === "SERIES" || row.kind === "SEASON";
    out.set(row.id, {
      watched: isContainer ? (roll ? roll.total > 0 && roll.watched === roll.total : (s?.watched ?? false)) : (s?.watched ?? false),
      positionMs: s?.positionMs ?? 0,
      durationMs: s?.durationMs ?? null,
      playCount: s?.playCount ?? 0,
      lastWatchedAt: s?.lastWatchedAt ?? null,
      unwatchedCount: isContainer ? (roll ? roll.total - roll.watched : 0) : null,
    });
  }
  return out;
}

async function episodeCounts(rows: CatalogRow[]): Promise<Map<string, number>> {
  const containers = rows.filter((r) => r.kind === "SERIES" || r.kind === "SEASON").map((r) => r.id);
  const counts = new Map<string, number>();
  if (containers.length === 0) return counts;
  const eps = await db.mediaItem.findMany({
    where: { kind: "EPISODE", OR: [{ parentId: { in: containers } }, { parent: { parentId: { in: containers } } }] },
    select: { parentId: true, parent: { select: { parentId: true } } },
  });
  for (const ep of eps) {
    for (const owner of [ep.parentId, ep.parent?.parentId]) {
      if (owner && containers.includes(owner)) counts.set(owner, (counts.get(owner) ?? 0) + 1);
    }
  }
  return counts;
}

/** Rows → contract items (in the given order), with user data when a profile is given. */
async function toCatalogItems(rows: CatalogRow[], profileId: string | undefined): Promise<CatalogItem[]> {
  const [userData, counts] = await Promise.all([
    profileId ? loadUserData(profileId, rows) : Promise.resolve(null),
    episodeCounts(rows),
  ]);
  return rows.map((r) => {
    const series =
      r.parent?.kind === "SERIES" ? r.parent : r.parent?.parent?.kind === "SERIES" ? r.parent.parent : null;
    const season = r.parent?.kind === "SEASON" ? r.parent : null;
    const isContainer = r.kind === "SERIES" || r.kind === "SEASON";
    return {
      id: r.id,
      kind: r.kind as Kind,
      libraryId: r.libraryId,
      parentId: r.parentId,
      seriesId: series?.id ?? null,
      seriesTitle: series?.title ?? null,
      seasonId: season?.id ?? null,
      seasonNumber: r.seasonNumber,
      episodeNumber: r.episodeNumber,
      // Episodes keep their filename-derived title as identity; the
      // provider's real title rides in extra.episodeTitle (same as browse).
      title:
        r.kind === "EPISODE"
          ? ((r.extra as { episodeTitle?: string } | null)?.episodeTitle ?? r.title)
          : r.title,
      sortTitle: r.sortTitle,
      originalTitle: r.originalTitle,
      overview: r.overview,
      year: r.year,
      rating: r.rating,
      genres: r.genres,
      studio: r.studio,
      runtimeMs: r.runtimeMs,
      premieredAt: r.premieredAt,
      createdAt: r.createdAt,
      childCount: r._count.children,
      episodeCount: isContainer ? (counts.get(r.id) ?? 0) : null,
      artwork: [...r.artwork]
        .sort((a, b) => a.priority - b.priority)
        .map((a) => ({ ...a, kind: a.kind, url: `/artwork/${a.id}` })),
      mediaFileId: r.files[0]?.id ?? null,
      userData: userData?.get(r.id) ?? null,
    };
  });
}

/** Load items by id, preserving the id order (unknown ids drop out). */
async function itemsByIds(ids: string[], profileId: string | undefined): Promise<CatalogItem[]> {
  if (ids.length === 0) return [];
  const rows = await db.mediaItem.findMany({
    where: { id: { in: ids }, library: { enabled: true } },
    select: catalogSelect,
  });
  const byId = new Map(rows.map((r) => [r.id, r]));
  return toCatalogItems(
    ids.map((id) => byId.get(id)).filter((r): r is CatalogRow => r !== undefined),
    profileId,
  );
}

function orderByFor(sort: CatalogSort, order: "asc" | "desc"): Prisma.MediaItemOrderByWithRelationInput[] {
  const nullsLast = { sort: order, nulls: "last" as const };
  switch (sort) {
    case "dateAdded":
      return [{ createdAt: order }, { id: "asc" }];
    case "premiered":
      return [{ premieredAt: nullsLast }, { sortTitle: "asc" }, { id: "asc" }];
    case "year":
      return [{ year: nullsLast }, { sortTitle: "asc" }, { id: "asc" }];
    case "rating":
      return [{ rating: nullsLast }, { sortTitle: "asc" }, { id: "asc" }];
    case "runtime":
      return [{ runtimeMs: nullsLast }, { sortTitle: "asc" }, { id: "asc" }];
    case "episode":
      return [{ seasonNumber: nullsLast }, { episodeNumber: nullsLast }, { sortTitle: "asc" }, { id: "asc" }];
    case "name":
    default:
      return [{ sortTitle: order }, { id: "asc" }];
  }
}

function buildCatalogWhere(q: {
  profileId?: string;
  libraryId?: string;
  parentId?: string;
  recursive?: boolean;
  kinds?: string[];
  ids?: string[];
  search?: string;
  genre?: string;
  filter?: "resumable" | "played" | "unplayed";
}): Prisma.MediaItemWhereInput {
  const and: Prisma.MediaItemWhereInput[] = [{ library: { enabled: true } }];
  if (q.ids?.length) and.push({ id: { in: q.ids } });
  if (q.parentId) {
    and.push(q.recursive ? { OR: [{ parentId: q.parentId }, { parent: { parentId: q.parentId } }] } : { parentId: q.parentId });
  } else if (!q.recursive && !q.ids?.length) {
    and.push({ parentId: null });
  }
  if (q.libraryId) and.push({ libraryId: q.libraryId });
  const kinds = q.kinds?.filter((k) => KINDS.has(k)) as Kind[] | undefined;
  if (kinds?.length) and.push({ kind: { in: kinds } });
  if (q.search) {
    and.push({
      OR: [
        { title: { contains: q.search, mode: "insensitive" } },
        { originalTitle: { contains: q.search, mode: "insensitive" } },
      ],
    });
  }
  if (q.genre) and.push({ genres: { has: q.genre } });
  if (q.filter && q.profileId) {
    if (q.filter === "played") and.push(playedWhere(q.profileId));
    if (q.filter === "unplayed") and.push({ NOT: playedWhere(q.profileId) });
    if (q.filter === "resumable") and.push(resumableWhere(q.profileId));
  }
  return { AND: and };
}

// Played/resumable filters must agree with loadUserData's rollup: a SERIES or
// SEASON with episodes is played iff every episode below it is watched (its
// own row only counts when it has no episodes); leaves use their own row.
const CONTAINER_KINDS: Kind[] = ["SERIES", "SEASON"];

/** Episodes directly below an item or one level further (series → season → episode). */
function episodeBelow(ep: Prisma.MediaItemWhereInput): Prisma.MediaItemWhereInput {
  return {
    OR: [
      { children: { some: { kind: "EPISODE", ...ep } } },
      { children: { some: { children: { some: { kind: "EPISODE", ...ep } } } } },
    ],
  };
}

function playedWhere(profileId: string): Prisma.MediaItemWhereInput {
  const ownWatched: Prisma.MediaItemWhereInput = { playbackStates: { some: { profileId, watched: true } } };
  return {
    OR: [
      { kind: { notIn: CONTAINER_KINDS }, ...ownWatched },
      {
        kind: { in: CONTAINER_KINDS },
        AND: [episodeBelow({}), { NOT: episodeBelow({ playbackStates: { none: { profileId, watched: true } } }) }],
      },
      { kind: { in: CONTAINER_KINDS }, NOT: episodeBelow({}), ...ownWatched },
    ],
  };
}

function resumableWhere(profileId: string): Prisma.MediaItemWhereInput {
  const inProgress = { playbackStates: { some: { profileId, watched: false, positionMs: { gt: 0 } } } };
  return {
    OR: [
      { kind: { notIn: CONTAINER_KINDS }, ...inProgress },
      { kind: { in: CONTAINER_KINDS }, ...episodeBelow(inProgress) },
    ],
  };
}

function toSource(f: ItemFile, i: number): CatalogMediaSource {
  return {
    mediaFileId: f.id,
    isPrimary: i === 0,
    container: f.container ? normalizeContainer(f.container) : null,
    fileName: path.basename(f.path),
    sizeBytes: Number(f.sizeBytes),
    durationMs: f.durationMs,
    bitrate: f.bitrate,
    streams: f.streams.map((s) => ({
      index: s.streamIndex,
      type: s.type,
      codec: s.codec,
      profile: s.profile,
      lang: s.lang,
      title: s.title,
      channels: s.channels,
      sampleRate: s.sampleRate,
      width: s.width,
      height: s.height,
      frameRate: s.frameRate,
      bitDepth: s.bitDepth,
      isDefault: s.isDefault,
      isForced: s.isForced,
      isHearingImpaired: s.isHearingImpaired,
      isHdr: s.hdrMeta != null,
    })),
    subtitleTracks: f.subtitleTracks.map((t) => ({
      id: t.id,
      lang: t.lang,
      title: t.title,
      format: t.format,
      forced: t.forced,
      sdh: t.sdh,
      streamIndex: t.streamIndex,
      external: t.streamIndex === null && t.path !== null,
      requiresBurnIn: t.requiresBurnIn,
    })),
  };
}

/** Attach media sources (one bulk query) to the leaf items of a page. */
async function withSources(items: CatalogItem[]): Promise<CatalogItem[]> {
  const leafIds = items.filter((i) => i.kind === "MOVIE" || i.kind === "EPISODE").map((i) => i.id);
  const files = await loadFilesForItems(db, leafIds);
  return items.map((i) => ({ ...i, sources: (files.get(i.id) ?? []).map(toSource) }));
}

/**
 * Watch data is per-profile: a profileId the caller's account doesn't own is
 * treated as absent (same rule as /media-items/:id). Scoped tokens are
 * already pinned to their profile by the scope guard.
 */
async function ownedProfile(accountId: string | undefined, profileId: string | undefined): Promise<string | undefined> {
  if (!profileId || !accountId) return undefined;
  const owned = await db.profile.findFirst({ where: { id: profileId, accountId }, select: { id: true } });
  return owned?.id;
}

/** /catalog — paginated item listing, detail with media sources, latest, resume, next-up. */
export async function registerCatalogRoutes(app: ZodFastifyInstance): Promise<void> {
  app.get(
    "/catalog/items",
    { preHandler: app.authenticate, schema: { querystring: CatalogItemsQuery, response: { 200: CatalogItemsResponse } } },
    async (req) => {
      const q = req.query;
      const profileId = await ownedProfile(req.accountId, q.profileId);
      const where = buildCatalogWhere({ ...q, profileId });
      const [total, rows] = await Promise.all([
        db.mediaItem.count({ where }),
        db.mediaItem.findMany({
          where,
          select: catalogSelect,
          orderBy: orderByFor(q.sort, q.order),
          skip: q.offset,
          take: q.limit,
        }),
      ]);
      const items = await toCatalogItems(rows, profileId);
      return { total, items: q.sources ? await withSources(items) : items };
    },
  );

  app.get(
    "/catalog/items/:id",
    {
      preHandler: app.authenticate,
      schema: {
        params: CatalogItemParams,
        querystring: CatalogItemQuery,
        response: { 200: CatalogItemDetail, 404: NotFoundError },
      },
    },
    async (req, reply) => {
      const profileId = await ownedProfile(req.accountId, req.query.profileId);
      const [item] = await itemsByIds([req.params.id], profileId);
      if (!item) return reply.code(404).send({ error: "media item not found" });
      const files = item.kind === "MOVIE" || item.kind === "EPISODE" ? await loadItemFiles(db, item.id) : [];
      return { ...item, sources: files.map(toSource) };
    },
  );

  app.get(
    "/catalog/latest",
    {
      preHandler: app.authenticate,
      schema: { querystring: CatalogLatestQuery, response: { 200: CatalogItemsResponse } },
    },
    async (req) => {
      const { libraryId, limit } = req.query;
      const profileId = await ownedProfile(req.accountId, req.query.profileId);
      // Newest playable leaves; an episode stands for its series, so a
      // freshly-added season shows up as its show once, not as N episodes.
      const leaves = await db.mediaItem.findMany({
        where: { kind: { in: ["MOVIE", "EPISODE"] }, library: { enabled: true }, ...(libraryId ? { libraryId } : {}) },
        select: { id: true, kind: true, parentId: true, parent: { select: { kind: true, parentId: true } } },
        orderBy: [{ createdAt: "desc" }, { id: "asc" }],
        take: limit * 20,
      });
      const ids: string[] = [];
      const seen = new Set<string>();
      for (const leaf of leaves) {
        let id = leaf.id;
        if (leaf.kind === "EPISODE") {
          id = (leaf.parent?.kind === "SEASON" ? leaf.parent.parentId : leaf.parentId) ?? leaf.id;
        }
        if (seen.has(id)) continue;
        seen.add(id);
        ids.push(id);
        if (ids.length >= limit) break;
      }
      const items = await itemsByIds(ids, profileId);
      return { items: req.query.sources ? await withSources(items) : items, total: items.length };
    },
  );

  // Resume and next-up reuse the continue-watching computation (one entry
  // per series, most recent first) instead of re-deriving it.
  app.get(
    "/catalog/resume",
    { preHandler: app.authenticate, schema: { querystring: CatalogResumeQuery, response: { 200: CatalogItemsResponse } } },
    async (req) => {
      const profileId = await ownedProfile(req.accountId, req.query.profileId);
      if (!profileId) return { items: [], total: 0 };
      const kinds = req.query.kinds?.filter((k) => KINDS.has(k));
      const entries = (await loadContinueWatching(db, profileId)).filter(
        (e) => !e.upNext && e.positionMs > 0 && (!kinds?.length || kinds.includes(e.mediaItem.kind)),
      );
      const page = entries.slice(req.query.offset, req.query.offset + req.query.limit);
      const items = await itemsByIds(page.map((e) => e.mediaItem.id), profileId);
      return { items: req.query.sources ? await withSources(items) : items, total: entries.length };
    },
  );

  app.get(
    "/catalog/next-up",
    { preHandler: app.authenticate, schema: { querystring: CatalogNextUpQuery, response: { 200: CatalogItemsResponse } } },
    async (req) => {
      const profileId = await ownedProfile(req.accountId, req.query.profileId);
      if (!profileId) return { items: [], total: 0 };
      const entries = (await loadContinueWatching(db, profileId)).filter((e) => e.mediaItem.kind === "EPISODE");
      let items = await itemsByIds(entries.map((e) => e.mediaItem.id), profileId);
      if (req.query.seriesId) items = items.filter((i) => i.seriesId === req.query.seriesId);
      const page = items.slice(req.query.offset, req.query.offset + req.query.limit);
      return { items: req.query.sources ? await withSources(page) : page, total: items.length };
    },
  );
}
