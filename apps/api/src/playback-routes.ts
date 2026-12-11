import { execFileSync, execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { mkdir, open, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { Readable } from "node:stream";
import path from "node:path";
import { z } from "zod";

import { PrismaClient } from "@hokago/db";
import { decidePlaybackMethod, type PlaybackMethod } from "@hokago/ffmpeg/decision";
import {
  type DeviceProfile,
  type PlaybackCandidateInput,
  normalizeContainer,
  pickVideoEncoder,
  pickAudioEncoder,
  needsToneMap,
  HLS_SEGMENT_SECONDS,
} from "@hokago/ffmpeg/device-profile";
import { buildM3u8, buildTruncatedM3u8, buildFfmpegArgs, segmentForPosition } from "@hokago/ffmpeg/hls";
import { buildRemuxArgs, buildResumeInput, patchRemuxMehd } from "@hokago/ffmpeg/remux";
import { spawnFfmpeg, type RunningTranscode } from "@hokago/ffmpeg/spawn";
import { getHwaccel, reportHwFailure, type HwaccelState } from "@hokago/ffmpeg/hwaccel";
import { acquireGpuSlot, releaseGpuSlot } from "@hokago/queue";
import { broadcastPresence } from "./presence.js";
import { acquireTranscodeSlot, releaseTranscodeSlot } from "./transcode-slot.js";
import { configDir } from "./config.js";
import {
  StartPlaybackBody,
  StartPlaybackResponse,
  PlaybackSessionParams,
  SeekBody,
  SeekResponse,
  AudioTrackSwitchBody,
  AudioTrackSwitchResponse,
  QualitySwitchBody,
  QualitySwitchResponse,
  ErrorResponse,
} from "@hokago/contract/playback";
import type { ZodFastifyInstance } from "./fastify-zod.js";

function transcodeDir(sessionId: string): string {
  return path.join(configDir(), "transcode", sessionId);
}

interface LiveSession {
  transcode: RunningTranscode;
  outDir: string;
  mediaFile: { path: string; durationMs: number; bitrateKbps: number | null; videoCodec: string | null; bitDepth: number | null };
  method: "DIRECT_STREAM" | "REMUX" | "TRANSCODE";
  deviceProfile: DeviceProfile;
  currentSegmentFrom: number;
  /** Media sequence the current playlist.m3u8 was written with — seeks below this need a playlist rewrite. */
  playlistStartSegment: number;
  currentTranscodeJobId: string;
  /** Set while a restart is replacing this session's child — the old child's
   *  exit callback must not truncate the playlist the restart is about to
   *  write (the pid guard alone can't tell a killed-for-restart child apart
   *  from a legitimately terminated one: the map entry is stale until the
   *  restart completes). */
  restarting?: boolean;
  toneMap: boolean;
  subtitleBurnIn?: { streamIndex: number; bitmap: boolean };
  audioStreamIndex: number;
  /** Codec of the selected audio stream — drives REMUX copy-vs-encode. */
  audioCodec: string | null;
  /**
   * Raw codec name of the selected audio stream, untouched by
   * audioDecodeBroken — audioCodec above is nulled by remuxAudioCodec() once
   * the stream is flagged broken, so restartTranscode's every-restart
   * recheck must resolve from this instead: resolving from the already-
   * nulled audioCodec would keep it null forever even after the flag clears.
   */
  sourceAudioCodec: string | null;
  /** REMUX only: the live fragmented-MP4 output + where its timeline starts. */
  remux: { outFile: string; startMs: number; patched: boolean } | null;
  /**
   * Hardware acceleration state this session's transcode was (or is) running
   * with. Undefined = CPU. The object is the process-cached one — a runtime
   * failure mutates it to "none", so every later arg build (seeks, quality
   * switches) automatically stays on CPU without extra bookkeeping.
   */
  hwaccel?: HwaccelState;
}

// Each audio selection gets its own segment subdirectory — switching tracks
// mid-stream must never reuse (and silently overwrite with different audio
// content) segment files a player may still rewind into.
function audioOutDir(sessionId: string, audioStreamIndex: number): string {
  return path.join(transcodeDir(sessionId), `a${audioStreamIndex}`);
}

// Quality switches get their own subdirectory for the same reason as audio
// tracks: a player rewinding into the old resolution's segments must not
// get the new encode's content under the old segment numbers.
function qualityOutDir(sessionId: string, maxWidth: number, maxHeight: number): string {
  return path.join(transcodeDir(sessionId), `q${maxWidth}x${maxHeight}`);
}

// PGS/VOBSUB/DVBSUB are bitmap subtitle formats — burned in via ffmpeg's
// `overlay` filter (decodes the bitmap and composites it). Everything else is
// text, burned in via libass's `subtitles` filter.
const BITMAP_SUBTITLE_FORMATS = new Set(["PGS", "VOBSUB", "DVBSUB"]);

// Bounds the keyframe probe below so a wedged ffprobe (e.g. slow/stalled disk
// I/O) can't hang /playback/start forever — falls back to the raw position.
const KEYFRAME_PROBE_TIMEOUT_MS = 15_000;

// ffmpeg's `0:a:N` addresses the Nth AUDIO-type stream, not the absolute
// container stream index MediaStream.streamIndex stores — same conversion
// subtitleBurnIn already does for `si=N` above.
function relativeAudioIndex(streams: { type: string; streamIndex: number }[], absoluteIndex: number): number {
  return streams.filter((s) => s.type === "AUDIO" && s.streamIndex < absoluteIndex).length;
}

/**
 * Transcoding without caps encodes at full source resolution and default
 * bitrate — a 4K source pins every core for minutes. Defaults keep any
 * client, even one that sends an empty profile, at a sane 1080p / 8 Mbps
 * ceiling (ffmpeg's scale filter and -maxrate only ever cap, never upscale).
 */
function normalizeDeviceProfile(p: DeviceProfile): DeviceProfile {
  // Clamp, not just default: negative caps flow straight into ffmpeg's
  // scale/-maxrate args and kill the encode (or, with -1 auto-resolution,
  // silently blow past the ceiling). Bounds are generous — the caps only
  // ever *cap* output, and every real client sits well inside them.
  const clamp = (v: number | undefined, lo: number, hi: number, dflt: number): number =>
    Math.min(hi, Math.max(lo, v ?? dflt));
  return {
    ...p,
    maxWidth: clamp(p.maxWidth, 64, 7680, 1920),
    maxHeight: clamp(p.maxHeight, 64, 4320, 1080),
    maxVideoBitrateKbps: clamp(p.maxVideoBitrateKbps, 200, 100_000, 8000),
  };
}

const db = new PrismaClient();
const liveSessions = new Map<string, LiveSession>();
// Guards the /quality route's DIRECT_PLAY→first-transcode spawn: two
// near-simultaneous requests for the same session both read `!live` as true
// before either has written liveSessions, and would otherwise both spawn an
// ffmpeg + acquire a slot — only one wins the liveSessions.set() below,
// orphaning the other's process and slot forever.
const pendingQualitySpawns = new Set<string>();

async function buildCandidateInput(
  mediaFileId: string,
  subtitleTrackId?: string,
  audioStreamIndex?: number,
): Promise<{
  input: PlaybackCandidateInput;
  path: string;
  durationMs: number;
  bitrateKbps: number | null;
  subtitleBurnIn?: { streamIndex: number; bitmap: boolean };
  relativeAudioIndex: number;
} | null> {
  const mediaFile = await db.mediaFile.findUnique({
    where: { id: mediaFileId },
    include: { streams: true, subtitleTracks: true },
  });
  if (!mediaFile) return null;

  const videoStream = mediaFile.streams.find((s) => s.type === "VIDEO");
  // The selected audio stream's codec drives the DIRECT_PLAY/DIRECT_STREAM/
  // TRANSCODE decision — picking a non-default track with an
  // incompatible codec must be able to force a remux/transcode same as the
  // default track would.
  const audioStream =
    (audioStreamIndex !== undefined
      ? mediaFile.streams.find((s) => s.type === "AUDIO" && s.streamIndex === audioStreamIndex)
      : undefined) ??
    mediaFile.streams.find((s) => s.type === "AUDIO" && s.isDefault) ??
    mediaFile.streams.find((s) => s.type === "AUDIO");
  const subtitleTrack = subtitleTrackId
    ? mediaFile.subtitleTracks.find((t) => t.id === subtitleTrackId)
    : undefined;

  // External sidecar tracks have no embedded stream index to reference from
  // an ffmpeg filtergraph — burn-in wiring below only covers embedded tracks.
  //
  // ffmpeg's `0:s:N` / subtitles filter `si=N` both address the Nth stream of
  // that TYPE, not the absolute container stream index SubtitleTrack.streamIndex
  // stores (same convention MediaStream.streamIndex uses) — has to be converted
  // by counting subtitle-type streams that precede it.
  const subtitleBurnIn =
    subtitleTrack?.requiresBurnIn && subtitleTrack.streamIndex !== null
      ? {
          streamIndex: mediaFile.streams.filter(
            (s) => s.type === "SUBTITLE" && s.streamIndex < subtitleTrack.streamIndex!,
          ).length,
          bitmap: BITMAP_SUBTITLE_FORMATS.has(subtitleTrack.format),
        }
      : undefined;

  return {
    input: {
      container: normalizeContainer(mediaFile.container ?? ""),
      videoCodec: videoStream?.codec ?? null,
      bitDepth: videoStream?.bitDepth ?? null,
      audioCodec: audioStream?.codec ?? null,
      width: videoStream?.width ?? null,
      height: videoStream?.height ?? null,
      bitrateKbps: mediaFile.bitrate ? Math.round(mediaFile.bitrate / 1000) : null,
      isHdr: videoStream?.hdrMeta !== null && videoStream?.hdrMeta !== undefined,
      subtitleRequiresBurnIn: subtitleTrack?.requiresBurnIn ?? false,
      audioKnownBroken: mediaFile.audioDecodeBroken,
      videoKnownBroken: mediaFile.videoDecodeBroken,
    },
    path: mediaFile.path,
    durationMs: mediaFile.durationMs ?? 0,
    bitrateKbps: mediaFile.bitrate ? Math.round(mediaFile.bitrate / 1000) : null,
    subtitleBurnIn,
    relativeAudioIndex: audioStream ? relativeAudioIndex(mediaFile.streams, audioStream.streamIndex) : 0,
  };
}

/**
 * REMUX copies audio verbatim when the codec name is MP4-safe (buildRemuxArgs'
 * own MP4_SAFE_AUDIO check) — a source a client already reported as
 * undecodable (audioKnownBroken) must never take that path, since a copy
 * reproduces the exact same broken bitstream. `null` is what makes
 * buildRemuxArgs fall through to its re-encode branch regardless of codec
 * name; storing it on the live session also keeps every later seek/audio
 * restart re-encoding without re-checking the flag.
 */
function remuxAudioCodec(input: Pick<PlaybackCandidateInput, "audioCodec" | "audioKnownBroken">): string | null {
  return input.audioKnownBroken ? null : input.audioCodec;
}

/** Segment index for a wall-clock position — same count as the advertised playlist. */
function segmentFor(positionMs: number, durationMs: number): number {
  return segmentForPosition(positionMs, durationMs, HLS_SEGMENT_SECONDS);
}

/** Resume position from PlaybackState — only when genuinely mid-way (not finished, not just-started). */
async function resumePositionMs(profileId: string, mediaItemId: string, durationMs: number): Promise<number> {
  const state = await db.playbackState.findUnique({
    where: { profileId_mediaItemId: { profileId, mediaItemId } },
  });
  if (!state || state.watched || durationMs <= 0) return 0;
  // A stored duration that disagrees with the actual file is garbage from a
  // stream-relative report (older heartbeats sent the *remaining* time, so
  // resumed sessions persisted hours-in positions). Treat the row as fresh
  // and heal it — resume must never land mid-file on a phantom position.
  if (state.durationMs != null && Math.abs(state.durationMs - durationMs) > 60_000) {
    await db.playbackState.update({
      where: { profileId_mediaItemId: { profileId, mediaItemId } },
      data: { positionMs: 0, durationMs },
    });
    return 0;
  }
  if (state.positionMs < 30_000) return 0;
  return Math.min(state.positionMs, Math.max(0, durationMs - 30_000));
}

/**
 * The keyframe ffmpeg's fast input seek (`-ss`) lands on for a target: the
 * last keyframe at-or-before it. REMUX-only now: copy mode can only begin at
 * a keyframe packet, and the mp4 muxer normalizes the output timeline to 0,
 * so REMUX streams start at exactly this keyframe's media time and the
 * reported startMs equals the browser's actual timeline origin. TRANSCODE no
 * longer uses the value as its origin — it accurate-seeks to the exact
 * target (see probeTranscodeSeek) — but still needs it as the input-seek
 * anchor (see below). Bounded read keeps the scan to the resume position.
 * Async: an ffprobe of a long file can take seconds, and a synchronous spawn
 * would freeze the whole API. Null on any probe failure (or an empty
 * keyframe list, e.g. a target before the file's first keyframe) — callers
 * fall back to their legacy paths.
 */
async function keyframeAtOrBeforeMs(path: string, positionMs: number): Promise<number | null> {
  if (positionMs <= 0) return 0;
  try {
    const out = await new Promise<string>((resolve, reject) => {
      execFile(
        "ffprobe",
        [
          "-v",
          "error",
          "-select_streams",
          "v:0",
          "-skip_frame",
          "nokey",
          "-show_entries",
          "frame=pts_time",
          "-of",
          "csv=p=0",
          "-read_intervals",
          `%${positionMs / 1000}`,
          path,
        ],
        { maxBuffer: 16 * 1024 * 1024, timeout: KEYFRAME_PROBE_TIMEOUT_MS },
        (err, stdout) => (err ? reject(err) : resolve(stdout)),
      );
    });
    let last: number | null = null;
    for (const line of out.trim().split("\n")) {
      const t = Number(line);
      if (!Number.isNaN(t) && (last === null || t > last)) last = t;
    }
    // Floor, never round: a rounded-up anchor (59.9996 → 60000) combined with
    // an omitted post-input seek would start the stream early while reporting
    // the exact target — the same drift class probeTranscodeSeek exists to kill.
    return last === null ? null : Math.floor(last * 1000);
  } catch {
    // Probe failure — caller falls back (REMUX: requested position with a
    // legacy -ss remux; TRANSCODE: legacy seek split).
    return null;
  }
}

/**
 * Input-seek anchor for a TRANSCODE start/restart at an exact media target.
 *
 * buildFfmpegArgs' legacy split (`-ss (target-30s)` before `-i`, `-ss 30s`
 * after) measures the accurate seek from wherever the input seek *actually
 * lands — the nearest seek point at-or-before (target-30s), not that value
 * itself — so the stream starts up to a full keyframe gap early while the
 * server still reports the exact target (verified live: dual-seek content
 * differs from single-seek content on a sparse-keyframe MKV). Subs, clock,
 * and heartbeats all drift by the gap, and the segment grid misaligns with
 * the content (the "tiny forward skip" + sub desync on complex MKVs).
 *
 * Instead, anchor the input seek on the probed keyframe at-or-before the
 * target itself: the demuxer lands exactly there, and the remainder
 * (target - keyframe, usually seconds) decodes forward to the frame-exact
 * target — faster than the legacy 30s decode-forward AND exact. Returns
 * undefined when exactness isn't available (probe failure, or a pathological
 * >30s keyframe gap where bounded latency wins over exactness) so callers
 * keep the legacy split.
 */
async function probeTranscodeSeek(path: string, targetMs: number): Promise<number | undefined> {
  if (targetMs <= 0) return undefined;
  const keyframeMs = await keyframeAtOrBeforeMs(path, targetMs);
  if (keyframeMs === null) return undefined;
  if (targetMs - keyframeMs > 30_000) return undefined;
  return keyframeMs;
}

/**
 * Playlist replacement must be atomic — the playlist route reads the file
 * concurrently, and a torn in-place write would break hls.js parsing.
 * rename() within the same directory is atomic on POSIX.
 */
async function writePlaylistAtomically(outDir: string, body: string): Promise<void> {
  const file = path.join(outDir, "playlist.m3u8");
  const tmp = `${file}.tmp`;
  await writeFile(tmp, body);
  await rename(tmp, file).catch(async (err) => {
    // Keep the tmp file from masking future writes on rename failure.
    await rm(tmp, { force: true }).catch(() => {});
    throw err;
  });
}

const TAIL_POLL_MS = 100;
const TAIL_CHUNK_BYTES = 1024 * 1024;

/**
 * Follows a file ffmpeg is still writing — reads whatever's on disk, and once
 * it catches up to the current end, polls briefly and keeps reading instead
 * of ending the stream, like `tail -f`. Lets the REMUX route stream a
 * growing fragmented-mp4 to the player as it's produced instead of blocking
 * the whole request until the copy finishes: `+empty_moov+frag_keyframe` (see
 * buildRemuxArgs) is what makes the file playable before it's complete —
 * this is the piece that was missing to actually use that. `isAlive` reports
 * whether the producing child is still expected to write more; once it
 * returns false and there's nothing left on disk to read, the stream ends
 * normally. Retries ENOENT (the route may start following before ffmpeg has
 * even opened the output file) as long as the producer is still alive.
 */
class GrowingFileStream extends Readable {
  private fd: FileHandle | null = null;
  private position = 0;
  private stopped = false;

  constructor(
    private readonly filePath: string,
    private readonly isAlive: () => boolean,
  ) {
    super();
  }

  // Exactly one push() (data or null) per _read() call, always as the last
  // thing it does before returning — push() can synchronously trigger
  // another _read() call when the consumer wants more, and looping past a
  // push inside the same invocation would race that re-entrant call against
  // this one's own `position`/`fd` state. Waiting (no data yet, producer
  // still alive) is safe to loop on since nothing has been pushed yet.
  override async _read(): Promise<void> {
    try {
      while (!this.fd) {
        if (this.stopped) return;
        try {
          this.fd = await open(this.filePath, "r");
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== "ENOENT" || !this.isAlive()) throw err;
          await new Promise((r) => setTimeout(r, TAIL_POLL_MS));
        }
      }
      for (;;) {
        if (this.stopped) return;
        const buf = Buffer.alloc(TAIL_CHUNK_BYTES);
        const { bytesRead } = await this.fd.read(buf, 0, buf.length, this.position);
        if (bytesRead > 0) {
          this.position += bytesRead;
          this.push(buf.subarray(0, bytesRead));
          return;
        }
        if (!this.isAlive()) {
          this.push(null);
          return;
        }
        await new Promise((r) => setTimeout(r, TAIL_POLL_MS));
      }
    } catch (err) {
      this.destroy(err as Error);
    }
  }

  override _destroy(err: Error | null, callback: (error?: Error | null) => void): void {
    this.stopped = true;
    if (this.fd) void this.fd.close().finally(() => callback(err));
    else callback(err);
  }
}

async function killSessionTranscode(sessionId: string): Promise<void> {
  const live = liveSessions.get(sessionId);
  if (!live) return;
  liveSessions.delete(sessionId);
  if (live.transcode.child.exitCode === null && live.transcode.child.signalCode === null) {
    live.transcode.child.kill("SIGKILL");
  }
  // NB: the transcode slot is released by the child's exit callback
  // (spawnFfmpeg), never here — SIGKILLing a live child fires it, and an
  // already-dead child's callback already ran. An explicit release here
  // would double-release when waiters are queued, bypassing the cap.
  await db.transcodeJob.update({
    where: { id: live.currentTranscodeJobId },
    data: { state: "CANCELLED", endedAt: new Date() },
  });
}

/**
 * Ends a playback session: kills its ffmpeg child (if any), frees its
 * transcode slot, marks the PlaybackSession ended — and deletes the session's
 * transcode files (a 24-minute 8 Mbps episode is ~1.4 GB of segments). Called
 * by the /stop route, the idle reaper, and shutdown — without this, every
 * watched title leaves its full transcode on disk forever.
 *
 * The `endedAt` write happens *before* killSessionTranscode's
 * liveSessions.delete(), not after — with killSessionTranscode first (the
 * order this used to run in), there was a real window where liveSessions was
 * already gone but the DB still read endedAt: null, long enough for a
 * concurrent restart's own guarded write (commitOrCancelRestart's
 * `where: { endedAt: null }`) to land, succeed, and call liveSessions.set()
 * for a session this function was about to delete the transcode directory
 * out from under — the production-confirmed failure mode this whole guarded-
 * commit pattern exists for.
 *
 * This reorder doesn't make the two writes atomic with each other (they're
 * two separate statements, not one transaction) — a restart's write can still
 * occasionally win the race and resurrect liveSessions for a moment. What it
 * guarantees is that killSessionTranscode always runs immediately after *this
 * function's own* endedAt write lands, so any such resurrection is
 * immediately un-done by this same call rather than left permanently
 * orphaned pointing at a directory about to be deleted. The DB write ending
 * up unconditionally correct either way is what actually matters here.
 */
export async function stopSession(sessionId: string): Promise<void> {
  await db.playbackSession.updateMany({
    where: { id: sessionId, endedAt: null },
    data: { endedAt: new Date() },
  });
  await killSessionTranscode(sessionId);
  await rm(transcodeDir(sessionId), { recursive: true, force: true });
}

/** Marks a session dead *without* killing anything the caller is about to replace. */
async function cancelCurrentJob(sessionId: string): Promise<void> {
  const live = liveSessions.get(sessionId);
  if (!live) return;
  await db.transcodeJob.update({
    where: { id: live.currentTranscodeJobId },
    data: { state: "CANCELLED", endedAt: new Date() },
  });
}

/**
 * Commits a restart's DB write gated on the session still being live — mirrors
 * the guarded-updateMany pattern the first-spawn quality-switch branch already
 * uses. A /stop landing while a seek/audio-track/quality restart is mid-flight
 * marks the row endedAt and tears down liveSessions, but the restart already
 * in flight has no way to see that until it's done spawning; committing
 * unconditionally would resurrect a live entry for a session that's actually
 * dead. On a lost race, kill the just-spawned child (its own exit callback
 * releases the slot) and mark its job cancelled instead of leaving it running
 * unowned, then report the same 503 the caller already uses for a busy slot.
 *
 * Also re-checks liveSessions itself, not just the DB row — the two aren't
 * updated atomically together. A /stop can run to completion (delete the
 * liveSessions entry, kill the *old* child, rm the transcode dir) in the gap
 * between this function's dbUpdate() call committing and its continuation
 * resuming; the DB write alone would still report success, and the caller's
 * unconditional liveSessions.set() right after this returns would resurrect
 * an entry pointing a live child at a directory that no longer exists —
 * exactly the class of bug this whole guarded-commit pattern exists to close,
 * just moved from the DB layer to the in-memory one. Mirrors the identical
 * check attemptHwFallback already does before its own liveSessions.set().
 */
async function commitOrCancelRestart(
  sessionId: string,
  transcode: RunningTranscode,
  jobId: string,
  dbUpdate: () => Promise<{ count: number }>,
): Promise<boolean> {
  const commit = await dbUpdate();
  if (commit.count > 0 && liveSessions.has(sessionId)) return true;
  if (transcode.child.exitCode === null && transcode.child.signalCode === null) {
    transcode.child.kill("SIGKILL");
  }
  await db.transcodeJob.update({ where: { id: jobId }, data: { state: "CANCELLED", endedAt: new Date() } });
  return false;
}

/**
 * Records a job's terminal state — unless a cancel path already marked it
 * CANCELLED. The exit callback races the cancel (the SIGKILL fires the
 * callback after cancelCurrentJob wrote CANCELLED) and would otherwise
 * clobber the deliberate CANCELLED with a spurious FAILED.
 */
async function setTranscodeJobTerminal(
  jobId: string,
  state: "DONE" | "FAILED",
  lastError: string | null,
): Promise<void> {
  await db.transcodeJob.updateMany({
    where: { id: jobId, state: { not: "CANCELLED" } },
    data: { state, endedAt: new Date(), lastError },
  });
}

/**
 * Rewrites a session's HLS playlist to only the segments that actually exist
 * on disk, once its ffmpeg child has exited. The up-front VOD playlist
 * advertises the whole future; if the encoder died mid-file, the unwritten
 * tail would have clients retry segment-N forever and stall at the last
 * surviving segment's boundary. (A natural full-file completion writes every
 * segment, so this is a no-op shape-wise then.) Guarded: only when the
 * exited pid is still this session's live child — a restart's old child
 * exiting after its successor started must not clobber the new playlist.
 */
/** Highest segment index a session's outDir has on disk (mirrors what the
 *  segment muxer promises: segment-N.ts files). -1 when nothing was written. */
async function lastWrittenSegment(outDir: string): Promise<number> {
  let last = -1;
  try {
    for (const entry of await readdir(outDir)) {
      const m = /^segment-(\d+)\.ts$/.exec(entry);
      if (m) last = Math.max(last, Number(m[1]));
    }
  } catch {
    return -1; // dir already cleaned (stopSession) — nothing to enumerate
  }
  return last;
}

async function truncatePlaylistOnExit(
  sessionId: string,
  pid: number,
  outDir: string,
  durationMs: number,
  startSegment: number,
): Promise<void> {
  const live = liveSessions.get(sessionId);
  if (!live || live.method === "REMUX" || live.restarting || live.transcode.pid !== pid) return;
  const lastSegment = await lastWrittenSegment(outDir);
  // lastSegment -1 → buildTruncatedM3u8 emits an empty playlist (ENDLIST
  // only) so the player errors out loudly instead of wedging on missing
  // segments — the hw fallback below rewrites the full promise before the
  // client ever refetches, so this only bites a genuinely dead session.
  const body = buildTruncatedM3u8(durationMs, HLS_SEGMENT_SECONDS, startSegment, lastSegment);
  await writePlaylistAtomically(outDir, body).catch(() => {});
}

/**
 * Immich-style fail-soft: when a transcode that was running with hardware
 * acceleration dies non-zero, disable hw for the process and respawn the
 * session's encoder on CPU, continuing from the last written segment — the
 * client's already-fetched VOD playlist keeps promising the same segment
 * numbers, so playback resumes seamlessly (no client involvement, no reload).
 * Fires only for genuine failures (exit code ≠ 0 — kills are signalled and
 * skipped), only once per session (the shared hw state is now "none", and
 * the session entry's hwaccel is cleared), and only for TRANSCODE (REMUX
 * never touches the GPU). Nothing written yet resumes at segment 0.
 */
async function attemptHwFallback(sessionId: string, outDir: string): Promise<void> {
  const live = liveSessions.get(sessionId);
  if (!live || live.restarting || live.method !== "TRANSCODE" || !live.hwaccel || live.hwaccel.method === "none") return;
  reportHwFailure(live.hwaccel.method, `transcode for session ${sessionId} exited non-zero`);

  const lastSegment = await lastWrittenSegment(outDir);
  const targetMs = (lastSegment + 1) * HLS_SEGMENT_SECONDS * 1000;
  let restarted: Awaited<ReturnType<typeof restartTranscode>>;
  try {
    restarted = await restartTranscode(sessionId, live, targetMs);
  } catch (e) {
    // The session is left truncated at the last written segment (the
    // playlist rewrite below never ran) — the client stops at the surviving
    // boundary and can reload. Never let a respawn hiccup take the API down.
    console.warn(`hwaccel: CPU fallback restart for session ${sessionId} failed: ${String(e).slice(0, 300)}`);
    return;
  }
  if ("cancelled" in restarted) return;
  const { transcode, jobId, startMs, segmentFrom } = restarted;

  // Undo the truncate that just ran: the respawned encoder continues the
  // original full-VOD promise from the new anchor segment.
  const playlist = buildM3u8(live.mediaFile.durationMs, HLS_SEGMENT_SECONDS, segmentFrom);
  await writePlaylistAtomically(outDir, playlist).catch(() => {});

  // /stop can race this background respawn the same way it races the
  // client-facing restart routes — restartTranscode's own liveSessions.has()
  // check only covers up to the point it returned; a stop landing in the
  // narrow window between that and here would otherwise get silently
  // resurrected by the unconditional set() below.
  if (!liveSessions.has(sessionId)) {
    if (transcode.child.exitCode === null && transcode.child.signalCode === null) transcode.child.kill("SIGKILL");
    return;
  }

  liveSessions.set(sessionId, {
    ...live,
    transcode,
    currentSegmentFrom: segmentFrom,
    playlistStartSegment: segmentFrom,
    currentTranscodeJobId: jobId,
    hwaccel: undefined,
  });
  console.warn(`hwaccel: session ${sessionId} fell back to CPU transcode from segment ${segmentFrom} (startMs ${startMs})`);
}

// A real viewer is waiting on /start or a quality switch to respond — worth
// a modest wait for the GPU budget, but not the full 60s the transcode slot
// itself allows (that's about queueing behind other *live* sessions; this is
// about a background sweep that should yield quickly, not block a request).
const GPU_SLOT_WAIT_MS = 8_000;
// A seek/audio-track/quality-switch restart runs while restartTranscode's own
// `restarting` mutex is held (see its own comment) — every OTHER request for
// this session (a second seek, a stop) gets an immediate 503 until this
// function returns, and the client's retry budget for that 503 (WatchPage.tsx's
// pumpRestart, maxRetries: 1 on the audio-track/quality-switch call sites)
// was never sized to outlast a wait anywhere near GPU_SLOT_WAIT_MS. A restart
// is also a live, latency-sensitive user action (a seek should feel
// near-instant) in a way /start's initial wait isn't — so it gets a much
// shorter budget than a first spawn does, trading a bit of GPU-budget
// precision for not reintroducing the "seeking sometimes doesn't work"
// symptom this whole PR exists to fix.
const GPU_SLOT_WAIT_MS_RESTART = 1_500;

/**
 * Resolves the hwaccel state a TRANSCODE spawn should actually use, claiming
 * a slot in the cross-process GPU budget shared with apps/worker's background
 * trickplay/artwork sweeps (see @hokago/queue's acquireGpuSlot). Used for both
 * a session's first spawn (default `waitMs`) and every restart thereafter
 * (restartTranscode passes GPU_SLOT_WAIT_MS_RESTART instead) — a restart
 * spawns a genuinely new ffmpeg process, so it needs its own claim just like
 * a first spawn does; nothing carries an earlier claim forward.
 *
 * On a lost race (no slot within `waitMs`), degrades to a CPU-only copy of
 * the state for this session's entire lifetime rather than blocking further
 * — simpler and safer than re-deciding per restart: attemptHwFallback's own
 * gate already treats a CPU-decided session as "nothing to fall back from,"
 * so this must never look hw-active without actually holding a slot for it.
 */
async function resolveHwaccelForSpawn(
  hwaccel: HwaccelState,
  waitMs: number = GPU_SLOT_WAIT_MS,
): Promise<{ hwaccel: HwaccelState; gpuSlot: string | null }> {
  if (hwaccel.method === "none") return { hwaccel, gpuSlot: null };
  // A 10-bit HEVC source used to corrupt on nvenc (see packages/ffmpeg/src/hls.ts's
  // nvenc10BitHevcSource/nvencCuvidWorkaround — the real, hardware-verified
  // fix lives there, in buildFfmpegArgs, which has the codec/tone-map/
  // subtitle-burn-in context needed to pick the right decode strategy and
  // encoder fallback together). This function only decides the GPU-slot
  // budget claim, not whether hw is safe for the source — that's still
  // "nvenc" here on purpose so pickVideoEncoder keeps choosing nvenc for the
  // common case buildFfmpegArgs now handles correctly.
  const gpuSlot = await acquireGpuSlot(waitMs);
  // A shallow copy, not the shared getHwaccel()/reportHwFailure() singleton
  // reference — LiveSession.hwaccel gets stored long-term (until this
  // session's next restart), and reportHwFailure mutates that singleton
  // *in place*. Storing the live reference here would mean a sibling
  // session's later, unrelated hw failure retroactively (and silently)
  // flips this session's own bookkeeping to method:"none" too, even though
  // nothing about THIS session's already-spawned, still-running process
  // changed — and attemptHwFallback's gate (`live.hwaccel.method === "none"`
  // means "nothing to fall back from") would then wrongly skip this
  // session's own genuine CPU-fallback recovery the next time its child
  // happens to exit non-zero, for any reason, during that window.
  if (gpuSlot !== null) return { hwaccel: { ...hwaccel }, gpuSlot };
  return {
    hwaccel: { ...hwaccel, method: "none", device: null, note: "GPU session budget exhausted — using CPU for this session" },
    gpuSlot: null,
  };
}

/**
 * Spawns a session's first ffmpeg child and records its TranscodeJob. The
 * caller already holds the transcode slot (released here when the child
 * exits) and is responsible for the outDir, HLS playlist, and liveSessions
 * entry. Shared by /start and the quality route's DIRECT_PLAY→TRANSCODE
 * fallback, so both legs record jobs the same way.
 */
async function spawnTranscodeJob(
  sessionId: string,
  mediaFileId: string,
  method: "REMUX" | "TRANSCODE",
  profile: DeviceProfile,
  args: string[],
  segmentFrom: number,
  outDir: string,
  durationMs: number,
  input?: Readable,
  hwaccel?: HwaccelState,
  gpuSlot?: string | null,
): Promise<{ transcode: RunningTranscode; jobId: string }> {
  const job = await db.transcodeJob.create({
    data: {
      sessionId,
      mediaFileId,
      method,
      deviceProfile: profile as object,
      state: "RUNNING",
      segmentFrom,
      startedAt: new Date(),
    },
  });

  const transcode = spawnFfmpeg(args, (result) => {
    // The slot guards live ffmpeg *processes* — release it the moment the
    // child exits (finished a whole file, died, or was killed). Without
    // this, every finished transcode pins a slot forever and later
    // sessions queue behind ghosts until /stop or the 5-minute reaper.
    releaseTranscodeSlot();
    if (gpuSlot) void releaseGpuSlot(gpuSlot);
    void setTranscodeJobTerminal(job.id, result.code === 0 ? "DONE" : "FAILED", result.code === 0 ? null : result.stderr.slice(0, 2000))
      .catch((e) => console.warn(`failed to persist transcode job ${job.id} terminal state: ${e.message}`));
    void (async () => {
      // This runs off the request stack — a throw here is an unhandled
      // rejection, which by default takes the whole API process down (the
      // "crashed the server" report: a db blip while respawning hw→CPU
      // after a failed transcode). Everything below is best-effort recovery;
      // log and keep serving.
      try {
        await truncatePlaylistOnExit(sessionId, transcode.pid, outDir, durationMs, segmentFrom);
        // A real (non-signalled) hw-transcode failure gets one CPU retry —
        // after this the session either runs software or dies for real.
        if (result.code !== 0 && hwaccel) await attemptHwFallback(sessionId, outDir);
      } catch (e) {
        console.warn(`session ${sessionId}: post-exit fallback failed: ${String(e).slice(0, 300)}`);
      }
    })();
  }, input);
  // Best-effort — see the identical comment in restartTranscode: letting this
  // throw would lose the only reference to `transcode` at this call site (the
  // caller's catch only has releaseTranscodeSlot() to fall back on), and this
  // child's own exit callback above already releases that same slot once —
  // a second manual release would over-credit the semaphore, and the child
  // itself would run untracked and unreapable (no persisted pid).
  await db.transcodeJob
    .update({ where: { id: job.id }, data: { pid: transcode.pid } })
    .catch((e) => console.warn(`transcode job ${job.id}: failed to persist pid ${transcode.pid}: ${String(e).slice(0, 200)}`));
  return { transcode, jobId: job.id };
}

async function restartTranscode(
  sessionId: string,
  live: LiveSession,
  targetMs: number,
  overrides?: { profile?: DeviceProfile; method?: "REMUX" | "TRANSCODE" },
): Promise<
    | {
        transcode: RunningTranscode;
        jobId: string;
        startMs: number;
        segmentFrom: number;
        remuxOutFile: string | null;
        hwaccel: HwaccelState | undefined;
      }
    | { cancelled: true }
  > {
  // Mark the session as restarting *before* the kill: the old child's exit
  // callback runs during the kill-await below, while the map still holds the
  // old entry — without the flag its truncatePlaylistOnExit would rewrite the
  // playlist the caller is about to replace (pid guard can't tell it apart).
  //
  // Also doubles as a mutex: `restarting` was previously cosmetic (only read
  // by truncatePlaylistOnExit/attemptHwFallback to skip a stale child), so
  // two overlapping restarts for the same session (e.g. a double seek) both
  // passed this point, both killed the same old child, and both spawned a
  // fresh ffmpeg — for REMUX both write into the same outDir (see the
  // per-restart remux filename below) and for TRANSCODE both write
  // `segment-N.ts` under the *same* unchanged outDir with colliding names.
  // Bailing out here when a restart is already in flight closes that gap.
  const current = liveSessions.get(sessionId);
  if (current?.restarting) return { cancelled: true };
  if (current) liveSessions.set(sessionId, { ...current, restarting: true });

  // The ffmpeg child may have already finished on its own (e.g. it reached
  // the end of the file) before this restart arrived — `exit` only ever fires
  // once, so attaching a listener after the fact would hang forever.
  if (live.transcode.child.exitCode === null && live.transcode.child.signalCode === null) {
    await new Promise<void>((resolve) => {
      live.transcode.child.once("exit", () => resolve());
      live.transcode.child.kill("SIGKILL");
    });
  }
  // The dead child's exit callback already released its slot (see start
  // route) — take a fresh one for the replacement process. The kill above
  // resolves on 'exit', so the release has deterministically run by now.
  if (!(await acquireTranscodeSlot())) {
    // Restore the entry without the flag so future natural exits truncate.
    if (liveSessions.has(sessionId)) liveSessions.set(sessionId, live);
    return { cancelled: true };
  }
  // Torn down (stop/reap) while the old child was being killed — don't
  // orphan a fresh ffmpeg for a dead session.
  if (!liveSessions.has(sessionId)) {
    releaseTranscodeSlot();
    return { cancelled: true };
  }
  // The slot is released by the new child's exit callback — until one is
  // spawned, any failure below must release it or the slot leaks forever
  // (a phantom: the wakeup logic in spawnTeardown can't recover what never
  // had a process).
  // Declared outside the try so the catch below can release it too — a
  // const inside the try block wouldn't be visible there.
  let gpuSlot: string | null = null;
  try {
    const profile = overrides?.profile ?? live.deviceProfile;
    // The live entry's *method* is the source of truth; the quality route
    // forces method via overrides (REMUX→TRANSCODE→REMUX round trips leave
    // live.remux null from the TRANSCODE leg — consulting it here would
    // silently start a transcode and report REMUX).
    const isRemux = (overrides?.method ?? live.method) === "REMUX";
    // The stream origin must equal the client's reported offset exactly, or
    // sub/clock sync drifts. REMUX fast-seeks and can only start at the probed
    // keyframe (up to KEYFRAME_PROBE_TIMEOUT_MS on a slow disk); TRANSCODE
    // accurate-seeks to the raw target, anchored on its own probed keyframe
    // (see probeTranscodeSeek) so the input seek lands exactly and the
    // remainder decodes forward frame-exact. Run alongside the
    // session lookup below — neither depends on the other's result, and the
    // lookup is needed regardless of isRemux, so serializing them just adds
    // the probe's latency onto every restart for no reason.
    // Folded into one query: the audioDecodeBroken re-check below only needs
    // to run on a REMUX restart, but the session row itself is needed either
    // way, so pulling the flag along via `include` costs nothing extra on
    // the TRANSCODE/non-decide paths that used to skip the separate lookup.
    const [seekAnchor, playbackSessionRow] = await Promise.all([
      isRemux
        ? keyframeAtOrBeforeMs(live.mediaFile.path, targetMs)
        : probeTranscodeSeek(live.mediaFile.path, targetMs),
      db.playbackSession.findUniqueOrThrow({
        where: { id: sessionId },
        include: { mediaFile: { select: { audioDecodeBroken: true } } },
      }),
    ]);
    // REMUX origin is the probed keyframe (legacy -ss when the probe failed);
    // TRANSCODE origin is always the raw target — exact by construction once
    // the input seek is anchored (fastSeekMs), legacy-split otherwise.
    const startMs = isRemux ? (seekAnchor ?? targetMs) : targetMs;
    const fastSeekMs = isRemux ? undefined : (seekAnchor ?? undefined);
    const segmentFrom = Math.floor(startMs / 1000 / HLS_SEGMENT_SECONDS);
    // A concurrent session on the same file (watch-party) can flip
    // audioDecodeBroken after this session last spawned — re-check on every
    // restart instead of trusting the cached resolved audioCodec, or a
    // seek/quality/hw-fallback respawn can copy the now-known-broken
    // bitstream straight through. Must resolve from sourceAudioCodec (the
    // raw codec name), not live.audioCodec — the latter is already the
    // *resolved* value and gets nulled once broken, so re-resolving from it
    // would keep it null forever even after the flag clears.
    const audioCodec = isRemux
      ? remuxAudioCodec({
          audioCodec: live.sourceAudioCodec,
          audioKnownBroken: playbackSessionRow.mediaFile.audioDecodeBroken,
        })
      : live.sourceAudioCodec;
    // Resume via a piped stub (header + tail from the exact keyframe cluster):
    // the container seek table lies (Cue → different keyframe than the bitstream
    // probe), so -ss on mkv would start at a different media time than startMs
    // and subs drift. Falls back to the legacy -ss remux when probing fails.
    const resumeInput = isRemux ? await buildResumeInput(live.mediaFile.path, startMs) : null;
    // A fresh, uniquely-named file per restart, not a fixed "stream.mp4" —
    // every restart (seek, audio-switch, quality-switch) kills the old ffmpeg
    // and spawns a new one with `-y`, which truncates-in-place on open. A
    // seek-restart keeps outDir unchanged (audio/quality switches move to a
    // fresh per-track/per-quality dir instead), so a fixed filename there had
    // the new child truncate the exact file a client's in-flight range
    // request could be mid-read on — an abrupt short-read/corruption to
    // whatever <video> element was mid-buffer. A unique name per restart
    // means an old, already-exited generation is only ever read (and
    // mehd-patched) after its own writer has fully exited, never overwritten
    // by a later one — the caller swaps the live session's remux.outFile to
    // this new path and best-effort deletes the previous generation once the
    // swap lands (still-open reads against it keep working on POSIX either way).
    const remuxOutFile = isRemux ? path.join(live.outDir, `stream-${randomUUID()}.mp4`) : null;
    // A restart spawns a genuinely new ffmpeg process, so it needs its own
    // claim on the cross-process GPU budget just like a first spawn does —
    // the old child's exit (awaited above) already released whatever slot
    // *it* held; nothing carries that forward automatically.
    //
    // The candidate is a *fresh* getHwaccel() read, not live.hwaccel — with
    // GPU_SLOT_WAIT_MS_RESTART cut down to 1.5s (a restart's own mutex-hold
    // concern), a single lost slot race is a real, likely event under
    // contention, not a rare one. Reading live.hwaccel here would mean the
    // first restart to ever lose that race pins the session to CPU
    // permanently (resolveHwaccelForSpawn's downgraded copy has
    // method:"none", and every later restart's gate would then skip trying
    // again) even seconds after the contention that caused it clears.
    // getHwaccel() returns the process-shared, still-generally-active
    // capability regardless of what any one session's earlier restart did
    // with it — mutated only by a genuine runtime failure (reportHwFailure),
    // not by losing a slot race — so every restart gets its own honest shot.
    // Skipped entirely for REMUX, which never touches hwaccel at all.
    const candidateHwaccel = isRemux ? live.hwaccel : await getHwaccel();
    const hwResolved =
      !isRemux && candidateHwaccel && candidateHwaccel.method !== "none"
        ? await resolveHwaccelForSpawn(candidateHwaccel, GPU_SLOT_WAIT_MS_RESTART)
        : { hwaccel: candidateHwaccel, gpuSlot: null as string | null };
    const effectiveHwaccel = hwResolved.hwaccel;
    gpuSlot = hwResolved.gpuSlot;
    const args = isRemux
      ? buildRemuxArgs({
          inputPath: live.mediaFile.path,
          outputPath: remuxOutFile!,
          startMs,
          durationMs: live.mediaFile.durationMs,
          audioStreamIndex: live.audioStreamIndex,
          audioCodec,
          videoCodec: live.mediaFile.videoCodec,
          pipedInput: resumeInput !== null,
        })
      : buildFfmpegArgs({
          inputPath: live.mediaFile.path,
          outputDir: live.outDir,
          startSegment: segmentFrom,
          segmentSeconds: HLS_SEGMENT_SECONDS,
          // -ss targets the stream origin exactly — the reported startMs —
          // so the browser timeline origin matches the client offset.
          // fastSeekMs anchors the input seek on the probed keyframe so the
          // accurate remainder lands frame-exact (see probeTranscodeSeek).
          seekMs: startMs,
          fastSeekMs,
          hwaccel: effectiveHwaccel,
          videoCodec: pickVideoEncoder(profile.supportedVideoCodecs, effectiveHwaccel),
          sourceVideoCodec: live.mediaFile.videoCodec,
          bitDepth: live.mediaFile.bitDepth,
          audioCodec: pickAudioEncoder(profile.supportedAudioCodecs),
          audioStreamIndex: live.audioStreamIndex,
          maxWidth: profile.maxWidth,
          maxHeight: profile.maxHeight,
          maxVideoBitrateKbps: profile.maxVideoBitrateKbps,
          toneMap: live.toneMap,
          subtitleBurnIn: live.subtitleBurnIn,
        });
  
    const job = await db.transcodeJob.create({
      data: {
        sessionId,
        mediaFileId: playbackSessionRow.mediaFileId,
        method: isRemux ? "REMUX" : "TRANSCODE",
        deviceProfile: profile as object,
        state: "RUNNING",
        segmentFrom,
        startedAt: new Date(),
      },
    });
  
    const transcode = spawnFfmpeg(args, (result) => {
      releaseTranscodeSlot();
      if (gpuSlot) void releaseGpuSlot(gpuSlot);
      // Never overwrite a deliberate CANCELLED (stop/restart already marked
      // it) — the exit callback races the cancel path and would otherwise
      // clobber the real reason with a spurious FAILED. A freshly killed
      // child's SIGKILL (signalCode, exitCode null) stays DONE-eligible via
      // the code===0 check below; that's intentional — killed-for-restart is
      // not a failure.
      void setTranscodeJobTerminal(
        job.id,
        result.code === 0 ? "DONE" : "FAILED",
        result.code === 0 ? null : result.stderr.slice(0, 2000),
      ).catch((e) => console.warn(`failed to persist transcode job ${job.id} terminal state: ${e.message}`));
      // Truthful playlist for the *session's current* outDir — the caller's
      // spread object (fresh per-track/per-quality dir) is what's live.
      // Same unhandled-rejection guard as spawnTranscodeJob: this callback
      // runs off the request stack, a throw would kill the API process.
      void (async () => {
        try {
          await truncatePlaylistOnExit(sessionId, transcode.pid, live.outDir, live.mediaFile.durationMs, segmentFrom);
          if (result.code !== 0 && effectiveHwaccel) await attemptHwFallback(sessionId, live.outDir);
        } catch (e) {
          console.warn(`session ${sessionId}: post-exit fallback failed: ${String(e).slice(0, 300)}`);
        }
      })();
    }, resumeInput?.input);
    // Best-effort — losing this write only risks killOrphanedTranscodes not
    // finding this job's pid if the process dies before a later restart
    // updates it; the live session already carries the pid in memory
    // regardless. Letting this throw would lose the only reference to
    // `transcode` at this call site (the enclosing catch below only has
    // `releaseTranscodeSlot()` to fall back on), and this child's own exit
    // callback above will release that same slot again once it exits —
    // double-releasing the semaphore and leaking an untracked orphan.
    await db.transcodeJob
      .update({ where: { id: job.id }, data: { pid: transcode.pid } })
      .catch((e) => console.warn(`transcode job ${job.id}: failed to persist pid ${transcode.pid}: ${String(e).slice(0, 200)}`));

    // The previous generation's remux file (if any) is now orphaned, but its
    // cleanup is the caller's job, not this function's — deleting it here,
    // before the caller has swapped liveSessions over to the new path, would
    // leave a window where the live entry still points at a file that no
    // longer exists. Callers already have `live.remux?.outFile` in scope and
    // do the rm right after their own liveSessions.set().

    return { transcode, jobId: job.id, startMs, segmentFrom, remuxOutFile, hwaccel: effectiveHwaccel };
  } catch (e) {
    releaseTranscodeSlot();
    if (gpuSlot) void releaseGpuSlot(gpuSlot);
    // Without this, the entry-guard mutex above (`if (current?.restarting)
    // return { cancelled: true }`) would see this session as permanently
    // mid-restart — any failure here (e.g. db.transcodeJob.create rejecting)
    // would wedge every future seek/audio-track/quality-switch for this
    // session as "busy" forever, until a full /stop + /start.
    if (liveSessions.has(sessionId)) liveSessions.set(sessionId, live);
    throw e;
  }
}

/**
 * — three-tier playback decision, on-demand HLS, seek-restart, auto-resume.
 * apps/api owns the live ffmpeg process directly (separate container/PID
 * namespace from apps/worker). Transcode concurrency is capped via the
 * transcode slot — a new session queues behind it instead of spawning ffmpeg
 * unboundedly.
 */
export async function registerPlaybackRoutes(app: ZodFastifyInstance): Promise<void> {
  app.post(
    "/playback/start",
    {
      preHandler: app.authenticate,
      schema: {
        body: StartPlaybackBody,
        response: { 200: StartPlaybackResponse, 404: ErrorResponse, 503: ErrorResponse },
      },
    },
    async (req, reply) => {
    const { profileId, mediaItemId, mediaFileId, deviceProfile, subtitleTrackId, audioStreamIndex, local, startPositionMs } = req.body;
    const resumeAt = async (durationMs: number) =>
      startPositionMs != null ? Math.min(startPositionMs, durationMs) : resumePositionMs(profileId, mediaItemId, durationMs);
    if ((await db.profile.count({ where: { id: profileId, accountId: req.accountId } })) === 0) {
      return reply.code(404).send({ error: "profile not found" });
    }

    // Scoped (Jellyfin-layer) tokens: the client (Infuse) decodes everything
    // itself, so the session is always DIRECT_PLAY — no decision engine, no
    // ffmpeg, no transcode slot. Bytes come from /media-files/:id/direct.
    // A browser playing its own download (local) is the same shape, minus the
    // bytes: method LOCAL. Still a real PlaybackSession either way
    // (non-negotiable #14: every start records one).
    if (req.scope || local) {
      const method = req.scope ? ("DIRECT_PLAY" as const) : ("LOCAL" as const);
      const file = await db.mediaFile.findUnique({
        where: { id: mediaFileId },
        select: { mediaItemId: true, durationMs: true },
      });
      if (!file || file.mediaItemId !== mediaItemId) return reply.code(404).send({ error: "media file not found" });
      const durationMs = file.durationMs ?? 0;
      const resumeMs = await resumeAt(durationMs);
      const session = await db.playbackSession.create({
        data: {
          profileId,
          mediaItemId,
          mediaFileId,
          method,
          deviceProfile: { scope: req.scope ?? null, local: !req.scope, client: deviceProfile } as object,
          positionMs: resumeMs,
        },
      });
      void broadcastPresence();
      return {
        sessionId: session.id,
        method,
        reasons: [req.scope ? `scope:${req.scope}` : "local copy"],
        playlistUrl: null,
        streamUrl: null,
        resumePositionMs: resumeMs,
        absoluteDurationMs: durationMs,
      };
    }

    const candidate = await buildCandidateInput(mediaFileId, subtitleTrackId, audioStreamIndex);
    if (!candidate) return reply.code(404).send({ error: "media file not found" });

    // Decide on the *raw* profile: what matters for can-it-play is the client's
    // codec/container support, not encode caps. normalizeDeviceProfile fills a
    // 1080p ceiling for encode args — deciding on that would block 4K files
    // from DIRECT_PLAY/REMUX even though browsers decode 4K h264/hevc
    // natively. The raw profile is also what the DB row stores, so quality
    // "reset" re-decides without any leftover ceiling.
    const decision = decidePlaybackMethod(candidate.input, deviceProfile);
    const profile = normalizeDeviceProfile(deviceProfile);
    const resumeMs = await resumeAt(candidate.durationMs);

    // The stream origin must equal the client's reported offset exactly, or
    // sub/clock sync drifts. REMUX fast-seeks and can only start at the
    // probed keyframe; TRANSCODE accurate-seeks (`-ss` after `-i`), so its
    // origin is the raw resume position — frame-exact once the input seek is
    // anchored on its own probed keyframe (see probeTranscodeSeek), no
    // container-seek-table ambiguity.
    const isRemux = decision.method === "REMUX";
    // TRANSCODE input-seek anchor, kicked off before the session create so
    // its ffprobe overlaps the db write + hwaccel/slot acquisition below
    // (awaited where the ffmpeg args are built). Never rejects (probe
    // failures resolve to undefined), so early returns below can't leave an
    // unhandled rejection. Skipped for DIRECT_PLAY (no ffmpeg) and REMUX
    // (different anchor path); fresh starts resolve immediately with no
    // ffprobe via probeTranscodeSeek's targetMs <= 0 early-out.
    const transcodeSeekProbe =
      decision.method === "TRANSCODE" ? probeTranscodeSeek(candidate.path, resumeMs) : null;
    const startMs = isRemux ? ((await keyframeAtOrBeforeMs(candidate.path, resumeMs)) ?? resumeMs) : resumeMs;

    const session = await db.playbackSession.create({
      data: {
        profileId,
        mediaItemId,
        mediaFileId,
        method: decision.method,
        deviceProfile: deviceProfile as object,
        positionMs: startMs,
      },
    });
    void broadcastPresence();

    if (decision.method === "DIRECT_PLAY") {
      // No ffmpeg involved — the client seeks itself using resumePositionMs.
      return {
        sessionId: session.id,
        method: decision.method,
        reasons: decision.reasons,
        playlistUrl: null,
        streamUrl: null,
        resumePositionMs: resumeMs,
        absoluteDurationMs: candidate.durationMs,
      };
    }

    // Hardware acceleration resolution (process-cached after the first call) —
    // only real encodes need it, so resolve after the DIRECT_PLAY early-out.
    // REMUX never touches hwaccel/GPU at all, so only claim a GPU-budget slot
    // for a real TRANSCODE.
    const { hwaccel, gpuSlot } = isRemux
      ? { hwaccel: await getHwaccel(), gpuSlot: null }
      : await resolveHwaccelForSpawn(await getHwaccel(), GPU_SLOT_WAIT_MS);

    // Bounded ffmpeg concurrency: wait for a slot instead of stacking
    // transcodes on the box. 503 tells the client to retry shortly.
    if (!(await acquireTranscodeSlot())) {
      await db.playbackSession.updateMany({ where: { id: session.id }, data: { endedAt: new Date() } });
      void releaseGpuSlot(gpuSlot);
      return reply.code(503).send({ error: "transcoder busy — too many concurrent transcodes, retry shortly" });
    }

    const audioIndex = candidate.relativeAudioIndex;
    const outDir = audioOutDir(session.id, audioIndex);
    await mkdir(outDir, { recursive: true });
    const toneMap = needsToneMap(candidate.input.isHdr, profile.supportsHdr);

    const segmentFrom = Math.floor(startMs / 1000 / HLS_SEGMENT_SECONDS);
    const outFile = path.join(outDir, "stream.mp4");
    // REMUX resume via a piped stub (header + tail from the exact keyframe
    // cluster): the mkv Cue table can point at a different keyframe than the
    // bitstream probe, so -ss would start elsewhere than the reported startMs
    // and subs drift. Falls back to the legacy -ss remux when probing fails.
    const resumeInput = isRemux ? await buildResumeInput(candidate.path, startMs) : null;
    // Awaited here (not at kick-off above) so the probe overlapped everything
    // since: session create, hwaccel resolve, slot acquisition, mkdir.
    const fastSeekMs = transcodeSeekProbe ? await transcodeSeekProbe : undefined;
    const args = isRemux
      ? buildRemuxArgs({
          inputPath: candidate.path,
          outputPath: outFile,
          startMs,
          durationMs: candidate.durationMs,
          audioStreamIndex: audioIndex,
          audioCodec: remuxAudioCodec(candidate.input),
          videoCodec: candidate.input.videoCodec,
          pipedInput: resumeInput !== null,
        })
      : buildFfmpegArgs({
          inputPath: candidate.path,
          outputDir: outDir,
          startSegment: segmentFrom,
          segmentSeconds: HLS_SEGMENT_SECONDS,
          // -ss targets the stream origin exactly — the reported startMs —
          // so the browser timeline origin matches the client offset.
          // fastSeekMs anchors the input seek on the probed keyframe so the
          // accurate remainder lands frame-exact (see probeTranscodeSeek).
          seekMs: startMs,
          fastSeekMs,
          hwaccel,
          videoCodec: pickVideoEncoder(profile.supportedVideoCodecs, hwaccel),
          sourceVideoCodec: candidate.input.videoCodec,
          bitDepth: candidate.input.bitDepth,
          audioCodec: pickAudioEncoder(profile.supportedAudioCodecs),
          audioStreamIndex: audioIndex,
          maxWidth: profile.maxWidth,
          maxHeight: profile.maxHeight,
          maxVideoBitrateKbps: profile.maxVideoBitrateKbps,
          toneMap,
          subtitleBurnIn: candidate.subtitleBurnIn,
        });

    // DIRECT_PLAY returned early above; the decider never emits DIRECT_STREAM,
    // so this is always a real encode or copy.
    const encodeMethod: "REMUX" | "TRANSCODE" = decision.method === "REMUX" ? "REMUX" : "TRANSCODE";
    // The slot is released by the child's exit callback — any failure before
    // a child exists would otherwise leak it (a phantom slot that bricks the
    // transcode cap until the API restarts — matches the wedged-counter
    // stalls seen in practice).
    let spawned: Awaited<ReturnType<typeof spawnTranscodeJob>>;
    try {
      spawned = await spawnTranscodeJob(
        session.id,
        mediaFileId,
        encodeMethod,
        profile,
        args,
        segmentFrom,
        outDir,
        candidate.durationMs,
        resumeInput?.input,
        hwaccel,
        gpuSlot,
      );
    } catch (e) {
      releaseTranscodeSlot();
      void releaseGpuSlot(gpuSlot);
      throw e;
    }
    const { transcode, jobId } = spawned;

    let playlistUrl: string | null = null;
    if (!isRemux) {
      // Playlist starts at the resume segment (EXT-X-MEDIA-SEQUENCE) so the
      // player never waits on segment-0, which a resumed session never writes.
      const playlist = buildM3u8(candidate.durationMs, HLS_SEGMENT_SECONDS, segmentFrom);
      await writePlaylistAtomically(outDir, playlist);
      playlistUrl = `/playback/${session.id}/playlist.m3u8`;
    }

    liveSessions.set(session.id, {
      transcode,
      outDir,
      mediaFile: {
        path: candidate.path,
        durationMs: candidate.durationMs,
        bitrateKbps: candidate.bitrateKbps,
        videoCodec: candidate.input.videoCodec,
        bitDepth: candidate.input.bitDepth,
      },
      method: decision.method,
      deviceProfile: profile,
      currentSegmentFrom: segmentFrom,
      playlistStartSegment: segmentFrom,
      currentTranscodeJobId: jobId,
      toneMap,
      subtitleBurnIn: candidate.subtitleBurnIn,
      audioStreamIndex: audioIndex,
      audioCodec: remuxAudioCodec(candidate.input),
      sourceAudioCodec: candidate.input.audioCodec,
      remux: isRemux ? { outFile, startMs, patched: false } : null,
      hwaccel,
    });

    return {
      sessionId: session.id,
      method: decision.method,
      reasons: decision.reasons,
      playlistUrl,
      streamUrl: isRemux ? `/playback/${session.id}/stream.mp4` : null,
      // The exact stored resume position (ms) — the client self-seeks to it
      // once the stream is open; actualStartMs carries the anchored origin.
      resumePositionMs: resumeMs,
      absoluteDurationMs: candidate.durationMs,
      // Exact media time the stream starts at: the raw resume position for
      // TRANSCODE (accurate seek), the keyframe at-or-before it for REMUX —
      // the client's timeline offset.
      actualStartMs: startMs,
    };
    },
  );

  app.get<{ Params: { sessionId: string } }>(
    "/playback/:sessionId/playlist.m3u8",
    { preHandler: app.authenticate },
    async (req, reply) => {
      const live = liveSessions.get(req.params.sessionId);
      if (!live) return reply.code(404).send({ error: "no active session" });
      const body = await readFile(path.join(live.outDir, "playlist.m3u8"), "utf-8");
      reply.type("application/vnd.apple.mpegurl").send(body);
    },
  );

  // REMUX: the live fragmented-MP4 file. Once it's complete, sendFile serves
  // it with full Range/206 support for native <video> seeking; noCache keeps
  // a restarted (truncated + rewritten) file from being served from a
  // browser cache — the client also busts via `?r=` nonce on restarts, this
  // is the backstop. While it's still being written, GrowingFileStream
  // follows it instead — see the historical note there on why this used to
  // block the whole request until the copy finished (multi-minute stalls on
  // large movies) and why serving it as a plain chunked download sidesteps
  // that without needing to know the final size up front.
  app.get<{ Params: { sessionId: string } }>(
    "/playback/:sessionId/stream.mp4",
    { preHandler: app.authenticate },
    async (req, reply) => {
      const live = liveSessions.get(req.params.sessionId);
      if (!live?.remux) return reply.code(404).send({ error: "no active remux session" });

      const child = live.transcode.child;
      if (child.exitCode !== null && child.exitCode !== 0) {
        return reply.code(500).send({ error: "remux failed" });
      }

      if (child.exitCode === 0) {
        // Complete — inject the mehd duration into moov so the player knows
        // the real length up-front instead of deriving it from downloaded
        // fragments (a slow connection shows a fraction of the episode). One
        // 20-byte in-place insert per remux (seek/audio-switch restarts
        // rewrite the file, so patched resets to false there); a failed
        // patch must never take the stream down. Only safe once the file is
        // finished — patching a live file would shift every byte after moov
        // while ffmpeg's own writes land past that point, corrupting it.
        if (!live.remux.patched && patchRemuxMehd(live.remux.outFile, live.mediaFile.durationMs, live.remux.startMs)) {
          live.remux.patched = true;
        }
        return reply.sendFile(path.basename(live.remux.outFile), path.dirname(live.remux.outFile), {
          maxAge: 0,
          acceptRanges: true,
          cacheControl: true,
        });
      }

      // Still writing — historically this blocked the whole request until
      // the child exited: ~3s for an episode, tens of seconds to several
      // minutes for a large movie remux, because Chrome's first fetch is
      // `Range: bytes=0-` and a 206 against a half-written file reports that
      // file's *current* size as the total — Chrome trusts it, never
      // re-fetches, and the player stalls at the written frontier with the
      // wrong duration. Sidestep the lie instead of waiting it out: serve a
      // plain 200 with no Accept-Ranges/Content-Length at all (chunked), so
      // there's no total to get wrong. The browser just buffers a classic
      // progressive download — exactly what `+empty_moov+frag_keyframe`
      // (buildRemuxArgs) is for — and native Range-based seeking resumes on
      // the next request once the file lands in the completed branch above.
      reply.header("Cache-Control", "no-cache");
      reply.type("video/mp4");
      return reply.send(
        new GrowingFileStream(live.remux.outFile, () => child.exitCode === null && child.signalCode === null),
      );
    },
  );

  app.get<{ Params: { sessionId: string; n: string } }>(
    "/playback/:sessionId/segment-:n.ts",
    {
      // `n` is joined straight into a path below — a plain string param would
      // accept `..%2F..%2Fetc%2Fpasswd` and path.join would resolve it out of
      // the transcode dir (arbitrary file disclosure, unauthenticated).
      preHandler: app.authenticate,
      schema: {
        params: z.object({ sessionId: z.string(), n: z.string().regex(/^\d+$/) }),
      },
    },
    async (req, reply) => {
      const live = liveSessions.get(req.params.sessionId);
      if (!live) return reply.code(404).send({ error: "no active session" });
      const segPath = path.join(live.outDir, `segment-${req.params.n}.ts`);

      // The hls muxer runs with `-hls_flags temp_file` (see buildFfmpegArgs):
      // segment-N.ts.tmp is renamed to segment-N.ts only when the muxer
      // closes that segment at the next boundary — a segment file existing
      // on disk means it is complete, by construction. So wait for
      // existence, not stability: the old 3×250ms stability poll added a
      // fixed ~750ms to every segment fetch (hidden by hls.js prefetch
      // during playback, but squarely on the critical path for the first
      // frame after every start/seek). Fail fast the moment the child dies
      // instead of holding the request 120s for a file that will never
      // appear — a killed child leaves only a stale .tmp, never a
      // half-written .ts, so the 404 is the honest answer and the client's
      // restart reloads a fresh manifest with the new anchor's segment
      // numbers anyway.
      const deadline = Date.now() + 120_000;
      while (Date.now() < deadline) {
        const child = live.transcode.child;
        // exitCode and signalCode are mutually exclusive — a SIGKILLed child
        // (seek/audio-switch restart) sets signalCode, never exitCode. `||`
        // is the "is the child dead at all" check; `&&` here would poll a
        // killed child's missing segments for the full 120s.
        const dead = (child.exitCode ?? child.signalCode) !== null;
        try {
          if (statSync(segPath).size > 0) break;
        } catch {
          // not created yet
          if (dead) break;
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      if (!existsSync(segPath)) return reply.code(404).send({ error: "segment not ready" });

      const body = await readFile(segPath);
      reply.type("video/mp2t").send(body);
    },
  );

  app.post(
    "/playback/:sessionId/seek",
    {
      preHandler: app.authenticate,
      schema: {
        params: PlaybackSessionParams,
        body: SeekBody,
        response: { 200: SeekResponse, 404: ErrorResponse, 503: ErrorResponse },
      },
    },
    async (req, reply) => {
      const live = liveSessions.get(req.params.sessionId);
      if (!live) return reply.code(404).send({ error: "no active transcode session" });

      // Seek past the media end is a no-op stop position — clamp like the
      // HLS path clamps its segment index.
      const targetMs = Math.min(req.body.positionMs, Math.max(0, live.mediaFile.durationMs - 1000));

      if (live.method !== "REMUX" || live.remux === null) {
        // TRANSCODE: already-produced (and listed by the current playlist)
        // segments need no ffmpeg restart — the player just moves within
        // its buffer.
        const targetSegment = segmentFor(targetMs, live.mediaFile.durationMs);
        const targetPath = path.join(live.outDir, `segment-${targetSegment}.ts`);
        if (existsSync(targetPath) && targetSegment >= live.playlistStartSegment) {
          await db.playbackSession.update({
            where: { id: req.params.sessionId },
            data: { positionMs: targetMs },
          });
          return { restarted: false, segmentFrom: live.currentSegmentFrom, pid: live.transcode.pid };
        }

        const oldPid = live.transcode.pid;
        await cancelCurrentJob(req.params.sessionId);

        const restarted = await restartTranscode(req.params.sessionId, live, targetMs);
        if ("cancelled" in restarted) {
          return reply.code(503).send({ error: "transcoder busy or session ended — retry shortly" });
        }
        const { transcode, jobId, startMs, segmentFrom: actualSegmentFrom, hwaccel } = restarted;
        // Seeking backwards below the original media sequence — rewrite the
        // playlist so the player knows segments before it exist again. Uses
        // the actual keyframe-anchored segment the new child starts at (it
        // may differ from the requested target's floored segment by one).
        // Computed (pure) here, but the actual write waits until after the
        // guarded commit below — writing into live.outDir for a session that
        // /stop already deleted the transcode directory for would throw an
        // uncaught ENOENT and surface as a 500 instead of the intended 503.
        const playlist = buildM3u8(live.mediaFile.durationMs, HLS_SEGMENT_SECONDS, actualSegmentFrom);

        const committed = await commitOrCancelRestart(req.params.sessionId, transcode, jobId, () =>
          db.playbackSession.updateMany({
            where: { id: req.params.sessionId, endedAt: null },
            data: { positionMs: targetMs },
          }),
        );
        if (!committed) return reply.code(503).send({ error: "transcoder busy or session ended — retry shortly" });
        await writePlaylistAtomically(live.outDir, playlist);

        liveSessions.set(req.params.sessionId, {
          ...live,
          transcode,
          currentSegmentFrom: actualSegmentFrom,
          playlistStartSegment: actualSegmentFrom,
          currentTranscodeJobId: jobId,
          // This restart's own GPU-slot decision, not the stale value the
          // ...live spread would otherwise carry forward — a lost slot race
          // here must show up as method:"none" or attemptHwFallback would
          // misread this deliberately-CPU respawn's later non-zero exit as a
          // genuine hw failure.
          hwaccel,
        });

        return {
          restarted: true,
          segmentFrom: actualSegmentFrom,
          pid: transcode.pid,
          killedPid: oldPid,
          actualStartMs: startMs,
        };
      }

      // REMUX: once the file is completely written, any seek inside
      // [startMs, end] is a native browser seek (range request) — no
      // restart, no wait, the whole file plus its patched mehd is already
      // on disk. While the file is still growing, the stream route now
      // serves it as a plain chunked download with no Accept-Ranges (see
      // GrowingFileStream) — there's no native range mechanism to fall back
      // on mid-growth, so a seek then always restarts ffmpeg at the target,
      // same as a seek below the file's start (which never existed in it to
      // begin with). Most seeks land on the fast path anyway: remux copies
      // far above playback rate (~60MB/s), so short/episode-length sources
      // are usually already complete by the time anyone seeks.
      if (targetMs >= live.remux.startMs && live.transcode.child.exitCode === 0) {
        await db.playbackSession.update({ where: { id: req.params.sessionId }, data: { positionMs: targetMs } });
        return {
          restarted: false,
          segmentFrom: Math.floor(targetMs / 1000 / HLS_SEGMENT_SECONDS),
          pid: live.transcode.pid,
        };
      }

      const oldPid = live.transcode.pid;
      await cancelCurrentJob(req.params.sessionId);

      const restarted = await restartTranscode(req.params.sessionId, live, targetMs);
      if ("cancelled" in restarted) {
        return reply.code(503).send({ error: "transcoder busy or session ended — retry shortly" });
      }
      const { transcode, jobId, startMs, remuxOutFile } = restarted;
      const segmentFrom = Math.floor(startMs / 1000 / HLS_SEGMENT_SECONDS);

      const committed = await commitOrCancelRestart(req.params.sessionId, transcode, jobId, () =>
        db.playbackSession.updateMany({
          where: { id: req.params.sessionId, endedAt: null },
          data: { positionMs: targetMs },
        }),
      );
      if (!committed) return reply.code(503).send({ error: "transcoder busy or session ended — retry shortly" });

      liveSessions.set(req.params.sessionId, {
        ...live,
        transcode,
        currentSegmentFrom: segmentFrom,
        currentTranscodeJobId: jobId,
        remux: { outFile: remuxOutFile!, startMs, patched: false },
      });
      // Only now, after the live entry points at the new file — the old
      // generation's writer already exited, so nothing opens it fresh again.
      if (live.remux?.outFile) void rm(live.remux.outFile, { force: true }).catch(() => {});

      return {
        restarted: true,
        segmentFrom,
        pid: transcode.pid,
        killedPid: oldPid,
        actualStartMs: startMs,
      };
    },
  );

  // Audio-track switch — always restarts ffmpeg, unlike /seek,
  // because the target segment may already exist on disk with the *previous*
  // audio track muxed in and reusing it would silently serve the wrong audio.
  // A fresh per-track outDir (audioOutDir) sidesteps that instead of trying to
  // invalidate/overwrite segments a player might still rewind into.
  app.post(
    "/playback/:sessionId/audio-track",
    {
      preHandler: app.authenticate,
      schema: {
        params: PlaybackSessionParams,
        body: AudioTrackSwitchBody,
        response: { 200: AudioTrackSwitchResponse, 404: ErrorResponse, 503: ErrorResponse },
      },
    },
    async (req, reply) => {
      const live = liveSessions.get(req.params.sessionId);
      if (!live) return reply.code(404).send({ error: "no active transcode session" });

      const playbackSession = await db.playbackSession.findUniqueOrThrow({ where: { id: req.params.sessionId } });
      const mediaFile = await db.mediaFile.findUniqueOrThrow({
        where: { id: playbackSession.mediaFileId },
        include: { streams: true },
      });
      // The requested track index may no longer exist (a re-scan replaced the
      // stream rows, or a stale client menu references a track that's gone) —
      // ffmpeg's `-map 0:a:N` on an out-of-range N fails to spawn instead of
      // falling back, so reject up front rather than let that happen.
      const requestedStream = mediaFile.streams.find(
        (s) => s.type === "AUDIO" && s.streamIndex === req.body.audioStreamIndex,
      );
      if (!requestedStream) return reply.code(404).send({ error: "audio track not found" });
      const audioIndex = relativeAudioIndex(mediaFile.streams, req.body.audioStreamIndex);
      const audioCodec = remuxAudioCodec({
        audioCodec: requestedStream.codec,
        audioKnownBroken: mediaFile.audioDecodeBroken,
      });

      const targetMs = Math.min(req.body.positionMs, Math.max(0, live.mediaFile.durationMs - 1000));
      const targetSegment = segmentFor(targetMs, live.mediaFile.durationMs);
      const newOutDir = audioOutDir(req.params.sessionId, audioIndex);
      await mkdir(newOutDir, { recursive: true });

      const oldPid = live.transcode.pid;
      await cancelCurrentJob(req.params.sessionId);

      // New outDir → the media sequence starts at the target segment (HLS)
      // or the stream file lives in the fresh per-track dir (REMUX).
      const isRemux = live.method === "REMUX";

      const restarted = await restartTranscode(
        req.params.sessionId,
        { ...live, outDir: newOutDir, audioStreamIndex: audioIndex, audioCodec, sourceAudioCodec: requestedStream.codec },
        targetMs,
      );
      if ("cancelled" in restarted) {
        return reply.code(503).send({ error: "transcoder busy or session ended — retry shortly" });
      }
      const { transcode, jobId, startMs, segmentFrom: actualSegmentFrom, remuxOutFile, hwaccel } = restarted;
      // Written after the restart so the first listed segment matches the
      // segment the new child actually starts at — computed (pure) here, but
      // the actual write waits until after the guarded commit below, same
      // reasoning as the /seek route: newOutDir is a subdirectory of this
      // session's transcodeDir, which /stop can have already rm -rf'd by the
      // time this runs.
      const m3u8 = !isRemux ? buildM3u8(live.mediaFile.durationMs, HLS_SEGMENT_SECONDS, actualSegmentFrom) : null;

      const committed = await commitOrCancelRestart(req.params.sessionId, transcode, jobId, () =>
        db.playbackSession.updateMany({
          where: { id: req.params.sessionId, endedAt: null },
          data: { positionMs: targetMs },
        }),
      );
      if (!committed) return reply.code(503).send({ error: "transcoder busy or session ended — retry shortly" });
      if (m3u8 !== null) await writePlaylistAtomically(newOutDir, m3u8);

      liveSessions.set(req.params.sessionId, {
        ...live,
        transcode,
        outDir: newOutDir,
        currentSegmentFrom: actualSegmentFrom,
        playlistStartSegment: actualSegmentFrom,
        currentTranscodeJobId: jobId,
        audioStreamIndex: audioIndex,
        audioCodec,
        sourceAudioCodec: requestedStream.codec,
        remux: isRemux ? { outFile: remuxOutFile!, startMs, patched: false } : null,
        // This restart's own GPU-slot decision (no-op for REMUX, which never
        // resolves anything different) rather than the stale value the
        // ...live spread would otherwise carry forward.
        hwaccel,
      });
      // Only now, after the live entry points at the new file — the old
      // generation's writer already exited, so nothing opens it fresh again.
      if (live.remux?.outFile) void rm(live.remux.outFile, { force: true }).catch(() => {});

      return {
        restarted: true,
        segmentFrom: actualSegmentFrom,
        pid: transcode.pid,
        killedPid: oldPid,
        actualStartMs: startMs,
      };
    },
  );

  // Quality switch — restarts ffmpeg with new encode caps, in a fresh per-quality
  // outDir (see qualityOutDir). Unlike /seek this may also change the METHOD:
  // requesting 720p of a 1080p REMUX source falls through to a real TRANSCODE
  // (a copy-remux can't deliver below source resolution — decision engine
  // enforces this), so the response carries the new stream/playlist URLs.
  app.post(
    "/playback/:sessionId/quality",
    {
      preHandler: app.authenticate,
      schema: {
        params: PlaybackSessionParams,
        body: QualitySwitchBody,
        response: { 200: QualitySwitchResponse, 404: ErrorResponse, 503: ErrorResponse },
      },
    },
    async (req, reply) => {
      const live = liveSessions.get(req.params.sessionId);
      // Reserve the first-transcode spawn slot right here, synchronously,
      // before any await. Everything below (session lookup, mediaFile
      // update, buildCandidateInput) is async, so two /quality calls close
      // together both see `live` undefined and both reach the has()/add()
      // check further down before either has set it — reserving late let
      // both slip past and spawn ffmpeg twice. Guaranteed release via the
      // outer try/finally below, not scattered per-exit deletes — a throw
      // from any of the awaits between here and the spawn block (session
      // lookup, mediaFile update, buildCandidateInput) used to leak the
      // reservation forever, permanently 503ing every future /quality call
      // for this session.
      const reservingSpawn = !live;
      if (reservingSpawn) {
        if (pendingQualitySpawns.has(req.params.sessionId)) {
          return reply.code(503).send({ error: "transcoder busy — too many concurrent transcodes, retry shortly" });
        }
        pendingQualitySpawns.add(req.params.sessionId);
      }
      try {
      const session = await db.playbackSession.findUniqueOrThrow({ where: { id: req.params.sessionId } });

      // The client's <video> element reported the direct-play stream itself
      // as undecodable (MediaError.MEDIA_ERR_DECODE) — not a network hiccup,
      // a genuinely broken bitstream (e.g. malformed HE-AAC signaling from a
      // bad source rip). Persist it before deciding below so this same
      // request already re-decides past DIRECT_PLAY, and so does every
      // future session for this file — a REMUX (video copy, audio forced to
      // re-encode via remuxAudioCodec) actually fixes it; direct play never
      // transforms a byte and would fail identically forever.
      // Only trust this from a session that's actually on DIRECT_PLAY — a
      // client misreporting from a REMUX/TRANSCODE session (already
      // re-encoding audio) would otherwise flip the sticky flag on bytes
      // that were never the problem.
      // Video's own equivalent of the audio report above — but gated the
      // opposite way: only trusted from a session that is NOT (anymore)
      // DIRECT_PLAY, i.e. one where the audio fallback already ran once and
      // the same decode error recurred regardless. That recurrence is what
      // actually proves audio was never the problem; a report arriving
      // while still on DIRECT_PLAY hasn't earned that conclusion yet and
      // should go through the audio path above first.
      const updatedMediaFile =
        req.body.reportAudioDecodeError && session.method === "DIRECT_PLAY"
          ? await db.mediaFile.update({
              where: { id: session.mediaFileId },
              data: { audioDecodeBroken: true },
              include: { streams: true },
            })
          : req.body.reportVideoDecodeError && session.method !== "DIRECT_PLAY"
            ? await db.mediaFile.update({
                where: { id: session.mediaFileId },
                data: { videoDecodeBroken: true },
                include: { streams: true },
              })
            : null;

      // The DB row keeps the session's *start* profile — the raw, un-normalized
      // profile (no 1080p ceiling) — so reset re-decides exactly like /start did.
      const startRawProfile = session.deviceProfile as unknown as DeviceProfile;

      // reset drops the forced caps and re-decides with the start profile;
      // otherwise merge the new caps over whatever the session runs now.
      const mergedRaw = req.body.reset
        ? startRawProfile
        : {
            ...(live?.deviceProfile ?? startRawProfile),
            ...(req.body.maxWidth !== undefined ? { maxWidth: req.body.maxWidth } : {}),
            ...(req.body.maxHeight !== undefined ? { maxHeight: req.body.maxHeight } : {}),
            ...(req.body.maxVideoBitrateKbps !== undefined ? { maxVideoBitrateKbps: req.body.maxVideoBitrateKbps } : {}),
          };
      const newProfile = normalizeDeviceProfile(mergedRaw);

      // Same caps as the running encode — nothing to do; report current state
      // so the client can just sync its menu. Never true when a sticky flag
      // was just set above: reportAudioDecodeError/reportVideoDecodeError
      // change the *candidate flags* decidePlaybackMethod sees, not the caps,
      // so capsSame alone would short-circuit before ever re-deciding —
      // reporting "current state" back would silently re-serve the exact
      // broken stream the client just reported. (reportAudioDecodeError never
      // actually reaches this branch in practice — its gate requires
      // session.method === "DIRECT_PLAY", which means no live entry exists
      // yet — but the guard is written generically for both flags rather
      // than relying on that gate as the only thing preventing it.)
      if (live && updatedMediaFile === null) {
        const capsSame =
          newProfile.maxWidth === live.deviceProfile.maxWidth &&
          newProfile.maxHeight === live.deviceProfile.maxHeight &&
          newProfile.maxVideoBitrateKbps === live.deviceProfile.maxVideoBitrateKbps;
        if (capsSame) {
          return {
            restarted: false,
            // Live sessions only ever run REMUX/TRANSCODE (DIRECT_STREAM is
            // vestigial in the type) — widen to the response's method set.
            method: live.method as PlaybackMethod,
            segmentFrom: live.currentSegmentFrom,
            pid: live.transcode.pid,
            // REMUX's timeline origin is the running stream's own start, not
            // omittable like TRANSCODE's (whose HLS segments are
            // self-anchored) — a caller synthesizing a client-side restart
            // from this "nothing changed" response (e.g. a decode-error
            // report racing a concurrent request that already recovered the
            // session) needs the real anchor, or it falls back to its own
            // locally-guessed position and desyncs the timeline.
            actualStartMs: live.method === "REMUX" ? live.remux?.startMs : undefined,
            playlistUrl: live.method === "REMUX" ? null : `/playback/${req.params.sessionId}/playlist.m3u8`,
            streamUrl: live.method === "REMUX" ? `/playback/${req.params.sessionId}/stream.mp4` : null,
          };
        }
      }

      const mediaFile =
        updatedMediaFile ??
        (await db.mediaFile.findUniqueOrThrow({
          where: { id: session.mediaFileId },
          include: { streams: true },
        }));
      const audioStreams = mediaFile.streams.filter((s) => s.type === "AUDIO");
      const absoluteAudio = live ? audioStreams[live.audioStreamIndex]?.streamIndex : undefined;
      const candidate = await buildCandidateInput(session.mediaFileId, undefined, absoluteAudio);
      if (!candidate) {
        return reply.code(404).send({ error: "media file not found" });
      }

      const targetMs = Math.min(req.body.positionMs, Math.max(0, candidate.durationMs - 1000));
      // Decide on the raw merged profile (never the normalized one): a reset
      // must re-decide without the encode ceiling (4K direct/remux), and a
      // caps request only needs the decider to see the caps being asked for.
      const decision = decidePlaybackMethod(candidate.input, mergedRaw);

      // Easiest tier first: the decider only lands on DIRECT_PLAY when the
      // source actually direct-plays at these caps. A reset drops the forced
      // caps, so a capped TRANSCODE walks back up the ladder to the file
      // itself — kill the transcode and let the client serve the file.
      if (decision.method === "DIRECT_PLAY") {
        if (live) await killSessionTranscode(req.params.sessionId);
        await db.playbackSession.update({
          where: { id: session.id },
          data: { method: "DIRECT_PLAY", positionMs: targetMs },
        });
        return {
          restarted: true,
          method: "DIRECT_PLAY" as const,
          segmentFrom: null,
          pid: null,
          playlistUrl: null,
          streamUrl: null,
        };
      }

      const newMethod: "REMUX" | "TRANSCODE" = decision.method === "REMUX" ? "REMUX" : "TRANSCODE";

      // A DIRECT_PLAY session has no live entry yet — this caps request is
      // the first time the source can't meet the ask, so spawn the session's
      // first ffmpeg (mirror of /start's spawn block; the shared helper keeps
      // the job recording identical).
      if (!live) {
        // Already reserved above, right after reading `live`; released by
        // the outer try/finally.
        {
          // REMUX never touches hwaccel/GPU at all, so only claim a
          // GPU-budget slot for a real TRANSCODE.
          const { hwaccel, gpuSlot } =
            newMethod === "REMUX"
              ? { hwaccel: await getHwaccel(), gpuSlot: null }
              : await resolveHwaccelForSpawn(await getHwaccel(), GPU_SLOT_WAIT_MS);
          if (!(await acquireTranscodeSlot())) {
            void releaseGpuSlot(gpuSlot);
            return reply.code(503).send({ error: "transcoder busy — too many concurrent transcodes, retry shortly" });
          }
          const targetSegment = segmentFor(targetMs, candidate.durationMs);
          const newOutDir = qualityOutDir(
            req.params.sessionId,
            newProfile.maxWidth ?? 1920,
            newProfile.maxHeight ?? 1080,
          );
          await mkdir(newOutDir, { recursive: true });

          // REMUX fast-seeks and must start at the probed keyframe; TRANSCODE
          // accurate-seeks, so its origin is the raw target position —
          // frame-exact once the input seek is anchored (probeTranscodeSeek).
          const startMs =
            newMethod === "REMUX" ? ((await keyframeAtOrBeforeMs(candidate.path, targetMs)) ?? targetMs) : targetMs;
          const fastSeekMs = newMethod === "REMUX" ? undefined : await probeTranscodeSeek(candidate.path, targetMs);
          const segmentFrom = Math.floor(startMs / 1000 / HLS_SEGMENT_SECONDS);
          const toneMap = needsToneMap(candidate.input.isHdr, newProfile.supportsHdr);
          // REMUX resume via a piped stub — the mkv Cue table can point at a
          // different keyframe than the bitstream probe, which would drift subs
          // against the reported startMs. Falls back to -ss when probing fails.
          const resumeInput =
            newMethod === "REMUX" ? await buildResumeInput(candidate.path, startMs) : null;
          const args =
            newMethod === "REMUX"
              ? buildRemuxArgs({
                  inputPath: candidate.path,
                  outputPath: path.join(newOutDir, "stream.mp4"),
                  startMs,
                  durationMs: candidate.durationMs,
                  audioStreamIndex: candidate.relativeAudioIndex,
                  audioCodec: remuxAudioCodec(candidate.input),
                  videoCodec: candidate.input.videoCodec,
                  pipedInput: resumeInput !== null,
                })
              : buildFfmpegArgs({
                  inputPath: candidate.path,
                  outputDir: newOutDir,
                  startSegment: segmentFrom,
                  segmentSeconds: HLS_SEGMENT_SECONDS,
                  // -ss targets the stream origin exactly — the reported
                  // startMs (anchored via fastSeekMs, see probeTranscodeSeek).
                  seekMs: startMs,
                  fastSeekMs,
                  hwaccel,
                  videoCodec: pickVideoEncoder(newProfile.supportedVideoCodecs, hwaccel),
                  sourceVideoCodec: candidate.input.videoCodec,
                  bitDepth: candidate.input.bitDepth,
                  audioCodec: pickAudioEncoder(newProfile.supportedAudioCodecs),
                  audioStreamIndex: candidate.relativeAudioIndex,
                  maxWidth: newProfile.maxWidth,
                  maxHeight: newProfile.maxHeight,
                  maxVideoBitrateKbps: newProfile.maxVideoBitrateKbps,
                  toneMap,
                  subtitleBurnIn: candidate.subtitleBurnIn,
                });

          if (newMethod === "TRANSCODE") {
            const playlist = buildM3u8(candidate.durationMs, HLS_SEGMENT_SECONDS, segmentFrom);
            await writePlaylistAtomically(newOutDir, playlist);
          }

          // The slot is released by the child's exit callback — any failure
          // before a child exists (mirrors /start) would otherwise leak it.
          let spawned: Awaited<ReturnType<typeof spawnTranscodeJob>>;
          try {
            spawned = await spawnTranscodeJob(
              req.params.sessionId,
              session.mediaFileId,
              newMethod,
              newProfile,
              args,
              segmentFrom,
              newOutDir,
              candidate.durationMs,
              resumeInput?.input,
              hwaccel,
              gpuSlot,
            );
          } catch (e) {
            releaseTranscodeSlot();
            void releaseGpuSlot(gpuSlot);
            throw e;
          }
          const { transcode, jobId } = spawned;

          // /stop has no liveSessions entry to kill while a DIRECT_PLAY
          // session's first transcode is still spawning, but it does mark
          // the session ended in the DB. Gate the commit on endedAt still
          // being null (same guarded-updateMany pattern stopSession uses) so
          // a stop that landed mid-spawn doesn't get resurrected here — the
          // child, slot, and segment dir would otherwise leak until the idle
          // reaper's next sweep.
          const commit = await db.playbackSession.updateMany({
            where: { id: session.id, endedAt: null },
            data: { method: newMethod, positionMs: targetMs },
          });
          if (commit.count === 0) {
            if (transcode.child.exitCode === null && transcode.child.signalCode === null) {
              transcode.child.kill("SIGKILL");
            }
            await db.transcodeJob.update({
              where: { id: jobId },
              data: { state: "CANCELLED", endedAt: new Date() },
            });
            await rm(newOutDir, { recursive: true, force: true });
            return reply.code(404).send({ error: "session already ended" });
          }

          liveSessions.set(req.params.sessionId, {
            transcode,
            outDir: newOutDir,
            mediaFile: {
              path: candidate.path,
              durationMs: candidate.durationMs,
              bitrateKbps: candidate.bitrateKbps,
              videoCodec: candidate.input.videoCodec,
              bitDepth: candidate.input.bitDepth,
            },
            method: newMethod,
            deviceProfile: newProfile,
            currentSegmentFrom: segmentFrom,
            playlistStartSegment: segmentFrom,
            currentTranscodeJobId: jobId,
            toneMap,
            subtitleBurnIn: candidate.subtitleBurnIn,
            audioStreamIndex: candidate.relativeAudioIndex,
            audioCodec: remuxAudioCodec(candidate.input),
            sourceAudioCodec: candidate.input.audioCodec,
            remux: newMethod === "REMUX" ? { outFile: path.join(newOutDir, "stream.mp4"), startMs, patched: false } : null,
            hwaccel,
          });

          return {
            restarted: true,
            method: newMethod,
            segmentFrom,
            pid: transcode.pid,
            actualStartMs: startMs,
            playlistUrl: newMethod === "TRANSCODE" ? `/playback/${req.params.sessionId}/playlist.m3u8` : null,
            streamUrl: newMethod === "REMUX" ? `/playback/${req.params.sessionId}/stream.mp4` : null,
          };
        }
      }

      const targetSegment = segmentFor(targetMs, live.mediaFile.durationMs);
      const newOutDir = qualityOutDir(
        req.params.sessionId,
        newProfile.maxWidth ?? 1920,
        newProfile.maxHeight ?? 1080,
      );
      await mkdir(newOutDir, { recursive: true });

      const oldPid = live.transcode.pid;
      await cancelCurrentJob(req.params.sessionId);

      const restarted = await restartTranscode(
        req.params.sessionId,
        { ...live, outDir: newOutDir, deviceProfile: newProfile },
        targetMs,
        { method: newMethod },
      );
      if ("cancelled" in restarted) {
        return reply.code(503).send({ error: "transcoder busy or session ended — retry shortly" });
      }
      const { transcode, jobId, startMs, segmentFrom: actualSegmentFrom, remuxOutFile, hwaccel } = restarted;
      // Written after the restart: the first listed segment must be the
      // keyframe-anchored one the new child actually starts at — computed
      // (pure) here, but the actual write waits until after the guarded
      // commit below, same reasoning as the /seek and /audio-track routes.
      const playlist = newMethod === "TRANSCODE" ? buildM3u8(live.mediaFile.durationMs, HLS_SEGMENT_SECONDS, actualSegmentFrom) : null;

      const committed = await commitOrCancelRestart(req.params.sessionId, transcode, jobId, () =>
        db.playbackSession.updateMany({
          where: { id: req.params.sessionId, endedAt: null },
          data: { method: newMethod, positionMs: targetMs },
        }),
      );
      if (!committed) return reply.code(503).send({ error: "transcoder busy or session ended — retry shortly" });
      if (playlist !== null) await writePlaylistAtomically(newOutDir, playlist);

      liveSessions.set(req.params.sessionId, {
        ...live,
        transcode,
        outDir: newOutDir,
        currentSegmentFrom: actualSegmentFrom,
        playlistStartSegment: actualSegmentFrom,
        currentTranscodeJobId: jobId,
        deviceProfile: newProfile,
        method: newMethod,
        // restartTranscode always writes REMUX output to its own fresh
        // per-restart filename now (never plain "stream.mp4") — reconstructing
        // the path here instead of using its actual return value would 404
        // every request against a file that doesn't exist.
        remux: newMethod === "REMUX" ? { outFile: remuxOutFile!, startMs, patched: false } : null,
        // This restart's own GPU-slot decision, not the stale value the
        // ...live spread would otherwise carry forward.
        hwaccel,
      });
      // Only now, after the live entry points at the new file — the old
      // generation's writer already exited, so nothing opens it fresh again.
      if (live.remux?.outFile) void rm(live.remux.outFile, { force: true }).catch(() => {});

      return {
        restarted: true,
        method: newMethod,
        segmentFrom: actualSegmentFrom,
        pid: transcode.pid,
        killedPid: oldPid,
        actualStartMs: startMs,
        playlistUrl: newMethod === "TRANSCODE" ? `/playback/${req.params.sessionId}/playlist.m3u8` : null,
        streamUrl: newMethod === "REMUX" ? `/playback/${req.params.sessionId}/stream.mp4` : null,
      };
      } finally {
        if (reservingSpawn) pendingQualitySpawns.delete(req.params.sessionId);
      }
    },
  );
}

export function livePlaybackPids(): number[] {
  return [...liveSessions.values()].map((s) => s.transcode.pid);
}

/**
 * Idle reaper: any session that hasn't heartbeated in 5 minutes is dead —
 * kill its ffmpeg child, free its slot, mark it ended. Without this, closed
 * tabs / crashed players leave ffmpeg processes running forever.
 */
export async function reapStaleSessions(): Promise<number> {
  const stale = await db.playbackSession.findMany({
    where: { endedAt: null, lastHeartbeatAt: { lt: new Date(Date.now() - 5 * 60_000) } },
    select: { id: true },
  });
  for (const s of stale) {
    await stopSession(s.id);
  }
  // Jobs orphaned by an API restart: the in-memory liveSessions map is gone,
  // so neither the exit callback nor killSessionTranscode ever resolves them.
  // A RUNNING job whose session is already ended can never finish on its own.
  await db.transcodeJob.updateMany({
    where: {
      state: "RUNNING",
      session: { endedAt: { not: null } },
    },
    data: { state: "CANCELLED", endedAt: new Date() },
  });
  return stale.length;
}

/**
 * Deletes transcode directories orphaned by a previous API process. Sessions
 * are tracked in the in-memory liveSessions map — after a restart every dir
 * under config/transcode is garbage, whatever its PlaybackSession row says
 * (stopSession only runs while live). Runs once at boot, where the sweep cost
 * is invisible; the per-session rm in stopSession covers the steady state.
 */
export async function cleanOrphanedTranscodeDirs(): Promise<number> {
  const root = path.join(configDir(), "transcode");
  let removed = 0;
  try {
    for (const entry of await readdir(root, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      await rm(path.join(root, entry.name), { recursive: true, force: true });
      removed += 1;
    }
  } catch {
    // no transcode root yet — nothing to clean
  }
  return removed;
}

/** Cmdline of `pid`, or null if it's already gone (or not ours to inspect). */
function processCmdline(pid: number): string | null {
  try {
    return execFileSync("ps", ["-p", String(pid), "-o", "command="], { stdio: ["ignore", "ignore", "pipe"] }).toString().trim();
  } catch {
    return null;
  }
}

/**
 * Kills ffmpeg children orphaned by a previous API process (crash, dev
 * restart, `kill -9`). Their pids are recorded in transcode_jobs, but no
 * exit callback survives to release them — they'd burn CPU until the input
 * file ends. The cmdline guard (contains "ffmpeg" and this session's
 * transcode dir) makes PID-reuse after a long-dead process safe.
 */
export async function killOrphanedTranscodes(): Promise<number> {
  const running = await db.transcodeJob.findMany({
    where: { state: "RUNNING", pid: { not: null } },
    select: { id: true, pid: true, sessionId: true },
  });
  let killed = 0;
  for (const job of running) {
    const pid = job.pid as number | null;
    if (pid != null) {
      const cmdline = processCmdline(pid);
      const ours = cmdline?.includes("ffmpeg") && cmdline.includes(`transcode/${job.sessionId}`);
      if (ours) {
        try {
          process.kill(pid, "SIGKILL");
          killed += 1;
        } catch {
          // already gone
        }
      }
    }
    await db.transcodeJob.update({
      where: { id: job.id },
      data: { state: "CANCELLED", endedAt: new Date() },
    });
  }
  return killed;
}
