import { useEffect, useState } from "react";
import type { MediaItemDetail } from "../browse-api";
import { fetchDownloadOptions, onLibraryChange, startDownload, useDownloadActivity, type DownloadOptions, type DownloadQuality } from "../downloads";
import { offlineEntries } from "../offline";
import { Icon } from "../ui/icons";
import { useWiiSound } from "../ui/useWiiSound";
import { paths, useRouter } from "../router";

const QUALITY_LABEL: Record<DownloadQuality, string> = { "720p": "720p", "1080p": "1080p", original: "Original" };
const QUALITY_HINT: Record<DownloadQuality, string> = { "1080p": "full HD", "720p": "smaller file", original: "untouched file" };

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
  const [menuOpen, setMenuOpen] = useState(false);
  const { navigate } = useRouter();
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

  const download = async (quality: DownloadQuality | undefined) => {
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
  const failed = error ?? (active?.phase === "error" ? active.error : null);

  // Saved or in flight: the button becomes a status pill that leads to the
  // Downloads view (where cancel / play / remove live).
  if (saved || busy) {
    const label = saved
      ? "Downloaded"
      : active?.phase === "saving"
        ? `Downloading${pct !== null ? ` ${pct}%` : "…"}`
        : "Preparing…";
    return (
      <button
        className="btn btn-ghost"
        title={saved ? "Saved on this device — open your downloads" : "Open your downloads"}
        onClick={() => {
          s.select();
          navigate(paths.downloads());
        }}
      >
        {/* progress fills the pill itself — no separate bar to read */}
        {active?.phase === "saving" && pct !== null && (
          <span aria-hidden className="pointer-events-none absolute inset-y-0 left-0 bg-wii/25 transition-[width] duration-500 ease-smooth" style={{ width: `${pct}%` }} />
        )}
        <Icon name={saved ? "check" : "download"} className={`relative h-4 w-4 ${saved ? "text-wii-deep" : busy && !saved && active?.phase !== "saving" ? "animate-pulse" : ""}`} />
        <span className="relative tabular-nums">{label}</span>
      </button>
    );
  }

  const choices = options?.qualities ?? [];
  return (
    <span className="relative inline-flex flex-col items-start gap-1.5">
      <button
        className="btn btn-ghost"
        disabled={!options}
        title="Save this to this device for watching offline"
        aria-haspopup={choices.length > 1 ? "menu" : undefined}
        aria-expanded={choices.length > 1 ? menuOpen : undefined}
        onClick={() => {
          if (choices.length > 1) {
            s.select();
            setMenuOpen((o) => !o);
          } else void download(choices[0]);
        }}
      >
        <Icon name="download" className="h-4 w-4" />
        {failed ? "Try again" : "Download"}
      </button>
      {menuOpen && (
        <>
          <span className="fixed inset-0 z-30" onClick={() => setMenuOpen(false)} />
          <span role="menu" className="panel absolute left-0 top-full z-40 mt-2 flex min-w-[230px] flex-col gap-1 rounded-[22px] p-2 shadow-xl">
            {choices.map((q, i) => (
              <button
                key={q}
                role="menuitem"
                className="flex items-baseline justify-between gap-6 rounded-2xl px-4 py-2.5 text-left transition-colors hover:bg-wii/15"
                onClick={() => {
                  setMenuOpen(false);
                  void download(q);
                }}
              >
                <span className="text-meta font-bold text-ink">{QUALITY_LABEL[q]}</span>
                <span className="text-small text-ink-3">{i === 0 ? "recommended" : QUALITY_HINT[q]}</span>
              </button>
            ))}
          </span>
        </>
      )}
      {failed && <span className="max-w-[280px] text-small font-semibold text-accent">{failed}</span>}
    </span>
  );
}
