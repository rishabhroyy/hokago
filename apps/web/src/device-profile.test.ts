import assert from "node:assert/strict";
import { test } from "node:test";

import { detectHdr } from "./device-profile";

const hdrDisplay = (q: string) => q === "(dynamic-range: high)";
/** A browser that reads the HDR fields and supports the given transfers. */
const decoder = (...transfers: string[]) => ({
  decodingInfo: async (config: MediaDecodingConfiguration) =>
    ({ supported: transfers.includes(config.video!.transferFunction!) }) as MediaCapabilitiesDecodingInfo,
});

test("claims HDR only for an HDR display plus both PQ and HLG decode", async () => {
  assert.equal(await detectHdr(hdrDisplay, decoder("pq", "hlg")), true);
  assert.equal(await detectHdr(hdrDisplay, decoder("pq")), false);
  assert.equal(await detectHdr(hdrDisplay, decoder("hlg")), false);
  assert.equal(await detectHdr(() => false, decoder("pq", "hlg")), false);
});

test("anything unclear is not HDR", async () => {
  assert.equal(await detectHdr(hdrDisplay, undefined), false);
  // Answers for plain HEVC without looking at the HDR fields.
  const ignoresHdr = { decodingInfo: async () => ({ supported: true }) as MediaCapabilitiesDecodingInfo };
  assert.equal(await detectHdr(hdrDisplay, ignoresHdr), false);
  const throws = { decodingInfo: async () => Promise.reject(new TypeError("bad config")) };
  assert.equal(await detectHdr(hdrDisplay, throws), false);
});
