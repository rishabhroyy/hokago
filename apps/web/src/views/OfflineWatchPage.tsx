import { useCallback, useEffect, useRef, useState } from "react";
import JASSUB from "jassub";
// Same self-hosted worker/wasm the online player uses (see useJassubRenderer).
import jassubWorkerUrl from "jassub/dist/worker/worker.js?worker&url";
import jassubWasmUrl from "jassub/dist/wasm/jassub-worker.wasm?url";
import jassubModernWasmUrl from "jassub/dist/wasm/jassub-worker-modern.wasm?url";
import { languageName } from "../language-names";
import { offlineEntry, queueWatchState, type OfflineEntry, type OfflineSubtitle } from "../offline";
import { removeDownload } from "../downloads";
import { localFile } from "../opfs";
import { paths, useRouter } from "../router";
import { loadTrackPrefs } from "../track-prefs";
import { Icon } from "../ui/icons";

const MEDIA_MIME: Record<string, string> = { mp4: "video/mp4", m4v: "video/mp4", mov: "video/mp4", webm: "video/webm" };

const isAss = (t: OfflineSubtitle) => t.format === "ASS" || t.format === "SSA";

/** SRT (and TX3G, which the server packages as SRT) → WebVTT for a native <track>. */
function toVtt(text: string): string {
  if (text.trimStart().startsWith("WEBVTT")) return text;
  return "WEBVTT\n\n" + text.replace(/\r/g, "").replace(/(\d\d:\d\d:\d\d),(\d\d\d)/g, "$1.$2");
}

function subLabel(t: OfflineSubtitle): string {
  return `${languageName(t.lang) ?? t.lang ?? "Subtitles"} · ${t.format.toLowerCase()}`;
}

/** The remembered subtitle preference, applied the way the online player does: off stays off, unset = first track. */
function defaultSubtitle(subs: OfflineSubtitle[]): string | null {
  if (subs.length === 0) return null;
  const pref = loadTrackPrefs().subtitle;
  if (pref === null) return null;
  if (pref) {
    const hit = subs.find((t) => t.trackId === pref.id) ?? subs.find((t) => pref.lang && t.lang === pref.lang);
    if (hit) return hit.trackId;
  }
  return subs[0].trackId;
}

/** Object URL over the OPFS file — disk-backed, seekable, no copy into memory. */
function useLocalMediaUrl(entry: OfflineEntry | null): { url: string | null; missing: boolean } {
  const [state, setState] = useState<{ url: string | null; missing: boolean }>({ url: null, missing: false });
  useEffect(() => {
    if (!entry) return;
    let url: string | null = null;
    let cancelled = false;
    void localFile(entry.downloadId, entry.mediaFile).then((file) => {
      if (cancelled) return;
      if (!file) return setState({ url: null, missing: true });
      const ext = entry.mediaFile.split(".").pop() ?? "mp4";
      // OPFS files carry no MIME type; Safari wants one on a blob it plays.
      url = URL.createObjectURL(file.slice(0, file.size, MEDIA_MIME[ext] ?? "video/mp4"));
      setState({ url, missing: false });
    });
    return () => {
      cancelled = true;
      if (url) URL.revokeObjectURL(url);
    };
  }, [entry]);
  return state;
}

/**
 * Offline playback: a locally-saved download in a plain <video> — no HLS, no
 * transcode decision, no heartbeat. ASS subtitles render through JASSUB with
 * the fonts packaged next to them; SRT/VTT ride a native <track>. Position is
 * queued locally and flushed to /watch-state/sync on reconnect (see
 * useConnectivity).
 */
export function OfflineWatchPage({ downloadId, profileId }: { downloadId: string; profileId: string }) {
  const { navigate } = useRouter();
  const [entry] = useState(() => offlineEntry(downloadId));
  const videoRef = useRef<HTMLVideoElement>(null);
  const [videoEl, setVideoEl] = useState<HTMLVideoElement | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [subId, setSubId] = useState<string | null>(() => (entry ? defaultSubtitle(entry.subtitles) : null));
  const [vttUrl, setVttUrl] = useState<string | null>(null);
  const savedRef = useRef(0);
  const { url: src, missing } = useLocalMediaUrl(entry);
  const sub = entry?.subtitles.find((t) => t.trackId === subId) ?? null;
  const attachVideo = useCallback((el: HTMLVideoElement | null) => {
    videoRef.current = el;
    setVideoEl(el);
  }, []);

  const savePosition = useCallback(() => {
    if (!entry || !videoRef.current) return;
    const pos = videoRef.current.currentTime;
    if (Math.abs(pos - savedRef.current) < 1) return;
    savedRef.current = pos;
    const durationMs = entry.durationMs ?? (Number.isFinite(videoRef.current.duration) ? Math.round(videoRef.current.duration * 1000) : null);
    const watched = durationMs != null && pos * 1000 >= durationMs * 0.95;
    queueWatchState(
      {
        mediaItemId: entry.mediaItemId,
        positionMs: Math.round(pos * 1000),
        durationMs,
        watched,
        lastWatchedAt: new Date().toISOString(),
      },
      entry.profileId ?? profileId,
    );
  }, [entry, profileId]);

  useEffect(() => {
    const video = videoRef.current;
    if (!video || !entry) return;
    const save = () => savePosition();
    const saveOnExit = () => {
      savePosition();
      video.pause();
    };
    video.addEventListener("pause", save);
    video.addEventListener("ended", save);
    const id = setInterval(save, 5000);
    window.addEventListener("pagehide", saveOnExit);
    return () => {
      video.removeEventListener("pause", save);
      video.removeEventListener("ended", save);
      clearInterval(id);
      window.removeEventListener("pagehide", saveOnExit);
    };
  }, [entry, src, savePosition]);

  // ASS → JASSUB, fed from the OPFS sidecar text + packaged fonts.
  useEffect(() => {
    if (!videoEl || !entry || !sub || !isAss(sub)) return;
    let instance: JASSUB | null = null;
    let cancelled = false;
    void (async () => {
      const text = await (await localFile(entry.downloadId, sub.file))?.text();
      if (!text || cancelled) return;
      const fonts = await Promise.all(
        entry.fonts.map(async (f) => {
          const file = await localFile(entry.downloadId, f);
          return file ? new Uint8Array(await file.arrayBuffer()) : null;
        }),
      );
      if (cancelled) return;
      instance = new JASSUB({
        video: videoEl,
        subContent: text,
        fonts: fonts.filter((f) => f !== null),
        workerUrl: jassubWorkerUrl,
        wasmUrl: jassubWasmUrl,
        modernWasmUrl: jassubModernWasmUrl,
      });
      instance.ready.catch(() => setError("these subtitles couldn't be rendered"));
    })();
    return () => {
      cancelled = true;
      instance?.destroy().catch(() => {});
    };
  }, [videoEl, entry, sub]);

  // SRT/VTT → a native text track.
  useEffect(() => {
    if (!entry || !sub || isAss(sub)) return setVttUrl(null);
    let url: string | null = null;
    let cancelled = false;
    void localFile(entry.downloadId, sub.file).then(async (file) => {
      if (!file || cancelled) return;
      url = URL.createObjectURL(new Blob([toVtt(await file.text())], { type: "text/vtt" }));
      setVttUrl(url);
    });
    return () => {
      cancelled = true;
      if (url) URL.revokeObjectURL(url);
    };
  }, [entry, sub]);

  if (!entry || missing) {
    return (
      <div className="flex min-h-screen flex-col items-center justify-center gap-4 px-8 text-center">
        <h1 className="font-display text-title font-bold">Download not found</h1>
        <p className="max-w-[420px] text-meta text-ink-2">This item isn't saved on this device anymore.</p>
        <button className="btn btn-primary" onClick={() => navigate(paths.offline())}>
          Back to offline library
        </button>
      </div>
    );
  }

  return (
    <div className="flex min-h-screen flex-col">
      <div className="flex items-center gap-3 px-6 pb-3 pt-[calc(var(--hokago-safe-top)+1.5rem)]">
        <button className="icobtn flex h-9 w-9 items-center justify-center rounded-full text-ink-3 hover:text-ink" onClick={() => navigate(paths.offline())}>
          <Icon name="back" className="h-4 w-4" />
        </button>
        <div className="min-w-0">
          <div className="truncate font-display text-meta font-bold text-ink">{entry.title}</div>
          {entry.subtitle && <div className="truncate text-kicker font-semibold text-ink-3">{entry.subtitle}</div>}
        </div>
        <span className="ml-auto inline-flex items-center gap-1.5 rounded-full bg-amber-500/15 px-3 py-1 font-mono text-kicker font-bold uppercase tracking-[0.1em] text-amber-600 dark:text-amber-400">
          <Icon name="wifi-off" className="h-3 w-3" />
          offline
        </span>
      </div>

      <div className="mx-auto w-full max-w-[1200px] flex-1 px-6">
        {error && <p className="mb-3 rounded-2xl bg-accent/10 px-4 py-2.5 text-small font-semibold text-accent">{error}</p>}
        <div className="relative aspect-video w-full overflow-hidden rounded-[20px] bg-black ring-1 ring-line">
          {src && (
            <video
              ref={attachVideo}
              src={src}
              controls
              playsInline
              autoPlay
              className="h-full w-full"
              onError={() => setError("this file can't be played in this browser")}
            >
              {vttUrl && sub && <track kind="subtitles" src={vttUrl} srcLang={sub.lang ?? undefined} label={subLabel(sub)} default />}
            </video>
          )}
        </div>
        <div className="mt-3 flex flex-wrap items-center justify-center gap-3">
          {entry.subtitles.length > 0 && (
            <select
              className="h-9 rounded-full border-[1.5px] border-line bg-card px-4 font-mono text-kicker font-bold uppercase tracking-[0.1em] text-ink outline-none transition-shadow duration-200 ease-smooth focus:border-wii focus:shadow-[0_0_0_3.5px_rgba(79,184,224,0.28)]"
              value={subId ?? ""}
              onChange={(e) => setSubId(e.target.value || null)}
              aria-label="Subtitles"
            >
              <option value="">Subtitles off</option>
              {entry.subtitles.map((t) => (
                <option key={t.trackId} value={t.trackId}>
                  {subLabel(t)}
                </option>
              ))}
            </select>
          )}
          <p className="text-center text-kicker font-semibold uppercase tracking-[0.12em] text-ink-3">
            progress saved locally — syncs when the server is reachable
          </p>
        </div>
      </div>

      <div className="mx-auto w-full max-w-[1200px] px-6 pb-10 pt-4 text-center">
        <button
          className="btn btn-ghost"
          onClick={() => {
            void removeDownload(entry.downloadId);
            navigate(paths.offline());
          }}
        >
          <Icon name="trash" className="h-4 w-4" />
          Remove from this device
        </button>
      </div>
    </div>
  );
}
