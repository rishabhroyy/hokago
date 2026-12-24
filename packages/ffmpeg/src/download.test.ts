import assert from "node:assert/strict";
import { test } from "node:test";

import { buildDownloadArgs } from "./download.js";
import type { HwaccelState } from "./hwaccel.js";

const nvenc: HwaccelState = {
  requested: "auto",
  method: "nvenc",
  device: "0",
  available: [{ method: "nvenc", device: "0" }],
  encoders: new Set(["h264_nvenc"]),
  filters: new Set(["scale_cuda", "overlay_cuda"]),
  decoders: new Set(["hevc_cuvid"]),
  disabledAfterFailure: false,
  note: null,
};
const base = { inputPath: "/in.mkv", outputPath: "/out.mp4", hwaccel: nvenc, videoCodec: "h264_nvenc", maxHeight: 720 };
const encoder = (args: string[]) => args[args.lastIndexOf("-c:v") + 1];

// The K-On green-video bug: 10-bit HEVC must never go through the generic cuda hwaccel.
test("10-bit HEVC on nvenc decodes with hevc_cuvid, encodes with nvenc", () => {
  const args = buildDownloadArgs({ ...base, sourceVideoCodec: "hevc", bitDepth: 10 });
  assert.equal(args.includes("-hwaccel"), false);
  assert.deepEqual(args.slice(args.indexOf("hevc_cuvid") - 1, args.indexOf("hevc_cuvid") + 1), ["-c:v", "hevc_cuvid"]);
  assert.ok(args.indexOf("hevc_cuvid") < args.indexOf("-i"));
  assert.equal(encoder(args), "h264_nvenc");
});

test("10-bit HEVC on nvenc without hevc_cuvid: software decode, still nvenc encode", () => {
  const args = buildDownloadArgs({ ...base, hwaccel: { ...nvenc, decoders: new Set() }, sourceVideoCodec: "hevc", bitDepth: 10 });
  assert.equal(args.includes("-hwaccel"), false);
  assert.equal(args.includes("hevc_cuvid"), false);
  assert.equal(encoder(args), "h264_nvenc");
});

test("8-bit sources keep the generic cuda hwaccel decode", () => {
  const args = buildDownloadArgs({ ...base, sourceVideoCodec: "hevc", bitDepth: 8 });
  assert.equal(args[args.indexOf("-hwaccel") + 1], "cuda");
  assert.equal(args.includes("hevc_cuvid"), false);
  assert.match(args[args.indexOf("-vf") + 1]!, /^format=nv12\|cuda,hwupload,scale_cuda=/);
});

test("maps the chosen audio track (relative among audio streams), first by default", () => {
  const map = (args: string[]) => args.filter((_, i) => args[i - 1] === "-map");
  assert.deepEqual(map(buildDownloadArgs({ inputPath: "/in.mkv", outputPath: "/o.mp4" })), ["0:v:0", "0:a:0?"]);
  assert.deepEqual(map(buildDownloadArgs({ inputPath: "/in.mkv", outputPath: "/o.mp4", audioRelIndex: 1 })), ["0:v:0", "0:a:1?"]);
});

test("bitmap burn-in overlays the subtitle stream by its subtitle-relative index, nvenc 10-bit path included", () => {
  const args = buildDownloadArgs({ ...base, sourceVideoCodec: "hevc", bitDepth: 10, subtitleBurnIn: { streamIndex: 1, bitmap: true } });
  const graph = args[args.indexOf("-filter_complex") + 1]!;
  assert.match(graph, /\[0:s:1\].*overlay_cuda=y=H-h\[vout\]$/);
  assert.equal(args[args.indexOf("hevc_cuvid") - 1], "-c:v");
  assert.equal(encoder(args), "h264_nvenc");
});

test("nvenc downloads use the shared quality target, without the HLS-only -forced-idr", () => {
  const args = buildDownloadArgs({ ...base, sourceVideoCodec: "h264", bitDepth: 8 });
  assert.match(args.join(" "), /-preset p5 -rc vbr -cq 23 -b:v 0/);
  assert.equal(args.includes("-forced-idr"), false);
});

test("HDR downloads are tone-mapped, 10-bit until after the tone map", () => {
  const args = buildDownloadArgs({
    ...base,
    sourceVideoCodec: "hevc",
    bitDepth: 10,
    hdr: { transfer: "smpte2084", passthrough: true },
  });
  assert.ok(args.includes("hevc_cuvid"));
  assert.match(args[args.indexOf("-vf") + 1]!, /^scale=.*tonemap=hable.*format=yuv420p$/);
});
