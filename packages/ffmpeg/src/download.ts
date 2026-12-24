// ffmpeg args for OFFLINE DOWNLOADS (the TRANSCODE variant). One-off encode,
// not a realtime-serving path like live transcoding: quality over the speed
// settings buildFfmpegArgs in hls.ts uses.

import { cpuVideoFilters, videoMapArgs, type SubtitleBurnIn } from "./filters.js";
import type { SourceHdr } from "./hdr.js";
import { hwDecodeArgs, hwEncodeFilterTail, hwEncodeInitArgs, hwEncodeQualityArgs, type HwaccelState } from "./hwaccel.js";

export interface DownloadEncodeInput {
  inputPath: string;
  outputPath: string;
  /** Cap height (width auto) — clamped like playback's normalizeDeviceProfile. */
  maxHeight?: number;
  maxVideoBitrateKbps?: number;
  /** A selected bitmap/text subtitle track to burn in (bitmap tracks are the
   *  only way they're available offline — original-variant downloads reject
   *  them at creation instead). */
  subtitleBurnIn?: SubtitleBurnIn;
  /** Resolved hardware acceleration state — same contract as hls.ts's. */
  hwaccel?: HwaccelState;
  /** Output video encoder — defaults to libx264; pickVideoEncoder selects the hw encoder when hwaccel is active. */
  videoCodec?: string;
  /** Which audio track to keep, counted among audio streams only (`0:a:N`). Default 0. */
  audioRelIndex?: number;
  /** Source video codec + bit depth — picks the decoder (hwDecodeArgs). */
  sourceVideoCodec?: string | null;
  bitDepth?: number | null;
  /** Set for an HDR source: it gets tone-mapped, since the output is always SDR. */
  hdr?: SourceHdr | null;
}

/**
 * Self-contained MP4 at the requested caps: h264 (8-bit 4:2:0, B-frames off
 * for dts==pts cleanliness), AAC, faststart so the moov box leads and the file
 * is playable while still being downloaded. No segment muxing — this is a
 * single progressive file the client stores as one blob.
 */
export function buildDownloadArgs(input: DownloadEncodeInput): string[] {
  const args: string[] = ["-y", "-hide_banner", "-loglevel", "error"];
  if (input.hwaccel) {
    args.push(...hwEncodeInitArgs(input.hwaccel));
    args.push(...hwDecodeArgs(input.hwaccel, { codec: input.sourceVideoCodec ?? null, bitDepth: input.bitDepth ?? null }));
  }
  args.push("-i", input.inputPath);

  args.push(
    ...videoMapArgs({
      inputPath: input.inputPath,
      filters: cpuVideoFilters(input),
      hwTail: input.hwaccel ? hwEncodeFilterTail(input.hwaccel) : [],
      audioRelIndex: input.audioRelIndex,
      subtitleBurnIn: input.subtitleBurnIn,
    }),
  );

  // Downloads are quality-first: hw encoders get their equivalent options
  // (hwEncodeQualityArgs defaults) — a one-off encode can afford the slower
  // software path too, so this is the same selection as live transcoding.
  const hwQuality = input.hwaccel ? hwEncodeQualityArgs(input.hwaccel, input.maxVideoBitrateKbps) : null;
  args.push("-c:v", input.videoCodec ?? "libx264");
  if (hwQuality) args.push(...hwQuality, "-bf", "0");
  else args.push("-preset", "fast", "-crf", "20", "-bf", "0");
  if (input.maxVideoBitrateKbps !== undefined) {
    args.push("-maxrate", `${input.maxVideoBitrateKbps}k`, "-bufsize", `${input.maxVideoBitrateKbps * 2}k`);
  }
  args.push("-c:a", "aac");
  // Matroska sources can carry dozens of streams; a small muxer queue aborts
  // the whole job mid-encode ("Too many packets buffered").
  args.push("-max_muxing_queue_size", "4096");
  // faststart relocates moov to the front — the file plays progressively
  // while it's still being written by the client's downloader.
  args.push("-movflags", "+faststart", "-f", "mp4", input.outputPath);
  return args;
}
