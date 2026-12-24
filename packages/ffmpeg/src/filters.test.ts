import assert from "node:assert/strict";
import { test } from "node:test";

import { cpuVideoFilters, videoMapArgs } from "./filters.js";

test("scales before tone mapping, and tags the frames with the source's own transfer", () => {
  const chain = cpuVideoFilters({ maxHeight: 1080, hdr: { transfer: "arib-std-b67", passthrough: true } }).join(",");
  assert.match(chain, /^scale='min\(-2,iw\)':'min\(1080,ih\)',setparams=[^,]*color_trc=arib-std-b67/);
  assert.match(chain, /,format=yuv420p$/);
});

test("SDR without caps only normalizes the pixel format", () => {
  assert.deepEqual(cpuVideoFilters({}), ["format=yuv420p"]);
});

test("the hardware upload comes last, once, after a burned-in subtitle", () => {
  const args = videoMapArgs({
    inputPath: "/in.mkv",
    filters: ["format=yuv420p"],
    hwTail: ["format=nv12", "hwupload"],
    subtitleBurnIn: { streamIndex: 2, bitmap: true },
  });
  assert.equal(
    args[args.indexOf("-filter_complex") + 1],
    "[0:v]format=yuv420p[vpre];[vpre][0:s:2]overlay,format=nv12,hwupload[vout]",
  );
});
