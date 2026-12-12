/**
 * Pure decision logic for browser (OPFS) downloads — no DOM, no fetch, no
 * storage, so it runs under `node --test` (download-logic.test.ts). The
 * worker and the orchestration layer call into this for every judgement
 * call: what Range to ask for next, what a response means for the partial
 * file, whether the quota fits, and which server variant a browser can play.
 */

/** One HTTP Range request per chunk — each gets a fresh token, so a long download never outlives its auth. */
export const CHUNK_BYTES = 8 * 1024 * 1024;

/** `Content-Range: bytes 0-99/1000` (total may be `*`). Null when absent or malformed. */
export function parseContentRange(header: string | null): { start: number; end: number; total: number | null } | null {
  if (!header) return null;
  const m = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec(header.trim());
  if (!m) return null;
  const start = Number(m[1]);
  const end = Number(m[2]);
  if (end < start) return null;
  return { start, end, total: m[3] === "*" ? null : Number(m[3]) };
}

/** The next `Range` header value to request, given what's already on disk. Null when there's nothing left. */
export function nextRange(written: number, total: number | null, chunk = CHUNK_BYTES): string | null {
  if (total !== null && written >= total) return null;
  const last = total !== null ? Math.min(written + chunk, total) - 1 : written + chunk - 1;
  return `bytes=${written}-${last}`;
}

export type RangeAction =
  /** Body continues the file exactly at `written` — write it at that offset. */
  | { action: "append"; total: number | null }
  /** Body is the whole file (a 200: the server ignored Range) — truncate to 0 and write it from the start. */
  | { action: "restart" }
  /** A 206 for the file's start, not our offset — truncate and keep fetching ranges from this chunk on. */
  | { action: "rewind"; total: number | null }
  /** The partial on disk can't be trusted (size disagrees with the server) — delete it and start over. */
  | { action: "discard" }
  /** Nothing more to fetch (416 past the end of a file we already hold, at the expected size). */
  | { action: "complete" }
  /** Token expired/revoked — get a fresh one and retry the same range. */
  | { action: "auth" }
  | { action: "error"; message: string; retryable: boolean };

/** What a ranged response means for a partial file holding `written` bytes. */
export function interpretRangeResponse(
  status: number,
  contentRange: string | null,
  written: number,
  expectedSize: number | null = null,
): RangeAction {
  if (status === 206) {
    const cr = parseContentRange(contentRange);
    if (cr && cr.start === written) return { action: "append", total: cr.total };
    if (cr && cr.start === 0) return { action: "rewind", total: cr.total };
    // Some other chunk (a confused cache/proxy): never write it as the file.
    return { action: "error", message: "the server sent the wrong part of the file", retryable: true };
  }
  if (status === 200) return { action: "restart" };
  if (status === 416) {
    if (written === 0) return { action: "error", message: "the server has no bytes for this file", retryable: false };
    // Asked past the end: done only if what we hold is the size we expect.
    return expectedSize === null || written === expectedSize ? { action: "complete" } : { action: "discard" };
  }
  if (status === 401) return { action: "auth" };
  if (status === 404) return { action: "error", message: "the download is gone from the server", retryable: false };
  return { action: "error", message: `server answered ${status}`, retryable: status >= 500 || status === 429 };
}

/** Backoff between retries of a failed chunk (network drop, 5xx). Capped; resets on progress. */
export function retryDelayMs(attempt: number): number {
  return Math.min(30_000, 1000 * 2 ** Math.max(0, attempt));
}
export const MAX_RETRIES = 8;

// ── Storage ──────────────────────────────────────────────────────────────────

/** Headroom kept free beyond the file itself — subtitles, fonts, the browser's own bookkeeping. */
export const QUOTA_HEADROOM_BYTES = 64 * 1024 * 1024;

/**
 * Null when `needed` bytes fit in what navigator.storage.estimate() reports
 * as free, otherwise the numbers for a "Needs X, Y free" message. An estimate
 * without a quota (old engines) can't be checked — let the write try and
 * rely on QuotaExceededError instead.
 */
export function quotaShortfall(needed: number, estimate: { usage?: number; quota?: number }): { needed: number; free: number } | null {
  if (estimate.quota === undefined) return null;
  const free = Math.max(0, estimate.quota - (estimate.usage ?? 0));
  return needed + QUOTA_HEADROOM_BYTES <= free ? null : { needed, free };
}

export function fmtBytes(n: number | null | undefined): string {
  if (n == null) return "—";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  return `${(n / 1024 / 1024 / 1024).toFixed(1)} GB`;
}

export function fmtRate(bytesPerSec: number): string {
  return `${fmtBytes(Math.round(bytesPerSec))}/s`;
}

/** "4 min left" style; null when there's no meaningful rate yet. */
export function fmtEta(remainingBytes: number, bytesPerSec: number | undefined): string | null {
  if (!bytesPerSec || bytesPerSec < 1 || remainingBytes <= 0) return null;
  const s = remainingBytes / bytesPerSec;
  if (s < 60) return "under a minute left";
  if (s < 3600) return `${Math.round(s / 60)} min left`;
  const h = Math.floor(s / 3600);
  const m = Math.round((s % 3600) / 60);
  return m > 0 ? `${h} h ${m} min left` : `${h} h left`;
}

/** Exponential moving average of a byte rate, sampled at most every `minGapMs`. */
export function rateTracker(minGapMs = 500): (bytes: number, nowMs: number) => number | undefined {
  let last: { t: number; b: number } | null = null;
  let rate: number | undefined;
  return (bytes, now) => {
    if (!last || bytes < last.b) {
      last = { t: now, b: bytes };
      return rate;
    }
    const dt = now - last.t;
    if (dt < minGapMs) return rate;
    const inst = ((bytes - last.b) / dt) * 1000;
    rate = rate === undefined ? inst : rate * 0.7 + inst * 0.3;
    last = { t: now, b: bytes };
    return rate;
  };
}

export function quotaMessage(s: { needed: number; free: number }): string {
  return `Not enough space on this device — needs ${fmtBytes(s.needed)}, ${fmtBytes(s.free)} free.`;
}

// ── Variant choice ───────────────────────────────────────────────────────────

export type DownloadQuality = "720p" | "1080p" | "original";

export interface PlayableFile {
  /** ffprobe format_name, e.g. "mov,mp4,m4a,3gp,3g2,mj2" or "matroska,webm". */
  container: string | null;
  video: { codec: string | null; height: number | null; isHdr: boolean } | null;
  audioTracks: { codec: string | null }[];
}

const BROWSER_AUDIO = new Set(["aac", "mp3", "opus"]);

/**
 * Can a browser <video> play the server's "original" artifact (a verbatim
 * copy of the source) as-is? Only an MP4-family container qualifies:
 * ffprobe reports webm as "matroska,webm", indistinguishable from MKV, so
 * both take the transcode path. Codecs must be ones every engine decodes
 * (h264, or hevc when this browser said it can) and SDR.
 */
export function originalIsBrowserPlayable(file: PlayableFile, videoCodecs: readonly string[]): boolean {
  const parts = (file.container ?? "").split(",").map((p) => p.trim());
  if (!parts.some((p) => p === "mp4" || p === "mov")) return false;
  const v = file.video;
  if (!v || !v.codec || v.isHdr || !videoCodecs.includes(v.codec)) return false;
  const firstAudio = file.audioTracks[0];
  return !firstAudio || (firstAudio.codec !== null && BROWSER_AUDIO.has(firstAudio.codec));
}

/** The qualities to offer for this file, best default first. */
export function qualityOptions(file: PlayableFile, videoCodecs: readonly string[]): DownloadQuality[] {
  // 1080p default everywhere (phones decode it fine); 720p is the space saver.
  const opts: DownloadQuality[] = ["1080p", "720p"];
  // 1080p on a ≤720p source is the same encode as 720p — don't offer a fake choice.
  const height = file.video?.height ?? null;
  const distinct = height === null || height > 720 ? opts : (["720p"] as DownloadQuality[]);
  return originalIsBrowserPlayable(file, videoCodecs) ? [...distinct, "original"] : distinct;
}

/**
 * Does a saved copy look at least as good as streaming would? "original" is
 * the source itself. A capped copy wins when the stream can't beat its height
 * (a small source, or the viewer capped streaming quality); a tie goes to the
 * download — same picture, instant start, no server encode.
 */
export function savedBeatsStream(saved: DownloadQuality, sourceHeight: number | null, streamMaxHeight: number | null): boolean {
  if (saved === "original") return true;
  const streamHeight = Math.min(sourceHeight ?? Infinity, streamMaxHeight ?? Infinity);
  return (saved === "720p" ? 720 : 1080) >= streamHeight;
}

/** The server variant for a quality pick: everything but "original" is a capped MP4 (h264/aac, faststart). */
export function variantFor(q: DownloadQuality): { kind: "original" } | { kind: "transcode"; maxHeight: number } {
  if (q === "original") return { kind: "original" };
  return { kind: "transcode", maxHeight: q === "720p" ? 720 : 1080 };
}

// ── Device identity ──────────────────────────────────────────────────────────

/** "Safari on iPhone" — the Device row's display name in session/device lists. */
export function deviceNameFromUA(ua: string, maxTouchPoints = 0): string {
  const browser = /Edg\//.test(ua)
    ? "Edge"
    : /OPR\//.test(ua)
      ? "Opera"
      : /Firefox\/|FxiOS\//.test(ua)
        ? "Firefox"
        : /Chrome\/|CriOS\//.test(ua)
          ? "Chrome"
          : /Safari\//.test(ua)
            ? "Safari"
            : "Browser";
  const os = /iPhone|iPod/.test(ua)
    ? "iPhone"
    : /iPad/.test(ua) || (/Macintosh/.test(ua) && maxTouchPoints > 1)
      ? "iPad"
      : /Android/.test(ua)
        ? "Android"
        : /Macintosh|Mac OS X/.test(ua)
          ? "Mac"
          : /Windows/.test(ua)
            ? "Windows"
            : /CrOS/.test(ua)
              ? "ChromeOS"
              : /Linux/.test(ua)
                ? "Linux"
                : "this device";
  return `${browser} on ${os}`;
}

/** iOS/iPadOS (incl. iPadOS's desktop-class UA, which only touch support gives away). */
export function isAppleMobile(ua: string, maxTouchPoints = 0): boolean {
  return /iPhone|iPod|iPad/.test(ua) || (/Macintosh/.test(ua) && maxTouchPoints > 1);
}

/** Safari proper on iOS/iPadOS (not Chrome/Firefox/Edge for iOS, which can't be the install target we describe). */
export function isIosSafari(ua: string, maxTouchPoints = 0): boolean {
  return isAppleMobile(ua, maxTouchPoints) && /Safari\//.test(ua) && !/CriOS|FxiOS|EdgiOS|OPiOS/.test(ua);
}

