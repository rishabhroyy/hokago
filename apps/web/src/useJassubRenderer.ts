// JASSUB servers the ASS rendering for the player's active text subtitle
// track. It attaches to the underlying <video> whatever the stream method,
// reads the element's clock every presented frame, and draws libass output on
// a canvas layered over the video. This hook owns that instance's lifecycle:
//
// - creation/destruction aligned with the video element + the selected track
//   (never recreated on unrelated renders or offset changes)
// - media-absolute cue timing via timeOffset: the video clock is
//   timeline-relative on resumed/restarted streams, cue times are not
// - seek force-renders: requestVideoFrameCallback only fires on *presented*
//   frames, and a big seek behind the buffered frontier presents nothing for
//   seconds, leaving the previous frame's subs on screen
// - worker/track-load failures surface a callback instead of a quiet dead
//   canvas, with one automatic retry for transient hiccups

import { useEffect, useMemo, useRef, useState } from "react";
import JASSUB from "jassub";
// Vite bundles these from the installed dependency and serves them from our
// own origin — never a CDN — same reasoning as the hls.js fix in WatchPage.
import jassubWorkerUrl from "jassub/dist/worker/worker.js?worker&url";
import jassubWasmUrl from "jassub/dist/wasm/jassub-worker.wasm?url";
import jassubModernWasmUrl from "jassub/dist/wasm/jassub-worker-modern.wasm?url";
import jassubDefaultFontUrl from "jassub/dist/default.woff2?url";

// JASSUB's fallback font, read by the page (always through the service worker)
// and handed over as bytes: left to itself the renderer fetches it from its own
// worker, which offline may not reach the SW's copy. A download with no fonts
// of its own (or a style naming a font it lacks) renders with this.
let defaultFont: Promise<Uint8Array | null> | null = null;
const loadDefaultFont = () =>
  (defaultFont ??= fetch(jassubDefaultFontUrl)
    .then((r) => (r.ok ? r.arrayBuffer() : Promise.reject(new Error(String(r.status)))))
    .then((b) => new Uint8Array(b))
    .catch(() => ((defaultFont = null), null)));

// Same for the renderer's wasm, but harder: offline, Firefox fails every fetch
// made from a worker, blob: URLs included. Downloaded playback runs JASSUB in
// jassub-local-worker, and the page posts it the wasm bytes it read through the SW.
import jassubLocalWorkerUrl from "./jassub-local-worker.ts?worker&url";
let wasmBytes: Promise<Record<string, ArrayBuffer> | null> | null = null;
const bytesOf = (url: string) =>
  fetch(url).then((r) => (r.ok ? r.arrayBuffer() : Promise.reject(new Error(String(r.status)))));
const loadWasmBytes = () =>
  (wasmBytes ??= Promise.all([bytesOf(jassubWasmUrl), bytesOf(jassubModernWasmUrl)])
    .then(([a, b]) => ({ [jassubWasmUrl]: a, [jassubModernWasmUrl]: b }))
    .catch(() => ((wasmBytes = null), null)));

import type { FontDescriptor, SubtitleTrackInfo } from "@hokago/contract/media-files";

/** A downloaded title's ASS text + packaged fonts, read from OPFS. */
export interface LocalSubtitleSource {
  subContent: (trackId: string) => Promise<string | null>;
  fonts: () => Promise<Uint8Array[]>;
}

export function useJassubRenderer({
  videoEl,
  subtitleId,
  subtitles,
  mediaFileId,
  fonts,
  timelineOffsetMs,
  onRenderFailed,
  local,
}: {
  /** The provider's <video> — null until a player mount delivered one. */
  videoEl: HTMLVideoElement | null;
  /** The active subtitle track id, or null for subs off. */
  subtitleId: string | null;
  /** Renderable (text-format) subtitle tracks for the current file. */
  subtitles: SubtitleTrackInfo[];
  mediaFileId: string;
  fonts: FontDescriptor[];
  timelineOffsetMs: number;
  /** Fired when a track failed to load/render and the retry also failed. */
  onRenderFailed: () => void;
  /** Downloaded playback: track text and font bytes come from this device, not the server. */
  local?: LocalSubtitleSource | null;
}): void {
  const jassubRef = useRef<JASSUB | null>(null);
  const failedRef = useRef(false);
  const [retryNonce, setRetryNonce] = useState(0);

  const fontsMap = useMemo(() => Object.fromEntries(fonts.map((f) => [f.family, f.url])), [fonts]);
  const track = useMemo(() => subtitles.find((t) => t.id === subtitleId) ?? null, [subtitles, subtitleId]);

  useEffect(() => {
    if (!videoEl || !track) return;
    // A fresh attempt gets a fresh retry budget (one auto-retry per track).
    failedRef.current = false;
    let instance = null as JASSUB | null;
    let cancelled = false;
    const create = (
      source: { subUrl: string } | { subContent: string; fonts: Uint8Array[] },
      fallbackFont?: Uint8Array | null,
      wasm?: Record<string, ArrayBuffer> | null,
    ) => {
      instance = new JASSUB({
        video: videoEl,
        ...source,
        workerUrl: local ? jassubLocalWorkerUrl : jassubWorkerUrl,
        wasmUrl: jassubWasmUrl,
        modernWasmUrl: jassubModernWasmUrl,
        // Downloaded playback brings its fonts as bytes; server font URLs would
        // be fetched by the worker, which fails offline.
        availableFonts: local
          ? fallbackFont ? { "liberation sans": fallbackFont } : {}
          : fallbackFont ? { ...fontsMap, "liberation sans": fallbackFont } : fontsMap,
        // ASS cue times are media-absolute; the video clock is timeline-relative
        // (resume/restart rebase). Without the offset every resumed session's
        // subs lag by the whole resume position. Read at creation and kept in
        // lockstep by the offset-sync effect below.
        timeOffset: timelineOffsetMs / 1000,
      });
      // The local worker waits for this before loading its wasm (null: fetch as usual).
      if (local) (instance as unknown as { _worker: Worker })._worker.postMessage({ hokagoFiles: wasm ?? null });
      watch(instance);
    };
    if (local) {
      void Promise.all([local.subContent(track.id), local.fonts(), loadDefaultFont(), loadWasmBytes()]).then(([text, fonts, fallback, wasm]) => {
        if (cancelled) return;
        // One line per attempt, so a "subs don't show offline" report says how far it got.
        console.info("[hokago subs] saved track", track.id, {
          bytes: text?.length ?? 0,
          dialogues: text?.match(/^Dialogue:/gm)?.length ?? 0,
          fonts: fonts.length,
          fallbackFont: !!fallback,
          wasm: !!wasm,
          online: navigator.onLine,
        });
        if (text) create({ subContent: text, fonts }, fallback, wasm);
        else onRenderFailed();
      });
    } else {
      create({ subUrl: `/media-files/${mediaFileId}/subtitle-tracks/${track.id}` });
    }
    return () => {
      cancelled = true;
      if (!instance) return;
      if (jassubRef.current === instance) jassubRef.current = null;
      // destroy() awaits `ready` — a rejected ready rejects destroy too, but
      // the canvas is removed synchronously first (the actual teardown), so
      // the swallow is the whole fix for that path.
      instance.destroy().catch(() => {});
    };
    // timelineOffsetMs / onRenderFailed deliberately excluded: offset changes
    // must not recreate the worker (the sync effect below owns it), and the
    // callback identity would churn the instance on every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [videoEl, track, mediaFileId, fontsMap, retryNonce, local]);

  function watch(instance: JASSUB) {
    jassubRef.current = instance;
    const t0 = performance.now();
    instance.ready.then(
      () => console.info(`[hokago subs] renderer ready in ${Math.round(performance.now() - t0)} ms`),
      (err: unknown) => console.warn("[hokago subs] renderer failed", err),
    );
    instance.ready.catch(() => {
      // `ready` resolves when the worker finished fetching the track + wasm;
      // a rejection kills rendering while the canvas silently stays on top of
      // the video. Retry once — worker/track fetches are transiently flaky
      // (API restart, first-hit warm-up) — then surface the failure.
      if (jassubRef.current !== instance) return; // superseded by a newer attempt
      if (failedRef.current) {
        onRenderFailed();
        return;
      }
      failedRef.current = true;
      setRetryNonce((n) => n + 1);
    });
  }

  // Keep JASSUB's offset in lockstep with restarts (seek / audio switch /
  // quality) — the field is read every rendered frame, so mutating the live
  // instance is enough; no recreation.
  useEffect(() => {
    const jassub = jassubRef.current;
    if (jassub && !jassub._destroyed) jassub.timeOffset = timelineOffsetMs / 1000;
  }, [timelineOffsetMs]);

  // JASSUB renders from requestVideoFrameCallback, which only fires on
  // PRESENTED frames. A big seek (especially past the buffered frontier) leaves
  // currentTime at the target while hls.js buffers — no frames present, so
  // JASSUB keeps rendering the stale pre-seek frame time for many seconds
  // ("subs show a scene from minutes ago"). Force a render at the seek target
  // the moment `seeking` fires so cues track where we actually are.
  useEffect(() => {
    if (!videoEl) return;
    const forceSeekRender = () => {
      // Read at event time: a local track's instance is created async, after
      // this effect ran; and a destroyed one must render nothing.
      const jassub = jassubRef.current;
      if (!jassub || jassub._destroyed) return;
      const last = jassub._lastDemandTime;
      void jassub.manualRender({
        mediaTime: videoEl.currentTime,
        width: videoEl.videoWidth || last?.width || 0,
        height: videoEl.videoHeight || last?.height || 0,
        expectedDisplayTime: performance.now(),
      });
    };
    videoEl.addEventListener("seeking", forceSeekRender);
    return () => videoEl.removeEventListener("seeking", forceSeekRender);
  }, [videoEl, track?.id]);
}
