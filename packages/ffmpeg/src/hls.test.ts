import assert from "node:assert/strict";
import { test } from "node:test";

import { buildFfmpegArgs, buildM3u8, segmentCount, segmentForPosition, type SegmentJobInput } from "./hls.js";
import type { SourceHdr } from "./hdr.js";
import type { HwaccelState } from "./hwaccel.js";

const nvencHwaccel: HwaccelState = {
  requested: "auto",
  method: "nvenc",
  device: "0",
  available: [{ method: "nvenc", device: "0" }],
  encoders: new Set(["h264_nvenc", "hevc_nvenc", "av1_nvenc"]),
  filters: new Set(["scale_cuda", "overlay_cuda", "scale_npp"]),
  decoders: new Set(["hevc_cuvid"]),
  disabledAfterFailure: false,
  note: null,
};

const baseInput: SegmentJobInput = {
  inputPath: "/media/anime/example.mkv",
  outputDir: "/tmp/out",
  startSegment: 0,
  segmentSeconds: 4,
  seekMs: 0,
  hwaccel: nvencHwaccel,
  videoCodec: "h264_nvenc",
  sourceVideoCodec: "hevc",
  bitDepth: 10,
  audioCodec: "aac",
  maxWidth: 1920,
  maxHeight: 1080,
};

const pq: SourceHdr = { transfer: "smpte2084", passthrough: true };
const videoEncoder = (args: string[]) => args[args.lastIndexOf("-c:v") + 1];
/** Everything before -i that picks a decoder. */
const decoderArgs = (args: string[]) => {
  const input = args.slice(args.indexOf("error") + 1, args.indexOf("-i"));
  return input[0] === "-init_hw_device" ? input.slice(4) : input;
};

// 10-bit sources must never go through `-hwaccel cuda` (see hwDecodeArgs).
// These cover every filter combination, since each takes a different path.
test("10-bit HEVC on nvenc, plain: hevc_cuvid decode, then uploaded for GPU scale and encode", () => {
  const args = buildFfmpegArgs(baseInput);
  assert.deepEqual(decoderArgs(args), ["-c:v", "hevc_cuvid"]);
  assert.match(args[args.indexOf("-vf") + 1]!, /^format=p010\|cuda,hwupload,scale_cuda=.*format=nv12$/);
  assert.equal(videoEncoder(args), "h264_nvenc");
});

test("10-bit HEVC on nvenc with tone mapping: hevc_cuvid decode, CPU filters, nvenc encode", () => {
  const args = buildFfmpegArgs({ ...baseInput, hdr: pq });
  assert.deepEqual(decoderArgs(args), ["-c:v", "hevc_cuvid"]);
  const vf = args[args.indexOf("-vf") + 1]!;
  assert.match(vf, /^scale=.*,setparams=.*tonemap=/);
  // Reducing to 8-bit before the tone map would band.
  assert.equal(vf.includes("nv12"), false);
  assert.equal(videoEncoder(args), "h264_nvenc");
});

test("10-bit HEVC on nvenc with bitmap burn-in: hevc_cuvid decode, GPU overlay, nvenc encode", () => {
  const args = buildFfmpegArgs({ ...baseInput, subtitleBurnIn: { streamIndex: 0, bitmap: true } });
  assert.deepEqual(decoderArgs(args), ["-c:v", "hevc_cuvid"]);
  assert.match(args[args.indexOf("-filter_complex") + 1]!, /format=p010\|cuda,hwupload,.*overlay_cuda=y=H-h\[vout\]$/);
  assert.equal(videoEncoder(args), "h264_nvenc");
});

// --enable-cuvid and --enable-nvenc are independent configure flags.
test("10-bit HEVC without hevc_cuvid in the build: software decode, still nvenc encode", () => {
  for (const extra of [{}, { hdr: pq }, { subtitleBurnIn: { streamIndex: 0, bitmap: true } }]) {
    const args = buildFfmpegArgs({ ...baseInput, ...extra, hwaccel: { ...nvencHwaccel, decoders: new Set() } });
    assert.deepEqual(decoderArgs(args), []);
    assert.equal(videoEncoder(args), "h264_nvenc");
  }
});

// NVDEC has no 10-bit H.264, so ffmpeg would hand software frames to a filter
// chain expecting CUDA ones and die, taking hwaccel down for the whole process.
test("10-bit H.264 on nvenc: software decode, uploaded for GPU scale and encode", () => {
  const args = buildFfmpegArgs({ ...baseInput, sourceVideoCodec: "h264" });
  assert.deepEqual(decoderArgs(args), []);
  assert.match(args[args.indexOf("-vf") + 1]!, /^format=p010\|cuda,hwupload,scale_cuda=.*format=nv12$/);
  assert.equal(videoEncoder(args), "h264_nvenc");
});

test("8-bit HEVC on nvenc keeps frames on the GPU from decode to encode", () => {
  const args = buildFfmpegArgs({ ...baseInput, bitDepth: 8 });
  assert.deepEqual(decoderArgs(args), ["-hwaccel", "cuda", "-hwaccel_device", "cu", "-hwaccel_output_format", "cuda"]);
  assert.match(args[args.indexOf("-vf") + 1]!, /^format=nv12\|cuda,hwupload,scale_cuda=/);
});

test("a software encoder picked by the caller is left alone", () => {
  const args = buildFfmpegArgs({ ...baseInput, hdr: pq, videoCodec: "libx265" });
  assert.equal(videoEncoder(args), "libx265");
  assert.equal(args[args.indexOf("-crf") + 1], "23");
});

test("nvenc gets a real quality target, the caller's cap, and IDR keyframes at segment boundaries", () => {
  const args = buildFfmpegArgs({ ...baseInput, maxVideoBitrateKbps: 8000 });
  const joined = args.join(" ");
  assert.equal(args.includes("-crf"), false);
  assert.match(joined, /-preset p5 -rc vbr -cq 23 -b:v 0 .*-maxrate 8000k -bufsize 16000k/);
  assert.match(joined, /-force_key_frames \S+ -forced-idr 1/);
});

test("a software encode gets neither nvenc's rate control nor -forced-idr", () => {
  const args = buildFfmpegArgs({ ...baseInput, hwaccel: undefined, videoCodec: "libx264" });
  assert.equal(args[args.indexOf("-crf") + 1], "23");
  assert.equal(args.includes("-cq"), false);
  assert.equal(args.includes("-forced-idr"), false);
});

// The trap: an HDR-capable client still gets an 8-bit SDR encode when quality is
// lowered or subtitles are burned in. `passthrough` must not switch tone mapping off.
test("an HDR source is tone-mapped even when the client could show it as is", () => {
  for (const extra of [{}, { maxWidth: 1280, maxHeight: 720 }, { subtitleBurnIn: { streamIndex: 0, bitmap: true } }]) {
    const args = buildFfmpegArgs({ ...baseInput, ...extra, hdr: pq });
    assert.match(args.join(" "), /tonemap=hable.*format=yuv420p/);
  }
  assert.equal(buildFfmpegArgs(baseInput).join(" ").includes("tonemap"), false);
});

test("buildM3u8 still produces a sane playlist (sanity check, unrelated to this fix)", () => {
  const playlist = buildM3u8(12_000, 4);
  assert.match(playlist, /#EXTM3U/);
});

// The seek-exactness fix: the legacy split (-ss target-30s before -i, -ss
// 30s after) measures the accurate seek from wherever the input seek lands,
// not the requested value — landing up to a keyframe gap early on
// sparse-keyframe MKVs while the server reports the exact target. An
// explicit fastSeekMs (a probed keyframe) anchors the input seek so the
// remainder lands frame-exact.
function seekArgs(input: SegmentJobInput): { before: string | null; after: string | null } {
  const args = buildFfmpegArgs(input);
  const iIndex = args.indexOf("-i");
  let before: string | null = null;
  let after: string | null = null;
  for (let k = 0; k < args.length - 1; k++) {
    if (args[k] === "-ss") {
      if (k < iIndex) before = args[k + 1]!;
      else after = args[k + 1]!;
    }
  }
  return { before, after };
}

test("explicit fastSeekMs anchors the input seek and the remainder goes after -i", () => {
  const { before, after } = seekArgs({ ...baseInput, seekMs: 120_000, fastSeekMs: 118_000 });
  assert.equal(before, "118");
  assert.equal(after, "2");
});

test("exact-keyframe seek (fastSeekMs == seekMs) emits no post-input seek", () => {
  const { before, after } = seekArgs({ ...baseInput, seekMs: 60_000, fastSeekMs: 60_000 });
  assert.equal(before, "60");
  assert.equal(after, null);
});

test("anchored sub-0.1s remainder stays exact (no pre-roll trim)", () => {
  const { before, after } = seekArgs({ ...baseInput, seekMs: 60_050, fastSeekMs: 60_000 });
  assert.equal(before, "60");
  assert.equal(after, "0.05");
});

test("legacy split without fastSeekMs is unchanged (target-30s / 30s)", () => {
  const { before, after } = seekArgs({ ...baseInput, seekMs: 120_000 });
  assert.equal(before, "90");
  assert.equal(after, "30");
});

test("fresh start keeps the 0.1s pre-roll trim and no input seek", () => {
  const { before, after } = seekArgs({ ...baseInput, seekMs: undefined, startSegment: 0 });
  assert.equal(before, null);
  assert.equal(after, "0.1");
});

test("segmentCount drops sub-0.2s phantom tails, segmentForPosition clamps to it", () => {
  assert.equal(segmentCount(12_000, 4), 3);
  // 8.1s at 4s segments: ceil is 3 but the tail is 0.1s — merged, so 2.
  assert.equal(segmentCount(8_100, 4), 2);
  assert.equal(segmentForPosition(8_050, 8_100, 4), 1);
  assert.equal(segmentForPosition(999_999, 8_100, 4), 1);
  assert.equal(segmentForPosition(0, 8_100, 4), 0);
});
