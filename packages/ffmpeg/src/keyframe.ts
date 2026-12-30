import { execFile } from "node:child_process";

// Bounds the probe so a wedged ffprobe (slow/stalled disk I/O) can't hang
// /playback/start forever — callers fall back to the raw position.
const KEYFRAME_PROBE_TIMEOUT_MS = 15_000;
// How far before the target the probe starts reading. Not a limit on the
// keyframe gap: ffprobe seeks to the keyframe at-or-before the interval start,
// so a sparser file still yields one, it just reads from further back.
const KEYFRAME_PROBE_WINDOW_SECONDS = 30;

/**
 * The keyframe ffmpeg's fast input seek (`-ss`) lands on for a target: the
 * last keyframe at-or-before it. REMUX starts its stream here (copy mode can
 * only begin at a keyframe); TRANSCODE uses it as the input-seek anchor.
 *
 * The interval needs an explicit start: `%TARGET` alone means "from the start
 * of the file", which reads everything up to the target off the disk.
 *
 * Null on any probe failure or an empty keyframe list (e.g. a target before
 * the file's first keyframe) — callers fall back to their legacy paths.
 */
export async function keyframeAtOrBeforeMs(path: string, positionMs: number): Promise<number | null> {
  if (positionMs <= 0) return 0;
  const target = positionMs / 1000;
  const start = Math.max(0, target - KEYFRAME_PROBE_WINDOW_SECONDS);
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
          `${start}%${target}`,
          path,
        ],
        { maxBuffer: 16 * 1024 * 1024, timeout: KEYFRAME_PROBE_TIMEOUT_MS },
        (err, stdout) => (err ? reject(err) : resolve(stdout)),
      );
    });
    let last: number | null = null;
    for (const line of out.split("\n")) {
      // parseFloat, not Number: ffprobe appends a trailing comma when a frame
      // carries side data. NaN (blank lines) fails the comparison below.
      const t = Number.parseFloat(line);
      if (t <= target && (last === null || t > last)) last = t;
    }
    // Floor, never round: a rounded-up anchor (59.9996 → 60000) combined with
    // an omitted post-input seek would start the stream early while reporting
    // the exact target — subtitles and clock would drift by the difference.
    return last === null ? null : Math.floor(last * 1000);
  } catch {
    return null;
  }
}
