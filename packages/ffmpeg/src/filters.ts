/** Decode, filters and stream mapping, shared by live transcodes (hls.ts) and downloads (download.ts). */

import type { SourceHdr } from "./hdr.js";
import {
  cudaDeviceArgs,
  hwDecodeArgs,
  hwEncodeFilterTail,
  hwEncodeInitArgs,
  isHighBitDepth,
  isHwEncoder,
  type HwaccelState,
} from "./hwaccel.js";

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

interface SizeCaps {
  maxWidth?: number;
  maxHeight?: number;
}

/** Cap expressions for scale, scale_cuda and scale_npp alike. -2 follows the other side, or the source if both are -2. */
function scaleSize(caps: SizeCaps): { w: string; h: string } {
  return { w: `'min(${caps.maxWidth ?? -2},iw)'`, h: `'min(${caps.maxHeight ?? -2},ih)'` };
}

/**
 * Scale, tone map, 8-bit 4:2:0. Every encode we produce is 8-bit SDR, so an
 * HDR source is always tone-mapped here, whatever the client can display.
 * Scaling comes first: tone mapping costs per pixel, and 4K -> 1080p this way
 * round takes about a third of the time.
 */
export function cpuVideoFilters(opts: SizeCaps & { hdr?: SourceHdr | null }): string[] {
  const filters: string[] = [];
  if (opts.maxWidth !== undefined || opts.maxHeight !== undefined) {
    const { w, h } = scaleSize(opts);
    filters.push(`scale=${w}:${h}`);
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

export interface VideoPipelineInput extends SizeCaps {
  inputPath: string;
  /** Output encoder; libx264 when omitted. */
  videoCodec?: string;
  hwaccel?: HwaccelState;
  /** Source codec (ffprobe name, e.g. "hevc") and bit depth: they pick the decoder. */
  sourceVideoCodec?: string | null;
  bitDepth?: number | null;
  /** Source frame size: places burned-in bitmap subtitles. */
  sourceWidth?: number | null;
  sourceHeight?: number | null;
  /** Set for an HDR source: it gets tone-mapped, since the output is always SDR. */
  hdr?: SourceHdr | null;
  subtitleBurnIn?: SubtitleBurnIn;
}

/**
 * Resizes a bitmap subtitle canvas to the output width. The canvas is often a
 * different size from the video: 1080p subtitles on a 4K file, or a video
 * cropped or scaled down since. Drawn as is, they land in the wrong place or
 * off screen. `overlay=y=H-h` then lines up the bottom edges, which keeps
 * dialogue visible on videos with their black bars cropped off.
 */
function subtitleScale(input: VideoPipelineInput): string | null {
  const { sourceWidth: w, sourceHeight: h, maxWidth, maxHeight } = input;
  if (!w || !h) return null;
  const even = (n: number) => Math.round(n / 2) * 2;
  let outW = Math.min(maxWidth ?? w, w);
  let outH = Math.min(maxHeight ?? h, h);
  if (maxWidth === undefined) outW = even((w * outH) / h);
  else if (maxHeight === undefined) outH = even((h * outW) / w);
  // Both caps applying can squeeze one axis more than the other.
  const squeeze = Number(((outH * w) / (outW * h)).toFixed(4));
  return `scale=${outW}:trunc(ow/a*${squeeze}/2)*2`;
}

/**
 * NVIDIA path where scaling, 8-bit conversion and bitmap subtitles run on the
 * GPU, or null when something needs the CPU filters: tone mapping, text
 * subtitles (libass), or a build or driver without the filters (`filters` only
 * lists scale_cuda and overlay_cuda if they passed the startup check).
 */
function nvidiaPipeline(state: HwaccelState, input: VideoPipelineInput): { inputArgs: string[]; graph: string } | null {
  const sub = input.subtitleBurnIn;
  if (state.method !== "nvenc" || input.hdr || (sub && !sub.bitmap)) return null;
  const scaler = ["scale_cuda", "scale_npp"].find((f) => state.filters.has(f));
  if (!scaler || (sub && !(scaler === "scale_cuda" && state.filters.has("overlay_cuda")))) return null;

  const source = { codec: input.sourceVideoCodec ?? null, bitDepth: input.bitDepth ?? null };
  const decode = hwDecodeArgs(state, source);
  // Leave decoded frames on the GPU where hwDecodeArgs uses `-hwaccel cuda`,
  // and for 10-bit HEVC when scale_cuda is there to convert it. hwDecodeArgs
  // avoids -hwaccel for 10-bit because of the copy to system memory, which
  // never happens here.
  const inputArgs = decode.includes("-hwaccel") || (source.codec === "hevc" && scaler === "scale_cuda")
    ? ["-hwaccel", "cuda", "-hwaccel_device", "cu", "-hwaccel_output_format", "cuda"]
    : decode;
  // scale_npp only takes 8-bit frames; scale_cuda converts P010 itself.
  const uploadFormat = scaler === "scale_cuda" && isHighBitDepth(source) ? "p010" : "nv12";
  const { w, h } = scaleSize(input);
  // hwupload passes frames already on the GPU straight through. The rest are
  // software-decoded: 10-bit H.264, AV1, or a file `-hwaccel` turned out not to
  // support (4:4:4 H.264, say), which ffmpeg only finds out while decoding.
  // overlay_cuda blends alpha onto yuv420p only.
  const video =
    `format=${uploadFormat}|cuda,hwupload,${scaler}=w=${w}:h=${h}:format=${sub ? "yuv420p" : "nv12"}`;
  const subtitle = ["format=yuva420p", subtitleScale(input), "hwupload"].filter(Boolean).join(",");
  return {
    inputArgs: [...cudaDeviceArgs(state), ...inputArgs],
    graph: sub ? `[0:v]${video}[vpre];[0:s:${sub.streamIndex}]${subtitle}[sub];[vpre][sub]overlay_cuda=y=H-h[vout]` : video,
  };
}

/**
 * CPU filters. Subtitles are burned in after the tone map (so they are never
 * tone-mapped) and before the upload to a vaapi/qsv encoder: overlay and
 * libass only work on system-memory frames.
 */
function cpuGraph(input: VideoPipelineInput, hwTail: string[]): string {
  const pre = cpuVideoFilters(input).join(",");
  const tail = hwTail.map((f) => `,${f}`).join("");
  const sub = input.subtitleBurnIn;
  if (!sub) return pre + tail;
  if (!sub.bitmap) {
    return `[0:v]${pre},subtitles=${escapeFilterPath(input.inputPath)}:si=${sub.streamIndex}${tail}[vout]`;
  }
  const subtitle = subtitleScale(input) ?? "null";
  return `[0:v]${pre}[vpre];[0:s:${sub.streamIndex}]${subtitle}[sub];[vpre][sub]overlay=y=H-h${tail}[vout]`;
}

/** Everything about the video ahead of the encoder: `inputArgs` go before `-i`, `mapArgs` after it. */
export function videoPipeline(input: VideoPipelineInput & { audioRelIndex?: number }): {
  inputArgs: string[];
  mapArgs: string[];
} {
  const { hwaccel } = input;
  // pickVideoEncoder can fall back to a software encoder while `method` stays
  // on the hardware one. That encoder only accepts system-memory frames, so
  // encoder setup and uploads depend on the encoder, not the method.
  // Hardware decode is fine either way: it hands back system frames.
  const hwEncoder = hwaccel && isHwEncoder(hwaccel, input.videoCodec ?? "libx264") ? hwaccel : null;
  const { inputArgs, graph } = (hwEncoder && nvidiaPipeline(hwEncoder, input)) ?? {
    inputArgs: [
      ...(hwEncoder ? hwEncodeInitArgs(hwEncoder) : []),
      ...(hwaccel
        ? hwDecodeArgs(hwaccel, { codec: input.sourceVideoCodec ?? null, bitDepth: input.bitDepth ?? null })
        : []),
    ],
    graph: cpuGraph(input, hwEncoder ? hwEncodeFilterTail(hwEncoder) : []),
  };
  const audioMap = ["-map", `0:a:${input.audioRelIndex ?? 0}?`];
  return {
    inputArgs,
    mapArgs: input.subtitleBurnIn
      ? ["-filter_complex", graph, "-map", "[vout]", ...audioMap]
      : ["-map", "0:v:0", ...audioMap, "-vf", graph],
  };
}
