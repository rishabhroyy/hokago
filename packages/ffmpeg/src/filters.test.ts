import assert from "node:assert/strict";
import { test } from "node:test";

import { cpuVideoFilters, videoPipeline, type VideoPipelineInput } from "./filters.js";
import type { HwaccelState } from "./hwaccel.js";

test("scales before tone mapping, and tags the frames with the source's own transfer", () => {
  const chain = cpuVideoFilters({ maxHeight: 1080, hdr: { transfer: "arib-std-b67", passthrough: true } }).join(",");
  assert.match(chain, /^scale='min\(-2,iw\)':'min\(1080,ih\)',setparams=[^,]*color_trc=arib-std-b67/);
  assert.match(chain, /,format=yuv420p$/);
});

test("SDR without caps only normalizes the pixel format", () => {
  assert.deepEqual(cpuVideoFilters({}), ["format=yuv420p"]);
});

const state = (method: HwaccelState["method"], filters: string[]): HwaccelState => ({
  requested: "auto",
  method,
  device: "0",
  available: [],
  encoders: new Set(["h264_nvenc", "h264_vaapi"]),
  filters: new Set(filters),
  decoders: new Set(["hevc_cuvid"]),
  disabledAfterFailure: false,
  note: null,
});
const cuda = state("nvenc", ["scale_cuda", "overlay_cuda", "scale_npp"]);
const base: VideoPipelineInput = {
  inputPath: "/in.mkv",
  hwaccel: cuda,
  videoCodec: "h264_nvenc",
  sourceVideoCodec: "hevc",
  bitDepth: 8,
  sourceWidth: 1920,
  sourceHeight: 1080,
  maxHeight: 720,
};
const pgs = { streamIndex: 2, bitmap: true };
const run = (over: Partial<VideoPipelineInput>) => {
  const { inputArgs, mapArgs } = videoPipeline({ ...base, ...over });
  const graph = mapArgs[Math.max(mapArgs.indexOf("-vf"), mapArgs.indexOf("-filter_complex")) + 1]!;
  return { input: inputArgs.join(" "), graph };
};

test("8-bit: frames stay on the GPU from decode to encode", () => {
  const { input, graph } = run({});
  assert.match(input, /cuda=cu:0 .*-hwaccel cuda -hwaccel_device cu -hwaccel_output_format cuda$/);
  assert.equal(graph, "format=nv12|cuda,hwupload,scale_cuda=w='min(-2,iw)':h='min(720,ih)':format=nv12");
});

test("10-bit HEVC stays on the GPU and is converted there", () => {
  const { input, graph } = run({ bitDepth: 10 });
  assert.match(input, /-hwaccel cuda -hwaccel_device cu -hwaccel_output_format cuda$/);
  assert.match(graph, /^format=p010\|cuda,hwupload,scale_cuda=.*:format=nv12$/);
});

// Copying 10-bit frames to system memory with -hwaccel cuda garbles them.
test("10-bit HEVC uses hevc_cuvid, not -hwaccel, whenever frames leave the GPU", () => {
  for (const over of [
    { hwaccel: state("nvenc", ["scale_npp"]) },
    { hdr: { transfer: "smpte2084", passthrough: true } as const },
    { subtitleBurnIn: { streamIndex: 0, bitmap: false } },
    { subtitleBurnIn: pgs, hwaccel: state("nvenc", ["scale_cuda"]) },
  ]) {
    const { input } = run({ bitDepth: 10, ...over });
    assert.match(input, /-c:v hevc_cuvid$/);
    assert.equal(input.includes("-hwaccel"), false);
  }
});

test("scale_npp can't take 10-bit frames, so those are uploaded as nv12", () => {
  assert.match(run({ bitDepth: 10, hwaccel: state("nvenc", ["scale_npp"]) }).graph, /^format=nv12\|cuda,hwupload,scale_npp=/);
});

test("10-bit H.264 has no GPU decoder: decoded in software, uploaded as P010", () => {
  const { input, graph } = run({ sourceVideoCodec: "h264", bitDepth: 10 });
  assert.equal(input.includes("-hwaccel"), false);
  assert.match(graph, /^format=p010\|cuda,hwupload,scale_cuda=/);
});

test("AV1 is decoded in software, whatever the GPU, and still scaled and encoded on it", () => {
  const { input, graph } = run({ sourceVideoCodec: "av1" });
  assert.equal(input, "-init_hw_device cuda=cu:0 -filter_hw_device cu");
  assert.match(graph, /^format=nv12\|cuda,hwupload,scale_cuda=/);
  assert.equal(run({ sourceVideoCodec: "av1", hwaccel: state("vaapi", []), videoCodec: "h264_vaapi" }).input.includes("-hwaccel"), false);
});

test("bitmap subtitles are drawn on the GPU, resized to the output", () => {
  assert.equal(
    run({ subtitleBurnIn: pgs }).graph,
    "[0:v]format=nv12|cuda,hwupload,scale_cuda=w='min(-2,iw)':h='min(720,ih)':format=yuv420p[vpre];" +
      "[0:s:2]format=yuva420p,scale=1280:trunc(ow/a*1/2)*2,hwupload[sub];" +
      "[vpre][sub]overlay_cuda=y=H-h[vout]",
  );
});

test("without the CUDA filters, or for HDR and text subtitles, the CPU does the filtering", () => {
  const { input, graph } = run({ subtitleBurnIn: pgs, hwaccel: state("nvenc", ["scale_npp"]) });
  assert.equal(input, "-hwaccel cuda -hwaccel_output_format nv12");
  assert.match(graph, /\[0:s:2\]scale=1280:[^;]*\[sub\];\[vpre\]\[sub\]overlay=y=H-h\[vout\]$/);
  assert.match(run({ bitDepth: 10, hdr: { transfer: "smpte2084", passthrough: true } }).graph, /tonemap=/);
  assert.match(run({ subtitleBurnIn: { streamIndex: 0, bitmap: false } }).graph, /,subtitles=/);
});

test("a subtitle keeps its place when both caps squeeze the picture unevenly", () => {
  // 3840x1600 into 1920x1080: half the width, 0.675 of the height.
  const { graph } = run({ sourceWidth: 3840, sourceHeight: 1600, maxWidth: 1920, maxHeight: 1080, subtitleBurnIn: pgs });
  assert.match(graph, /scale=1920:trunc\(ow\/a\*1\.35\/2\)\*2/);
});

test("the upload to a vaapi encoder comes last, once, after a burned-in subtitle", () => {
  const { graph } = run({ hwaccel: state("vaapi", []), videoCodec: "h264_vaapi", subtitleBurnIn: pgs });
  assert.match(graph, /overlay=y=H-h,format=nv12,hwupload\[vout\]$/);
  assert.equal(graph.split("hwupload").length, 2);
});
