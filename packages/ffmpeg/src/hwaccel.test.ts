import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import { getHwaccel, reportHwFailure } from "./hwaccel.js";

test("hardware is checked again after the cooldown, and again later if that check fails", async (t) => {
  const bin = mkdtempSync(path.join(tmpdir(), "hokago-hwaccel-"));
  const ffmpeg = (script: string) => {
    writeFileSync(path.join(bin, "ffmpeg"), `#!/bin/sh\n${script}\n`);
    chmodSync(path.join(bin, "ffmpeg"), 0o755);
  };
  const realPath = process.env.PATH;
  process.env.PATH = `${bin}:${realPath}`;
  t.after(() => {
    process.env.PATH = realPath;
    rmSync(bin, { recursive: true });
  });
  t.mock.timers.enable({ apis: ["Date"] });
  const disabled = async () => (await getHwaccel()).disabledAfterFailure;
  const minutes = (n: number) => t.mock.timers.tick(n * 60_000);

  ffmpeg("exit 0");
  await getHwaccel();
  reportHwFailure("nvenc", "test");
  minutes(4);
  assert.equal(await disabled(), true);

  ffmpeg("exit 1");
  minutes(2);
  assert.equal(await disabled(), true);

  ffmpeg("exit 0");
  assert.equal(await disabled(), true, "the failed check starts a new cooldown");
  minutes(6);
  assert.equal(await disabled(), false);
});
