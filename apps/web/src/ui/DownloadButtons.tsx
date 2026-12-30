import { useState, type MouseEvent } from "react";
import type { EpisodeCard } from "@hokago/contract/browse";
import type { MediaItemDetail } from "../browse-api";
import {
  cancelDownload,
  downloadItem,
  downloadMany,
  fetchDownloadOptions,
  notYetDownloaded,
  removeDownload,
  retryDownload,
  useDownloadActivity,
  useDownloadState,
  useLibraryVersion,
  pendingDownloads,
  pauseDownload,
  resumeDownload,
  type DownloadQuality,
  type DownloadState,
  type DownloadOptions,
} from "../downloads";
import { audioTrackLabel } from "../language-names";
import { offlineEntries } from "../offline";
import { paths, useRouter } from "../router";
import { ContextMenu, type ContextMenuItem } from "./ContextMenu";
import { Icon } from "./icons";
import { useWiiSound } from "./useWiiSound";

const QUALITY_LABEL: Record<DownloadQuality, string> = { "1080p": "1080p", "720p": "720p · smaller", original: "Original file" };

/**
 * The one download glyph, every state: arrow → spinning ring (server
 * preparing) → filling ring (saving) → check (on this device) → alert.
 */
export function DownloadGlyph({ state, className = "h-5 w-5" }: { state: DownloadState; className?: string }) {
  if (state.status === "saved") return <Icon name="check" className={className} />;
  if (state.status === "error") return <Icon name="alert" className={className} />;
  if (state.status === "none") return <Icon name="download" className={className} />;
  const r = 9;
  const c = 2 * Math.PI * r;
  const preparing = state.status === "preparing";
  return (
    <svg viewBox="0 0 24 24" className={`${className} ${preparing ? "animate-spin [animation-duration:1.4s]" : ""}`} aria-hidden>
      <circle cx="12" cy="12" r={r} fill="none" stroke="currentColor" strokeOpacity="0.25" strokeWidth="2.5" />
      <circle
        cx="12"
        cy="12"
        r={r}
        fill="none"
        stroke="currentColor"
        strokeWidth="2.5"
        strokeLinecap="round"
        strokeDasharray={c}
        strokeDashoffset={preparing ? c * 0.72 : c * (1 - state.pct / 100)}
        transform="rotate(-90 12 12)"
        className="transition-[stroke-dashoffset] duration-500 ease-smooth"
      />
      {state.status === "saving" && <rect x="9.5" y="9.5" width="5" height="5" rx="1" fill="currentColor" />}
      {state.status === "paused" && (
        <>
          <rect x="9" y="8.5" width="2.2" height="7" rx="0.6" fill="currentColor" />
          <rect x="12.8" y="8.5" width="2.2" height="7" rx="0.6" fill="currentColor" />
        </>
      )}
    </svg>
  );
}

function stateLabel(state: DownloadState): string {
  switch (state.status) {
    case "none":
      return "Download";
    case "preparing":
      return "Preparing…";
    case "saving":
      return `Downloading ${state.pct}%`;
    case "paused":
      return `Paused at ${state.pct}%`;
    case "saved":
      return "Downloaded";
    case "error":
      return "Download stopped";
  }
}

/** What tapping a download that already exists offers. */
function manageItems(state: DownloadState, navigate: (p: string) => void, seriesId: string | null): ContextMenuItem[] {
  const toDownloads = { label: "See downloads", icon: "download" as const, onClick: () => navigate(paths.downloads(seriesId)) };
  if (state.status === "saved") {
    return [toDownloads, { label: "Remove download", icon: "trash" as const, onClick: () => void removeDownload(state.entry.downloadId) }];
  }
  if (state.status === "error") {
    return [
      { label: "Try again", icon: "refresh" as const, onClick: () => retryDownload(state.downloadId) },
      { label: "Cancel download", icon: "x" as const, onClick: () => void cancelDownload(state.downloadId) },
    ];
  }
  if (state.status === "none") return [];
  const cancel = { label: "Cancel download", icon: "x" as const, onClick: () => void cancelDownload(state.downloadId) };
  if (state.status === "paused") {
    return [{ label: "Resume download", icon: "play" as const, onClick: () => resumeDownload(state.downloadId) }, toDownloads, cancel];
  }
  return [toDownloads, { label: "Pause download", icon: "pause" as const, onClick: () => void pauseDownload(state.downloadId) }, cancel];
}

type Menu = { x: number; y: number; items: ContextMenuItem[] } | null;

/**
 * Menu items for a fresh download: one per quality, and when the file has
 * several audio tracks, one per quality × track (a transcoded copy carries a
 * single track; "original" is the file as-is, every track included).
 */
function startItems(
  o: DownloadOptions,
  qualities: DownloadQuality[],
  start: (q: DownloadQuality | undefined, audio: number | undefined) => void,
): ContextMenuItem[] {
  const multiAudio = o.audioTracks.length > 1;
  // The preferred/default track first.
  const tracks = [...o.audioTracks].sort((a, b) => Number(b.streamIndex === o.defaultAudio) - Number(a.streamIndex === o.defaultAudio));
  return qualities.flatMap((q) =>
    !multiAudio || q === "original"
      ? [{ label: QUALITY_LABEL[q], icon: "download" as const, onClick: () => start(q, undefined) }]
      : tracks.map((t) => ({
          label: qualities.length > 1 ? `${QUALITY_LABEL[q]} · ${audioTrackLabel(t)}` : audioTrackLabel(t),
          icon: "download" as const,
          onClick: () => start(q, t.streamIndex),
        })),
  );
}
/**
 * Quality (× audio) menu for a batch of episodes, built from the first one
 * still to download. Null when there's nothing to choose — the batch just starts.
 */
async function batchStart(
  item: MediaItemDetail,
  eps: EpisodeCard[],
  profileId: string | null,
  onError: (err: string) => void,
): Promise<ContextMenuItem[] | null> {
  const todo = notYetDownloaded(eps);
  if (todo.length === 0) return null;
  const go = (q: DownloadQuality | undefined, a: number | undefined) =>
    void downloadMany(item, todo, profileId, q, a).then((err) => err && onError(err));
  const options = await fetchDownloadOptions(todo[0]!.id, todo[0]!.mediaFileId!).catch(() => null);
  if (!options || (options.qualities.length <= 1 && options.audioTracks.length <= 1)) {
    go(options?.qualities[0], undefined);
    return null;
  }
  return startItems(options, options.qualities, go);
}

/** How far along a set of episodes is: saved, on its way, total. */
function batchProgress(eps: EpisodeCard[]) {
  const files = eps.map((e) => e.mediaFileId).filter((f): f is string => !!f);
  const saved = new Set(offlineEntries().map((e) => e.mediaFileId));
  const pending = new Set(pendingDownloads().map((m) => m.mediaFileId));
  return { total: files.length, done: files.filter((f) => saved.has(f)).length, inFlight: files.filter((f) => pending.has(f)).length };
}

const at = (e: MouseEvent<HTMLElement>) => {
  const r = e.currentTarget.getBoundingClientRect();
  return { x: r.left, y: r.bottom + 8 };
};

/**
 * Title-page download for a movie: one pill that is the download — pick a
 * quality (when there's a choice), then it fills as it saves and turns into
 * "Downloaded". Tapping it after that manages it.
 */
export function TitleDownloadButton({ item, profileId }: { item: MediaItemDetail; profileId: string | null }) {
  const s = useWiiSound();
  const { navigate } = useRouter();
  const state = useDownloadState(item.mediaFileId);
  const [menu, setMenu] = useState<Menu>(null);
  const [error, setError] = useState<string | null>(null);

  const start = async (quality?: DownloadQuality, audio?: number) => {
    setError(null);
    const res = await downloadItem(item, null, profileId, quality, audio);
    if ("error" in res) setError(res.error);
  };

  const onClick = async (e: MouseEvent<HTMLButtonElement>) => {
    s.select();
    const pos = at(e);
    if (state.status !== "none") return setMenu({ ...pos, items: manageItems(state, navigate, null) });
    const options = item.mediaFileId ? await fetchDownloadOptions(item.id, item.mediaFileId).catch(() => null) : null;
    if (!options || (options.qualities.length <= 1 && options.audioTracks.length <= 1)) return void start(options?.qualities[0]);
    setMenu({ ...pos, items: startItems(options, options.qualities, (q, a) => void start(q, a)) });
  };

  const pct = state.status === "saving" || state.status === "paused" ? state.pct : null;
  return (
    <>
      <button className="btn btn-ghost relative overflow-hidden" onClick={(e) => void onClick(e)} title={error ?? undefined}>
        {/* progress fills the pill itself */}
        {pct !== null && (
          <span aria-hidden className="pointer-events-none absolute inset-y-0 left-0 bg-wii/25 transition-[width] duration-500 ease-smooth" style={{ width: `${pct}%` }} />
        )}
        <span className={`relative ${state.status === "saved" ? "text-wii-deep" : ""}`}>
          <DownloadGlyph state={state} className="h-4 w-4" />
        </span>
        <span className="relative tabular-nums">{stateLabel(state)}</span>
      </button>
      {error && <span className="text-small font-semibold text-accent">{error}</span>}
      {menu && <ContextMenu x={menu.x} y={menu.y} items={menu.items} onClose={() => setMenu(null)} />}
    </>
  );
}

/** The per-episode download icon (next to the episode title). */
export function EpisodeDownloadButton({ item, ep, profileId }: { item: MediaItemDetail; ep: EpisodeCard; profileId: string | null }) {
  const s = useWiiSound();
  const { navigate } = useRouter();
  const state = useDownloadState(ep.mediaFileId);
  const [menu, setMenu] = useState<Menu>(null);
  if (!ep.mediaFileId) return null;

  const onClick = async (e: MouseEvent<HTMLButtonElement>) => {
    e.stopPropagation();
    s.select();
    if (state.status === "none") {
      // Quality (and, with several tracks, audio) — nothing to ask when there's one choice.
      const pos = at(e);
      const options = await fetchDownloadOptions(ep.id, ep.mediaFileId!).catch(() => null);
      if (!options || (options.qualities.length <= 1 && options.audioTracks.length <= 1)) return void downloadItem(item, ep, profileId);
      return setMenu({ ...pos, items: startItems(options, options.qualities, (q, a) => void downloadItem(item, ep, profileId, q, a)) });
    }
    setMenu({ ...at(e), items: manageItems(state, navigate, item.id) });
  };

  const tone =
    state.status === "saved"
      ? "text-wii-deep"
      : state.status === "error"
        ? "text-accent"
        : state.status === "none"
          ? "text-ink-3 hover:text-wii-deep"
          : "text-wii-deep";
  return (
    <>
      <button
        className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-full transition-colors hover:bg-wii/10 ${tone}`}
        onClick={onClick}
        title={stateLabel(state)}
        aria-label={`${stateLabel(state)}: ${ep.title}`}
      >
        <DownloadGlyph state={state} />
      </button>
      {menu && <ContextMenu x={menu.x} y={menu.y} items={menu.items} onClose={() => setMenu(null)} />}
    </>
  );
}

/** "Download season" beside a season heading — pick quality/audio, then how far along the season is. */
export function SeasonDownloadButton({ item, eps, profileId }: { item: MediaItemDetail; eps: EpisodeCard[]; profileId: string | null }) {
  const s = useWiiSound();
  const { navigate } = useRouter();
  useDownloadActivity();
  useLibraryVersion();
  const [menu, setMenu] = useState<Menu>(null);
  const [error, setError] = useState<string | null>(null);
  const { total, done, inFlight } = batchProgress(eps);
  if (total === 0) return null;

  const label =
    done === total
      ? "Season downloaded"
      : inFlight > 0
        ? `Downloading ${done} of ${total}`
        : done > 0
          ? `Download the other ${total - done}`
          : "Download season";
  const all = done === total || inFlight > 0;
  return (
    <span className="ml-auto flex items-center gap-2">
      {error && <span className="text-small font-semibold text-accent">{error}</span>}
      <button
        className={`flex items-center gap-2 rounded-full px-3 py-1.5 text-small font-semibold transition-colors hover:bg-wii/10 ${done === total ? "text-wii-deep" : "text-ink-3 hover:text-wii-deep"}`}
        onClick={async (e) => {
          s.select();
          if (all) return navigate(paths.downloads(item.id));
          setError(null);
          const pos = at(e);
          const items = await batchStart(item, eps, profileId, setError);
          if (items) setMenu({ ...pos, items });
        }}
      >
        <Icon name={done === total ? "check" : "download"} className="h-4 w-4" />
        {label}
      </button>
      {menu && <ContextMenu x={menu.x} y={menu.y} items={menu.items} onClose={() => setMenu(null)} />}
    </span>
  );
}

/**
 * Show-page download pill (beside Play): the whole show or just what's
 * unwatched, then quality/audio. Fills in as episodes land; once everything
 * is saved or on its way it opens the show's downloads.
 */
export function SeriesDownloadButton({ item, profileId }: { item: MediaItemDetail; profileId: string | null }) {
  const s = useWiiSound();
  const { navigate } = useRouter();
  useDownloadActivity();
  useLibraryVersion();
  const [menu, setMenu] = useState<Menu>(null);
  const [error, setError] = useState<string | null>(null);
  const eps = item.episodes.filter((e) => e.mediaFileId);
  const { total, done, inFlight } = batchProgress(eps);
  if (total === 0) return null;
  const unwatched = eps.filter((e) => !e.watched);

  const label = done === total ? "Downloaded" : inFlight > 0 ? `Downloading ${done}/${total}` : done > 0 ? `${done}/${total} downloaded` : "Download";
  const pick = async (pos: { x: number; y: number }, set: EpisodeCard[]) => {
    const items = await batchStart(item, set, profileId, setError);
    if (items) setMenu({ ...pos, items });
  };
  const onClick = (e: MouseEvent<HTMLButtonElement>) => {
    s.select();
    setError(null);
    const pos = at(e);
    if (notYetDownloaded(eps).length === 0) return navigate(paths.downloads(item.id));
    const scopes: ContextMenuItem[] = [
      { label: `All episodes · ${total}`, icon: "download", onClick: () => void pick(pos, eps) },
      ...(unwatched.length > 0 && unwatched.length < total
        ? [{ label: `Unwatched · ${unwatched.length}`, icon: "download" as const, onClick: () => void pick(pos, unwatched) }]
        : []),
      ...(done > 0 || inFlight > 0 ? [{ label: "See downloads", icon: "download" as const, onClick: () => navigate(paths.downloads(item.id)) }] : []),
    ];
    setMenu({ ...pos, items: scopes });
  };

  const pct = total > 0 && done < total && (done > 0 || inFlight > 0) ? (done / total) * 100 : null;
  return (
    <>
      <button className="btn btn-ghost relative overflow-hidden" onClick={onClick} title={error ?? undefined}>
        {pct !== null && (
          <span aria-hidden className="pointer-events-none absolute inset-y-0 left-0 bg-wii/25 transition-[width] duration-500 ease-smooth" style={{ width: `${pct}%` }} />
        )}
        <span className={`relative ${done === total ? "text-wii-deep" : ""}`}>
          <Icon name={done === total ? "check" : "download"} className="h-4 w-4" />
        </span>
        <span className="relative tabular-nums">{label}</span>
      </button>
      {error && <span className="text-small font-semibold text-accent">{error}</span>}
      {menu && <ContextMenu x={menu.x} y={menu.y} items={menu.items} onClose={() => setMenu(null)} />}
    </>
  );
}
