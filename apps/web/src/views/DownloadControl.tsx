import { useEffect, useState } from "react";
import type { MediaItemDetail } from "../browse-api";
import { fetchDownloadOptions, onLibraryChange, startDownload, useDownloadActivity, type DownloadOptions, type DownloadQuality } from "../downloads";
import { fmtBytes } from "../download-logic";
import { offlineEntries } from "../offline";
import { Icon } from "../ui/icons";
import { useWiiSound } from "../ui/useWiiSound";

const QUALITY_LABEL: Record<DownloadQuality, string> = { "720p": "720p", "1080p": "1080p", original: "Original" };

/**
 * The detail page's Download button: the server builds a browser-playable
 * artifact (capped MP4, or the original when this browser can play it
 * as-is), the OPFS worker saves it, and the title joins the offline library.
 * Progress comes from the shared download store, so it survives navigating
 * away and back.
 */
export function DownloadControl({
  item,
  mediaItemId,
  mediaFileId,
  profileId,
}: {
  item: MediaItemDetail;
  mediaItemId: string;
  mediaFileId: string;
  profileId: string | null;
}) {
  const s = useWiiSound();
  const activity = useDownloadActivity();
  const [options, setOptions] = useState<DownloadOptions | null>(null);
  const [quality, setQuality] = useState<DownloadQuality | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const [savedTick, setSavedTick] = useState(0);

  useEffect(() => onLibraryChange(() => setSavedTick((t) => t + 1)), []);

  useEffect(() => {
    let cancelled = false;
    setOptions(null);
    void fetchDownloadOptions(mediaItemId, mediaFileId)
      .then((o) => {
        if (cancelled || !o) return;
        setOptions(o);
        setQuality(o.qualities[0] ?? null);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [mediaItemId, mediaFileId]);

  const active = Object.values(activity).find((a) => a.mediaFileId === mediaFileId) ?? null;
  // savedTick re-evaluates this after a download lands or is removed.
  const saved = savedTick >= 0 && offlineEntries().some((e) => e.mediaFileId === mediaFileId);
  const busy = starting || (active !== null && active.phase !== "error");

  const download = async () => {
    if (!quality || !options) return;
    s.select();
    setError(null);
    setStarting(true);
    const ep = item.episodes.find((e) => e.id === mediaItemId) ?? item.movies.find((e) => e.id === mediaItemId) ?? null;
    const res = await startDownload({
      mediaItemId,
      mediaFileId,
      quality,
      subtitleTrackIds: options.subtitleTrackIds,
      meta: {
        profileId,
        title: item.title,
        kind: item.kind === "SERIES" ? (ep?.kind === "MOVIE" ? "MOVIE" : "EPISODE") : "MOVIE",
        subtitle: ep?.title ?? (item.kind === "SERIES" ? `Episode ${ep?.episodeNumber ?? "?"}` : undefined),
        posterUrl: item.posterUrl ?? undefined,
        backdropUrl: item.backdropUrl ?? undefined,
        durationMs: ep?.runtimeMs ?? null,
      },
    });
    setStarting(false);
    if ("error" in res) setError(res.error);
  };

  const pct = active && active.total > 0 ? Math.min(100, Math.round((active.received / active.total) * 100)) : null;

  return (
    <>
      <button
        className="btn btn-ghost"
        disabled={busy || saved || !options}
        title="Save this to this device for watching offline"
        onClick={() => void download()}
      >
        <Icon name="download" className="h-4 w-4" />
        {active?.phase === "building" || starting
          ? "building…"
          : active?.phase === "saving"
            ? "saving…"
            : saved
              ? "saved to this device ✓"
              : "Download"}
      </button>
      {!busy && !saved && options && options.qualities.length > 1 && (
        <select
          className="h-11 rounded-full border-[1.5px] border-line bg-card px-4 font-mono text-kicker font-bold uppercase tracking-[0.1em] text-ink outline-none transition-shadow duration-200 ease-smooth focus:border-wii focus:shadow-[0_0_0_3.5px_rgba(79,184,224,0.28)]"
          value={quality ?? ""}
          onChange={(e) => setQuality(e.target.value as DownloadQuality)}
          aria-label="Download quality"
        >
          {options.qualities.map((q) => (
            <option key={q} value={q}>
              {QUALITY_LABEL[q]}
            </option>
          ))}
        </select>
      )}
      {active?.phase === "saving" && pct !== null && (
        <span className="flex items-center gap-2">
          <span className="h-1.5 w-24 overflow-hidden rounded-full bg-line">
            <span className="block h-full bg-wii-deep transition-all" style={{ width: `${pct}%` }} />
          </span>
          <span className="font-mono text-kicker text-ink-3">
            {pct}% · {fmtBytes(active.received)} / {fmtBytes(active.total)}
          </span>
        </span>
      )}
      {(error ?? (active?.phase === "error" ? active.error : null)) && (
        <span className="text-small font-semibold text-accent">{error ?? active?.error}</span>
      )}
    </>
  );
}
