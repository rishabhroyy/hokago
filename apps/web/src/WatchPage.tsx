import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type RefObject } from "react";
import {
  MediaPlayer,
  MediaProvider,
  Track,
  hasTriggerEvent,
  isHLSProvider,
  useMediaRemote,
  useMediaState,
  type AudioTrack,
  type MediaAudioTrackChangeEvent,
  type MediaErrorDetail,
  type MediaPlayerInstance,
  type MediaProviderAdapter,
  type MediaTextTrackChangeEvent,
  type MediaVolumeChange,
  type TextTrack,
} from "@vidstack/react";
import {
  defaultLayoutIcons,
  DefaultVideoLayout,
  DefaultMenuSection,
  DefaultMenuRadioGroup,
} from "@vidstack/react/player/layouts/default";

import type {
  StartPlaybackResponse as PlaybackStart,
  AudioTrackSwitchBody,
} from "@hokago/contract/playback";
import type { SubtitleTrackInfo, AudioTrackInfo, FontDescriptor as FontInfo, MediaFileTrickplayResponse as TrickplayIndex } from "@hokago/contract/media-files";
import type { WatchPartyResponse } from "@hokago/contract/watch-party";
import { api } from "./api-client";
import { BROWSER_DEVICE_PROFILE, currentDeviceProfile } from "./device-profile";
import { getPrimaryProfile } from "./profile";
import { clearDetailCache, fetchMediaItemDetail, keepDetailOffline } from "./browse-api";
import { paths, useRouter } from "./router";
import { Icon } from "./ui/icons";
import { burnInTrack, loadTrackPrefs, matchAudioPref, matchSubtitlePref, saveAudioPref, saveQualityPref, saveSubtitlePref, saveVolumePref, type TrackPrefs } from "./track-prefs";
import { audioTrackLabel } from "./language-names";
import { useJassubRenderer, type LocalSubtitleSource } from "./useJassubRenderer";
import { entryForFile, queueWatchState, queuedWatch } from "./offline";
import { savedBeatsStream } from "./download-logic";
import { localFile } from "./opfs";
import { isOnline } from "./useConnectivity";
import { useParty, type PartyCommand } from "./useParty";
import { leaveParty, linkPartySession } from "./party-api";

// An empty WebVTT that vidstack loads (so the track is a real, selectable entry
// in the stock captions menu) but which draws nothing — JASSUB does the actual
// ASS rendering. Registering our subtitles this way lets the default player UI
// own switching/off while keeping libass as the renderer.
const EMPTY_VTT = "data:text/vtt," + encodeURIComponent("WEBVTT\n\n");

// Heartbeat cadence — server-side resume + continue-watching depend on it,
// and the API's idle reaper uses it to tell "paused in a tab" from "dead".
const HEARTBEAT_MS = 10_000;

// How long a fresh DIRECT_PLAY attempt gets before canplay must have fired.
// Some browsers abandon a resource (codec-init rejection, etc.) without ever
// dispatching a native `error` event — see tryAudioDecodeFallback's watchdog
// effect. Generous enough to not misfire on a slow first byte for a large
// file over a weak connection.
const DIRECT_PLAY_STALL_MS = 8_000;

// Mirrors HLS_SEGMENT_SECONDS in packages/ffmpeg (Node-only, not importable
// here): transcode playlists are numbered in segment units, so the playlist's
// first segment index (segmentFrom) is derived from this.
const HLS_SEGMENT_SECONDS = 4;

// The file itself is the media (seeks are client-side, nothing to restart
// server-side): a direct-played file, or this device's downloaded copy.
const isFileMethod = (m: PlaybackStart["method"] | undefined) => m === "DIRECT_PLAY" || m === "LOCAL";

const isAssFormat = (format: string) => format === "ASS" || format === "SSA";

/** SRT (and TX3G, which downloads package as SRT) → WebVTT for a native track. */
function toVtt(text: string): string {
  if (text.trimStart().startsWith("WEBVTT")) return text;
  return "WEBVTT\n\n" + text.replace(/\r/g, "").replace(/(\d\d:\d\d:\d\d),(\d\d\d)/g, "$1.$2");
}

const eq = (a: string | null | undefined, b: string | null | undefined) =>
  (a ?? "").trim().toLowerCase() === (b ?? "").trim().toLowerCase();

// Quality menu options — encode caps sent to /playback/start (merged into the
// device profile) and /playback/:id/quality. "Original" carries no caps: the
// decider gets the device profile's own ceiling and lands on the easiest tier
// that works — DIRECT_PLAY when the file direct-plays, otherwise the encode
// best effort. It's also the reset: a capped transcode returns to DIRECT_PLAY.
interface QualityOption {
  label: string;
  reset?: boolean;
  maxWidth?: number;
  maxHeight?: number;
  maxVideoBitrateKbps?: number;
}
const QUALITY_OPTIONS: QualityOption[] = [
  { label: "Original", reset: true },
  { label: "1080p", maxWidth: 1920, maxHeight: 1080, maxVideoBitrateKbps: 8000 },
  { label: "720p", maxWidth: 1280, maxHeight: 720, maxVideoBitrateKbps: 3500 },
  { label: "480p", maxWidth: 854, maxHeight: 480, maxVideoBitrateKbps: 1500 },
];

// Shape of the non-standard HTMLMediaElement.audioTracks list (Chrome/Safari).
interface NativeAudioTrack {
  id: string;
  label: string;
  language: string;
  enabled: boolean;
}
interface NativeAudioTrackList {
  readonly length: number;
  [index: number]: NativeAudioTrack;
}

/**
 * Absolute-coordinate time slider replacing the stock one, which scales to
 * the *stream* timeline — shortened on resumes, re-scaled on every seek/
 * quality restart — so its size and the absolute clock disagree. This one
 * maps playhead + offset onto the file's full duration, keeping the thumb,
 * buffered bar, hover preview, and clock on one scale. Builds on the stock
 * class names + CSS vars (--slider-fill/progress/pointer) so the bundled
 * layout styles apply unchanged.
 */
function AbsoluteTimeSlider({
  playerRef,
  offsetMs,
  absoluteDurationMs,
  onScrub,
  trickplay,
  locked,
}: {
  playerRef: RefObject<MediaPlayerInstance | null>;
  offsetMs: number;
  absoluteDurationMs: number;
  onScrub: (mediaTimeMs: number) => void;
  trickplay: TrickplayIndex | null;
  /** Watch-party guests: the host owns the timeline — gestures are inert. */
  locked?: boolean;
}) {
  const remote = useMediaRemote(playerRef);
  const rootRef = useRef<HTMLDivElement>(null);
  const currentTime = useMediaState("currentTime", playerRef) as number;
  const duration = useMediaState("duration", playerRef) as number;
  const bufferedEnd = useMediaState("bufferedEnd", playerRef) as number;
  const [pointerPct, setPointerPct] = useState<number | null>(null);
  const [dragging, setDragging] = useState(false);
  // State flushes are async — under React's concurrent batching a pointerup
  // can commit against a render that hasn't seen pointerdown yet, reading a
  // stale `dragging` and dropping the seek. The gate lives on a ref so the
  // commit decision is exactly synchronous with the input events.
  const draggingRef = useRef(false);

  // The playbar's total span: the file's real duration when the server
  // reported it (always does), else the element duration shifted by the offset.
  const endSec =
    absoluteDurationMs > 0
      ? absoluteDurationMs / 1000
      : Number.isFinite(duration)
        ? duration + offsetMs / 1000
        : 0;
  const posSec = Number.isFinite(currentTime) ? currentTime + offsetMs / 1000 : 0;
  const pct = endSec > 0 ? Math.min(100, Math.max(0, (posSec / endSec) * 100)) : 0;
  const bufferedPct = endSec > 0 ? Math.min(100, Math.max(0, ((bufferedEnd + offsetMs / 1000) / endSec) * 100)) : 0;
  const shownPct = pointerPct ?? pct;

  const pctFromClientX = (clientX: number) => {
    const el = rootRef.current;
    if (!el) return 0;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 ? Math.min(100, Math.max(0, ((clientX - rect.left) / rect.width) * 100)) : 0;
  };

  // The tile under the hover position. Sheet generation is grid-aligned to
  // the absolute 10s grid (tile N of sheet M = (M*tilesPerSheet + N) *
  // intervalMs of media time), so this is pure arithmetic — no VTT needed.
  // object-position cropping: pct = tile/(tiles-1) along each axis (guarded
  // for 1-column/1-row sheets where the division is undefined).
  const hoverTile = useMemo(() => {
    if (!trickplay || pointerPct === null) return null;
    const mediaSec = (pointerPct / 100) * endSec;
    const tileIndex = Math.floor((mediaSec * 1000) / trickplay.intervalMs);
    const totalTiles = trickplay.sheets.reduce((sum, s) => sum + s.tiles, 0);
    if (totalTiles === 0) return null;
    const i = Math.min(tileIndex, totalTiles - 1);
    const sheetIndex = Math.floor(i / trickplay.tilesPerSheet);
    const sheet = trickplay.sheets[sheetIndex];
    if (!sheet) return null;
    const inSheet = i % trickplay.tilesPerSheet;
    const col = inSheet % trickplay.cols;
    // Every sheet image is the FULL grid (the tile filter emits empty black
    // cells for a partial tail sheet) — the row denominator is the fixed
    // grid row count, never ceil(tiles/cols). Deriving it from the tile
    // count mis-crops/black-screens the last sheet of nearly every video.
    const rows = Math.ceil(trickplay.tilesPerSheet / trickplay.cols);
    const row = Math.floor(inSheet / trickplay.cols);
    return {
      sheet,
      col,
      row,
      position: `${(trickplay.cols > 1 ? col / (trickplay.cols - 1) : 0) * 100}% ${(rows > 1 ? row / (rows - 1) : 0) * 100}%`,
    };
  }, [trickplay, pointerPct, endSec]);

  const seekToPct = useCallback(
    (p: number) => {
      if (!endSec) return;
      // The absolute target (media time), converted back to the stream
      // timeline (media coordinates). Clamp at 0: on a resumed stream the
      // target can fall before the timeline origin — a negative seek is a
      // no-op in the media element, and the *server* restart below is what
      // actually lands the position (the local seek is only instant
      // feedback while the target is already buffered).
      const mediaSec = (p / 100) * endSec;
      const streamSec = mediaSec - offsetMs / 1000;
      remote.seek(streamSec > 0 ? streamSec : 0);
      onScrub(Math.round(mediaSec * 1000));
    },
    [remote, endSec, offsetMs, onScrub],
  );

  if (!endSec) {
    return <div className="vds-time-slider vds-slider" aria-disabled="true" />;
  }

  return (
    <div
      ref={rootRef}
      className="vds-time-slider vds-slider"
      role="slider"
      tabIndex={locked ? -1 : 0}
      aria-label="Seek"
      aria-disabled={locked || undefined}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(pct)}
      aria-valuetext={`${formatClock(posSec)} of ${formatClock(endSec)}`}
      data-active={dragging || undefined}
      style={
        {
          "--slider-fill": `${(dragging ? shownPct : pct).toFixed(2)}%`,
          "--slider-progress": `${bufferedPct.toFixed(2)}%`,
          "--slider-pointer": `${shownPct.toFixed(2)}%`,
        } as CSSProperties
      }
      onPointerDown={(e) => {
        if (locked) return;
        if (e.button !== 0 && e.pointerType === "mouse") return;
        e.preventDefault();
        // Capture keeps the drag over the video; a late pointerId (e.g.
        // synthesized events) throws — never let it abort the gesture.
        try {
          rootRef.current?.setPointerCapture(e.pointerId);
        } catch {
          /* noop */
        }
        draggingRef.current = true;
        setDragging(true);
        setPointerPct(pctFromClientX(e.clientX));
      }}
      // A completed gesture (click or drag end) bubbles up to vidstack's
      // click-to-toggle and lands as a *trusted* pause right as the seek
      // fires — after a restart remount the autoplay guard then respects it
      // and playback is frozen at the seek target ("seek didn't work").
      // Seeks never toggle play/pause; keep the gesture from reaching the
      // player. (Same-element handlers still run — only ancestors are cut.)
      onClick={(e) => e.stopPropagation()}
      onPointerMove={(e) => {
        // Hover (no buttons) moves the preview; drag moves the thumb+fill.
        if (draggingRef.current || e.buttons === 0) setPointerPct(pctFromClientX(e.clientX));
      }}
      onPointerUp={(e) => {
        if (!draggingRef.current) return;
        const p = pctFromClientX(e.clientX);
        draggingRef.current = false;
        setDragging(false);
        setPointerPct(null);
        if (!locked) seekToPct(p);
      }}
      onPointerCancel={() => {
        draggingRef.current = false;
        setDragging(false);
        setPointerPct(null);
      }}
      onPointerLeave={() => {
        if (!draggingRef.current) setPointerPct(null);
      }}
      onKeyDown={(e) => {
        if (locked) return;
        const stepSec = e.shiftKey ? 10 : 5;
        let next: number | null = null;
        if (e.key === "ArrowLeft") next = pct - (stepSec / endSec) * 100;
        else if (e.key === "ArrowRight") next = pct + (stepSec / endSec) * 100;
        else if (e.key === "PageUp") next = pct + 10;
        else if (e.key === "PageDown") next = pct - 10;
        else if (e.key === "Home") next = 0;
        else if (e.key === "End") next = 100;
        if (next !== null) {
          e.preventDefault();
          seekToPct(Math.min(100, Math.max(0, next)));
        }
      }}
    >
      <div className="vds-slider-track" />
      <div className="vds-slider-progress vds-slider-track" />
      <div className="vds-slider-track-fill vds-slider-track" />
      <div className="vds-slider-thumb" />
      <div
        className="vds-slider-preview"
        data-visible={pointerPct !== null || undefined}
        style={{ position: "absolute", bottom: "calc(100% + 8px)", left: "var(--slider-pointer)", transform: "translateX(-50%)" }}
      >
        {hoverTile && trickplay && (
          <img
            src={hoverTile.sheet.url}
            alt=""
            draggable={false}
            // Sprite crop via object-fit:none: the sheet renders at its
            // intrinsic 5xN grid, object-position slides the tile into view.
            // Displayed at half the tile's native size (sharp on retina).
            style={{
              width: Math.round(trickplay.tileWidth / 2),
              height: Math.round(trickplay.tileHeight / 2),
              objectFit: "none",
              objectPosition: hoverTile.position,
              borderRadius: 6,
              pointerEvents: "none",
            }}
          />
        )}
        <span className="vds-slider-value">{formatClock((shownPct / 100) * endSec)}</span>
      </div>
    </div>
  );
}

/** True when a media event was triggered by a real user gesture (menu radio
 *  click/keypress) rather than auto-selection or a programmatic change. */
const isUserGesture = (event: Event) =>
  hasTriggerEvent(event, "click") || hasTriggerEvent(event, "keydown") || hasTriggerEvent(event, "pointerup");

// mm:ss (h:mm:ss past an hour) for the playbar clock slots.
function formatClock(totalSeconds: number): string {
  const s = Math.max(0, Math.round(totalSeconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  const mm = h > 0 ? String(m).padStart(2, "0") : String(m);
  return h > 0 ? `${h}:${mm}:${String(sec).padStart(2, "0")}` : `${m}:${String(sec).padStart(2, "0")}`;
}

/**
 * Playbar time slots rendered in media-absolute time. On resumed/restarted
 * streams the element clock restarts at the resume point, so the stock
 * currentTime/endTime would show a shortened episode; adding the timeline
 * offset (clamped to the file's real duration from the start response) keeps
 * the playbar honest — 12:34 of a resumed episode reads 22:34 / 24:00.
 */
function PlayerTimeClock({
  kind,
  playerRef,
  offsetMs,
  absoluteDurationMs,
}: {
  kind: "current" | "end";
  playerRef: RefObject<MediaPlayerInstance | null>;
  offsetMs: number;
  absoluteDurationMs: number;
}) {
  const currentTime = useMediaState("currentTime", playerRef) as number;
  const duration = useMediaState("duration", playerRef) as number;
  const endSeconds = absoluteDurationMs > 0 ? absoluteDurationMs / 1000 : duration + offsetMs / 1000;
  if (kind === "end") {
    if (!Number.isFinite(endSeconds)) return null;
    return <span className="font-mono tabular-nums">{formatClock(endSeconds)}</span>;
  }
  // currentTime is Infinity before metadata loads — the stock layout shows
  // 0:00 then; keep the slot empty instead of flashing the clamped file end.
  if (!Number.isFinite(currentTime)) return null;
  const shown = Math.max(0, Math.min(currentTime + offsetMs / 1000, endSeconds));
  return <span className="font-mono tabular-nums">{formatClock(shown)}</span>;
}

/**
 * Where playback is (s), from the <video> itself — the truth even when
 * vidstack's state is off (it reports its duration as the time once it
 * believes the media ended).
 */
function mediaTime(player: MediaPlayerInstance | null | undefined): number {
  const v = player?.el?.querySelector("video");
  const t = v?.currentTime ?? player?.currentTime ?? 0;
  return Number.isFinite(t) ? t : 0;
}

export function WatchPage({ mediaFileId }: { mediaFileId: string }) {
  const { navigate } = useRouter();
  const params = new URLSearchParams(location.search);
  const mediaItemId = params.get("mediaItemId") ?? "";
  const queryProfileId = params.get("profileId");
  // A copy downloaded to this device, in the same player. Not inside a watch
  // party: the room syncs everyone on the server's stream.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const saved = useMemo(() => (params.get("party") ? null : entryForFile(mediaFileId)), [mediaFileId]);
  // Download or stream — whichever looks better (savedBeatsStream), or what
  // the viewer picked in the quality menu. Offline it's always the download;
  // null = online and still comparing.
  // Latched per file: connectivity flapping mid-play must not swap the source
  // under the viewer (a recomputed choice would unload the playing download).
  const [savedPick, setSavedPick] = useState<{ fileId: string; use: boolean } | null>(() =>
    saved && !isOnline() ? { fileId: mediaFileId, use: true } : null,
  );
  const useSaved = !saved ? false : savedPick?.fileId === mediaFileId ? savedPick.use : null;
  const local = useMemo(() => (useSaved ? saved : null), [useSaved, saved]);
  // Media time to continue from after switching download ↔ stream mid-play.
  const switchAtRef = useRef<number | null>(null);
  // "dev" is the historical router default, not a real profile — resolve the
  // account's primary profile so heartbeats land on a real profileId row.
  // Offline there's no /profiles to ask: a download remembers its profile.
  const [profileId, setProfileId] = useState<string | null>(
    queryProfileId && queryProfileId !== "dev" ? queryProfileId : (saved?.profileId ?? null),
  );
  // Watch party membership, from the ?party= share link. Held in state so a
  // local leave() can drop the room without remounting the player.
  const [partyId, setPartyId] = useState<string | null>(params.get("party"));
  const party = useParty(partyId, profileId);
  // The party-sync machinery lives below the playback-start effect; this ref
  // lets the start flow call it without a TDZ dance in its dependency array.
  const applyPartyCommandRef = useRef<(cmd: PartyCommand) => void>(() => {});
  const [partyReady, setPartyReady] = useState(false);
  const [panelOpen, setPanelOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const [dismissedEnded, setDismissedEnded] = useState(false);

  const copyInvite = useCallback(() => {
    if (!party.party) return;
    const url = `${location.origin}${paths.party(party.party.inviteCode)}`;
    navigator.clipboard
      .writeText(url)
      .then(() => {
        setCopied(true);
        window.setTimeout(() => setCopied(false), 2000);
      })
      .catch(() => {});
  }, [party.party]);

  const [start, setStart] = useState<PlaybackStart | null>(null);
  // Playback never started (bad /start, auth, 404 after retries). No player
  // exists yet, so there is nothing to retry in place.
  const [error, setError] = useState<string | null>(null);
  // Mid-playback failure (stream/segment death, switch failure) — the player
  // stays mounted underneath so Try again reloads against the same session.
  const [playerError, setPlayerError] = useState<string | null>(null);
  const [subtitleError, setSubtitleError] = useState(false);
  const [videoEl, setVideoEl] = useState<HTMLVideoElement | null>(null);
  const [subtitles, setSubtitles] = useState<SubtitleTrackInfo[]>([]);
  // Which file the subtitle/audio/font/trickplay state above belongs to.
  // A title change reuses this WatchPage instance without remounting it, so
  // between navigation and the new tracks fetch the lists still describe the
  // PREVIOUS episode — JASSUB built from those would fetch
  // /media-files/{newId}/subtitle-tracks/{oldTrackId}, 404, and surface the
  // failure banner while showing no subs until the fetch lands. Null until
  // the current file's tracks arrive; renderable/subtitleId stay empty/null
  // while stale instead of pointing at the wrong title.
  const [tracksForFile, setTracksForFile] = useState<string | null>(null);
  const [audioTracks, setAudioTracks] = useState<AudioTrackInfo[]>([]);
  const [selectedAudioIndex, setSelectedAudioIndex] = useState<number | null>(null);
  // Cache-buster appended to the stream/playlist URL, and the MediaPlayer
  // remount key. Split so a same-method restart (seek, audio, quality) only
  // bumps the src nonce — the provider type doesn't change, and the full
  // key remount visibly "refreshed" the whole player UI on every seek. The
  // key still forces a fresh subtree when the method actually changes
  // (native <video> <-> HLS/MSE), which vidstack can't hot-swap.
  const [srcNonce, setSrcNonce] = useState(0);
  const [keyNonce, setKeyNonce] = useState(0);
  // Live mirror of srcNonce for the seek machinery — bumping must never depend
  // on a state value the commit callback might close over stale.
  const srcNonceRef = useRef(0);
  const [fonts, setFonts] = useState<FontInfo[]>([]);
  // Scrubber-preview index; null until fetched/absent (no sheets generated
  // yet) — the slider just shows the clock until this arrives.
  const [trickplay, setTrickplay] = useState<TrickplayIndex | null>(null);
  const playerRef = useRef<MediaPlayerInstance>(null);
  // Client-side seek applied on the next canplay after a restart. Tagged with
  // the src nonce the seek was issued for: two restarts committed before the
  // first canplay (rapid scrubs, a scrub mid audio-switch) must never apply
  // the newer target onto the older stream's rebased timeline.
  const pendingSeekRef = useRef<{ targetSec: number; nonce: number } | null>(null);
  // Live mirror of `start` for the restart machinery below — it must never
  // depend on a state value the commit callback might close over stale.
  // Synced during render, not via useEffect: a native media `error` event
  // (e.g. the audio-decode fallback's own trigger) fires on vidstack's own
  // listener, entirely uncoordinated with React's passive-effect flush, and
  // a decoder-setup failure can land fast enough — no real network wait,
  // just an immediate codec-init rejection — to beat a `useEffect` sync on
  // a session's very first render, when `start` first goes non-null in the
  // same commit that mounts the player. Assigning here guarantees the ref
  // is current before any native listener attached to this render's DOM
  // can possibly fire.
  const startRef = useRef(start);
  startRef.current = start;
  // Pending direct-play stall watchdog (see the effect near
  // tryAudioDecodeFallback below) — cleared the moment canplay actually
  // fires, from whichever attempt is current.
  const stallTimeoutRef = useRef<number | null>(null);
  // Media-absolute time at the video timeline's zero point. The server speaks
  // media time end-to-end (playlist MEDIA-SEQUENCE, remux -ss target, stored
  // watch positions); the <video>/hls.js timeline restarts at the resume or
  // restart point, so every client↔server position exchange converts through
  // this offset (currentTime + offset = media time).
  const timelineOffsetRef = useRef(0);
  // State mirror of the ref above — JASSUB needs to react to offset changes
  // (its cue times are media-absolute, the video clock is timeline-relative),
  // and refs alone don't re-render.
  const [timelineOffsetMs, setTimelineOffsetMs] = useState(0);
  const prefs = useMemo(() => loadTrackPrefs(), []);
  // Media-absolute duration of the file (ms), from the start response — the
  // playbar's end time. The element's own duration is stream-relative on
  // RESUMEd REMUX/TRANSCODE, which would show a shortened total.
  const [absoluteDurationMs, setAbsoluteDurationMs] = useState(0);
  // Live mirror of the remembered quality pref: the menu checkmark must
  // re-render the moment the pref changes, and the frozen `prefs` memo can't.
  const [qualitySelection, setQualitySelection] = useState<TrackPrefs["quality"] | undefined>(
    () => loadTrackPrefs().quality ?? undefined,
  );
  // Remembered volume level — fed to the `volume` prop, which vidstack applies
  // at every media load, so a mid-session adjustment carries across restarts.
  const [volume, setVolume] = useState<number>(() => loadTrackPrefs().volume ?? 1);
  // Slider drags fire volume-change per tick; coalesce through rAF so a drag
  // doesn't re-render the player subtree at 60Hz. The flush is the single
  // persist + state commit, so the prop vidstack reads at the next load is
  // always the last value.
  const volumeRafRef = useRef(0);
  const handleVolumeChange = useCallback((detail: MediaVolumeChange) => {
    const next = detail.volume;
    if (volumeRafRef.current) cancelAnimationFrame(volumeRafRef.current);
    volumeRafRef.current = requestAnimationFrame(() => {
      volumeRafRef.current = 0;
      saveVolumePref(next);
      setVolume(next);
    });
  }, []);
  useEffect(
    () => () => {
      if (volumeRafRef.current) cancelAnimationFrame(volumeRafRef.current);
    },
    [],
  );
  const userInteractedRef = useRef(false);
  const userPausedRef = useRef(false);
  const autoplayUnmuteArmedRef = useRef(false);
  const [title, setTitle] = useState<string | null>(null);
  // Subtitle worker/track failures surface a dismissible banner — not the
  // full recovery card — because they don't take the stream down.
  const handleSubtitleRenderFailed = useCallback(() => {
    setSubtitleError(true);
  }, []);

  // Caps for the current quality selection — null for a fresh user or an
  // "Original" pick means the device profile's own ceiling applies.
  const qualityCaps = useMemo(() => {
    const q = qualitySelection;
    if (!q || q.maxWidth == null || q.maxHeight == null || q.maxVideoBitrateKbps == null) return null;
    return { maxWidth: q.maxWidth, maxHeight: q.maxHeight, maxVideoBitrateKbps: q.maxVideoBitrateKbps };
  }, [qualitySelection]);

  // Which menu entry is active: the remembered label when it's still a valid
  // option, else the remembered caps matched against the option set.
  const selectedQuality = useMemo(() => {
    const q = qualitySelection;
    if (!q || q.maxWidth == null) return QUALITY_OPTIONS[0].label;
    const byCaps = QUALITY_OPTIONS.find((o) => o.maxWidth === q.maxWidth && o.maxHeight === q.maxHeight);
    return byCaps?.label ?? q.label;
  }, [qualitySelection]);

  const applyTimelineOffset = useCallback((ms: number) => {
    timelineOffsetRef.current = ms;
    setTimelineOffsetMs(ms);
  }, []);

  // Bitmap subs (PGS/VOBSUB) are burned in server-side, so only text subs
  // become selectable menu entries here; the first one is the default.
  // Gated on tracksForFile: while a new title's tracks are still loading,
  // the list still describes the previous episode (see tracksForFile).
  const renderable = useMemo(
    () => (tracksForFile === mediaFileId ? subtitles.filter((t) => !t.requiresBurnIn) : []),
    [subtitles, tracksForFile, mediaFileId],
  );

  // Image subs (PGS/VobSub) can't be drawn in the browser: picking one restarts
  // the stream with the server burning it in. burnPick is the viewer's choice
  // for this file (absent: the start resolves it like downloads do — see
  // burnInTrack); burnActive is what the current session actually burns.
  const imageSubs = useMemo(
    () => (tracksForFile === mediaFileId && !local ? subtitles.filter((t) => t.requiresBurnIn) : []),
    [subtitles, tracksForFile, mediaFileId, local],
  );
  const [burnPick, setBurnPick] = useState<{ fileId: string; id: string | null } | null>(null);
  const [burnActive, setBurnActive] = useState<{ fileId: string; id: string | null } | null>(null);
  const burnRef = useRef({ active: burnActive, images: new Set<string>(), fileId: mediaFileId });
  burnRef.current = { active: burnActive, images: new Set(imageSubs.map((t) => t.id)), fileId: mediaFileId };

  // Remembered subtitle preference drives the caption-menu default: null pref
  // means subs off (no default track), a matching track gets selected, and
  // without any preference the first renderable track stays the default.
  const defaultSubtitleId = useMemo(() => {
    if (prefs.subtitle === null) return null;
    if (prefs.subtitle) return (matchSubtitlePref(renderable, prefs.subtitle) ?? renderable[0])?.id ?? null;
    return renderable[0]?.id ?? null;
  }, [prefs.subtitle, renderable]);

  // Live copy of the active subtitle track (id, or null = off), fed by the
  // player's text-track-change and seeded from the player's own active track
  // while still unset. This — not the remembered pref — is what a player
  // remount (quality method change) re-applies via the Track `default` prop,
  // so a manual selection survives a full player teardown instead of snapping
  // back to the pref. JASSUB follows the same value.
  const [subtitleSelection, setSubtitleSelection] = useState<string | null | undefined>(undefined);
  const activeTextTrack = useMediaState("textTrack", playerRef);
  useEffect(() => {
    if (subtitleSelection === undefined && activeTextTrack) {
      setSubtitleSelection(activeTextTrack.id ?? null);
    }
  }, [activeTextTrack, subtitleSelection]);
  const trackDefaultId = subtitleSelection === undefined ? defaultSubtitleId : subtitleSelection;
  // vidstack re-creates a <Track> (unregister + re-register, new object
  // identity, list reorder) whenever ANY of its props change — flipping
  // `default` on selection changes therefore nukes the active selection and
  // shuffles the caption menu. Snapshot the default per player mount instead;
  // remounts (keyNonce) re-snapshot the live selection, mid-mount switches go
  // through the menu's own changeTextTrackMode and never touch `default`.
  //
  // A title change (mediaFileId) reuses this same WatchPage instance without
  // bumping keyNonce, so a memo keyed on keyNonce alone froze at whichever
  // track (or no-track) happened to exist on the very first mount and never
  // moved again — the caption menu's notion of "active" drifted from JASSUB's
  // for every subsequent episode, which is what made the first click in a
  // session look like a no-op. The tracks-fetch effect below owns the actual
  // reset once a new title's tracks are known; this only covers the
  // keyNonce (mid-title remount) case, mirroring the old memo's behavior.
  const [mountDefaultId, setMountDefaultId] = useState<string | null | undefined>(undefined);
  useEffect(() => {
    setMountDefaultId(trackDefaultId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [keyNonce]);

  useEffect(() => {
    if (!mediaItemId) return;
    fetchMediaItemDetail(mediaItemId)
      .then((detail) => setTitle(detail?.title ?? null))
      .catch(() => {});
  }, [mediaItemId]);

  // Vidstack's HLS provider defaults `library` to a cdn.jsdelivr.net URL — a
  // third-party hotlink that breaks local-first and is exactly what COEP:
  // require-corp is watching for . hls.js is already an installed
  // dependency, so point it at the same bundled copy instead of a CDN.
  const handleProviderChange = useCallback((provider: MediaProviderAdapter | null) => {
    if (isHLSProvider(provider)) {
      provider.library = () => import("hls.js");
      // The transmux worker transfers fragment buffers via postMessage; under
      // COEP: require-corp the transferred ArrayBuffer arrives detached and
      // the probe sees empty data ("Failed to find demuxer"), stalling every
      // segment past the first. Transmux on the main thread instead.
      //
      // Transcodes serve the playlist with every segment listed (VOD), but
      // ffmpeg writes them on demand — the segment route holds the request
      // until the file is stable. hls.js's default first-byte timeout (10s)
      // aborts those held fetches and retries them in a storm; with no first
      // byte it treats the pending fetch as live and streams it the moment
      // the segment lands. maxLoadTimeMs still bounds a dead session (the
      // route 404s quickly once its ffmpeg child dies).
      provider.config = {
        enableWorker: false,
        fragLoadPolicy: {
          default: {
            maxTimeToFirstByteMs: Infinity,
            maxLoadTimeMs: 120_000,
            timeoutRetry: { maxNumRetry: 4, retryDelayMs: 0, maxRetryDelayMs: 0 },
            errorRetry: { maxNumRetry: 6, retryDelayMs: 1000, maxRetryDelayMs: 8000 },
          },
        },
      };
    }
    // The <video> element itself is derived from the mounted player DOM below
    // (see the videoEl effect), not from this callback — a torn-down mount's
    // provider-change can fire late with its stale element, and JASSUB would
    // attach to a detached video forever.
  }, []);

  // The provider's <video> arrives a beat after the player subtree mounts
  // (and again after every keyNonce remount). Poll the mounted player for it
  // rather than trusting provider-change callbacks (see above). Bound the
  // attempts: if the src fails to load there is no video, and the error card
  // owns the failure story then.
  useEffect(() => {
    let raf = 0;
    let attempts = 0;
    const tick = () => {
      const video = (playerRef.current?.el?.querySelector("video") as HTMLVideoElement | null) ?? null;
      if (video?.isConnected) {
        setVideoEl((prev) => (prev === video ? prev : video));
        return;
      }
      if (++attempts < 120) raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [keyNonce, start?.method]);

  // Object URLs over the downloaded files (disk-backed, no copy into memory):
  // the media, and each non-ASS subtitle as WebVTT for a native track.
  const [localUrls, setLocalUrls] = useState<{ media: string; vtt: Record<string, string> } | null>(null);
  useEffect(() => {
    setLocalUrls(null);
    if (!local) return;
    const urls: string[] = [];
    let cancelled = false;
    void (async () => {
      const file = await localFile(local.downloadId, local.mediaFile).catch(() => null);
      if (cancelled) return;
      if (!file) {
        // Evicted by the browser (iOS after 7 idle days) or an OPFS error:
        // stream it if the server's there, else say so.
        if (isOnline()) return setSavedPick({ fileId: mediaFileId, use: false });
        return setError("This download is missing from this device.");
      }
      // OPFS files carry no MIME type; Safari wants one on a blob it plays.
      const media = URL.createObjectURL(file.slice(0, file.size, local.mediaFile.endsWith(".webm") ? "video/webm" : "video/mp4"));
      urls.push(media);
      const vtt: Record<string, string> = {};
      for (const t of local.subtitles) {
        if (isAssFormat(t.format)) continue;
        const sub = await localFile(local.downloadId, t.file).catch(() => null);
        if (!sub) continue;
        vtt[t.trackId] = URL.createObjectURL(new Blob([toVtt(await sub.text())], { type: "text/vtt" }));
        urls.push(vtt[t.trackId]);
      }
      if (cancelled) return urls.forEach((u) => URL.revokeObjectURL(u));
      setLocalUrls({ media, vtt });
    })();
    return () => {
      cancelled = true;
      urls.forEach((u) => URL.revokeObjectURL(u));
    };
  }, [local]);

  // ASS text + packaged fonts for JASSUB, read from the download.
  const localSubs = useMemo<LocalSubtitleSource | null>(
    () =>
      local && {
        subContent: async (trackId) => {
          const t = local.subtitles.find((x) => x.trackId === trackId);
          const file = t ? await localFile(local.downloadId, t.file) : null;
          return file ? file.text() : null;
        },
        fonts: async () => {
          const all = await Promise.all(
            local.fonts.map(async (f) => {
              const file = await localFile(local.downloadId, f);
              return file ? new Uint8Array(await file.arrayBuffer()) : null;
            }),
          );
          return all.filter((f) => f !== null);
        },
      },
    [local],
  );

  // Track list ('s audio/subtitle switcher, Step 8) — text formats only;
  // PGS/VOBSUB never show up here since /tracks still lists them but the
  // subtitle-text route 422s for bitmap formats (server forces burn-in instead).
  useEffect(() => {
    if (!mediaFileId) return;
    // Invalidate first: until this file's own tracks arrive, renderable (and
    // therefore JASSUB) must resolve to nothing, not to the previous title's
    // tracks (see tracksForFile).
    setTracksForFile(null);
    let cancelled = false;
    if (local) {
      // The download's own sidecars are the track list; its audio is the one
      // the server muxed in. Scrubber previews still come from the server when
      // it's reachable.
      const subs: SubtitleTrackInfo[] = local.subtitles.map((t) => ({
        id: t.trackId,
        lang: t.lang,
        title: t.title ?? null,
        format: t.format,
        forced: false,
        sdh: false,
        requiresBurnIn: false,
      }));
      setSubtitles(subs);
      setAudioTracks([]);
      setSelectedAudioIndex(null);
      setFonts([]);
      const subtitleDefault =
        prefs.subtitle === null ? null : ((matchSubtitlePref(subs, prefs.subtitle) ?? subs[0])?.id ?? null);
      setSubtitleSelection(subtitleDefault);
      setMountDefaultId(subtitleDefault);
      setTracksForFile(mediaFileId);
      api
        .GET("/media-files/{id}/trickplay", { params: { path: { id: mediaFileId } } })
        .then(({ data }) => {
          if (!cancelled && data) setTrickplay(data);
        })
        .catch(() => {});
      return () => {
        cancelled = true;
      };
    }
    api
      .GET("/media-files/{id}/tracks", { params: { path: { id: mediaFileId } } })
      .then(({ data }) => {
        if (cancelled || !data) return;
        setSubtitles(data.subtitles);
        setAudioTracks(data.audio);
        const def = data.audio.find((a) => a.isDefault) ?? data.audio[0];
        const chosen = matchAudioPref(data.audio, prefs.audio) ?? def;
        setSelectedAudioIndex(chosen?.streamIndex ?? null);
        // Resolve this title's subtitle default the moment its tracks are
        // known (same shape as defaultSubtitleId above) and apply it to both
        // JASSUB and the caption menu's default marker directly — waiting on
        // the render-order-dependent memos left both stuck on the previous
        // title's (or the pre-fetch, pre-title empty) track id.
        const renderableSubs = data.subtitles.filter((t) => !t.requiresBurnIn);
        const burned = burnInTrack(data.subtitles, prefs.subtitle);
        const subtitleDefault =
          prefs.subtitle === null
            ? null
            : burned
              ? burned.id
              : ((matchSubtitlePref(renderableSubs, prefs.subtitle) ?? renderableSubs[0])?.id ?? null);
        setSubtitleSelection(subtitleDefault);
        setMountDefaultId(subtitleDefault);
        setTracksForFile(mediaFileId);
      })
      .catch(() => {
        // Tracks fetch failed (effectively unreachable against a live API,
        // but a cancelled-then-failed race or a dead server gets here): fall
        // back to best-effort with whatever lists are held instead of leaving
        // subs/menus permanently empty for this title. Stale lists resolve to
        // the old title's tracks — the same as pre-gate behavior — and a
        // wrong-URL JASSUB fetch then surfaces the visible failure banner
        // instead of failing silently.
        if (!cancelled) setTracksForFile(mediaFileId);
      });
    api
      .GET("/media-files/{id}/fonts", { params: { path: { id: mediaFileId } } })
      .then(({ data }) => {
        if (!cancelled && data) setFonts(data);
      })
      .catch(() => {});
    api
      .GET("/media-files/{id}/trickplay", { params: { path: { id: mediaFileId } } })
      .then(({ data }) => {
        if (!cancelled && data) setTrickplay(data);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [mediaFileId, prefs.audio, local]);

  // JASSUB renders ASS client-side — attached directly to the underlying
  // <video>, independent of DIRECT_PLAY/REMUX/TRANSCODE, since libass just
  // needs the video element's clock, not its source. Lifecycle (creation,
  // offset lockstep, seek force-renders, failure surfacing) lives in the hook.
  // subtitleId stays null until this file's own tracks arrive (tracksForFile):
  // creating the renderer earlier would fetch the previous title's track id
  // under the new file id and fail.
  useJassubRenderer({
    videoEl,
    subtitleId: tracksForFile === mediaFileId ? (subtitleSelection ?? null) : null,
    // A download's SRT/VTT play as native tracks; only its ASS needs libass.
    subtitles: local ? renderable.filter((t) => isAssFormat(t.format)) : renderable,
    mediaFileId,
    fonts,
    timelineOffsetMs,
    onRenderFailed: handleSubtitleRenderFailed,
    local: localSubs,
  });

  // Deep links / reloads sometimes carry no real profileId — resolve the
  // primary profile, then start playback once we actually have one.
  useEffect(() => {
    if (profileId) return;
    getPrimaryProfile().then((p) => {
      if (p) setProfileId(p.id);
    });
  }, [profileId]);

  // Online with a download: can the stream beat it? Needs the source's height.
  useEffect(() => {
    if (!saved || useSaved !== null) return;
    if (!isOnline()) return setSavedPick({ fileId: mediaFileId, use: true });
    let cancelled = false;
    void api
      .GET("/media-items/{id}/files", { params: { path: { id: mediaItemId } } })
      .then(({ data }) => data?.find((f) => f.mediaFileId === mediaFileId)?.video?.height ?? null)
      .then(
        (height) => savedBeatsStream(saved.quality, height, qualityCaps?.maxHeight ?? null),
        () => true, // server unreachable after all: the download it is
      )
      .then((use) => {
        if (!cancelled) setSavedPick({ fileId: mediaFileId, use });
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [saved, useSaved, mediaFileId]);

  useEffect(() => {
    if (!profileId || useSaved === null) return;
    let cancelled = false;
    const switchAt = switchAtRef.current ?? undefined;
    let burnUsed: string | null = null;
    const startPlayback = async (): Promise<PlaybackStart> => {
      if (local) {
        // Still a real session when the server is up (non-negotiable #14) —
        // "who's watching" and live progress work as for a stream. Offline,
        // there's no session: progress queues and syncs on reconnect.
        const res = isOnline()
          ? await api
              .POST("/playback/start", {
                body: {
                  profileId,
                  mediaItemId,
                  mediaFileId,
                  deviceProfile: BROWSER_DEVICE_PROFILE,
                  local: true,
                  startPositionMs: switchAt,
                },
              })
              .catch(() => null)
          : null;
        const data = res?.data;
        // Unsynced offline progress is newer than anything the server has.
        const queued = queuedWatch(mediaItemId);
        let resumeMs = switchAt ?? (queued ? (queued.watched ? 0 : queued.positionMs) : (data?.resumePositionMs ?? 0));
        if (switchAt == null && !queued && !data) {
          const d = await fetchMediaItemDetail(mediaItemId, profileId).catch(() => null);
          resumeMs = d?.watch && !d.watch.watched ? d.watch.positionMs : 0;
        }
        return {
          sessionId: data?.sessionId ?? "",
          method: "LOCAL",
          reasons: data?.reasons ?? ["local copy, offline"],
          playlistUrl: null,
          streamUrl: null,
          resumePositionMs: resumeMs,
          absoluteDurationMs: data?.absoluteDurationMs ?? local.durationMs ?? 0,
        };
      }
      // An image subtitle to burn in: the viewer's pick, or the same rule
      // downloads use (preferred image track, or images are all there is).
      if (burnPick?.fileId === mediaFileId) burnUsed = burnPick.id;
      else {
        const tracks = await api
          .GET("/media-files/{id}/tracks", { params: { path: { id: mediaFileId } } })
          .then(({ data }) => data)
          .catch(() => undefined);
        burnUsed = tracks ? (burnInTrack(tracks.subtitles, prefs.subtitle)?.id ?? null) : null;
      }
      const deviceProfile = { ...(await currentDeviceProfile()), ...qualityCaps };
      for (let attempt = 0; ; attempt++) {
        const { data, response } = await api.POST("/playback/start", {
          body: {
            profileId,
            mediaItemId,
            mediaFileId,
            deviceProfile,
            // Honor the remembered audio track from the very first frame —
            // the server uses it for both the codec decision and the muxed
            // track. undefined leaves the file's default in charge.
            audioStreamIndex: prefs.audio?.streamIndex ?? undefined,
            subtitleTrackId: burnUsed ?? undefined,
            startPositionMs: switchAt,
          },
        });
        if (data) return data as PlaybackStart;
        // Transcoder busy (concurrency cap) — back off and retry.
        if (response?.status === 503 && attempt < 4) {
          await new Promise((r) => setTimeout(r, 3000));
          continue;
        }
        throw new Error("playback/start failed");
      }
    };
    startPlayback()
      .then((data) => {
        if (cancelled) {
          // StrictMode double-mount: this /start was the mount-1 attempt, the
          // effect already cleaned up. Kill the server session so it doesn't
          // transcode the whole file for a player that will never mount.
          if (data.sessionId) {
            api
              .POST("/playback/{sessionId}/stop", {
                params: { path: { sessionId: data.sessionId } },
              })
              .catch(() => {});
          }
          return;
        }
        // A title change (mediaFileId) reuses this WatchPage instance rather
        // than remounting it (see the mountDefaultId comment above), so every
        // piece of per-session state that every OTHER restart path already
        // resets (handleQualityChange, runDecodeFallback, retryPlayback) must
        // be reset here too -- this is the one path those didn't cover.
        switchAtRef.current = null;
        const prevMethod = startRef.current?.method;
        setBurnActive({ fileId: mediaFileId, id: burnUsed });
        setStart(data);
        audioDecodeFallbackTriedRef.current = false;
        videoDecodeFallbackTriedRef.current = false;
        // A paused pause from the previous episode must not carry over and
        // silently suppress autoplay on the next one.
        userPausedRef.current = false;
        // The previous episode's muted-autoplay unlock (if any) is now stale
        // -- its listener already consumed itself on the first gesture, or
        // never fired at all. Either way, without this the ref stays stuck
        // `true` forever and every later episode that hits the same
        // blocked-autoplay path silently skips arming a new unlock listener,
        // leaving it muted with no way to auto-recover on the next gesture.
        autoplayUnmuteArmedRef.current = false;
        // vidstack can't hot-swap between the native <video> and HLS/MSE
        // providers via a src change alone (see the keyNonce comment above) --
        // every other path that can change method (quality switch, decode
        // fallback) already forces a remount when it does. This is the one
        // remaining path that can change method (a new episode landing on a
        // different DIRECT_PLAY/REMUX/TRANSCODE tier than the last) without
        // going through either of those.
        if (prevMethod && prevMethod !== data.method) setKeyNonce((n) => n + 1);
        setAbsoluteDurationMs(data.absoluteDurationMs ?? 0);
        // Party members link their session so heartbeats flow into the
        // member list (positions + liveness) and the server knows the
        // member's stream is live.
        if (partyIdRef.current) void linkPartySession(partyIdRef.current, data.sessionId);
        // Late-join catch-up: the initial snapshot can land while our session
        // doesn't exist yet (the WS command no-ops), leaving a guest at their
        // own resume point. Re-apply the party anchor now that we can play.
        const partyAnchor = partyLiveRef.current;
        if (partyAnchor && !partyIsHostRef.current) applyPartyCommandRef.current(partyAnchor);
        // The video timeline is relative to where playback resumed, but the
        // server speaks media-absolute time. Track the offset so every
        // position the client sends (seek, audio switch, heartbeat) can be
        // converted back to media time.
        // - TRANSCODE: accurate seek starts the stream at the exact resume
        //   position (actualStartMs) — frame-exact, no client seek needed.
        // - REMUX: the file starts at the keyframe at-or-before the resume
        //   point — offset is that point, so no client seek either.
        // - DIRECT_PLAY: the file is the media itself — offset 0, seek to
        //   the exact resume once the file opens.
        if (data.method === "TRANSCODE" || data.method === "REMUX") {
          // The stream starts at the anchored point; the video timeline is
          // relative to it. Self-seek the gap so continue-watching resumes on
          // the exact stored position — the anchored stream starts at-or-
          // before it, so the seek is small (within the first TRANSCODE
          // segment; the REMUX file is served only once complete).
          const anchor =
            data.actualStartMs ??
            (data.method === "TRANSCODE"
              ? Math.floor(data.resumePositionMs / (HLS_SEGMENT_SECONDS * 1000)) * HLS_SEGMENT_SECONDS * 1000
              : data.resumePositionMs);
          applyTimelineOffset(anchor);
          if (data.resumePositionMs - anchor > 1000) {
            pendingSeekRef.current = { targetSec: (data.resumePositionMs - anchor) / 1000, nonce: srcNonceRef.current };
          }
        } else {
          // The file is the media: its timeline is absolute (a previous
          // stream's offset must not carry over).
          applyTimelineOffset(0);
          if (data.resumePositionMs > 0) {
            pendingSeekRef.current = { targetSec: data.resumePositionMs / 1000, nonce: srcNonceRef.current };
          }
        }
      })
      .catch((err: Error) => {
        if (!cancelled) setError(err.message);
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mediaFileId, mediaItemId, profileId, local, useSaved, burnPick]);

  // One progress report: a heartbeat on the session, or — a download played
  // offline, or a heartbeat that couldn't reach the server — the offline
  // queue, flushed to /watch-state/sync on reconnect.
  const reportProgress = useCallback(() => {
    const player = playerRef.current;
    const session = startRef.current;
    if (!player || !session) return;
    const positionMs = Math.round(mediaTime(player) * 1000 + timelineOffsetRef.current);
    // Media-absolute duration: the element's duration is stream-relative on
    // resumed streams; adding the timeline offset yields the file's total.
    const durationMs = player.duration ? Math.round(player.duration * 1000 + timelineOffsetRef.current) : undefined;
    const queue = () => {
      if (session.method !== "LOCAL") return;
      queueWatchState(
        {
          mediaItemId,
          positionMs,
          durationMs: durationMs ?? null,
          watched: durationMs != null && positionMs >= durationMs * 0.95,
          lastWatchedAt: new Date().toISOString(),
        },
        profileId,
      );
    };
    if (!session.sessionId) return queue();
    api
      .POST("/playback/{sessionId}/heartbeat", {
        params: { path: { sessionId: session.sessionId } },
        body: { positionMs, durationMs },
      })
      .then(({ response }) => {
        if (!response?.ok) queue();
      }, queue);
  }, [mediaItemId, profileId]);

  // Heartbeat + stop: the entire server-side watch-state machine
  // (PlaybackState, continue-watching, resume position, watch-day stats) is
  // fed from these two calls — without them nothing tracks anything.
  useEffect(() => {
    const sessionId = start?.sessionId;
    const offlineLocal = start?.method === "LOCAL" && !sessionId;
    if (!sessionId && !offlineLocal) return;

    const stop = () => {
      if (offlineLocal) return reportProgress();
      // keepalive: the fetch must survive tab close — without it the browser
      // cancels in-flight requests on unload and the ffmpeg child keeps
      // running until the server's idle reaper notices (5 min later).
      api
        .POST("/playback/{sessionId}/stop", {
          params: { path: { sessionId: sessionId! } },
          keepalive: true,
        })
        .catch(() => {});
    };

    const interval = window.setInterval(reportProgress, HEARTBEAT_MS);
    // Tab close: React unmount doesn't reliably run — pagehide does.
    window.addEventListener("pagehide", stop);
    return () => {
      window.clearInterval(interval);
      window.removeEventListener("pagehide", stop);
      stop();
      // Heartbeats mutated watched flags + positions on the server; any
      // cached detail (the series page most of all) is now stale. Drop it so
      // back-navigation refetches and gray-out / durations render fresh.
      clearDetailCache();
      // Played a download online: refresh its offline snapshot so a later
      // offline resume starts where this session left off. (The server has
      // the stop by now or shortly — the stop is fire-and-forget.)
      if (sessionId && start?.method === "LOCAL") {
        window.setTimeout(() => {
          void keepDetailOffline(mediaItemId, profileId);
          if (local?.seriesId) void keepDetailOffline(local.seriesId, profileId);
        }, 1500);
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
    // Keyed on the session, never the method: a quality/audio/seek restart
    // keeps the session and may switch REMUX <-> TRANSCODE, and re-running
    // this would stop() the very session that just restarted.
  }, [start?.sessionId, reportProgress]);

  // Unifies every restart path (seek / audio / quality): the server responds
  // with the method, the exact media time the new stream starts at
  // (actualStartMs — the precise target for TRANSCODE, the keyframe at-or-
  // before it for REMUX), and the playlist's first segment. The video
  // timeline rebases to zero at the restart point, so the offset moves to the
  // anchor and a self-seek lands on the pre-restart position. The seek is
  // tagged with the src nonce it will load under — a canplay from any other
  // load must not apply it (see handleCanPlay).
  const applyRestart = useCallback(
    (method: PlaybackStart["method"], segmentFrom: number | null, actualStartMs: number | null | undefined, targetMs: number) => {
      if (isFileMethod(method)) {
        // The file itself is the media: offset 0, seek to the exact target.
        applyTimelineOffset(0);
        pendingSeekRef.current = { targetSec: targetMs / 1000, nonce: srcNonceRef.current };
        return;
      }
      if (method === "TRANSCODE") {
        // The stream's accurate seek lands exactly on the target, so the
        // timeline origin is actualStartMs (== targetMs for seeks) and the
        // self-seek is a no-op; the fallback keeps older servers working.
        const newOffset = actualStartMs ?? (segmentFrom ?? 0) * HLS_SEGMENT_SECONDS * 1000;
        applyTimelineOffset(newOffset);
        pendingSeekRef.current = { targetSec: (targetMs - newOffset) / 1000, nonce: srcNonceRef.current };
        return;
      }
      // REMUX: the restarted file starts at the keyframe at-or-before the
      // target (actualStartMs) — the file's own start is the timeline origin.
      const newOffset = actualStartMs ?? targetMs;
      applyTimelineOffset(newOffset);
      pendingSeekRef.current = { targetSec: (targetMs - newOffset) / 1000, nonce: srcNonceRef.current };
    },
    [applyTimelineOffset],
  );

  // --- Serialized restart pump ----------------------------------------------
  // Every server-side stream restart (seek / audio track / quality switch)
  // funnels through ONE latest-wins queue. Rapid scrubs, or a scrub landing
  // mid audio-switch, used to fire overlapping restarts at ffmpeg: each kills
  // the previous child and answers with its own timeline anchor, and whichever
  // response won the race could rebase the client onto a server state that
  // was already replaced — the clock then drifted by the whole keyframe gap.
  // Now a response is only applied while it still describes the latest
  // committed request; everything else just pumps the newer one.
  type RestartOutcome = {
    ok: boolean;
    retryable?: boolean;
    message?: string;
    restarted?: boolean;
    method?: PlaybackStart["method"];
    // Set only for a response that must land even if superseded (the
    // audio-decode fallback's DIRECT_PLAY -> REMUX commit) — a plain quality
    // switch's `method` is set on every restarted response, unchanged or
    // not, and must NOT get this treatment or a stale one clobbers a newer
    // in-flight switch.
    authoritative?: boolean;
    segmentFrom?: number | null;
    actualStartMs?: number | null;
    playlistUrl?: string | null;
    streamUrl?: string | null;
  };
  type RestartRequest = {
    id: number;
    attempt: number;
    maxRetries: number;
    targetMs: number;
    run: () => Promise<RestartOutcome>;
    apply: (outcome: RestartOutcome) => void;
    onFail?: (message: string) => void;
  };
  const restartLatestRef = useRef<RestartRequest | null>(null);
  const restartBusyRef = useRef(false);
  const restartIdRef = useRef(0);
  // Latest debounced scrub target + its pending debounce timer.
  const seekTargetRef = useRef(0);
  const seekDebounceRef = useRef<number | null>(null);

  const bumpSrcNonce = useCallback(() => {
    srcNonceRef.current += 1;
    setSrcNonce(srcNonceRef.current);
  }, []);

  const pumpRestart = useCallback(async () => {
    if (restartBusyRef.current) return;
    const req = restartLatestRef.current;
    if (!req || !startRef.current) {
      restartLatestRef.current = null;
      return;
    }
    restartLatestRef.current = null;
    restartBusyRef.current = true;
    let requeueDelay: number | null = null;
    try {
      const outcome = await req.run();
      const superseded = restartLatestRef.current !== null;
      if (superseded && outcome.authoritative) {
        // A newer request queued mid-flight, but this response also carries
        // a server-committed method transition (e.g. the audio-decode
        // fallback's DIRECT_PLAY -> REMUX) — that's an authoritative fact,
        // not a stale position, and dropping it leaves the client assuming
        // the old method forever while the server (and the queued request
        // about to run) have already moved on.
        req.apply(outcome);
      } else if (superseded) {
        // A newer request was committed mid-flight — this response describes
        // an intermediate server state that the newer request already
        // superseded. Never apply it (a transient wrong rebase); pump the
        // newer request now that the slot is free.
      } else if (outcome.retryable && req.attempt < req.maxRetries) {
        // Transcoder cap: the old child is already dead from the 503 path
        // server-side — re-queue and keep trying so the request lands
        // instead of parking the video at the target forever. The
        // `restartLatestRef === null` check above already proved no newer
        // commit clobbered the slot.
        restartLatestRef.current = { ...req, attempt: req.attempt + 1 };
        requeueDelay = 1000;
      } else if (outcome.ok) {
        req.apply(outcome);
      } else {
        req.onFail?.(outcome.message ?? "playback restart failed");
      }
    } catch {
      if (restartLatestRef.current === null) req.onFail?.("playback restart failed");
    } finally {
      restartBusyRef.current = false;
      if (restartLatestRef.current) {
        if (requeueDelay !== null) window.setTimeout(() => void pumpRestart(), requeueDelay);
        else void pumpRestart();
      }
    }
  }, []);

  const commitRestart = useCallback(
    (req: Omit<RestartRequest, "id">) => {
      restartLatestRef.current = { ...req, id: ++restartIdRef.current };
      void pumpRestart();
    },
    [pumpRestart],
  );

  // A server-side seek. The local video seek (instant feedback) already
  // happened in AbsoluteTimeSlider; this is where the stream actually restarts
  // when the target is beyond what's written/buffered.
  const buildSeekRequest = useCallback(
    (targetMs: number): Omit<RestartRequest, "id"> => ({
      attempt: 0,
      maxRetries: 5,
      targetMs,
      run: async () => {
        const sessionId = startRef.current?.sessionId;
        // DIRECT_PLAY seeks are purely local (the file is the media).
        if (!sessionId || isFileMethod(startRef.current?.method)) return { ok: true, restarted: false };
        const { data, response } = await api.POST("/playback/{sessionId}/seek", {
          params: { path: { sessionId } },
          body: { positionMs: targetMs },
        });
        // Session ended underneath (stop / tab close / re-login) — its
        // offsets describe a state nobody wants anymore.
        if (startRef.current?.sessionId !== sessionId) return { ok: true, restarted: false };
        if (response?.status === 503) return { ok: false, retryable: true, message: "transcoder busy" };
        return {
          ok: true,
          restarted: data?.restarted ?? false,
          segmentFrom: data?.segmentFrom ?? null,
          actualStartMs: data?.actualStartMs ?? null,
        };
      },
      apply: (outcome) => {
        if (!outcome.restarted || !startRef.current) {
          // Covered-frontier fast path: the server didn't restart anything
          // and no src reload (hence no canplay) will fire — the target is
          // already playable on the current timeline. Land it by hand. User
          // scrubs double-seek harmlessly (the gesture already set the same
          // target); party commands and retries have no gesture feedback
          // and NEED this to arrive at the anchor.
          //
          // REMUX is the one exception: while the file was still growing,
          // its stream.mp4 connection was served chunked with no
          // Accept-Ranges (see GrowingFileStream on the server). Once Chrome
          // decides that connection is unseekable it stays that way for its
          // whole lifetime, even after the remux finishes and the file
          // becomes a normal Range-capable static file — currentTime past
          // the old buffered edge then silently no-ops, which is exactly the
          // "can't scrub past the loaded bar" bug. Force a fresh connection
          // the same way a real restart does, so the browser reopens the
          // (now complete) file and can actually seek.
          if (startRef.current?.method === "REMUX") {
            bumpSrcNonce();
            pendingSeekRef.current = {
              targetSec: (targetMs - timelineOffsetRef.current) / 1000,
              nonce: srcNonceRef.current,
            };
            return;
          }
          const p = playerRef.current;
          if (p) {
            const offsetMs = timelineOffsetRef.current;
            const max = Number.isFinite(p.duration) ? p.duration : Infinity;
            p.currentTime = Math.max(0, Math.min((targetMs - offsetMs) / 1000, max));
          }
          return;
        }
        // Bump before rebasing so the pending seek is tagged with the nonce
        // the reloading src will actually load under.
        bumpSrcNonce();
        applyRestart(startRef.current.method, outcome.segmentFrom ?? null, outcome.actualStartMs ?? null, targetMs);
      },
    }),
    [applyRestart, bumpSrcNonce],
  );

  // User-committed scrub, fired at the gesture (pointerup/keydown), never
  // from media events. The server is the source of truth for where the stream
  // restarts; the local video seek is just instant feedback while the target
  // is buffered. Debounced so held arrow keys / rapid scrubs coalesce into
  // one restart (each takes ~a second to yield its first segment).
  const commitSeek = useCallback(
    (mediaTimeMs: number) => {
      if (!Number.isFinite(mediaTimeMs)) return;
      // Guests in a live party: the host owns the timeline.
      if (partyLockedRef.current) return;
      seekTargetRef.current = Math.max(0, Math.round(mediaTimeMs));
      // The host with a live party: every scrub is also a party command —
      // the room's anchor follows the host's playhead (WAITING sets the
      // start position, PLAYING/PAUSED moves the whole room).
      const live = partyLiveRef.current;
      if (partyIdRef.current && live) {
        party.control(live.state, seekTargetRef.current);
      }
      if (seekDebounceRef.current === null) {
        seekDebounceRef.current = window.setTimeout(() => {
          seekDebounceRef.current = null;
          commitRestart(buildSeekRequest(seekTargetRef.current));
        }, 200);
      }
    },
    [commitRestart, buildSeekRequest, party.control],
  );

  // Drop a pending debounce + queued restart when the player unmounts (tab
  // close, error).
  useEffect(
    () => () => {
      if (seekDebounceRef.current !== null) window.clearTimeout(seekDebounceRef.current);
      restartLatestRef.current = null;
    },
    [],
  );

  // ── Watch-party sync (the timekeeper's client) ───────────────────────────
  // Server commands land via party.command; this client applies them and
  // never fights them. partyAppliedStateRef tracks the last APPLIED state —
  // for the host, echo suppression means their own commands never reach
  // apply, so applied-state and party-state legitimately differ.
  const partyLockedRef = useRef(false);
  useEffect(() => {
    partyLockedRef.current = party.locked;
  }, [party.locked]);
  // Latest live party anchor (state + position + issuedAt) for the
  // stale-closure callbacks (commitSeek, playback start catch-up).
  const partyLiveRef = useRef<PartyCommand | null>(null);
  useEffect(() => {
    partyLiveRef.current =
      party.party && party.party.state !== "ENDED"
        ? { state: party.party.state, positionMs: party.party.positionMs, issuedAt: party.party.issuedAt }
        : null;
  }, [party.party]);
  const partyIsHostRef = useRef(false);
  useEffect(() => {
    partyIsHostRef.current = party.isHost;
  }, [party.isHost]);
  const partyApplyingRef = useRef(false);
  const partyAppliedStateRef = useRef<PartyCommand["state"] | null>(null);
  // Guests resync when their position drifts more than this from the server
  // anchor — absorbs buffer jitter while pulling stalled members back.
  const PARTY_RESYNC_TOLERANCE_MS = 3000;

  const applyPartyCommand = useCallback(
    (cmd: PartyCommand) => {
      const player = playerRef.current;
      const session = startRef.current;
      if (!player || !session) return;
      const prev = partyAppliedStateRef.current;
      // The anchor is PAUSED-flat; while PLAYING it advances with wall clock.
      const targetMs =
        cmd.state === "PLAYING"
          ? cmd.positionMs + Math.max(0, Date.now() - Date.parse(cmd.issuedAt))
          : cmd.positionMs;
      const myMs = Math.round((player.currentTime || 0) * 1000 + timelineOffsetRef.current);
      const drifted = Math.abs(targetMs - myMs) > PARTY_RESYNC_TOLERANCE_MS;
      const stateChanged = prev !== cmd.state;
      partyApplyingRef.current = true;
      try {
        if (stateChanged || drifted) {
          userPausedRef.current = cmd.state !== "PLAYING";
          if (drifted) {
            if (isFileMethod(session.method)) {
              // The file is the media: seek and set state directly.
              player.currentTime = Math.max(0, targetMs / 1000);
              if (cmd.state === "PLAYING") player.play().catch(() => {});
              else player.pause();
            } else {
              // Restart the stream at the target — the replay machinery
              // relands playback on canplay under the play state we just set.
              player.pause();
              const base = buildSeekRequest(targetMs);
              commitRestart({
                ...base,
                apply: (outcome) => {
                  base.apply(outcome);
                  // Fast path (target inside the server's written frontier):
                  // no src reload happened, so canplay never fires and the
                  // play state set above wouldn't land — apply it by hand.
                  if (outcome.restarted) return;
                  if (cmd.state === "PLAYING") playerRef.current?.play().catch(() => {});
                  else playerRef.current?.pause();
                },
              });
            }
          } else if (cmd.state === "PLAYING") {
            player.play().catch(() => {});
          } else {
            player.pause();
          }
        }
        // Same state within tolerance: nothing — a guest's local pause holds
        // until their drift passes the tolerance, then they're pulled back.
      } finally {
        partyApplyingRef.current = false;
      }
      partyAppliedStateRef.current = cmd.state;
    },
    [buildSeekRequest, commitRestart],
  );
  applyPartyCommandRef.current = applyPartyCommand;

  useEffect(() => {
    if (party.command) applyPartyCommand(party.command);
  }, [party.command, applyPartyCommand]);

  // Live party id for the stale-closure callbacks (commitSeek, handlers).
  const partyIdRef = useRef(partyId);
  useEffect(() => {
    partyIdRef.current = partyId;
  }, [partyId]);

  // Leaving the room on unmount (back-nav, tab close). The StrictMode
  // double-mount self-heals for guests: the remount's socket re-asserts
  // membership server-side, so the transient leave is invisible to the room.
  // The room ref matters here: at the transient mount-1 cleanup the snapshot
  // hasn't arrived yet (null), so nothing is left — and a host MUST never
  // auto-leave anyway, because a host leave ENDS the party for everyone. A
  // dead host's party ends via the reaper instead.
  const partyRoomRef = useRef<{ isHost: boolean } | null>(null);
  useEffect(() => {
    partyRoomRef.current =
      party.party && party.party.state !== "ENDED" ? { isHost: party.isHost } : null;
  }, [party.party, party.isHost]);
  const partyLeftRef = useRef(false);
  useEffect(
    () => () => {
      const id = partyIdRef.current;
      const room = partyRoomRef.current;
      if (id && !partyLeftRef.current && room && !room.isHost) leaveParty(id);
    },
    [],
  );

  // The party's own Start button: the host's trusted play drives the whole
  // room — command the server (guests apply via WS), then restart our own
  // stream at the party anchor so everyone lands together.
  const startPartyPlayback = useCallback(() => {
    if (!party.party) return;
    const targetMs = party.party.positionMs;
    party.control("PLAYING", targetMs);
    userPausedRef.current = false;
    if (isFileMethod(startRef.current?.method)) {
      const player = playerRef.current;
      if (player) {
        player.currentTime = Math.max(0, targetMs / 1000);
        player.play().catch(() => {});
      }
    } else {
      const base = buildSeekRequest(targetMs);
      commitRestart({
        ...base,
        apply: (outcome) => {
          base.apply(outcome);
          // Covered-frontier fast path: no reload, no canplay — the restart
          // is a local seek; resume explicitly (the party is now PLAYING).
          if (!outcome.restarted) playerRef.current?.play().catch(() => {});
        },
      });
    }
  }, [party.party, party.control, buildSeekRequest, commitRestart]);

  const leaveCurrentParty = useCallback(() => {
    partyLeftRef.current = true;
    party.leave();
    setPartyId(null);
  }, [party.leave]);
  // DIRECT_PLAY exposes the container's other audio streams natively, so the
  // stock audio menu switches them client-side. TRANSCODE/DIRECT_STREAM bake one
 // audio track into the segments , so switching means asking the server
  // to restart ffmpeg on that track, then forcing hls.js to refetch the (now
  // different-content) playlist and reseek — a cache-busting nonce is what forces
  // the refetch. This is the on-demand media-server model, not HLS audio groups.
  const handleAudioChange = useCallback(
    (absoluteIndex: number) => {
      setSelectedAudioIndex(absoluteIndex);
      const track = audioTracks.find((t) => t.streamIndex === absoluteIndex);
      saveAudioPref(
        track
          ? { streamIndex: track.streamIndex, id: null, lang: track.lang, title: track.title }
          : { streamIndex: absoluteIndex, id: null, lang: null, title: null },
      );
      const session = startRef.current;
      if (!session || isFileMethod(session.method)) return;
      // The video timeline starts at the resume point (media-absolute), not
      // zero — convert before telling the server where to restart.
      const positionMs = Math.round(mediaTime(playerRef.current) * 1000 + timelineOffsetRef.current);
      const sessionId = session.sessionId;
      commitRestart({
        attempt: 0,
        // 2 retries (~2s of budget at pumpRestart's 1000ms requeue delay) —
        // apps/api's restart path can now wait up to 1.5s on a cross-process
        // GPU-slot budget while a session's restart mutex is held, and a
        // second request for the same session hitting that mutex gets an
        // immediate 503; 1 retry didn't leave enough room to outlast it.
        maxRetries: 2,
        targetMs: positionMs,
        run: async () => {
          const body: AudioTrackSwitchBody = { audioStreamIndex: absoluteIndex, positionMs };
          const { data, response } = await api.POST("/playback/{sessionId}/audio-track", {
            params: { path: { sessionId } },
            body,
          });
          // Session ended underneath (stop / episode navigation / tab close)
          // while this was in flight — its response describes a session
          // nobody's watching anymore; applying it against the *new* one
          // (same startRef, different sessionId) would seek/reload the wrong
          // episode. Same guard buildSeekRequest and runDecodeFallback use.
          if (startRef.current?.sessionId !== sessionId) return { ok: true, restarted: false };
          if (response?.status === 503) return { ok: false, retryable: true, message: "transcoder busy — audio switch retried" };
          if (!data) return { ok: false, retryable: false, message: "audio switch failed" };
          return { ok: true, restarted: data.restarted, segmentFrom: data.segmentFrom, actualStartMs: data.actualStartMs };
        },
        apply: (outcome) => {
          if (!outcome.restarted || !startRef.current) return;
          // A restart is explicit intent to keep watching: the menu/slider click
          // that triggered it bubbles into vidstack's click-to-toggle and lands
          // as a *trusted* pause during the teardown, which would otherwise
          // silence the autoplay resume below.
          userPausedRef.current = false;
          // Audio switches never change the method (the server restarts with
          // live.method) — a src bust reloads the pipeline without the full
          // key remount that visibly "refreshed" the player.
          bumpSrcNonce();
          applyRestart(startRef.current.method, outcome.segmentFrom ?? null, outcome.actualStartMs ?? null, positionMs);
        },
        onFail: (message) => setPlayerError(message),
      });
    },
    [audioTracks, commitRestart, applyRestart, bumpSrcNonce],
  );

  const handleCanPlay = useCallback(() => {
    if (stallTimeoutRef.current !== null) {
      window.clearTimeout(stallTimeoutRef.current);
      stallTimeoutRef.current = null;
    }
    const player = playerRef.current;
    if (!player) return;
    const pending = pendingSeekRef.current;
    // Only apply a pending seek to the src it was issued for: a canplay from
    // a superseded load (a newer restart already bumped the nonce) must not
    // rebase playback onto the wrong timeline. A stuck stale seek is also
    // harmless to keep — every restart overwrites it before its own canplay.
    if (pending && pending.nonce === srcNonceRef.current) {
      pendingSeekRef.current = null;
      // Clamp defensively: a restart that anchored past the element's
      // duration (end-of-file remux) would otherwise park playback at a
      // position the media can't reach.
      const max = Number.isFinite(player.duration) ? player.duration : Infinity;
      player.currentTime = Math.max(0, Math.min(pending.targetSec, max));
    }
    // The host of a live party re-anchors the room at the actual resume
    // point. The party anchor is wall-clock-extrapolated (positionMs +
    // elapsed since issuedAt) and is only re-issued on seeks/play-pause —
    // a position-preserving restart (quality or audio-track switch) that
    // lands here after a 15-30s re-encode gap would otherwise leave the
    // guests that far AHEAD (the anchor kept advancing while the host's
    // new stream buffered), with nothing pulling them back until the next
    // host gesture. Re-issuing here (not at the click: the clock would run
    // through the gap either way) snaps the room onto the host's stream.
    const partyAnchor = partyLiveRef.current;
    if (partyIdRef.current && partyIsHostRef.current && partyAnchor) {
      const anchorMs = Math.round((player.currentTime || 0) * 1000 + timelineOffsetRef.current);
      party.control(partyAnchor.state, anchorMs);
    }
    // Autoplay: navigating into /watch carries the user activation from the
    // detail-page click (same-document navigation) — but by the time canplay
    // arrives (transcode start + HLS buffering, or any restart long after the
    // last click) the 5s activation window is gone, and an unmuted play()
    // rejects NotAllowedError — a silent black screen. Muted playback is
    // always permitted: try the unmuted play() first (fast starts like the
    // initial REMUX land inside the activation window and keep their sound),
    // and on NotAllowedError fall back to a muted start.
    //
    // Clearing `muted` afterwards is itself subject to the autoplay gate:
    // the browser pauses a muted-started element (a trusted pause, no JS
    // involved) when unmuted without a fresh user gesture — even after the
    // play() promise resolved and playback was under way. Volume is only
    // restored on the next real interaction (pointer/key), which makes the
    // unmute legal; until then the video plays silently and the Mute button
    // shows the muted state.
    if (!userPausedRef.current) {
      const video = playerRef.current?.el?.querySelector("video") as HTMLVideoElement | null;
      if (!video || video.paused === false) return;
      if (video.muted) {
        // User muted the video themselves — play() on a muted element is
        // always permitted, and their mute must not be touched.
        player.play().catch(() => {});
        return;
      }
      const armUnmuteOnGesture = () => {
        if (autoplayUnmuteArmedRef.current) return;
        autoplayUnmuteArmedRef.current = true;
        const unlock = () => {
          // Only a real user gesture can legally unmute: synthetic input
          // (CDP, programmatic dispatchEvent) carries no user activation, and
          // unmuting on it makes the browser pause playback (a trusted pause,
          // per the autoplay policy). Stay armed in that case.
          if (!navigator.userActivation?.isActive) return;
          window.removeEventListener("pointerdown", unlock, true);
          window.removeEventListener("keydown", unlock, true);
          const v = playerRef.current?.el?.querySelector("video") as HTMLVideoElement | null;
          if (v?.muted) v.muted = false;
        };
        window.addEventListener("pointerdown", unlock, true);
        window.addEventListener("keydown", unlock, true);
      };
      const startMuted = (retries = 1) => {
        if (video.paused === false || userPausedRef.current) return;
        video.muted = true;
        player
          .play()
          .then(() => {
            if (!video.paused && video.muted) armUnmuteOnGesture();
          })
          .catch((e: unknown) => {
            // vidstack's canPlayQueue can still serve a stale muted=false
            // after this handler, unmuting the element before hls.js's
            // deferred play() lands — retry once, after which the mute sticks
            // (the queue item is served once per element load).
            if (
              retries > 0 &&
              !userPausedRef.current &&
              e instanceof DOMException &&
              (e.name === "NotAllowedError" || e.name === "AbortError")
            ) {
              startMuted(retries - 1);
            }
          });
      };
      // Fast start with a live activation window (initial REMUX): plain
      // unmuted play() succeeds and keeps its sound. Slow starts (transcode,
      // restarts) reject NotAllowedError once the activation expires.
      player
        .play()
        .catch((e: unknown) => {
          if (e instanceof DOMException && e.name === "NotAllowedError") startMuted();
        });
    }
  }, [party.control]);

  // Quality switch — restarts the server-side encode at new caps (the server
  // decides REMUX vs TRANSCODE for the new resolution) and swaps src on the
  // fresh timeline, mirroring the audio-track switch flow.
  const handleQualityChange = useCallback(
    (label: string, opts?: { prefOnly?: boolean }) => {
      const opt = QUALITY_OPTIONS.find((o) => o.label === label);
      if (!opt) return;
      saveQualityPref({
        label: opt.label,
        maxWidth: opt.maxWidth ?? null,
        maxHeight: opt.maxHeight ?? null,
        maxVideoBitrateKbps: opt.maxVideoBitrateKbps ?? null,
      });
      // Mirror to state so the checkmark moves immediately with the click.
      setQualitySelection({
        label: opt.label,
        maxWidth: opt.maxWidth ?? null,
        maxHeight: opt.maxHeight ?? null,
        maxVideoBitrateKbps: opt.maxVideoBitrateKbps ?? null,
      });
      // Leaving the download for the stream: the new start picks the caps up.
      if (opts?.prefOnly) return;
      const session = startRef.current;
      if (!session) return;
      // The video timeline starts at the resume point (media-absolute), not
      // zero — convert before telling the server where to restart.
      const positionMs = Math.round(mediaTime(playerRef.current) * 1000 + timelineOffsetRef.current);
      const sessionId = session.sessionId;
      commitRestart({
        attempt: 0,
        // 2 retries (~2s of budget at pumpRestart's 1000ms requeue delay) —
        // apps/api's restart path can now wait up to 1.5s on a cross-process
        // GPU-slot budget while a session's restart mutex is held, and a
        // second request for the same session hitting that mutex gets an
        // immediate 503; 1 retry didn't leave enough room to outlast it.
        maxRetries: 2,
        targetMs: positionMs,
        run: async () => {
          const { data, response } = await api.POST("/playback/{sessionId}/quality", {
            params: { path: { sessionId } },
            body: opt.reset
              ? { positionMs, reset: true }
              : {
                  positionMs,
                  maxWidth: opt.maxWidth,
                  maxHeight: opt.maxHeight,
                  maxVideoBitrateKbps: opt.maxVideoBitrateKbps,
                },
          });
          // Session ended underneath (stop / episode navigation / tab close)
          // while this was in flight — applying it against the *new* session
          // (same startRef, different sessionId) would overwrite the new
          // episode's playlistUrl/streamUrl with the old one's. Same guard
          // buildSeekRequest and runDecodeFallback use.
          if (startRef.current?.sessionId !== sessionId) return { ok: true, restarted: false };
          if (response?.status === 503) return { ok: false, retryable: true, message: "transcoder busy — quality switch retried" };
          if (!data?.restarted) return { ok: true, restarted: false };
          return {
            ok: true,
            restarted: true,
            method: data.method,
            segmentFrom: data.segmentFrom,
            actualStartMs: data.actualStartMs,
            playlistUrl: data.playlistUrl,
            streamUrl: data.streamUrl,
          };
        },
        apply: (outcome) => {
          if (!outcome.restarted || !startRef.current) return;
          const prevMethod = startRef.current.method;
          const method = outcome.method ?? prevMethod;
          // The method can change (REMUX -> TRANSCODE when the new caps are
          // below the source resolution, TRANSCODE -> DIRECT_PLAY on reset) —
          // swap the src accordingly (fresh subtree: vidstack can't hot-swap
          // native <video> and MSE), then rebase like any other restart.
          if (method !== prevMethod) {
            setStart((prev) =>
              prev
                ? { ...prev, method, playlistUrl: outcome.playlistUrl ?? null, streamUrl: outcome.streamUrl ?? null }
                : prev,
            );
            setKeyNonce((n) => n + 1);
          }
          // See audio switch: restart = explicit intent to keep watching; the
          // triggering click's trusted pause must not silence the resume.
          userPausedRef.current = false;
          bumpSrcNonce();
          applyRestart(method, outcome.segmentFrom ?? null, outcome.actualStartMs ?? null, positionMs);
        },
        onFail: (message) => setPlayerError(message),
      });
    },
    [commitRestart, applyRestart, bumpSrcNonce],
  );

  // DIRECT_PLAY switches audio client-side via native <video> tracks; honor the
  // remembered audio preference by enabling the matching native track once
  // metadata is available. TRANSCODE/REMUX apply it through the tracks effect
  // instead (server-driven restarts).
  // `audioTracks` is non-standard (Chrome/Safari) and missing from lib.dom.
  useEffect(() => {
    if (!isFileMethod(start?.method) || !videoEl || !prefs.audio) return;
    const list = (videoEl as HTMLVideoElement & { audioTracks?: NativeAudioTrackList }).audioTracks;
    if (!list || list.length === 0) return;
    const { audio } = prefs;
    for (let i = 0; i < list.length; i++) {
      const t = list[i];
      const match =
        (audio.id != null && t.id === audio.id) ||
        (audio.title != null && eq(t.label, audio.title)) ||
        (audio.lang != null && eq(t.language, audio.lang));
      if (match) {
        if (!t.enabled) t.enabled = true;
        break;
      }
    }
  }, [start?.method, videoEl, prefs.audio]);

  // The captions menu is the source of truth for which sub is active. Feed
  // the live selection from every change (auto + user): on a player remount
  // the fresh tracks re-apply the selection as `default`, so a manual choice
  // survives a full teardown. Persist only genuine user choices — auto
  // selection and programmatic changes fire no user gesture, so
  // hasTriggerEvent keeps them out.
  const handleTextTrackChange = useCallback((detail: TextTrack | null, nativeEvent: MediaTextTrackChangeEvent) => {
    setSubtitleSelection(detail?.id ?? null);
    // Moving onto, off or between image subs restarts the stream with the new
    // burn-in, from where the viewer is.
    const b = burnRef.current;
    const image = detail && b.images.has(detail.id) ? detail.id : null;
    const session = startRef.current;
    // Only against this file's own running session — while a new episode's
    // start is in flight, its auto-selection is that start's business.
    const active = b.active?.fileId === b.fileId ? b.active.id : undefined;
    if (active !== undefined && image !== active && session && session.method !== "LOCAL") {
      switchAtRef.current = Math.round(mediaTime(playerRef.current) * 1000 + timelineOffsetRef.current);
      setBurnPick({ fileId: b.fileId, id: image });
    }
    if (!userInteractedRef.current && !isUserGesture(nativeEvent)) return;
    saveSubtitlePref(detail ? { id: detail.id, lang: detail.language || null, title: detail.label || null } : null);
  }, []);

  const handleNativeAudioTrackChange = useCallback((detail: AudioTrack | null, nativeEvent: MediaAudioTrackChangeEvent) => {
    if (!detail) return;
    if (!userInteractedRef.current && !isUserGesture(nativeEvent)) return;
    saveAudioPref({ streamIndex: null, id: detail.id, lang: detail.language || null, title: detail.label || null });
  }, []);

  // MEDIA_ERR_DECODE (3) on a DIRECT_PLAY stream means the file itself is
  // undecodable (e.g. malformed HE-AAC signaling from a bad source rip) —
  // not a transient network hiccup, and direct play never transforms a byte,
  // so retrying it fails identically forever. One escalation attempt per
  // session: report it to the server (persists past DIRECT_PLAY for this
  // file going forward) and let it spawn a REMUX with audio forced to
  // re-encode, exactly like a quality-switch's DIRECT_PLAY->TRANSCODE
  // fallback.
  //
  // Firefox never actually reports 3 for this: a codec-setup failure this
  // early (e.g. AppleATDecoder rejecting a malformed AAC AudioSpecificConfig)
  // happens before its resource-selection algorithm reaches HAVE_METADATA,
  // so it lands on MEDIA_ERR_SRC_NOT_SUPPORTED (4) instead, with "could not
  // be decoded" only in the message text — this fallback silently never ran
  // in Firefox without also checking 4. Safe to treat 4 the same as 3 here:
  // the server only chose DIRECT_PLAY because the container/codecs already
  // matched the device profile, so the browser disagreeing (via either code)
  // on a DIRECT_PLAY session means the bytes are broken, not that the format
  // is genuinely unsupported.
  const audioDecodeFallbackTriedRef = useRef(false);
  const videoDecodeFallbackTriedRef = useRef(false);

  // Shared by tryAudioDecodeFallback/tryVideoDecodeFallback below — same
  // report-then-restart shape either way, differing only in which flag
  // gets reported to /quality. Callers have already checked eligibility
  // and set their own tried-ref before calling this.
  const runDecodeFallback = useCallback(
    (reportField: "reportAudioDecodeError" | "reportVideoDecodeError"): void => {
      const session = startRef.current;
      if (!session) return;
      const sessionId = session.sessionId;
      const positionMs = Math.round(
        (playerRef.current && Number.isFinite(playerRef.current.currentTime) ? playerRef.current.currentTime : 0) *
          1000 +
          timelineOffsetRef.current,
      );
      commitRestart({
        attempt: 0,
        // 2 retries (~2s of budget at pumpRestart's 1000ms requeue delay) —
        // apps/api's restart path can now wait up to 1.5s on a cross-process
        // GPU-slot budget while a session's restart mutex is held, and a
        // second request for the same session hitting that mutex gets an
        // immediate 503; 1 retry didn't leave enough room to outlast it.
        maxRetries: 2,
        targetMs: positionMs,
        run: async () => {
          const { data, response } = await api.POST("/playback/{sessionId}/quality", {
            params: { path: { sessionId } },
            body: { positionMs, [reportField]: true },
          });
          // Session moved on (user navigated to a different title) while this
          // was in flight — its outcome describes a session nobody's watching
          // anymore; discard rather than clobber whatever's playing now.
          if (startRef.current?.sessionId !== sessionId) return { ok: true, restarted: false };
          if (response?.status === 503) return { ok: false, retryable: true, message: "transcoder busy — retrying" };
          // restarted:false with a non-DIRECT_PLAY method means a concurrent
          // request already moved this session off DIRECT_PLAY (e.g. its own
          // in-flight decode-fallback, or an unrelated quality change) before
          // this report's session read landed — the file is already fixed,
          // not unrecoverable.
          if (!data?.restarted && data?.method && data.method !== "DIRECT_PLAY") {
            return {
              ok: true,
              restarted: true,
              authoritative: true,
              method: data.method,
              segmentFrom: data.segmentFrom,
              actualStartMs: data.actualStartMs,
              playlistUrl: data.playlistUrl,
              streamUrl: data.streamUrl,
            };
          }
          if (!data?.restarted) return { ok: false, message: "server could not recover this file" };
          return {
            ok: true,
            restarted: true,
            authoritative: true,
            method: data.method,
            segmentFrom: data.segmentFrom,
            actualStartMs: data.actualStartMs,
            playlistUrl: data.playlistUrl,
            streamUrl: data.streamUrl,
          };
        },
        apply: (outcome) => {
          if (!outcome.restarted || !startRef.current) return;
          setPlayerError(null);
          const method = outcome.method ?? startRef.current.method;
          setStart((prev) => (prev ? { ...prev, method, playlistUrl: outcome.playlistUrl ?? null, streamUrl: outcome.streamUrl ?? null } : prev));
          setKeyNonce((n) => n + 1);
          userPausedRef.current = false;
          bumpSrcNonce();
          applyRestart(method, outcome.segmentFrom ?? null, outcome.actualStartMs ?? null, positionMs);
        },
        onFail: (message) => setPlayerError(message),
      });
    },
    [commitRestart, applyRestart, bumpSrcNonce],
  );

  const tryAudioDecodeFallback = useCallback((): boolean => {
    const session = startRef.current;
    if (!session || session.method !== "DIRECT_PLAY" || audioDecodeFallbackTriedRef.current) return false;
    audioDecodeFallbackTriedRef.current = true;
    runDecodeFallback("reportAudioDecodeError");
    return true;
  }, [runDecodeFallback]);

  // Only eligible once the session has already moved off DIRECT_PLAY —
  // that happens either via the audio fallback above, or because the file
  // never qualified for DIRECT_PLAY to begin with (e.g. an audio-codec
  // mismatch on its own). Either way, REMUX and TRANSCODE already
  // re-encode/handle audio compatibility, so a decode error recurring
  // under one of them means audio was never the actual problem — the
  // audio fallback's own DIRECT_PLAY-only guard means it can never catch
  // this case, which is exactly why this needs to be a separate tier
  // rather than just letting tryAudioDecodeFallback retry.
  const tryVideoDecodeFallback = useCallback((): boolean => {
    const session = startRef.current;
    if (!session || isFileMethod(session.method) || videoDecodeFallbackTriedRef.current) return false;
    videoDecodeFallbackTriedRef.current = true;
    runDecodeFallback("reportVideoDecodeError");
    return true;
  }, [runDecodeFallback]);

  // Some browsers abandon a DIRECT_PLAY resource without ever dispatching a
  // native `error` event — no MediaError, nothing for handleMediaError to
  // catch (vidstack's own listener bails the same way: no `.error`, no
  // notify). Observed directly against this file: a malformed direct-play
  // response left the element parked on NETWORK_NO_SOURCE with `error` still
  // null and no `error` event ever reaching a capturing listener. A stalled
  // load is the only externally-visible symptom in that case, so watch for
  // one and drive the same escalation handleMediaError would have.
  //
  // Keyed on sessionId + keyNonce, not method: only DIRECT_PLAY needs this
  // (REMUX/TRANSCODE stalls are the server's ffmpeg process to detect), but
  // the effect must still re-arm on every fresh attempt at this session,
  // including retryPlayback's DIRECT_PLAY remount (which bumps keyNonce
  // without changing sessionId).
  useEffect(() => {
    if (start?.method !== "DIRECT_PLAY") return;
    stallTimeoutRef.current = window.setTimeout(() => {
      stallTimeoutRef.current = null;
      tryAudioDecodeFallback();
    }, DIRECT_PLAY_STALL_MS);
    return () => {
      if (stallTimeoutRef.current !== null) {
        window.clearTimeout(stallTimeoutRef.current);
        stallTimeoutRef.current = null;
      }
    };
  }, [start?.sessionId, start?.method, keyNonce, tryAudioDecodeFallback]);

  // A stream died mid-playback (hls.js fatal, element error, dead session).
  // Park the restart queue — its targets describe a broken pipeline — and
  // surface a recovery card; the player stays mounted underneath so Try again
  // reloads against the same session instead of starting from scratch.
  const handleMediaError = useCallback(
    (detail: MediaErrorDetail) => {
      if (detail.code === 3 || detail.code === 4) {
        if (tryAudioDecodeFallback()) return;
        // Audio fallback wasn't eligible (already tried, or this session
        // was never DIRECT_PLAY) — a decode error at this point is under
        // REMUX/TRANSCODE, which already handle audio compatibility, so
        // it's the video stream this time. One more escalation tier
        // before giving up, same as the audio one above.
        if (tryVideoDecodeFallback()) return;
        // Fallback already fired once for this session and a restart is
        // still in flight (a stray duplicate decode-error event, e.g. from
        // the old element mid-teardown) — let it finish instead of racing
        // it with a stale error card. pumpRestart clears restartLatestRef
        // the moment it dequeues a request (before running it), so a queued
        // request in flight shows up as restartBusyRef, not this ref.
        if (restartBusyRef.current || restartLatestRef.current !== null) return;
      }
      restartLatestRef.current = null;
      pendingSeekRef.current = null;
      setPlayerError(detail.message || `playback error${detail.code ? ` (${detail.code})` : ""}`);
    },
    [tryAudioDecodeFallback, tryVideoDecodeFallback],
  );

  const retryPlayback = useCallback(() => {
    setPlayerError(null);
    userPausedRef.current = false;
    const player = playerRef.current;
    const targetMs =
      player
        ? Math.round(mediaTime(player) * 1000 + timelineOffsetRef.current)
        : 0;
    const method = startRef.current?.method;
    if (isFileMethod(method)) {
      // The src is the file itself and unchanged — a nonce or src reload is a
      // no-op, so remount the player; the pending seek resumes the position.
      // retryPlayback reuses the session (no /playback/start), which is the
      // only other place this ref resets — without resetting it here too, a
      // failed one-shot fallback attempt permanently blocks every future
      // decode-error escalation for this session, even on a deliberate
      // user-initiated retry.
      audioDecodeFallbackTriedRef.current = false;
      pendingSeekRef.current = { targetSec: targetMs / 1000, nonce: srcNonceRef.current };
      setKeyNonce((n) => n + 1);
      return;
    }
    // TRANSCODE/REMUX: reload the current src (a transient hiccup heals with a
    // plain reload) *and* commit a seek-restart, which respawns a dead ffmpeg
    // child server-side — the reload alone would fail exactly the same way.
    //
    // Same reasoning as the DIRECT_PLAY reset above, for the video
    // fallback's own one-shot ref: only meaningful while still on REMUX
    // (its eligible starting point) — if it already escalated all the way
    // to TRANSCODE, the flag did its job and re-arming it here would let a
    // stray duplicate error event fire a second, redundant report.
    if (method === "REMUX") videoDecodeFallbackTriedRef.current = false;
    bumpSrcNonce();
    commitRestart(buildSeekRequest(targetMs));
  }, [buildSeekRequest, commitRestart, bumpSrcNonce]);

  // Memoized on the fields that should actually cause a reload — every other
  // derived value in this file follows the same rule (see e.g. selectedQuality
  // above). A plain object literal here would get a fresh identity on every
  // WatchPage re-render (heartbeat ticks, timeupdate-driven state, etc.),
  // and vidstack reloads the source whenever the src prop's identity changes
  // even when the URL is byte-for-byte the same — observed live as a client
  // reload loop (repeated `Range: bytes=0-` requests seconds apart with no
  // user seek, ending in aborted connections) that explains the reported
  // lag/instability across DIRECT_PLAY, REMUX, and TRANSCODE alike.
  const src = useMemo(() => {
    if (start?.method === "LOCAL") {
      return localUrls ? { src: localUrls.media, type: "video/mp4" as const } : undefined;
    }
    if (start?.method === "DIRECT_PLAY") {
      return { src: `/media-files/${mediaFileId}/direct`, type: "video/mp4" as const };
    }
    if (start?.method === "REMUX" && start.streamUrl) {
      // Native <video> + range requests against the live remux — no
      // MSE, which is exactly why HEVC works here. Restarts (seek past
      // the written frontier, audio switch) truncate and rewrite the
      // file, so the nonce forces a fresh open.
      return {
        src: srcNonce > 0 ? `${start.streamUrl}?r=${srcNonce}` : start.streamUrl,
        type: "video/mp4" as const,
      };
    }
    if (start?.playlistUrl) {
      return {
        src: srcNonce > 0 ? `${start.playlistUrl}?r=${srcNonce}` : start.playlistUrl,
        type: "application/x-mpegurl" as const,
      };
    }
    return undefined;
  }, [start?.method, start?.streamUrl, start?.playlistUrl, mediaFileId, srcNonce, localUrls]);

  // Server-side audio switching only makes sense while transcoding; DIRECT_PLAY
  // already has a native audio menu, so we don't double it up.
  const serverAudioMenu =
    start && !isFileMethod(start.method) && audioTracks.length > 1 ? (
      <DefaultMenuSection label="Audio">
        <DefaultMenuRadioGroup
          value={String(selectedAudioIndex ?? "")}
          options={audioTracks.map((t) => ({
            label: audioTrackLabel(t),
            value: String(t.streamIndex),
          }))}
          onChange={(v) => handleAudioChange(Number(v))}
        />
      </DefaultMenuSection>
    ) : null;

  // With a download on this device: "Downloaded" plays it, any stream
  // quality switches back to streaming at the current position. Offline,
  // there's only the download.
  const savedOption = saved ? { label: `Downloaded · ${saved.quality === "original" ? "Original" : saved.quality}`, value: "saved" } : null;
  const qualityMenu =
    start && (start.method !== "LOCAL" || isOnline()) ? (
      <DefaultMenuSection label="Quality">
        <DefaultMenuRadioGroup
          value={start.method === "LOCAL" ? "saved" : selectedQuality}
          options={[
            ...(savedOption ? [savedOption] : []),
            ...QUALITY_OPTIONS.map((o) => ({ label: o.label, value: o.label })),
          ]}
          onChange={(v) => {
            const toSaved = v === "saved";
            if (saved && toSaved !== (start.method === "LOCAL")) {
              // Download ↔ stream: a fresh start at the current media time.
              switchAtRef.current = Math.round(mediaTime(playerRef.current) * 1000 + timelineOffsetRef.current);
              if (!toSaved) handleQualityChange(v, { prefOnly: true });
              setSavedPick({ fileId: mediaFileId, use: toSaved });
            } else if (!toSaved) handleQualityChange(v);
          }}
        />
      </DefaultMenuSection>
    ) : null;

  return (
    <div className="fixed inset-0 h-screen w-screen overflow-hidden bg-black text-white">
      <button
        className="absolute left-[max(1.25rem,var(--hokago-safe-left))] top-[calc(var(--hokago-safe-top)+1.25rem)] z-10 flex h-10 w-10 items-center justify-center rounded-full bg-black/45 text-white backdrop-blur-md transition-colors hover:bg-black/65"
        onClick={() => {
          // A reloaded or deep-linked player has no in-app page to go back to —
          // fall back to the title page instead of dropping out of the app.
          if (window.history.length > 1) window.history.back();
          else navigate(mediaItemId ? paths.detail(mediaItemId) : paths.home());
        }}
        title="Back"
        aria-label="Back to title"
      >
        <Icon name="back" className="h-[18px] w-[18px]" />
      </button>
      {error ? (
        <div className="flex h-full w-full items-center justify-center text-sm text-white/70">
          Couldn’t start playback.
        </div>
      ) : (
        <>
          {/* Recovery card: the player stays mounted underneath so Try again
              reloads against the same session instead of starting from scratch. */}
          {src && playerError && (
            <div className="absolute inset-0 z-20 flex flex-col items-center justify-center gap-4 bg-black/80 text-white">
              <div className="text-sm text-white/80">Playback stopped.</div>
              <div className="max-w-md px-6 text-center text-xs text-white/50">{playerError}</div>
              <div className="flex gap-3">
                <button
                  className="rounded-full bg-white/90 px-5 py-2 text-sm font-medium text-black transition-colors hover:bg-white"
                  onClick={retryPlayback}
                >
                  Try again
                </button>
                <button
                  className="rounded-full bg-white/10 px-5 py-2 text-sm text-white/80 transition-colors hover:bg-white/20"
                  onClick={() => (window.history.length > 1 ? window.history.back() : navigate(mediaItemId ? paths.detail(mediaItemId) : paths.home()))}
                >
                  Back
                </button>
              </div>
            </div>
          )}
          {subtitleError && (
            <div className="absolute bottom-[calc(var(--hokago-safe-bottom)+1rem)] left-1/2 z-30 flex -translate-x-1/2 items-center gap-3 rounded-full bg-black/70 px-4 py-2 text-xs text-white/80 backdrop-blur">
              Couldn’t load the subtitle track.
              <button
                className="text-white/60 underline transition-colors hover:text-white"
                onClick={() => setSubtitleError(false)}
              >
                Dismiss
              </button>
            </div>
          )}
          {src ? (
            <MediaPlayer
              key={keyNonce}
              ref={playerRef}
              className="h-full w-full"
              src={src}
              // An unfinished REMUX file is served chunked with no Range support,
              // so nothing is seekable and vidstack would read its length as 0:
              // no clock, and the browser's start-up seek to 0 "reaches the end"
              // (replay icon, frozen clock) while the video plays on. Hand it the
              // real (stream-relative) length instead.
              duration={
                start?.method === "REMUX" && absoluteDurationMs > 0
                  ? Math.max(0, (absoluteDurationMs - timelineOffsetMs) / 1000)
                  : undefined
              }
              playsInline
              title={title ?? (local ? (local.subtitle ? `${local.title} · ${local.subtitle}` : local.title) : "hokago")}
              volume={volume}
              onVolumeChange={handleVolumeChange}
              onProviderChange={handleProviderChange}
              onCanPlay={handleCanPlay}
              onError={handleMediaError}
              onPlay={(event) => {
            userInteractedRef.current = true;
            userPausedRef.current = false;
            // Party rules: guests must not start playback while the room is
            // parked (WAITING/PAUSED); the host's trusted play is a room
            // command everyone else follows over WS.
            const roomState = party.party?.state;
            if (roomState && roomState !== "ENDED") {
              if (!party.isHost && !partyApplyingRef.current && roomState !== "PLAYING") {
                playerRef.current?.pause();
              } else if (party.isHost && event.isOriginTrusted) {
                const player = playerRef.current;
                if (player) {
                  party.control("PLAYING", Math.round(mediaTime(player) * 1000 + timelineOffsetRef.current));
                }
              }
            }
          }}
          onTextTrackChange={handleTextTrackChange}
          onAudioTrackChange={handleNativeAudioTrackChange}
          onPause={(event) => {
            // A real user pressing pause must silence autoplay for later
            // restarts (seek/quality reloads fire canPlay again) — programmatic
            // pauses (src reloads, tab throttling) must not.
            if (event.isOriginTrusted) {
              userPausedRef.current = true;
            }
            // The host's trusted pause drives the room — everyone parks.
            const pplayer = playerRef.current;
            if (pplayer && party.party && party.isHost && event.isOriginTrusted && party.party.state !== "ENDED") {
              party.control("PAUSED", Math.round(mediaTime(pplayer) * 1000 + timelineOffsetRef.current));
            }
            // Persist position promptly on pause — don't wait for the next
            // 10s tick, in case the tab is throttled or closed soon after.
            reportProgress();
          }}
          onEnded={() => {
            // Final heartbeat at end-of-video flips `watched` server-side
            // (playCount++ / watch-day completion) immediately.
            reportProgress();
            const player = playerRef.current;
            if (!player) return;
            // Host reaching the end parks the room (guests pause at the tail);
            // the party ends when the host navigates away or leaves.
            if (party.party && party.isHost && party.party.state !== "ENDED") {
              party.control("PAUSED", Math.round(mediaTime(player) * 1000 + timelineOffsetRef.current));
            }
          }}
        >
          <MediaProvider>
            {/* DIRECT_PLAY audio tracks come from the native element and show up
                in the stock audio menu automatically; these are the subtitles. */}
            {renderable.map((t, index) => (
              <Track
                key={t.id}
                id={t.id}
                // ASS draws through JASSUB over an empty cue track; a download's
                // SRT/VTT is a real native track.
                src={localUrls?.vtt[t.id] ?? EMPTY_VTT}
                kind="subtitles"
                // Never show the DB row id — a track with neither title nor
                // language falls back to a positional label instead.
                label={t.title ?? t.lang ?? `Subtitle ${index + 1}`}
                language={t.lang ?? undefined}
                // The live selection (which may diverge from the remembered
                // pref) is what a fresh player mount re-activates — a manual
                // subtitle choice survives method-changing remounts.
                default={t.id === mountDefaultId}
              />
            ))}
            {/* Image subs: empty cue tracks whose selection restarts the stream burned in. */}
            {imageSubs.map((t, index) => (
              <Track
                key={t.id}
                id={t.id}
                src={EMPTY_VTT}
                kind="subtitles"
                label={t.title ?? t.lang ?? `Subtitle ${renderable.length + index + 1}`}
                language={t.lang ?? undefined}
                default={t.id === mountDefaultId}
              />
            ))}
          </MediaProvider>
          <DefaultVideoLayout
            icons={defaultLayoutIcons}
            slots={{
              // vidstack shows Cast wherever the browser supports it; Chromecast is permanently out (CLAUDE.md #12).
              googleCastButton: null,
              // AirPlay hands the receiver our URL to fetch itself — it has neither
              // the login nor (off the tailnet) a route to the server, so it shows
              // a blank screen. Out: Screen Mirroring or Infuse cover it.
              airPlayButton: null,
              currentTime: (
                <PlayerTimeClock
                  kind="current"
                  playerRef={playerRef}
                  offsetMs={timelineOffsetMs}
                  absoluteDurationMs={absoluteDurationMs}
                />
              ),
              timeDivider: <span className="opacity-60">/</span>,
              endTime: (
                <PlayerTimeClock
                  kind="end"
                  playerRef={playerRef}
                  offsetMs={timelineOffsetMs}
                  absoluteDurationMs={absoluteDurationMs}
                />
              ),
              timeSlider: (
                <AbsoluteTimeSlider
                  playerRef={playerRef}
                  offsetMs={timelineOffsetMs}
                  absoluteDurationMs={absoluteDurationMs}
                  onScrub={commitSeek}
                  trickplay={trickplay}
                  locked={party.locked}
                />
              ),
              settingsMenuItemsEnd: (
                <>
                  {qualityMenu}
                  {serverAudioMenu}
                </>
              ),
            }}
          />
        </MediaPlayer>
      ) : (
        <div className="flex h-full w-full items-center justify-center text-sm text-white/70">
          Starting playback…
        </div>
      )}
      </>
    )}
    {/* ── watch party chrome ─────────────────────────────────────────── */}
    {party.party && party.party.state !== "ENDED" && (
      <>
        <WaitingRoom
          party={party.party}
          me={profileId}
          isHost={party.isHost}
          ready={partyReady}
          onReady={party.setReady}
          onStart={startPartyPlayback}
          copied={copied}
          onCopy={copyInvite}
        />
        <PartyPill
          party={party.party}
          me={profileId}
          isHost={party.isHost}
          open={panelOpen}
          onToggle={() => setPanelOpen((v) => !v)}
          onCopy={copyInvite}
          copied={copied}
        />
        {panelOpen && (
          <PartyPanel
            party={party.party}
            me={profileId}
            onClose={() => setPanelOpen(false)}
            onLeave={leaveCurrentParty}
            copied={copied}
            onCopy={copyInvite}
          />
        )}
      </>
    )}
    {party.party?.state === "ENDED" && !dismissedEnded && (
      <div className="absolute left-1/2 top-[calc(var(--hokago-safe-top)+1.25rem)] z-40 -translate-x-1/2 rounded-full bg-red-950/90 px-4 py-2 text-sm text-red-100 shadow-lg ring-1 ring-red-400/30">
        The party ended —{" "}
        {party.party.members.find((m) => m.profileId === party.party!.hostProfileId)?.name ?? "the host"} left.
        <button className="ml-3 text-red-300 underline underline-offset-2 hover:text-white" onClick={() => setDismissedEnded(true)}>
          watch alone
        </button>
      </div>
    )}
    </div>
  );
}

// ── watch party chrome ─────────────────────────────────────────────────────

function MemberFace({ member, size = 28 }: { member: { name: string; avatarUrl: string | null }; size?: number }) {
  if (member.avatarUrl) {
    return (
      <img
        src={member.avatarUrl}
        alt=""
        style={{ height: size, width: size }}
        className="shrink-0 rounded-full object-cover ring-2 ring-white/80 dark:ring-black/40"
      />
    );
  }
  return (
    <span
      style={{ height: size, width: size, fontSize: Math.round(size * 0.44) }}
      className="flex shrink-0 items-center justify-center rounded-full bg-[linear-gradient(135deg,#45ADDD,#187AA5)] font-display font-bold text-white ring-2 ring-white/80 dark:ring-black/40"
    >
      {member.name[0]?.toUpperCase() ?? "?"}
    </span>
  );
}

/** Host-guest pickup room shown over the paused player while the party is
 *  WAITING: the invite code, the roll call of members, and the gate controls
 *  (guests toggle ready; the host starts). */
function WaitingRoom({
  party,
  me,
  isHost,
  ready,
  onReady,
  onStart,
  copied,
  onCopy,
}: {
  party: WatchPartyResponse;
  me: string | null;
  isHost: boolean;
  ready: boolean;
  onReady: (ready: boolean) => void;
  onStart: () => void;
  copied: boolean;
  onCopy: () => void;
}) {
  if (party.state !== "WAITING") return null;
  const guests = party.members.filter((m) => m.profileId !== party.hostProfileId);
  const everyoneReady = guests.every((m) => m.ready);
  const myMember = me ? party.members.find((m) => m.profileId === me) : null;
  return (
    <div className="pointer-events-none absolute inset-0 z-30 flex items-center justify-center bg-black/60 backdrop-blur-[2px]">
      <div className="pointer-events-auto w-[min(92vw,420px)] rounded-2xl bg-wii-deep/95 p-6 text-white shadow-2xl ring-1 ring-white/15 dark:bg-paper dark:text-wii-ink dark:ring-line">
        <div className="flex items-center justify-between">
          <h2 className="font-display text-h2 font-bold tracking-tight">Watch party</h2>
          <button
            className="flex items-center gap-1.5 rounded-full bg-white/10 px-3 py-1.5 font-mono text-card-head font-bold tracking-[0.2em] transition hover:bg-white/20 dark:bg-wii-deep/10 dark:hover:bg-wii-deep/20"
            onClick={onCopy}
            title="Copy invite link"
          >
            {party.inviteCode}
            {copied ? <Icon name="check" className="h-3.5 w-3.5" /> : <Icon name="copy" className="h-3.5 w-3.5" />}
          </button>
        </div>
        <div className="mt-5 space-y-2.5">
          {party.members.map((m) => {
            const isMe = m.profileId === me;
            return (
              <div key={m.profileId} className="flex items-center gap-3">
                <MemberFace member={m} />
                <span className="min-w-0 flex-1 truncate text-sm">
                  {m.name}
                  {isMe && <span className="text-white/50 dark:text-wii-ink/50"> (you)</span>}
                  {m.profileId === party.hostProfileId && !isMe && (
                    <span className="ml-1.5 rounded-full bg-amber-400/20 px-2 py-0.5 text-kicker font-bold uppercase tracking-wider text-amber-300 dark:text-amber-700">
                      host
                    </span>
                  )}
                </span>
                {isMe && isHost ? (
                  <span className="font-mono text-kicker font-bold uppercase tracking-wider text-white/50 dark:text-wii-ink/50">
                    host
                  </span>
                ) : m.ready ? (
                  <span className="font-mono text-kicker font-bold uppercase tracking-wider text-emerald-400 dark:text-emerald-600">
                    ready
                  </span>
                ) : (
                  <span className="font-mono text-kicker font-bold uppercase tracking-wider text-white/40 dark:text-wii-ink/40">
                    …
                  </span>
                )}
              </div>
            );
          })}
        </div>
        {isHost ? (
          <div className="mt-6">
            <button
              className="w-full rounded-xl bg-wii-deep font-display text-card-head font-bold text-white shadow-[0_2px_0_rgba(0,0,0,0.35)] transition hover:brightness-110 active:translate-y-px disabled:opacity-40 dark:bg-wii-deep"
              onClick={onStart}
              disabled={!everyoneReady}
              title={everyoneReady ? "Start the party" : "Waiting for everyone to be ready"}
            >
              {everyoneReady ? "Start party" : `Waiting for ${guests.filter((m) => !m.ready).length} guest${guests.filter((m) => !m.ready).length === 1 ? "" : "s"}…`}
            </button>
            <p className="mt-2 text-center text-kicker text-white/50 dark:text-wii-ink/50">
              Everyone joins on the code link above — scrubbing here while waiting sets the start point.
            </p>
          </div>
        ) : (
          <button
            className={`mt-6 w-full rounded-xl py-2.5 font-display text-card-head font-bold transition active:translate-y-px ${
              ready
                ? "bg-emerald-500/90 text-white dark:bg-emerald-600"
                : "bg-wii-deep text-white dark:bg-wii-deep"
            }`}
            onClick={() => onReady(!ready)}
          >
            {ready ? "I'm ready — waiting for host" : "I'm ready"}
          </button>
        )}
        {myMember && (
          <p className="mt-3 text-center text-kicker text-white/50 dark:text-wii-ink/50">
            {myMember.ready ? "Locked to the host's timeline once the party starts." : "Mark ready when you're settled — playback starts when everyone is."}
          </p>
        )}
      </div>
    </div>
  );
}

/** Compact status chip (top-left, under the back button): member avatars, the
 *  invite code, and host/guest role. Opens the member panel. */
function PartyPill({
  party,
  me,
  isHost,
  open,
  onToggle,
  onCopy,
  copied,
}: {
  party: WatchPartyResponse;
  me: string | null;
  isHost: boolean;
  open: boolean;
  onToggle: () => void;
  onCopy: () => void;
  copied: boolean;
}) {
  const meMember = me ? party.members.find((m) => m.profileId === me) : null;
  return (
    <button
      onClick={onToggle}
      className={`absolute left-[calc(max(1.25rem,var(--hokago-safe-left))+2.75rem)] top-[calc(var(--hokago-safe-top)+1.25rem)] z-40 flex items-center gap-2 rounded-full px-3 py-1.5 shadow-lg ring-1 transition hover:brightness-110 ${
        open
          ? "bg-white/95 text-wii-ink ring-line dark:bg-wii-deep/95 dark:text-white dark:ring-white/20"
          : "bg-wii-deep/95 text-white ring-white/20 dark:bg-paper/95 dark:text-wii-ink dark:ring-line"
      }`}
      title={open ? "Close party panel" : "Party — click for details"}
    >
      <span className="flex -space-x-1.5">
        {party.members.slice(0, 4).map((m) => (
          <MemberFace key={m.profileId} member={m} size={22} />
        ))}
      </span>
      <span className="flex flex-col items-start leading-none">
        <span className="font-mono text-kicker font-bold tracking-[0.18em]">{party.inviteCode}</span>
        <span className="text-kicker opacity-60">
          {isHost ? "you're hosting" : meMember ? "synced to host" : party.members.length + " watching"}
        </span>
      </span>
      <button
        className="ml-1 rounded-full bg-white/10 px-2 py-1 font-mono text-kicker font-bold tracking-wider transition hover:bg-white/25 dark:bg-wii-deep/10 dark:hover:bg-wii-deep/25"
        onClick={(e) => {
          e.stopPropagation();
          onCopy();
        }}
        title="Copy invite link"
      >
        {copied ? "copied" : "copy"}
      </button>
    </button>
  );
}

/** Member roster: live positions, staleness, and the leave action. */
function PartyPanel({
  party,
  me,
  onClose,
  onLeave,
  copied,
  onCopy,
}: {
  party: WatchPartyResponse;
  me: string | null;
  onClose: () => void;
  onLeave: () => void;
  copied: boolean;
  onCopy: () => void;
}) {
  return (
    <div className="absolute left-[calc(max(1.25rem,var(--hokago-safe-left))+2.75rem)] top-[calc(var(--hokago-safe-top)+4.75rem)] z-40 w-[min(88vw,340px)] rounded-2xl bg-wii-deep/95 p-4 text-white shadow-2xl ring-1 ring-white/15 dark:bg-paper dark:text-wii-ink dark:ring-line">
      <div className="flex items-center justify-between">
        <h3 className="font-display text-card-head font-bold">Party</h3>
        <button onClick={onClose} className="text-white/50 transition hover:text-white dark:text-wii-ink/50 dark:hover:text-wii-ink" title="Close">
          <Icon name="x" className="h-4 w-4" />
        </button>
      </div>
      <div className="mt-1 flex items-center justify-between">
        <p className="text-kicker text-white/50 dark:text-wii-ink/50">
          {party.state === "PLAYING" ? "playing together" : party.state === "PAUSED" ? "paused" : "waiting to start"}
        </p>
        <button
          className="flex items-center gap-1.5 rounded-full bg-white/10 px-2.5 py-1 font-mono text-kicker font-bold tracking-[0.15em] transition hover:bg-white/20 dark:bg-wii-deep/10 dark:hover:bg-wii-deep/20"
          onClick={onCopy}
          title="Copy invite link"
        >
          {party.inviteCode}
          {copied ? <Icon name="check" className="h-3 w-3" /> : <Icon name="copy" className="h-3 w-3" />}
        </button>
      </div>
      <ul className="mt-3 space-y-2">
        {party.members.map((m) => {
          const isMe = m.profileId === me;
          const isHostMember = m.profileId === party.hostProfileId;
          const stale = !m.reportedAt || Date.now() - Date.parse(m.reportedAt) > 30_000;
          return (
            <li key={m.profileId} className="flex items-center gap-2.5">
              <MemberFace member={m} size={26} />
              <span className="min-w-0 flex-1 truncate text-sm">
                {m.name}
                {isMe && <span className="text-white/50 dark:text-wii-ink/50"> (you)</span>}
                {isHostMember && (
                  <span className="ml-1.5 rounded-full bg-amber-400/20 px-1.5 py-0.5 text-kicker font-bold uppercase tracking-wider text-amber-300 dark:text-amber-700">
                    host
                  </span>
                )}
              </span>
              <span className="font-mono text-kicker tabular-nums text-white/60 dark:text-wii-ink/60">
                {stale ? "away" : "in sync"}
              </span>
            </li>
          );
        })}
      </ul>
      <button
        onClick={onLeave}
        className="mt-4 w-full rounded-xl bg-red-500/15 py-2 text-small font-bold text-red-400 ring-1 ring-red-400/30 transition hover:bg-red-500/25 dark:text-red-600"
      >
        {me === party.hostProfileId ? "End party" : "Leave party"}
      </button>
    </div>
  );
}
