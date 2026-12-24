import assert from "node:assert/strict";
import { test } from "node:test";

import { slotLimitFor } from "./gpu-slot.js";

test("background work leaves one slot for live playback, but is never shut out entirely", () => {
  assert.equal(slotLimitFor("live", 2), 2);
  assert.equal(slotLimitFor("background", 2), 1);
  assert.equal(slotLimitFor("live", 1), 1);
  assert.equal(slotLimitFor("background", 1), 1);
});
