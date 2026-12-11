import { useCallback, useEffect, useRef, useState } from "react";
import { MediaPlayer, MediaProvider, Track, type MediaPlayerInstance, type MediaTextTrackChangeEvent, type TextTrack } from "@vidstack/react";
import { defaultLayoutIcons, DefaultVideoLayout } from "@vidstack/react/player/layouts/default";
import JASSUB from "jassub";
// Same self-hosted worker/wasm the online player uses (see useJassubRenderer).
import jassubWorkerUrl from "jassub/dist/worker/worker.js?worker&url";
import jassubWasmUrl from "jassub/dist/wasm/jassub-worker.wasm?url";
import jassubModernWasmUrl from "jassub/dist/wasm/jassub-worker-modern.wasm?url";
import { fetchMediaItemDetail } from "../browse-api";
import { languageName } from "../language-names";
import { offlineEntry, queueWatchState, queuedWatch, type OfflineEntry, type OfflineSubtitle } from "../offline";
import { localFile } from "../opfs";
import { paths, useRouter } from "../router";
import { loadTrackPrefs, saveSubtitlePref, saveVolumePref } from "../track-prefs";
import { Icon } from "../ui/icons";

const MEDIA_MIME: Record<string, string> = { mp4: "video/mp4", m4v: "video/mp4", mov: "video/mp4", webm: "video/webm" };
const EMPTY_VTT = "data:text/vtt," + encodeURIComponent("WEBVTT\n\n");

const isAss = (t: OfflineSubtitle) => t.format === "ASS" || t.format === "SSA";

/** SRT (and TX3G, which the server packages as SRT) → WebVTT. */
function toVtt(text: string): string {
  if (text.trimStart().startsWith("WEBVTT")) return text;
  return "WEBVTT\n\n" + text.replace(/\r/g, "").replace(/(\d\d:\d\d:\d\d),(\d\d\d)/g, "$1.$2");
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

/** Object URLs over the OPFS files — the video (disk-backed, no copy into memory) and each text sub as VTT. */
function useLocalUrls(entry: OfflineEntry | null) {
  const [state, setState] = useState<{ video: string | null; vtt: Record<string, string>; missing: boolean }>({
    video: null,
    vtt: {},
    missing: false,
  });
  useEffect(() => {
    if (!entry) return;
    const urls: string[] = [];
    let cancelled = false;
    void (async () => {
      const file = await localFile(entry.downloadId, entry.mediaFile);
      if (cancelled) return;
      if (!file) return setState({ video: null, vtt: {}, missing: true });
      const ext = entry.mediaFile.split(".").pop() ?? "mp4";
      // OPFS files carry no MIME type; Safari wants one on a blob it plays.
      const video = URL.createObjectURL(file.slice(0, file.size, MEDIA_MIME[ext] ?? "video/mp4"));
      urls.push(video);
      const vtt: Record<string, string> = {};
      for (const t of entry.subtitles.filter((x) => !isAss(x))) {
        const sub = await localFile(entry.downloadId, t.file);
        if (!sub) continue;
        vtt[t.trackId] = URL.createObjectURL(new Blob([toVtt(await sub.text())], { type: "text/vtt" }));
        urls.push(vtt[t.trackId]);
      }
      if (cancelled) return urls.forEach((u) => URL.revokeObjectURL(u));
      setState({ video, vtt, missing: false });
    })();
    return () => {
      cancelled = true;
      urls.forEach((u) => URL.revokeObjectURL(u));
    };
  }, [entry]);
  return state;
}

/**
 * Downloaded playback, in the same player and chrome as streaming
 * (WatchPage) — just fed from OPFS: no /playback session, no transcode
 * decision. ASS renders through JASSUB with the packaged fonts; text subs
 * ride real VTT tracks. Resumes from the newest known position (unsynced
 * local, else the server's); progress queues locally and flushes to
 * /watch-state/sync whenever the server is reachable (useConnectivity).
 */
export function OfflineWatchPage({ downloadId, profileId }: { downloadId: string; profileId: string }) {
  const { navigate } = useRouter();
  const [entry] = useState(() => offlineEntry(downloadId));
  const playerRef = useRef<MediaPlayerInstance>(null);
  const [videoEl, setVideoEl] = useState<HTMLVideoElement | null>(null);
  const [subId, setSubId] = useState<string | null>(() => (entry ? defaultSubtitle(entry.subtitles) : null));
  const [subError, setSubError] = useState(false);
  const [mountDefault] = useState(subId);
  const [volume] = useState(() => loadTrackPrefs().volume ?? 1);
  const resumeRef = useRef<number | null>(null);
  const savedRef = useRef(-1);
  const { video: src, vtt, missing } = useLocalUrls(entry);
  const sub = entry?.subtitles.find((t) => t.trackId === subId) ?? null;
  const owner = entry?.profileId ?? profileId;

  // Resume point: an unsynced local position beats the server's (it's newer
  // by construction — it would have flushed otherwise).
  useEffect(() => {
    if (!entry) return;
    const local = queuedWatch(entry.mediaItemId);
    if (local) {
      resumeRef.current = local.watched ? 0 : local.positionMs / 1000;
      return;
    }
    void fetchMediaItemDetail(entry.mediaItemId, owner)
      .then((d) => {
        if (resumeRef.current === null && d?.watch && !d.watch.watched) resumeRef.current = d.watch.positionMs / 1000;
      })
      .catch(() => {});
  }, [entry, owner]);

  const back = () => (window.history.length > 1 ? window.history.back() : navigate(paths.downloads()));

  const savePosition = useCallback(() => {
    const player = playerRef.current;
    if (!entry || !player || !Number.isFinite(player.currentTime)) return;
    const pos = player.currentTime;
    if (Math.abs(pos - savedRef.current) < 1) return;
    savedRef.current = pos;
    const durationMs = entry.durationMs ?? (Number.isFinite(player.duration) && player.duration > 0 ? Math.round(player.duration * 1000) : null);
    queueWatchState(
      {
        mediaItemId: entry.mediaItemId,
        positionMs: Math.round(pos * 1000),
        durationMs,
        watched: durationMs != null && pos * 1000 >= durationMs * 0.95,
        lastWatchedAt: new Date().toISOString(),
      },
      owner,
    );
  }, [entry, owner]);

  useEffect(() => {
    const id = setInterval(savePosition, 5000);
    window.addEventListener("pagehide", savePosition);
    return () => {
      clearInterval(id);
      window.removeEventListener("pagehide", savePosition);
      savePosition();
    };
  }, [savePosition]);

  // The provider's <video> arrives a beat after the player mounts.
  useEffect(() => {
    if (!src) return;
    let raf = 0;
    const tick = () => {
      const v = playerRef.current?.el?.querySelector("video") ?? null;
      if (v) setVideoEl(v);
      else raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [src]);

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
      instance.ready.catch(() => setSubError(true));
    })();
    return () => {
      cancelled = true;
      instance?.destroy().catch(() => {});
    };
  }, [videoEl, entry, sub]);

  const onTextTrackChange = useCallback(
    (track: TextTrack | null, _e: MediaTextTrackChangeEvent) => {
      const t = entry?.subtitles.find((x) => x.trackId === track?.id) ?? null;
      setSubId(t?.trackId ?? null);
      saveSubtitlePref(t ? { id: t.trackId, lang: t.lang ?? null, title: null } : null);
    },
    [entry],
  );

  if (!entry || missing) {
    return (
      <div className="flex min-h-screen flex-col items-center justify-center gap-4 px-8 text-center">
        <h1 className="font-display text-title font-bold">Download not found</h1>
        <p className="max-w-[420px] text-meta text-ink-2">This isn't saved on this device anymore.</p>
        <button className="btn btn-primary" onClick={() => navigate(paths.downloads())}>
          Back to downloads
        </button>
      </div>
    );
  }

  const title = entry.subtitle ? `${entry.title} · ${entry.subtitle}` : entry.title;

  return (
    <div className="fixed inset-0 h-screen w-screen overflow-hidden bg-black text-white">
      <button
        className="absolute left-[max(1.25rem,var(--hokago-safe-left))] top-[calc(var(--hokago-safe-top)+1.25rem)] z-10 flex h-10 w-10 items-center justify-center rounded-full bg-black/45 text-white backdrop-blur-md transition-colors hover:bg-black/65"
        onClick={back}
        title="Back"
        aria-label="Back"
      >
        <Icon name="back" className="h-[18px] w-[18px]" />
      </button>
      {subError && (
        <div className="absolute bottom-[calc(var(--hokago-safe-bottom)+1rem)] left-1/2 z-30 flex -translate-x-1/2 items-center gap-3 rounded-full bg-black/70 px-4 py-2 text-xs text-white/80 backdrop-blur">
          Couldn’t load the subtitle track.
          <button className="text-white/60 underline transition-colors hover:text-white" onClick={() => setSubError(false)}>
            Dismiss
          </button>
        </div>
      )}
      {src ? (
        <MediaPlayer
          ref={playerRef}
          className="h-full w-full"
          src={{ src, type: "video/mp4" }}
          playsInline
          autoPlay
          title={title}
          volume={volume}
          onVolumeChange={(d) => saveVolumePref(d.volume)}
          onCanPlay={() => {
            const player = playerRef.current;
            const at = resumeRef.current;
            if (!player || at === null || at <= 0) return;
            resumeRef.current = null;
            player.currentTime = Math.min(at, Number.isFinite(player.duration) ? player.duration - 1 : at);
          }}
          onPause={savePosition}
          onEnded={savePosition}
          onTextTrackChange={onTextTrackChange}
        >
          <MediaProvider>
            {entry.subtitles.map((t, i) => (
              <Track
                key={t.trackId}
                id={t.trackId}
                // ASS draws through JASSUB; its menu entry rides an empty VTT, as online.
                src={isAss(t) ? EMPTY_VTT : (vtt[t.trackId] ?? EMPTY_VTT)}
                kind="subtitles"
                label={languageName(t.lang) ?? t.lang ?? `Subtitle ${i + 1}`}
                language={t.lang ?? undefined}
                default={t.trackId === mountDefault}
              />
            ))}
          </MediaProvider>
          <DefaultVideoLayout icons={defaultLayoutIcons} />
        </MediaPlayer>
      ) : (
        <div className="flex h-full w-full items-center justify-center text-sm text-white/70">Starting playback…</div>
      )}
    </div>
  );
}
