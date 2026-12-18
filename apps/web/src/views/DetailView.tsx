import { useEffect, useMemo, useRef, useState } from "react";
import type { EpisodeCard } from "@hokago/contract/browse";
import { fetchMediaItemDetail, invalidateMediaItemDetail, peekMediaItemDetail, prefetchMediaItemDetail, type MediaItemDetail } from "../browse-api";
import { api } from "../api-client";
import { useProfileId, useIsAdmin } from "../profile";
import { adminApi } from "../admin-api";
import { paths, useRouter } from "../router";
import { canDownload, useDownloadedIds } from "../downloads";
import { EpisodeDownloadButton, SeasonDownloadButton, SeriesDownloadButton, TitleDownloadButton } from "../ui/DownloadButtons";
import { useOnline } from "../useConnectivity";
import { Icon } from "../ui/icons";
import { HUE_CLASS, hueFor, iconFor, type TileItem } from "../ui/Tile";
import { Row } from "../ui/Row";
import { cardToTile } from "../ui/tile-mapping";
import { ContextMenu, type ContextMenuItem } from "../ui/ContextMenu";
import { FixMatchPanel } from "./FixMatchPanel";
import { useWiiSound } from "../ui/useWiiSound";
import { popAndPing, useReducedMotion, useStaggerEntrance } from "../ui/effects";
import { sanitizeOverview } from "../ui/sanitize";

function seasonLabel(seasonNumber: number | null): string {
  if (seasonNumber == null) return "Episodes";
  return seasonNumber === 0 ? "Specials" : `Season ${seasonNumber}`;
}

function trackLabel(track: { streamIndex: number; lang: string | null }): string {
  return track.lang ? track.lang.toUpperCase() : `Track ${track.streamIndex}`;
}

// Tone follows the server's codec-aware bitrateQuality verdict, not raw
// kbps — a proper HEVC/BD encode and a bloated h264 web-rip can carry the
// same number but very different quality (see classifyBitrateQuality in
// apps/api/src/browse-routes.ts for the calibration).
const BITRATE_TONE_CLASS: Record<NonNullable<MediaItemDetail["bitrateQuality"]>, string> = {
  poor: "text-red-400",
  ok: "text-amber-400",
  good: "text-emerald-400",
};

/** Overviews arrive as provider HTML (<i>, <b>, <a>, <br>…) — sanitized and rendered for real. */
function Overview({ text }: { text: string }) {
  return (
    <p
      className="max-w-[680px] text-body leading-[1.75] text-ink-2 [text-wrap:pretty] [&_a]:font-semibold [&_a]:text-wii-deep [&_a]:underline"
      dangerouslySetInnerHTML={{ __html: sanitizeOverview(text) }}
    />
  );
}

function SeasonGrid({
  season,
  eps,
  onOpen,
  onParty,
  onContextMenu,
  label,
  downloads,
}: {
  season: number | null;
  eps: EpisodeCard[];
  onOpen: (ep: EpisodeCard, el: HTMLElement) => void;
  onParty?: (ep: EpisodeCard, el: HTMLElement) => void;
  onContextMenu?: (ep: EpisodeCard, x: number, y: number) => void;
  label?: string;
  /** Per-episode + whole-season download controls (when this browser can save). */
  downloads?: { item: MediaItemDetail; profileId: string | null } | null;
}) {
  const s = useWiiSound();
  const gridRef = useRef<HTMLDivElement>(null);
  useStaggerEntrance(gridRef, [eps]);
  const online = useOnline();
  const downloaded = useDownloadedIds();

  return (
    <div>
      <h3 className="mb-[18px] mt-9 flex items-baseline gap-3 font-display text-section font-bold tracking-[0.01em]">
        {label ?? seasonLabel(season)}
        <span className="count !ml-0">{eps.length}</span>
        {downloads && online && <SeasonDownloadButton item={downloads.item} eps={eps} profileId={downloads.profileId} />}
      </h3>
      <div ref={gridRef} className="grid gap-x-[20px] gap-y-7" style={{ gridTemplateColumns: "repeat(auto-fill, minmax(230px, 1fr))" }}>
        {eps.map((ep) => {
          // Offline, only what's on this device can play.
          const unavailable = !online && !downloaded.has(ep.id);
          return (
          <div key={ep.id} className={`relative ${unavailable ? "pointer-events-none opacity-40" : ""}`}>
          <button
            className="group w-full cursor-pointer text-left transition-transform duration-200 ease-snap hover:-translate-y-1.5 active:scale-[.98]"
            onPointerEnter={() => s.hover()}
            onContextMenu={(e) => {
              e.preventDefault();
              onContextMenu?.(ep, e.clientX, e.clientY);
            }}
            onClick={(e) => onOpen(ep, e.currentTarget)}
          >
            <div className="relative">
              <div
                className={`tile-art relative aspect-video overflow-hidden rounded-[10px] ${ep.posterUrl && !unavailable ? "bg-paper-2" : HUE_CLASS[hueFor(ep.id)]} ${ep.watched ? "grayscale-[0.4] opacity-55 transition-[opacity,filter] duration-200 group-hover:grayscale-0 group-hover:opacity-95" : ""}`}
              >
                {/* offline, only downloaded episodes have their still saved — don't ask for the rest */}
                {ep.posterUrl && !unavailable ? (
                  <img src={ep.posterUrl} alt={ep.title} loading="lazy" className="h-full w-full object-cover" />
                ) : (
                  <span className="absolute inset-0 flex items-center justify-center">
                    <Icon name={iconFor(ep.id)} className="h-[28%] w-[28%] text-white opacity-85" />
                  </span>
                )}
                <span className="absolute left-2 top-2 z-[2] rounded-[4px] bg-black/70 px-2 py-[3px] text-[11px] font-bold text-white">
                  {ep.kind === "MOVIE" ? "MOVIE" : `EP ${ep.episodeNumber ?? "?"}`}
                </span>
                {ep.watched && (
                  <span
                    className="absolute right-[9px] top-2 z-[2] flex h-6 w-6 items-center justify-center rounded-full bg-wii-deep text-white shadow-[0_2px_6px_-2px_rgba(60,40,30,0.4)]"
                    title="Watched"
                  >
                    <Icon name="check" className="h-3.5 w-3.5" />
                  </span>
                )}
                {ep.runtimeMs != null && (
                  <span className="absolute bottom-2 right-2 z-[2] rounded-[4px] bg-black/70 px-1.5 py-[2px] text-[11px] font-bold tabular-nums text-white">
                    {Math.round(ep.runtimeMs / 60_000)}m
                  </span>
                )}
                {!ep.watched && ep.positionMs > 0 && ep.runtimeMs != null && ep.runtimeMs > 0 && (
                  <span className="absolute inset-x-0 bottom-0 z-[2] h-[5px] bg-black/45">
                    <span
                      className="block h-full bg-wii"
                      style={{ width: `${Math.min(100, Math.round((ep.positionMs / ep.runtimeMs) * 100))}%` }}
                    />
                  </span>
                )}
                <span className="absolute inset-0 z-[2] flex items-center justify-center gap-2.5 opacity-0 transition-opacity duration-200 group-hover:opacity-100">
                  <span className="pointer-events-none flex h-12 w-12 items-center justify-center rounded-full bg-black/60 text-white ring-2 ring-white/80">
                    <Icon name="play" className="ml-0.5 h-5 w-5" />
                  </span>
                  {onParty && online && ep.mediaFileId && (
                    <span
                      title="Watch party — invite friends"
                      className="pointer-events-auto flex h-12 w-12 cursor-pointer items-center justify-center rounded-full bg-ink text-white shadow-btn-ink transition-transform duration-150 ease-snap hover:scale-110 active:scale-92"
                      onClick={(e) => {
                        e.stopPropagation();
                        onParty(ep, e.currentTarget);
                      }}
                    >
                      <Icon name="users" className="h-5 w-5" />
                    </span>
                  )}
                </span>
              </div>
            </div>
            <div className={`mt-2.5 overflow-hidden text-ellipsis whitespace-nowrap px-1 text-card-title font-bold transition-colors group-hover:text-wii-deep ${downloads ? "pr-10" : ""} ${ep.watched ? "text-ink-3" : "text-ink"}`} title={ep.title}>
              {ep.title}
            </div>
          </button>
          {downloads && (online || downloaded.has(ep.id)) && (
            <span className="absolute -bottom-2 right-0">
              <EpisodeDownloadButton item={downloads.item} ep={ep} profileId={downloads.profileId} />
            </span>
          )}
          </div>
          );
        })}
      </div>
    </div>
  );
}

function BackButton({ onClick }: { onClick: () => void }) {
  return (
    <button className="btn-ghost absolute left-[var(--gutter)] top-[calc(5rem+var(--hokago-safe-top))] z-[4] !h-10 !px-4 text-[14px]" onClick={onClick}>
      <Icon name="back" className="h-[15px] w-[15px]" />
      Back
    </button>
  );
}

function Banner({ itemId, backdropUrl, posterUrl, onBack }: { itemId: string; backdropUrl?: string | null; posterUrl?: string | null; onBack: () => void }) {
  return (
    <header className="relative h-[min(46vw,620px)] overflow-hidden max-[820px]:h-[300px]">
      <div className={`art-fade absolute inset-0 ${HUE_CLASS[hueFor(itemId)]}`}>
      {backdropUrl ? (
        <img src={backdropUrl} alt="" className="absolute inset-0 h-full w-full object-cover" />
      ) : posterUrl ? (
        <img
          src={posterUrl}
          alt=""
          className="absolute inset-0 h-full w-full scale-125 object-cover opacity-70 blur-[28px] saturate-[1.15]"
        />
      ) : (
        <div className="pointer-events-none absolute bottom-[-26px] right-[5%] h-[210px] w-[210px] text-white opacity-90 max-[820px]:h-[150px] max-[820px]:w-[150px] max-[820px]:opacity-60">
          <Icon name={iconFor(itemId)} className="h-full w-full drop-shadow-[0_6px_14px_rgba(90,50,30,0.3)]" />
        </div>
      )}
      </div>
      <div className="pointer-events-none absolute inset-0 z-[1] bg-[linear-gradient(0deg,#0B0B0C_0%,rgba(11,11,12,.55)_45%,rgba(11,11,12,.1)_100%)]" />
      <BackButton onClick={onBack} />
    </header>
  );
}

function DetailSkeleton({ itemId }: { itemId: string }) {
  const { back } = useRouter();
  return (
    <div className="detail min-h-screen">
      <Banner itemId={itemId} onBack={back} />
      <div className="relative z-[3] -mt-[min(26vw,340px)] px-[var(--gutter)] pb-16 max-[820px]:-mt-36">
        <div>
          <div className="flex items-start gap-9 max-[820px]:flex-col">
            <div className="skeleton aspect-[2/3] w-52 shrink-0 rounded-[6px] max-[820px]:w-[140px]" />
            <div className="flex w-full max-w-xl flex-col gap-3 pt-1">
              <div className="skeleton h-10 w-72 rounded-full" />
              <div className="skeleton h-5 w-44 rounded-full" />
              <div className="skeleton mt-3 h-12 w-36 rounded-full" />
              <div className="skeleton mt-2 h-4 w-full rounded-full" />
              <div className="skeleton h-4 w-2/3 rounded-full" />
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

export function DetailView({ itemId }: { itemId: string }) {
  const { navigate, back } = useRouter();
  const profileId = useProfileId();
  const isAdmin = useIsAdmin();
  const s = useWiiSound();
  const reduced = useReducedMotion();
  // A warm (prefetched) title renders on its very first frame.
  const [item, setItem] = useState<MediaItemDetail | null>(() => peekMediaItemDetail(itemId, profileId) ?? null);
  // Offline and this title isn't downloaded (no saved page): say so instead of skeletons.
  const [missing, setMissing] = useState(false);
  const [selectedAudio, setSelectedAudio] = useState<number | null>(() => item?.audioTracks[0]?.streamIndex ?? null);
  const [menu, setMenu] = useState<{ x: number; y: number; ep: EpisodeCard } | null>(null);
  const [titleMenu, setTitleMenu] = useState<{ x: number; y: number } | null>(null);
  const [fixOpen, setFixOpen] = useState(false);
  // Admin rename: the h1 turns into an input (null = not editing).
  const [renaming, setRenaming] = useState<string | null>(null);
  const saveTitle = (value: string) => {
    const title = value.trim();
    setRenaming(null);
    if (!item || !title || title === item.title) return;
    const prev = item.title;
    setItem({ ...item, title });
    api
      .PATCH("/media-items/{id}/title", { params: { path: { id: item.id } }, body: { title } })
      .then(({ data }) => {
        if (!data) throw new Error("rename failed");
        invalidateMediaItemDetail(item.id);
      })
      .catch(() => setItem((cur) => (cur ? { ...cur, title: prev } : cur)));
  };
  const online = useOnline();
  const downloaded = useDownloadedIds();

  useEffect(() => {
    // Online the page waits for the profile (watch state is per profile);
    // offline the saved page needs none.
    if (!profileId && online) return;
    setMissing(false);
    fetchMediaItemDetail(itemId, profileId)
      .then((detail) => {
        setItem(detail);
        setSelectedAudio((cur) => cur ?? detail?.audioTracks[0]?.streamIndex ?? null);
      })
      .catch(() => {
        if (!online) setMissing(true);
      });
  }, [itemId, profileId, online]);

  const episodesBySeason = useMemo(() => {
    if (!item) return [];
    const groups = new Map<number | null, EpisodeCard[]>();
    for (const ep of item.episodes) {
      const key = ep.seasonNumber;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key)!.push(ep);
    }
    return [...groups.entries()];
  }, [item]);

  if (!item && missing) {
    return (
      <div className="page flex flex-col items-center px-6 py-[96px] text-center">
        <Icon name="wifi-off" className="h-10 w-10 text-wii opacity-65" />
        <p className="section-title mt-[14px]">Not available offline</p>
        <span className="mt-1 text-body text-ink-2">Only downloaded titles open without a connection.</span>
      </div>
    );
  }
  if (!item) {
    return <DetailSkeleton itemId={itemId} />;
  }

  const watchedCount = item.episodes.filter((e) => e.watched).length;
  // The hero button targets the next thing to watch: an episode in progress
  // (Continue), else the first unwatched one, else (everything watched) the
  // first episode again for a rewatch. A series with no episodes falls back to
  // its first show-scoped movie.
  // Offline, the hero targets only what's on this device.
  const seriesEpisodes = online ? item.episodes : item.episodes.filter((e) => downloaded.has(e.id));
  const nextEpisode =
    seriesEpisodes.find((e) => !e.watched && e.positionMs > 0) ??
    seriesEpisodes.find((e) => !e.watched) ??
    seriesEpisodes[0] ??
    (online ? item.movies : item.movies.filter((e) => downloaded.has(e.id)))[0] ??
    null;
  const isContinue = nextEpisode !== null && !nextEpisode.watched && nextEpisode.positionMs > 0;
  const playMediaFileId =
    item.kind === "SERIES" ? (nextEpisode?.mediaFileId ?? null) : online || downloaded.has(item.id) ? item.mediaFileId : null;
  const playMediaItemId = item.kind === "SERIES" ? (nextEpisode?.id ?? null) : item.id;

  const openEpisode = (ep: EpisodeCard, el: HTMLElement) => {
    if (!ep.mediaFileId) return;
    s.select();
    const r = el.getBoundingClientRect();
    popAndPing(el, r.left + r.width / 2, r.top + r.height / 2, reduced);
    navigate(paths.player(ep.mediaFileId, ep.id, profileId ?? "dev"));
  };

  const openTile = (tile: TileItem) => navigate(paths.detail(tile.id));
  const prefetchTile = (tile: TileItem) => prefetchMediaItemDetail(tile.id);


  // Watch party: creates a room for a specific playable item (a chosen
  // episode, or the hero target for series / the movie itself otherwise) and
  // drops the host into it. el/x/y are optional — the context-menu path has
  // no element to pop.
  const startPartyFor = (ep: { id: string; mediaFileId: string | null }, el?: HTMLElement, x?: number, y?: number) => {
    if (!profileId || !ep.mediaFileId) return;
    s.select();
    if (el && x != null && y != null) popAndPing(el, x, y, reduced);
    api
      .POST("/parties", { body: { profileId, mediaItemId: ep.id } })
      .then(({ data, error }) => {
        if (error || !data) throw new Error("could not start a party");
        navigate(paths.player(ep.mediaFileId!, ep.id, profileId, selectedAudio, data.id));
      })
      .catch((err: Error) => console.warn("start party failed", err.message));
  };

  // Right-click mark-watched: flip the episode's PlaybackState, then refetch
  // the (invalidated) detail so gray-out, the watched counter, and rollover
  // all reflect it immediately.
  const markWatched = (ep: EpisodeCard, watched: boolean) => {
    if (!profileId) return;
    api
      .POST("/watch-state/{mediaItemId}", {
        params: { path: { mediaItemId: ep.id } },
        body: { profileId, watched },
      })
      .then(({ error }) => {
        if (error) throw new Error(error.error ?? "mark watched failed");
        invalidateMediaItemDetail(itemId);
        return fetchMediaItemDetail(itemId, profileId);
      })
      .then((detail) => {
        if (detail) setItem(detail);
      })
      .catch((err: Error) => console.warn("mark watched failed", err.message));
  };

  const markMass = (ids: string[], watched: boolean) => {
    if (!profileId || ids.length === 0) return;
    Promise.all(ids.map((id) => api.POST("/watch-state/{mediaItemId}", { params: { path: { mediaItemId: id } }, body: { profileId, watched } })))
      .then(() => { invalidateMediaItemDetail(itemId); return fetchMediaItemDetail(itemId, profileId); })
      .then((detail) => { if (detail) setItem(detail); })
      .catch((err: Error) => console.warn("mass mark failed", err.message));
  };

  const handleDeleteShowFiles = () => {
    if (!item) return;
    if (!confirm(`Delete all downloaded files for "${item.title}"? The show stays in your library so you can re-download it. This cannot be undone.`)) return;
    adminApi
      .deleteShowFiles(item.id)
      .then(() => {
        invalidateMediaItemDetail(itemId);
        return fetchMediaItemDetail(itemId, profileId ?? "dev");
      })
      .then((detail) => { if (detail) setItem(detail); })
      .catch(() => alert("failed to delete files"));
  };

  const handleDeleteShow = () => {
    if (!item) return;
    if (!confirm(`Delete "${item.title}" entirely — files and library entry both? This cannot be undone.`)) return;
    adminApi
      .deleteShow(item.id)
      .then(() => navigate(paths.home()))
      .catch(() => alert("failed to delete show"));
  };

  const episodeMenuItems = (ep: EpisodeCard): ContextMenuItem[] => [
    ...(ep.mediaFileId
      ? [{ label: "Play", icon: "play" as const, onClick: () => navigate(paths.player(ep.mediaFileId!, ep.id, profileId ?? "dev")) }]
      : []),
    ...(ep.mediaFileId
      ? [{ label: "Watch party", icon: "users" as const, onClick: () => startPartyFor(ep) }]
      : []),
    ...(ep.watched
      ? [{ label: "Unwatch", icon: "check" as const, onClick: () => markWatched(ep, false) }]
      : [{ label: "Mark as watched", icon: "check" as const, onClick: () => markWatched(ep, true) }]),
  ];

  const hasEpisodes = item.episodes.length > 0;

  return (
    <div className="detail min-h-screen">
      <Banner itemId={item.id} backdropUrl={item.backdropUrl} posterUrl={item.posterUrl} onBack={back} />

      
      <div className="relative z-[3] -mt-[min(26vw,340px)] px-[var(--gutter)] pb-16 max-[820px]:-mt-36">
        <div>
          <div className="flex items-start gap-9 max-[820px]:flex-col max-[820px]:gap-5">
            
            <div className="w-52 shrink-0 overflow-hidden rounded-[12px] shadow-[0_24px_48px_-20px_rgba(0,0,0,.95)] max-[820px]:w-[140px]">
              <div
                className={`relative flex aspect-[2/3] items-center justify-center overflow-hidden ${item.posterUrl ? "bg-paper-2" : HUE_CLASS[hueFor(item.id)]}`}
              >
                {item.posterUrl ? (
                  <img src={item.posterUrl} alt={item.title} className="h-full w-full object-cover" />
                ) : (
                  <>
                    <span className="pointer-events-none absolute inset-x-0 top-0 z-[1] h-[42%] bg-gradient-to-b from-white/35 to-transparent" />
                    <Icon name={iconFor(item.id)} className="h-[40%] w-[40%] text-white opacity-90" />
                  </>
                )}
              </div>
            </div>

            <div className="min-w-0 flex-1 pt-1">
              {renaming !== null ? (
                <input
                  autoFocus
                  aria-label="Title"
                  value={renaming}
                  maxLength={200}
                  onChange={(e) => setRenaming(e.target.value)}
                  onBlur={(e) => saveTitle(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") e.currentTarget.blur();
                    if (e.key === "Escape") setRenaming(null);
                  }}
                  className="mb-3 w-full rounded-[6px] bg-white/10 px-2 font-display text-title-xl font-black leading-[1.04] tracking-[-0.01em] outline-none ring-2 ring-wii"
                />
              ) : (
                <h1
                  className="mb-3 font-display text-title-xl font-black leading-[1.04] tracking-[-0.01em] [text-wrap:balance]"
                  onContextMenu={(e) => { e.preventDefault(); setTitleMenu({ x: e.clientX, y: e.clientY }); }}
                >
                  {item.title}
                </h1>
              )}
              {item.originalTitle && item.originalTitle !== item.title && (
                <p className="mb-3 -mt-1 text-body font-medium tracking-[0.02em] text-ink-3">{item.originalTitle}</p>
              )}
              <div className="mb-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-meta font-medium text-ink-2">
                {item.year != null && <span className="tabular-nums">{item.year}</span>}
                <span>
                  {item.kind === "MOVIE" ? "Movie" : "Series"}
                  {item.kind === "SERIES" && hasEpisodes && `, ${item.episodes.length} episodes`}
                </span>
                {item.rating != null && (
                  <span className="flex items-center gap-1 tabular-nums">
                    <Icon name="star" className="h-3.5 w-3.5 text-gold" />
                    {item.rating.toFixed(1)}
                  </span>
                )}
                {item.genres.length > 0 && <span>{item.genres.join(", ")}</span>}
                {item.studio && <span className="text-ink-3">{item.studio}</span>}
              </div>
              <div className="mb-6 flex flex-wrap items-center gap-x-4 gap-y-1 text-small text-ink-3">
                {item.kind === "SERIES" && hasEpisodes && watchedCount > 0 && (
                  <span>
                    <b className="font-semibold text-ink-2">{watchedCount} of {item.episodes.length}</b> watched
                  </span>
                )}
                {item.watch?.playCount != null && item.watch.playCount > 0 && (
                  <span title="Watch history">
                    Watched {item.watch.playCount}×
                    {item.watch.lastWatchedAt
                      ? `, last on ${item.watch.lastWatchedAt.toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" })}`
                      : ""}
                  </span>
                )}
                {item.bitrateKbps != null && item.bitrateQuality != null && (
                  <span
                    className={`tabular-nums ${BITRATE_TONE_CLASS[item.bitrateQuality]}`}
                    title={item.kind === "SERIES" ? "Average video bitrate across episodes" : "Video bitrate"}
                  >
                    {(item.bitrateKbps / 1000).toFixed(1)} Mbps
                  </span>
                )}
                {online && (item.kind === "MOVIE" || item.kind === "SERIES") && (
                  <button
                    className="flex items-center gap-1 transition-colors hover:text-wii-deep"
                    onClick={() => {
                      s.select();
                      setFixOpen(true);
                    }}
                    title="Search providers and pin a match (fixes missing artwork/metadata)"
                  >
                    <Icon name="search" className="h-3.5 w-3.5" />
                    Fix match
                  </button>
                )}
                {online && isAdmin && (item.kind === "MOVIE" || item.kind === "SERIES") && (
                  <button
                    className="flex items-center gap-1 transition-colors hover:text-wii-deep"
                    onClick={() => {
                      s.select();
                      setRenaming(item.title);
                    }}
                    title="Change the name shown everywhere (the folder on disk stays as it is)"
                  >
                    <Icon name="edit" className="h-3.5 w-3.5" />
                    Rename
                  </button>
                )}
              </div>

              {/* Phones: Play full width, the rest share a row under it. */}
              <div className="mb-5 flex items-center gap-3 max-[820px]:grid max-[820px]:grid-cols-2 max-[820px]:[&>button]:w-full max-[820px]:[&>button]:justify-center max-[820px]:[&>button]:whitespace-nowrap max-[820px]:[&>button]:!px-4 [&_svg]:shrink-0 max-[820px]:[&>button:first-of-type]:col-span-2 max-[820px]:[&>button:last-of-type:nth-of-type(2)]:col-span-2">
                {playMediaFileId && (
                  <>
                    <button
                      className="btn btn-primary"
                      onClick={(e) => {
                        s.select();
                        popAndPing(e.currentTarget, e.clientX, e.clientY, reduced);
                        navigate(paths.player(playMediaFileId, playMediaItemId!, profileId ?? "dev", selectedAudio));
                      }}
                    >
                      <Icon name="play" className="h-4 w-4" />
                      {item.kind === "SERIES"
                        ? nextEpisode?.kind === "MOVIE"
                          ? `${isContinue ? "Continue" : "Play"}`
                          : `${isContinue ? "Continue" : "Play"} S${nextEpisode?.seasonNumber ?? 1} E${nextEpisode?.episodeNumber ?? 1}`
                        : "Play"}
                    </button>
                    {online && (
                      <button className="btn btn-ghost" onClick={(e) => startPartyFor(nextEpisode ?? item, e.currentTarget, e.clientX, e.clientY)}>
                        <Icon name="users" className="h-4 w-4" />
                        Watch party
                      </button>
                    )}
                    {canDownload() && item.kind === "MOVIE" && (online || downloaded.has(item.id)) && (
                      <TitleDownloadButton item={item} profileId={profileId} />
                    )}
                    {canDownload() && item.kind === "SERIES" && online && <SeriesDownloadButton item={item} profileId={profileId} />}
                  </>
                )}
              </div>

              {item.audioTracks.length >= 2 && (
                <div className="mb-5 flex items-center gap-2">
                  <span className="mr-1 text-small text-ink-3">Audio</span>
                  {item.audioTracks.map((track) => (
                    <button
                      key={track.streamIndex}
                      className={`rounded-full px-4 py-2 text-small font-bold transition-all duration-150 ease-snap active:scale-95 ${
                        selectedAudio === track.streamIndex
                          ? "wii-btn text-white shadow-btn-blue"
                          : "bg-card text-ink-2 shadow-panel hover:text-wii-deep"
                      }`}
                      onClick={() => {
                        s.hover();
                        setSelectedAudio(track.streamIndex);
                      }}
                    >
                      {trackLabel(track)}
                    </button>
                  ))}
                </div>
              )}

              {item.overview && <Overview text={item.overview} />}
            </div>
          </div>

          {hasEpisodes && <div className="my-2 h-px bg-line/80" />}

          {!item.isDownloaded && (
            <div className="mt-8 flex flex-col items-center gap-3 rounded-[26px] border-2 border-dashed border-line px-6 py-14 text-center">
              <span className="flex h-16 w-16 items-center justify-center rounded-[20px] bg-paper text-ink-2 ring-1 ring-line">
                <Icon name="download" className="h-7 w-7" />
              </span>
              <p className="font-display text-section font-bold text-ink-2">not downloaded yet</p>
              <p className="max-w-[380px] text-meta leading-relaxed text-ink-3">
                this title is tracked but no files have landed — drop the episodes into its folder and rescan the
                library.
              </p>
            </div>
          )}

          {episodesBySeason.map(([season, eps]) => (
            <SeasonGrid
              key={season ?? "none"}
              season={season}
              eps={eps}
              onOpen={openEpisode}
              onParty={(ep, el) => startPartyFor(ep, el, el.getBoundingClientRect().left + el.getBoundingClientRect().width / 2, el.getBoundingClientRect().top + el.getBoundingClientRect().height / 2)}
              onContextMenu={(ep, x, y) => setMenu({ x, y, ep })}
              downloads={canDownload() ? { item, profileId } : null}
            />
          ))}

          {item.movies.length > 0 && (
            <SeasonGrid
              season={null}
              label="Movies"
              eps={item.movies}
              onOpen={openEpisode}
              onParty={(ep, el) => startPartyFor(ep, el, el.getBoundingClientRect().left + el.getBoundingClientRect().width / 2, el.getBoundingClientRect().top + el.getBoundingClientRect().height / 2)}
              onContextMenu={(ep, x, y) => setMenu({ x, y, ep })}
              downloads={canDownload() ? { item, profileId } : null}
            />
          )}
        </div>
      </div>

      {online && item.collections.map((collection) => (
        <Row
          key={collection.id}
          title={collection.name}
          items={collection.entries.map((e) => cardToTile(e.item))}
          onOpen={openTile}
          onPrefetch={prefetchTile}
        />
      ))}
      <div className="pb-16" />
      {menu && (
        <ContextMenu x={menu.x} y={menu.y} items={episodeMenuItems(menu.ep)} onClose={() => setMenu(null)} />
      )}
      {titleMenu && (
        <ContextMenu
          x={titleMenu.x}
          y={titleMenu.y}
          onClose={() => setTitleMenu(null)}
          items={(() => {
            const isMovie = item.kind === "MOVIE";
            const ids = isMovie ? [item.id] : [...item.episodes.map((e) => e.id), ...item.movies.map((e) => e.id)];
            if (isMovie) {
              const watched = (item as unknown as { watched?: boolean }).watched;
              return watched
                ? [{ label: "Unwatch", icon: "check" as const, onClick: () => markMass(ids, false) }]
                : [{ label: "Mark as watched", icon: "check" as const, onClick: () => markMass(ids, true) }];
            }
            return [
              { label: "Mark title watched", icon: "check" as const, onClick: () => markMass(ids, true) },
              { label: "Unwatch title", icon: "check" as const, onClick: () => markMass(ids, false) },
              ...(isAdmin
                ? [
                    { label: "Delete files (keep folder)", icon: "trash" as const, onClick: handleDeleteShowFiles },
                    { label: "Delete show entirely", icon: "trash" as const, onClick: handleDeleteShow },
                  ]
                : []),
            ];
          })()}
        />
      )}
      {fixOpen && (
        <FixMatchPanel
          itemId={item.id}
          title={item.title}
          year={item.year}
          kind={item.kind === "MOVIE" ? "MOVIE" : "SERIES"}
          externalIds={item.externalIds}
          onClose={() => setFixOpen(false)}
          onPinned={() => {
            invalidateMediaItemDetail(itemId);
            fetchMediaItemDetail(itemId, profileId ?? "dev").then((detail) => {
              if (detail) setItem(detail);
            });
          }}
        />
      )}
    </div>
  );
}
