import { useCallback, useEffect, useMemo, useState } from "react";
import type { HomeResponse, HomeSlide } from "@hokago/contract/home";
import { api } from "../api-client";
import { fetchHome, prefetchMediaItemDetail } from "../browse-api";
import { useProfileId } from "../profile";
import { paths, useRouter } from "../router";
import { Icon } from "../ui/icons";
import { LogoMark } from "../ui/Logo";
import type { TileItem } from "../ui/Tile";
import { Row } from "../ui/Row";
import { ContextMenu } from "../ui/ContextMenu";
import { Hero, pickArt } from "../ui/Hero";
import { continueWatchingToTile, cardToTile } from "../ui/tile-mapping";
import { hideSplash, holdSplash, preloadImage } from "../splash";
import { useDownloadedIds, useLibraryVersion } from "../downloads";
import { offlineEntries } from "../offline";
import { useOnline } from "../useConnectivity";

/** Offline's first rail: everything on this device, a show once, newest first. */
function downloadedTiles(): TileItem[] {
  const shows = new Map<string, number>();
  const tiles: TileItem[] = [];
  for (const e of [...offlineEntries()].sort((a, b) => b.savedAt.localeCompare(a.savedAt))) {
    const id = e.seriesId ?? e.mediaItemId;
    if (e.seriesId) shows.set(id, (shows.get(id) ?? 0) + 1);
    if (!tiles.some((t) => t.id === id)) tiles.push({ id, title: e.title, posterUrl: e.posterUrl ?? null, subLabel: "Movie" });
  }
  return tiles.map((t) => {
    const n = shows.get(t.id);
    return n ? { ...t, subLabel: `${n} ${n === 1 ? "episode" : "episodes"}` } : t;
  });
}

function shuffle<T>(arr: readonly T[]): T[] {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

// Last home seen this session: coming back renders it on the first frame (and
// Back restores scroll into it) while a fresh copy loads underneath.
let lastHome: { profileId: string | null; data: HomeResponse | null } | null = null;

export function HomeView() {
  const { navigate } = useRouter();
  const profileId = useProfileId();
  const warm = lastHome && lastHome.profileId === (profileId ?? null) ? lastHome.data : undefined;
  const [home, setHome] = useState<HomeResponse | null>(warm ?? null);
  const [loaded, setLoaded] = useState(warm !== undefined);
  const [tileMenu, setTileMenu] = useState<{ x: number; y: number; item: TileItem } | null>(null);

  const load = useCallback(() => {
    let cancelled = false;
    fetchHome(profileId)
      .then((data) => {
        if (cancelled) return;
        lastHome = { profileId: profileId ?? null, data };
        setHome(data);
        setLoaded(true);
        // first paint = hero art already decoded, not a blank billboard filling in
        const first = data?.slides[0];
        return first ? pickArt(first, profileId).then((p) => preloadImage(p.url)) : undefined;
      })
      .catch(() => {
        if (!cancelled) setLoaded(true);
      })
      .finally(() => {
        if (!cancelled) hideSplash();
      });
    return () => {
      cancelled = true;
    };
  }, [profileId]);

  useEffect(() => {
    if (!lastHome) holdSplash();
    return load();
  }, [load]);

  // Variety: shuffle the items within every rail, and rotate the genre rails'
  // order, once per payload — the same shelf, a different arrangement each
  // visit. Keyed on `home.rows` (not `home`) so a mark-watched refetch — which
  // only swaps the continue-watching slice — never reshuffles the page. Tile
  // items are mapped INSIDE the memo so their array references stay stable
  // across unrelated re-renders (right-click menu opening/closing) — otherwise
  // Row's entrance-stagger re-runs and every poster "bounces" up again.
  const rows = useMemo(() => {
    if (!home) return [];
    const genreIds = new Set(home.rows.filter((r) => r.id.startsWith("genre:")).map((r) => r.id));
    const genreRows = shuffle(home.rows.filter((r) => genreIds.has(r.id)));
    const others = home.rows.filter((r) => !genreIds.has(r.id));
    return [...others, ...genreRows].map((r) => ({ id: r.id, title: r.title, items: shuffle(r.items).map(cardToTile) }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [home?.rows]);

  const online = useOnline();
  const ids = useDownloadedIds();
  const libraryVersion = useLibraryVersion();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const savedTiles = useMemo(downloadedTiles, [libraryVersion]);
  // Offline the page stays the page: same rails from the last visit, what's
  // on this device first in each (the rest greys out in Tile), and the hero
  // only cycles titles that can actually open.
  const canOpen = (id?: string | null) => !!id && ids.has(id);
  const shownRows = useMemo(
    () =>
      online
        ? rows
        : rows.map((r) => ({
            ...r,
            items: [...r.items].sort((a, b) => Number(canOpen(b.detailId ?? b.id)) - Number(canOpen(a.detailId ?? a.id))),
          })),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [rows, online, ids],
  );
  const slides = (home?.slides ?? []).filter((s) => online || canOpen(s.detailId) || canOpen(s.mediaItemId));

  // Warm the detail cache for the first slide — "Details" is the most likely
  // next click once the carousel lands on it.
  const firstLocal = slides.find((s) => s.detailId);
  useEffect(() => {
    if (firstLocal?.detailId) prefetchMediaItemDetail(firstLocal.detailId, profileId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [firstLocal?.detailId, profileId]);

  const openHeroPlay = (slide: HomeSlide) => {
    if (slide.mediaFileId && slide.mediaItemId) navigate(paths.player(slide.mediaFileId, slide.mediaItemId, profileId ?? "dev"));
  };
  const openHeroDetail = (slide: HomeSlide) => navigate(paths.detail(slide.detailId!));
  const prefetchHero = (slide: HomeSlide) => {
    if (slide.detailId) prefetchMediaItemDetail(slide.detailId, profileId);
  };

  const openDetail = (item: TileItem) => navigate(paths.detail(item.detailId ?? item.id));
  const prefetch = (item: TileItem) => prefetchMediaItemDetail(item.detailId ?? item.id, profileId);

  const markTileWatched = (item: TileItem, watched: boolean) => {
    if (!profileId) return;
    api
      .POST("/watch-state/{mediaItemId}", {
        params: { path: { mediaItemId: item.id } },
        body: { profileId, watched },
      })
      .then(({ error }) => {
        if (error) throw new Error(error.error ?? "mark watched failed");
        return api.GET("/continue-watching", { params: { query: { profileId } } });
      })
      .then(({ data }) => {
        if (data) setHome((h) => (h ? { ...h, continueWatching: data } : h));
      })
      .catch((err: Error) => console.warn("mark watched failed", err.message));
  };

  const markTitleWatched = async (item: TileItem, watched: boolean) => {
    if (!profileId) return;
    const detailId = item.detailId ?? item.id;
    try {
      const { fetchMediaItemDetail } = await import("../browse-api");
      const detail = await fetchMediaItemDetail(detailId, profileId);
      const ids: string[] = detail
        ? detail.kind === "SERIES"
          ? [...detail.episodes.map((e) => e.id), ...detail.movies.map((e) => e.id)]
          : [detail.id]
        : [item.id];
      await Promise.all(
        ids.map((id) =>
          api.POST("/watch-state/{mediaItemId}", { params: { path: { mediaItemId: id } }, body: { profileId, watched } }),
        ),
      );
      const { data } = await api.GET("/continue-watching", { params: { query: { profileId } } });
      if (data) setHome((h) => (h ? { ...h, continueWatching: data } : h));
    } catch (e) { console.warn("mass mark failed", (e as Error).message); }
  };

  const onTileMenu = (item: TileItem, x: number, y: number) => setTileMenu({ x, y, item });

  // Memoized so the array reference is stable across unrelated re-renders
  // (right-click menu open/close) — otherwise the row's entrance-stagger
  // re-animates and the posters "bounce" every time. Hoisted above the
  // empty-shelf early return: a conditional return in the middle of the
  // component must never split the hook order (the empty-state render would
  // then render fewer hooks than expected and React unmounts the whole tree).
  const continueWatchingTiles = useMemo(
    () => (home?.continueWatching ?? []).map(continueWatchingToTile),
    [home?.continueWatching],
  );

  const nothingOnShelf =
    loaded && home && home.continueWatching.length === 0 && home.slides.length === 0 && home.rows.length === 0;

  if (nothingOnShelf) {
    return (
      <div className="flex min-h-screen items-center justify-center px-6">
        <div className="panel flex max-w-[440px] flex-col items-center rounded-[32px] p-12 text-center">
          <span className="mb-6 flex h-24 w-24 items-center justify-center rounded-[28px] bg-[linear-gradient(135deg,#45ADDD,#187AA5)] text-white shadow-btn-blue">
            <LogoMark className="h-12 w-12" />
          </span>
          <h1 className="mb-2 font-display text-title font-bold">welcome to hokago</h1>
          <p className="mb-8 text-body leading-relaxed text-ink-2">
            nothing on the menu yet — add a library from the admin panel and your channels will show up here.
          </p>
          <button className="btn btn-primary" onClick={() => navigate(paths.admin())}>
            Open admin panel
          </button>
        </div>
      </div>
    );
  }

  // Memoized so the array reference is stable across unrelated re-renders
  // (right-click menu open/close) — otherwise the row's entrance-stagger
  // re-animates and the posters "bounce" every time.
  return (
    <div className={`pb-24 ${slides.length > 0 ? "" : "pt-[calc(4rem+var(--hokago-safe-top))]"}`}>
      {slides.length > 0 && (
        <Hero slides={slides} onPlay={openHeroPlay} onDetail={openHeroDetail} onPrefetch={prefetchHero} />
      )}
      {/* the first rail rides up into the hero's fade */}
      <div className={`relative z-[2] ${slides.length > 0 ? "-mt-10 max-[820px]:-mt-4" : "pt-6"}`}>

      {!online && savedTiles.length > 0 && (
        <Row title="Downloaded" items={savedTiles} onOpen={openDetail} onPrefetch={prefetch} />
      )}
      {continueWatchingTiles.length > 0 && (
        <Row
          title="Continue watching"
          items={continueWatchingTiles}
          onOpen={openDetail}
          onPrefetch={prefetch}
          onContextMenu={onTileMenu}
        />
      )}
      {shownRows.map((row) => (
        <Row
          key={row.id}
          title={row.title}
          items={row.items}
          onOpen={openDetail}
          onPrefetch={prefetch}
          onContextMenu={onTileMenu}
        />
      ))}
      </div>
      {tileMenu && (
        <ContextMenu
          x={tileMenu.x}
          y={tileMenu.y}
          onClose={() => setTileMenu(null)}
          items={[
            { label: "Mark as watched", icon: "check", onClick: () => markTileWatched(tileMenu.item, true) },
            { label: "Unwatch", icon: "check", onClick: () => markTileWatched(tileMenu.item, false) },
            { label: "Mark title watched", icon: "check", onClick: () => void markTitleWatched(tileMenu.item, true) },
            { label: "Unwatch title", icon: "check", onClick: () => void markTitleWatched(tileMenu.item, false) },
          ]}
        />
      )}
    </div>
  );
}
