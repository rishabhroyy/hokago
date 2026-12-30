import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { hwDecodeArgs, reportHwFailure, type HwaccelState, type VideoSource } from "@hokago/ffmpeg/hwaccel";
import { acquireGpuSlot, releaseGpuSlot } from "@hokago/queue";
import { trackPid, untrackPid } from "./child-registry.js";

// A background thumbnail pass has nowhere near the urgency of someone
// actively watching something — wait just long enough to smooth over a
// fleeting handoff, then fall back to CPU for this one pass rather than
// making the GPU's shared session budget (see @hokago/queue's
// acquireGpuSlot) contend with a live playback transcode that's blocking a
// real viewer.
const GPU_SLOT_WAIT_MS = 3_000;

const POSTER_WIDTH = 1000;
const POSTER_HEIGHT = 1500; // 2:3
const CANDIDATE_COUNT = 5;

// Artwork extraction is decode-heavy on big files (cropdetect, candidate
// scans), so passes with a `source` get hardware decode args when the worker
// has enabled that. The state is looked up per pass: a runtime failure turns
// hardware off, and it comes back after a cooldown (see getHwaccel).
let lookUpHwaccel: (() => Promise<HwaccelState>) | null = null;

/** Called once at worker boot with getHwaccel. Never called → CPU. */
export function setArtworkHwaccel(lookUp: () => Promise<HwaccelState>): void {
  lookUpHwaccel = lookUp;
}

// Global cap on live ffmpeg children in this process, whatever the job mix
// (artwork jobs × internal passes, trickplay jobs × per-job tile fan-out).
// An uncapped wave — 8 trickplay jobs × 4 tiles on a CPU-only box — stacks
// hundreds of MB per software HEVC-10bit decode and OOMs the host, and the
// SIGKILLed decodes then look like file failures. HOKAGO_FFMPEG_SPAWNS
// (default 12) bounds worst-case memory; excess spawns queue FIFO, never
// fail. CPU-bound decodes just take longer under the queue — correctness
// is untouched.
const MAX_FFMPEG_SPAWNS = Math.max(1, Number(process.env.HOKAGO_FFMPEG_SPAWNS ?? 12));
let activeFfmpegSpawns = 0;
const ffmpegSpawnWaiters: Array<() => void> = [];

async function withFfmpegSpawn<T>(fn: () => Promise<T>): Promise<T> {
  if (activeFfmpegSpawns >= MAX_FFMPEG_SPAWNS) {
    await new Promise<void>((resolve) => {
      ffmpegSpawnWaiters.push(resolve);
    });
  } else {
    activeFfmpegSpawns++;
  }
  try {
    return await fn();
  } finally {
    // Hand the freed slot straight to the next waiter (the active count
    // stays put); only decrement when nobody is waiting.
    const next = ffmpegSpawnWaiters.shift();
    if (next) next();
    else activeFfmpegSpawns--;
  }
}

/** Registers the child's PID so a worker's SIGTERM handler can reap it . */
async function runFfmpegInner(args: string[], timeoutMs?: number): Promise<{ stdout: string; stderr: string }> {
  return withFfmpegSpawn(() => {
    return new Promise((resolve, reject) => {
      const child = execFile("ffmpeg", args, { maxBuffer: 32 * 1024 * 1024, timeout: timeoutMs }, (err, stdout, stderr) => {
        untrackPid(child.pid);
        if (err) {
          const e = err as Error & { stderr?: string };
          (e as unknown as { stderr: string }).stderr = stderr;
          reject(e);
        } else resolve({ stdout, stderr });
      });
      trackPid(child.pid);
    });
  });
}

export interface RunFfmpegOptions {
  timeoutMs?: number;
  /** The video being decoded. Hardware decode is only used when this is given: images and generated inputs never benefit from it. */
  source?: VideoSource | null;
}

export async function runFfmpeg(args: string[], opts: RunFfmpegOptions = {}): Promise<{ stdout: string; stderr: string }> {
  const { source, timeoutMs } = opts;
  const hwState = source && lookUpHwaccel ? await lookUpHwaccel() : null;
  const hwArgs = hwState && source ? hwDecodeArgs(hwState, source) : [];
  if (!hwState || hwState.method === "none" || hwArgs.length === 0) return runFfmpegInner(args, timeoutMs);
  const { method } = hwState;
  // Cross-process GPU budget shared with apps/api's live transcodes (see
  // @hokago/queue's acquireGpuSlot) — a background pass that can't get a
  // slot within GPU_SLOT_WAIT_MS just runs this one call on CPU instead of
  // contending with playback for the GPU's real concurrent-session capacity.
  const gpuSlot = await acquireGpuSlot(GPU_SLOT_WAIT_MS, "background");
  if (gpuSlot === null) return runFfmpegInner(args, timeoutMs);
  try {
    return await runFfmpegInner([...hwArgs, ...args], timeoutMs);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const stderr = (err as { stderr?: string }).stderr ?? "";
    if (/hwaccel|CUDA|cuvid|vaapi|qsv|nv12|Failed to/i.test(msg + stderr)) {
      reportHwFailure(method, msg.slice(0, 200));
      // Retry once on CPU — a flaky driver must not poison every thumbnail
      return runFfmpegInner(args, timeoutMs);
    }
    throw err;
  } finally {
    void releaseGpuSlot(gpuSlot);
  }
}

/** Runs a single ffmpeg pass over a short window near sampleAtSec, parses the last crop=W:H:X:Y (— black bars would otherwise skew scoring and composition). */
async function detectCrop(filePath: string, sampleAtSec: number, source: VideoSource | null): Promise<string | null> {
  try {
    const { stderr } = await runFfmpeg(
      ["-ss", String(sampleAtSec), "-i", filePath, "-t", "5", "-vf", "cropdetect=round=2", "-f", "null", "-"],
      { source },
    );
    const matches = [...stderr.matchAll(/crop=(\d+:\d+:\d+:\d+)/g)];
    return matches.length > 0 ? (matches.at(-1)![1] ?? null) : null;
  } catch {
    return null;
  }
}

async function extractCandidateFrame(
  filePath: string,
  atSec: number,
  cropFilter: string | null,
  outPath: string,
  source: VideoSource | null,
): Promise<boolean> {
  // JPEG is full-range-only; hw-decoded nv12 frames are limited-range and
  // mjpeg rejects them — append format=yuvj420p + setsar=1 so a hardware
  // decode can't hang the extraction and the output has square pixels.
  const base = "thumbnail=50,format=yuvj420p,setsar=1";
  const vf = cropFilter ? `crop=${cropFilter},${base}` : base;
  try {
    await runFfmpeg(["-y", "-ss", String(atSec), "-i", filePath, "-vf", vf, "-frames:v", "1", "-q:v", "2", outPath], { source });
    return true;
  } catch {
    return false;
  }
}

interface FrameScore {
  yavg: number;
  yrange: number;
  satavg: number;
  blur: number;
  rejected: boolean;
  score: number;
}

// blurdetect on real 1080p frames: crisp ones land ~4–7, motion-blurred or
// soft-focus ones 10+.
const MAX_BLUR = 10;

/** Classical scoring : reject near-black/near-white, low-variance and blurry frames, then score by colorfulness + contrast. No ML. */
async function scoreFrame(imgPath: string): Promise<FrameScore> {
  const { stdout } = await runFfmpeg(["-i", imgPath, "-vf", "signalstats,blurdetect,metadata=print:file=-", "-f", "null", "-"]);

  const grab = (key: string): number => {
    const m = new RegExp(`lavfi\\.signalstats\\.${key}=([0-9.]+)`).exec(stdout);
    return m ? Number.parseFloat(m[1]!) : 0;
  };

  const ymin = grab("YMIN");
  const ymax = grab("YMAX");
  const yavg = grab("YAVG");
  const satavg = grab("SATAVG");
  const yrange = ymax - ymin;
  const blur = Number.parseFloat(/lavfi\.blur=([0-9.]+)/.exec(stdout)?.[1] ?? "0");

  const rejected = yavg < 20 || yavg > 235 || yrange < 20 || blur > MAX_BLUR;
  const score = satavg + yrange * 0.5;

  return { yavg, yrange, satavg, blur, rejected, score };
}

export interface SelectedFrame {
  path: string;
  atSec: number;
  /** scoreFrame's colorfulness + contrast — lets a series pick its best episode frame. */
  score: number;
}

/**
 * Picks a real frame from the film for backdrop/still use . This is
 * the artwork kind that genuinely generates well — a frame from the movie
 * *is* a usable 16:9 image of the movie.
 */
export async function selectBestFrame(
  filePath: string,
  durationMs: number,
  source: VideoSource | null,
): Promise<SelectedFrame | null> {
  const durationSec = durationMs / 1000;
  const windowStart = durationSec * 0.05;
  const windowEnd = durationSec * 0.85;
  if (windowEnd <= windowStart) return null;

  const workDir = await mkdtemp(path.join(tmpdir(), "hokago-frame-"));
  try {
    const cropFilter = await detectCrop(filePath, windowStart + (windowEnd - windowStart) / 2, source);

    const timestamps = Array.from(
      { length: CANDIDATE_COUNT },
      (_, i) => windowStart + ((windowEnd - windowStart) * (i + 0.5)) / CANDIDATE_COUNT,
    );

    const candidates: { atSec: number; path: string; score: FrameScore }[] = [];
    for (const [i, atSec] of timestamps.entries()) {
      const outPath = path.join(workDir, `candidate-${i}.jpg`);
      const ok = await extractCandidateFrame(filePath, atSec, cropFilter, outPath, source);
      if (!ok) continue;
      const score = await scoreFrame(outPath);
      candidates.push({ atSec, path: outPath, score });
    }

    if (candidates.length === 0) return null;

    const usable = candidates.filter((c) => !c.score.rejected);
 // "cannot fail" — if every candidate got rejected, fall back to the
    // middle-most one rather than shipping no artwork at all.
    const pool = usable.length > 0 ? usable : candidates;
    const best = pool.reduce((a, b) => (b.score.score > a.score.score ? b : a));

    const stablePath = path.join(tmpdir(), `hokago-frame-${randomUUID()}.jpg`);
    // Light denoise + contrast-adaptive sharpen: web encodes are soft, and the
    // billboard shows this frame full-bleed. q:v 2 — a bare re-encode here
    // fell back to ffmpeg's default JPEG quality and smeared every backdrop.
    await runFfmpeg(["-y", "-i", best.path, "-vf", "hqdn3d=1.5:1.5:0:0,cas=0.8", "-q:v", "2", stablePath]);
    return { path: stablePath, atSec: best.atSec, score: best.score.score };
  } catch {
    return null;
  } finally {
    await rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Composes a 2:3 poster from a 16:9 (or arbitrary) source frame via
 * blur-extend (default): a blurred, darkened crop of the same frame
 * fills the background, the frame itself is centered on top at full width.
 * No text/gradient — baked-in title typography was explicitly dropped for
 * now (no drawtext filter in this ffmpeg build).
 */
export async function composePoster(sourceImagePath: string): Promise<Buffer> {
  const outPath = path.join(tmpdir(), `hokago-poster-${randomUUID()}.jpg`);
  // Ensure square pixels (setsar=1) and full-range yuvj420p for JPEG output;
  // the previous filter left SAR 179:180 on 4:3 sources, which some browsers
  // render as slightly stretched ("weird" thumbs). q:v 2 preserves detail.
  const filterComplex =
    `[0:v]scale=${POSTER_WIDTH}:${POSTER_HEIGHT}:force_original_aspect_ratio=increase,` +
    `crop=${POSTER_WIDTH}:${POSTER_HEIGHT},setsar=1,boxblur=20:20,eq=brightness=-0.15[bg];` +
    `[0:v]scale=${POSTER_WIDTH}:-1:flags=lanczos,setsar=1,format=yuvj420p[fg];` +
    `[bg][fg]overlay=(W-w)/2:(H-h)/2:format=yuv420[out]`;

  try {
    await runFfmpeg([
      "-y",
      "-i",
      sourceImagePath,
      "-filter_complex",
      filterComplex,
      "-map",
      "[out]",
      "-frames:v",
      "1",
      "-q:v",
      "2",
      outPath,
    ]);
    return await readFile(outPath);
  } finally {
    await rm(outPath, { force: true }).catch(() => {});
  }
}
