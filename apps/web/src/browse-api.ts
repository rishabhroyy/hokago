import type { LibrarySummary, MediaCard, MediaItemDetail } from "@hokago/contract/browse";
import type { HomeResponse, HomeRow, HomeSlide } from "@hokago/contract/home";
import { api } from "./api-client";
import { cacheArtwork, offlineEntries, queuedWatch } from "./offline";
import { isOnline } from "./useConnectivity";

export type { LibrarySummary, MediaCard, MediaItemDetail, HomeResponse, HomeRow, HomeSlide };
// Libraries change only via admin action — one in-flight promise per session
// is fine, and it keeps TopNav/Home/Library from triple-fetching on mount.
let librariesPromise: Promise<LibrarySummary[]> | null = null;

const LIBRARIES_KEY = "hokago_libraries";

export function fetchLibraries(): Promise<LibrarySummary[]> {
  if (!librariesPromise) {
    librariesPromise = api.GET("/libraries").then(
      ({ data }) => {
        if (data) localStorage.setItem(LIBRARIES_KEY, JSON.stringify(data));
        return data ?? [];
      },
      (err: unknown) => {
        librariesPromise = null; // offline boot: retry once the server is back
        // Offline: the libraries something is downloaded from.
        const used = new Set(savedTitles().map((t) => t.libraryId));
        const saved = readJson<LibrarySummary[]>(LIBRARIES_KEY, []).filter((l) => used.has(l.id));
        if (saved.length) return saved;
        throw err;
      },
    );
  }
  return librariesPromise;
}

// createdAt is never actually nullable — the OpenAPI generator just can't
// see through z.coerce.date() and widens it.
function fixCreatedAt<T extends { createdAt: string | null }>(item: T): Omit<T, "createdAt"> & { createdAt: Date } {
  return { ...item, createdAt: new Date(item.createdAt!) };
}

export async function fetchLibraryItems(id: string): Promise<MediaCard[]> {
  const res = await api.GET("/libraries/{id}/items", { params: { path: { id } } }).catch(() => null);
  if (!res) return savedTitles().filter((t) => t.libraryId === id);
  return (res.data ?? []).map(fixCreatedAt);
}

// Search index: every top-level title across all libraries, fetched lazily the
// first time search is used, then cached for the session (libraries only
// change via admin action).
let searchIndexPromise: Promise<MediaCard[]> | null = null;

export function fetchSearchIndex(): Promise<MediaCard[]> {
  if (!isOnline()) return Promise.resolve(savedTitles());
  if (!searchIndexPromise) {
    searchIndexPromise = fetchLibraries().then((libs) =>
      Promise.all(libs.map((l) => fetchLibraryItems(l.id))).then((lists) => lists.flat()),
    );
  }
  return searchIndexPromise;
}

// /home rows carry the same z.coerce.date()→string widening — coerce every
// card so callers get the real contract shape.
type ClientCard = Omit<MediaCard, "createdAt"> & { createdAt: string | null };
type ClientHomeRow = Omit<HomeRow, "items"> & { items: ClientCard[] };

function fixHomeCard(card: ClientCard): MediaCard {
  return { ...card, createdAt: new Date(card.createdAt!) };
}

function fixHomeRow(row: ClientHomeRow): HomeRow {
  return { ...row, items: row.items.map(fixHomeCard) };
}

export async function fetchHome(profileId?: string | null): Promise<HomeResponse | null> {
  const res = await api.GET("/home", { params: profileId ? { query: { profileId } } : {} }).catch(() => null);
  if (!res) return offlineHome();
  const { data } = res;
  if (!data) return null;
  return {
    continueWatching: data.continueWatching,
    slides: data.slides,
    rows: data.rows.map(fixHomeRow),
  };
}

// Detail prefetch cache: tiles warm it on pointer-enter so the channel-zoom
// lands on an already-rendered page instead of a skeleton ("never block").
// Keyed by profileId too — watch data (watched marks, resume positions) is
// profile-scoped, so a warm no-profile entry must not shadow the real one.
const detailCache = new Map<string, Promise<MediaItemDetail | null>>();
// Settled values of the same cache, readable synchronously: a warm title page
// renders on its first frame (no skeleton flash, and the poster morph has a target).
const detailSettled = new Map<string, MediaItemDetail | null>();

/** The detail if it's already in memory, else undefined. */
export function peekMediaItemDetail(id: string, profileId?: string | null): MediaItemDetail | null | undefined {
  return detailSettled.get(`${id}:${profileId ?? ""}`);
}


export function prefetchMediaItemDetail(id: string, profileId?: string | null): void {
  void fetchMediaItemDetail(id, profileId);
}

/** Drop cached detail (mark-watched mutations change episode state) — next fetch hits the API again. */
export function invalidateMediaItemDetail(id: string): void {
  for (const key of [...detailCache.keys()]) {
    if (key.startsWith(`${id}:`)) {
      detailCache.delete(key);
      detailSettled.delete(key);
    }
  }
}

/**
 * Drop every cached detail. Playback heartbeats mutate watched flags and
 * positions server-side, so any cached detail — the series page most of all —
 * is stale the moment a session ends; the player calls this on unmount so
 * back-navigation refetches instead of rendering the pre-watch snapshot.
 */
export function clearDetailCache(): void {
  detailCache.clear();
  detailSettled.clear();
}

const getDetail = (id: string, profileId?: string | null) =>
  api.GET("/media-items/{id}", { params: { path: { id }, query: profileId ? { profileId } : {} } });
type RawDetail = NonNullable<Awaited<ReturnType<typeof getDetail>>["data"]>;

function reviveDetail(data: RawDetail): MediaItemDetail {
  return {
    ...fixCreatedAt(data),
    children: data.children.map(fixCreatedAt),
    episodes: data.episodes.map(fixCreatedAt),
    movies: data.movies.map(fixCreatedAt),
    watch: data.watch ? { ...data.watch, lastWatchedAt: data.watch.lastWatchedAt ? new Date(data.watch.lastWatchedAt) : null } : null,
    collections: data.collections.map((c) => ({
      ...c,
      entries: c.entries.map((e) => ({ ...e, item: fixCreatedAt(e.item) })),
    })),
  };
}

// ── Offline snapshots ───────────────────────────────────────────────────────
// Titles with something downloaded keep their last detail response here, so
// their pages (and the Downloads view's show groups) open with no server.
// Refreshed on every successful fetch; dropped when the last download of the
// title goes (pruneDetailSnapshots).

const SNAPSHOT_KEY = "hokago_offline_details";

function readSnapshots(): Record<string, RawDetail> {
  try {
    return JSON.parse(localStorage.getItem(SNAPSHOT_KEY) ?? "{}") as Record<string, RawDetail>;
  } catch {
    return {};
  }
}

function writeSnapshot(id: string, data: RawDetail | null): void {
  const map = readSnapshots();
  if (data) map[id] = data;
  else delete map[id];
  try {
    localStorage.setItem(SNAPSHOT_KEY, JSON.stringify(map));
  } catch {
    // storage full — the page just won't open offline
  }
}

/** Keep a title's page available offline (called when one of its files is downloaded). */
export async function keepDetailOffline(id: string, profileId?: string | null): Promise<void> {
  const { data } = await getDetail(id, profileId).catch(() => ({ data: undefined }));
  if (!data) return;
  writeSnapshot(id, data);
  // The title's own poster/backdrop — offline home and library tiles show them.
  void cacheArtwork(snapshotArt(data));
}

const snapshotArt = (d: Pick<RawDetail, "posterUrl" | "backdropUrl">) => [d.posterUrl, d.backdropUrl].filter((u): u is string => !!u);

/** Artwork the saved title pages use, so pruning keeps it. */
export function savedArtwork(): string[] {
  return Object.values(readSnapshots()).flatMap(snapshotArt);
}

export function pruneDetailSnapshots(keep: Set<string>): void {
  for (const id of Object.keys(readSnapshots())) if (!keep.has(id)) writeSnapshot(id, null);
}

/** Unsynced offline progress wins over the snapshot's (older) watch state. */
function withQueuedProgress(d: MediaItemDetail): MediaItemDetail {
  const patch = <T extends { id: string; positionMs: number; watched: boolean }>(ep: T): T => {
    const q = queuedWatch(ep.id);
    return q ? { ...ep, positionMs: q.positionMs, watched: ep.watched || q.watched } : ep;
  };
  return { ...d, episodes: d.episodes.map(patch), movies: d.movies.map(patch) };
}

function fetchMediaItemDetailUncached(id: string, profileId?: string | null): Promise<MediaItemDetail | null> {
  return getDetail(id, profileId).then(
    ({ data }) => {
      if (!data) return null;
      if (id in readSnapshots()) writeSnapshot(id, data);
      return reviveDetail(data);
    },
    (err: unknown) => {
      // Server unreachable: a downloaded title still opens from its snapshot.
      const raw = readSnapshots()[id];
      if (raw) return withQueuedProgress(reviveDetail(raw));
      throw err;
    },
  );
}

export async function fetchMediaItemDetail(id: string, profileId?: string | null): Promise<MediaItemDetail | null> {
  const key = `${id}:${profileId ?? ""}`;
  if (!detailCache.has(key)) {
    const p = fetchMediaItemDetailUncached(id, profileId);
    detailCache.set(key, p);
    p.then((v) => {
      if (detailCache.get(key) === p) detailSettled.set(key, v);
    }).catch(() => {});
  }
  return detailCache.get(key)!;
}

// ── Offline browsing ────────────────────────────────────────────────────────
// No server: libraries, home and search are rebuilt from the saved title pages
// above — the same UI, holding only what's on this device. Nothing else is
// stored for it (only the tiny library list).

function readJson<T>(key: string, fallback: T): T {
  try {
    return (JSON.parse(localStorage.getItem(key) ?? "null") as T | null) ?? fallback;
  } catch {
    return fallback;
  }
}

/** Downloaded top-level titles (shows and standalone movies). */
function savedTitles(): MediaItemDetail[] {
  const all = Object.values(readSnapshots()).map((raw) => withQueuedProgress(reviveDetail(raw)));
  const inShow = new Set(all.flatMap((d) => d.movies.map((m) => m.id)));
  const titles = all.filter((d) => (d.kind === "SERIES" || d.kind === "MOVIE") && !inShow.has(d.id));
  return [...new Map(titles.map((d) => [d.id, d])).values()];
}

function offlineHome(): HomeResponse {
  const titles = savedTitles().sort((a, b) => a.sortTitle.localeCompare(b.sortTitle));
  const byId = new Map(titles.map((t) => [t.id, t]));

  // Started-but-unfinished downloads, newest download first.
  const continueWatching = offlineEntries()
    .sort((a, b) => b.savedAt.localeCompare(a.savedAt))
    .flatMap((e) => {
      const show = e.seriesId ? byId.get(e.seriesId) : undefined;
      const own = byId.get(e.mediaItemId);
      const ep = show && [...show.episodes, ...show.movies].find((x) => x.id === e.mediaItemId);
      const q = queuedWatch(e.mediaItemId);
      const positionMs = q?.positionMs ?? ep?.positionMs ?? own?.watch?.positionMs ?? 0;
      const watched = q?.watched || ep?.watched || own?.watch?.watched;
      if (watched || positionMs <= 0 || (!show && !own)) return [];
      return [
        {
          mediaItem: {
            id: e.mediaItemId,
            kind: e.kind === "EPISODE" ? ("EPISODE" as const) : ("MOVIE" as const),
            title: e.subtitle ?? e.title,
            sortTitle: e.title,
            parentId: e.seriesId ?? null,
            seasonNumber: e.seasonNumber ?? null,
            episodeNumber: e.episodeNumber ?? null,
            year: null,
            posterUrl: e.posterUrl ?? null,
            backdropUrl: e.backdropUrl ?? null,
            mediaFileId: e.mediaFileId,
          },
          seriesTitle: show?.title ?? null,
          detailItemId: show?.id ?? e.mediaItemId,
          positionMs,
          durationMs: e.durationMs ?? ep?.runtimeMs ?? own?.watch?.durationMs ?? null,
          upNext: false,
        },
      ];
    });

  const slides: HomeSlide[] = titles
    .filter((t) => t.backdropUrl ?? t.posterUrl)
    .slice(0, 6)
    .map((t) => ({
      kind: "RECENTLY_ADDED",
      label: "Downloaded",
      title: t.title,
      sub: t.genres.slice(0, 3).join(" · ") || null,
      year: t.year,
      posterUrl: t.posterUrl,
      backdropUrl: t.backdropUrl,
      progress: null,
      timeLeftLabel: null,
      detailId: t.id,
      mediaItemId: t.kind === "MOVIE" ? t.id : null,
      mediaFileId: t.kind === "MOVIE" ? t.mediaFileId : null,
    }));

  // One rail per library, in the server's library order; old snapshots
  // (saved before detail carried libraryId) share a plain "Downloaded" rail.
  const libs = readJson<LibrarySummary[]>(LIBRARIES_KEY, []);
  const groups = [...libs.map((l) => ({ id: l.id, name: l.name })), { id: undefined, name: "Downloaded" }];
  const rows: HomeRow[] = groups.flatMap((g) => {
    const items = titles.filter((t) => (g.id ? t.libraryId === g.id : !libs.some((l) => l.id === t.libraryId)));
    return items.length ? [{ id: `offline:${g.id ?? "other"}`, title: g.name, subtitle: null, items }] : [];
  });

  return { continueWatching, slides, rows };
}
