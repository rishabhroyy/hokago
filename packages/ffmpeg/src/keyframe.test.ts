import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

import { keyframeAtOrBeforeMs } from "./keyframe.js";

// Runs the real ffprobe: what's under test is how it interprets the interval.
const skip = spawnSync("ffprobe", ["-version"]).error ? "ffmpeg not installed" : false;
const dir = mkdtempSync(path.join(tmpdir(), "hokago-keyframe-"));
const containers = ["mkv", "mp4"];
const file = (ext: string) => path.join(dir, `sparse.${ext}`);

before(() => {
  if (skip) return;
  // 120s at 2 fps, keyframes only at 0, 5 and 100 — a 95s gap.
  for (const ext of containers) {
    execFileSync("ffmpeg", [
      "-v", "error", "-f", "lavfi", "-i", "color=black:s=64x64:r=2:d=120",
      "-c:v", "libx264", "-preset", "ultrafast", "-g", "9999", "-sc_threshold", "0",
      "-force_key_frames", "0,5,100", file(ext),
    ]);
  }
});
after(() => rmSync(dir, { recursive: true, force: true }));

for (const ext of containers) {
  test(`${ext}: finds the last keyframe inside the 30s window`, { skip }, async () => {
    assert.equal(await keyframeAtOrBeforeMs(file(ext), 110_000), 100_000);
    assert.equal(await keyframeAtOrBeforeMs(file(ext), 20_000), 5_000);
  });

  test(`${ext}: a keyframe gap longer than the window still finds one`, { skip }, async () => {
    assert.equal(await keyframeAtOrBeforeMs(file(ext), 90_000), 5_000);
  });
}

test("start of file needs no probe, a missing file is null", async () => {
  assert.equal(await keyframeAtOrBeforeMs("/nonexistent.mkv", 0), 0);
  assert.equal(await keyframeAtOrBeforeMs("/nonexistent.mkv", 5_000), null);
});
