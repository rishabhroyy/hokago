/** The CPU filter chain and stream mapping shared by live transcodes (hls.ts) and downloads (download.ts). */

import type { SourceHdr } from "./hdr.js";

export interface SubtitleBurnIn {
  /** Index among subtitle streams, not the absolute container index. */
  streamIndex: number;
  /** `true` for PGS/VOBSUB/DVBSUB (composited via `overlay`), `false` for text formats (rendered via libass). */
  bitmap: boolean;
}

/**
 * PQ/HLG BT.2020 -> SDR BT.709: linear light, regrade the primaries, apply the
 * tone curve, back to a display-referred signal. Without it HDR reads grey and
 * foggy. The tags are set first because zscale refuses untagged input, and
 * some HDR files (Dolby Vision profile 5) carry none.
 */
function toneMapFilters(hdr: SourceHdr): string[] {
  return [
    `setparams=color_primaries=bt2020:color_trc=${hdr.transfer}:colorspace=bt2020nc`,
    "zscale=t=linear:npl=100",
    "format=gbrpf32le",
    "zscale=p=bt709",
    "tonemap=hable:desat=0",
    "zscale=t=bt709:m=bt709:r=tv",
  ];
}

/**
 * Scale, tone map, 8-bit 4:2:0. Every encode we produce is 8-bit SDR, so an
 * HDR source is always tone-mapped here, whatever the client can display.
 * Scaling comes first: tone mapping costs per pixel, and 4K -> 1080p this way
 * round takes about a third of the time.
 */
export function cpuVideoFilters(opts: { maxWidth?: number; maxHeight?: number; hdr?: SourceHdr | null }): string[] {
  const filters: string[] = [];
  if (opts.maxWidth !== undefined || opts.maxHeight !== undefined) {
    filters.push(`scale='min(${opts.maxWidth ?? -2},iw)':'min(${opts.maxHeight ?? -2},ih)'`);
  }
  if (opts.hdr) filters.push(...toneMapFilters(opts.hdr));
  // Browsers can't decode high-bit-depth h264, and every other step preserves
  // the source's depth.
  filters.push("format=yuv420p");
  return filters;
}

// ffmpeg filter option values split on ':' and quote on "'" — escape both so
// a real filesystem path survives being embedded inside a filtergraph string.
function escapeFilterPath(p: string): string {
  return p.replace(/\\/g, "\\\\").replace(/:/g, "\\:").replace(/'/g, "\\'");
}

/**
 * `-map` and filter args. Subtitles are burned in after `filters` (so they are
 * never tone-mapped) and before `hwTail`, the upload to a hardware encoder:
 * overlay and libass only work on system-memory frames.
 */
export function videoMapArgs(opts: {
  inputPath: string;
  filters: string[];
  hwTail: string[];
  audioRelIndex?: number;
  subtitleBurnIn?: SubtitleBurnIn;
}): string[] {
  const audioMap = `0:a:${opts.audioRelIndex ?? 0}?`;
  const pre = opts.filters.join(",");
  const tail = opts.hwTail.map((f) => `,${f}`).join("");
  if (!opts.subtitleBurnIn) {
    return ["-map", "0:v:0", "-map", audioMap, "-vf", pre + tail];
  }
  const { streamIndex, bitmap } = opts.subtitleBurnIn;
  const graph = bitmap
    ? `[0:v]${pre}[vpre];[vpre][0:s:${streamIndex}]overlay${tail}[vout]`
    : `[0:v]${pre},subtitles=${escapeFilterPath(opts.inputPath)}:si=${streamIndex}${tail}[vout]`;
  return ["-filter_complex", graph, "-map", "[vout]", "-map", audioMap];
}
