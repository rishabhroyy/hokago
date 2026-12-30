import assert from "node:assert/strict";
import { test } from "node:test";

import { sourceHdr } from "@hokago/ffmpeg/hdr";

import { buildHdrMeta, type FfprobeStream } from "./probe.js";

// probe → stored JSON → playback: what each kind of file ends up allowed to do.
const classify = (stream: Partial<FfprobeStream>) =>
  sourceHdr(JSON.parse(JSON.stringify(buildHdrMeta({ index: 0, ...stream }, []))));
const dovi = (compat: number) => [
  { side_data_type: "DOVI configuration record", dv_bl_signal_compatibility_id: compat },
];

test("SDR has no HDR metadata", () => {
  assert.equal(classify({ color_transfer: "bt709" }), null);
  assert.equal(classify({}), null);
});

test("HDR10 and HLG pass through", () => {
  assert.deepEqual(classify({ color_transfer: "smpte2084" }), { transfer: "smpte2084", passthrough: true });
  assert.deepEqual(classify({ color_transfer: "arib-std-b67" }), { transfer: "arib-std-b67", passthrough: true });
});

test("Dolby Vision with an HDR10 base layer passes through as HDR10", () => {
  for (const compat of [1, 6]) {
    const meta = classify({ color_transfer: "smpte2084", side_data_list: dovi(compat) });
    assert.deepEqual(meta, { transfer: "smpte2084", passthrough: true });
  }
});

test("Dolby Vision profile 5 is HDR that never passes through, tagged or not", () => {
  const expected = { transfer: "smpte2084", passthrough: false };
  assert.deepEqual(classify({ side_data_list: dovi(0) }), expected);
  assert.deepEqual(classify({ color_transfer: "smpte2084", side_data_list: dovi(0) }), expected);
  assert.deepEqual(classify({ codec_tag_string: "dvh1" }), expected);
});

test("Dolby Vision over an SDR base layer stays SDR", () => {
  assert.equal(classify({ color_transfer: "bt709", side_data_list: dovi(2) }), null);
});

test("rows probed before Dolby Vision was recorded don't pass through", () => {
  assert.deepEqual(sourceHdr({ transfer: "smpte2084" }), { transfer: "smpte2084", passthrough: false });
});
