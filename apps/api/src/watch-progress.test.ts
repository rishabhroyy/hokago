import { test } from "node:test";
import assert from "node:assert/strict";
import { mergeImplicitProgress } from "./watch-progress.js";

test("fresh item: report passes through", () => {
  assert.deepEqual(mergeImplicitProgress(null, { positionMs: 1000, watched: false }), {
    positionMs: 1000,
    watched: false,
    completed: false,
  });
});

test("first completion counts once", () => {
  const first = mergeImplicitProgress({ watched: false, positionMs: 50_000 }, { positionMs: 96_000, watched: true });
  assert.equal(first.watched, true);
  assert.equal(first.completed, true);
  // The next heartbeat past the threshold in the same session is not a new completion.
  const again = mergeImplicitProgress({ watched: true, positionMs: 96_000 }, { positionMs: 98_000, watched: true });
  assert.equal(again.completed, false);
  assert.equal(again.positionMs, 98_000);
});

test("unfinished item may move backwards (user seeked back)", () => {
  const r = mergeImplicitProgress({ watched: false, positionMs: 60_000 }, { positionMs: 10_000, watched: false });
  assert.deepEqual(r, { positionMs: 10_000, watched: false, completed: false });
});

test("finished item is never un-finished by an implicit report", () => {
  const r = mergeImplicitProgress({ watched: true, positionMs: 97_000 }, { positionMs: 0, watched: false });
  assert.equal(r.watched, true);
  assert.equal(r.completed, false);
});

test("finished item's position never moves backwards", () => {
  const r = mergeImplicitProgress({ watched: true, positionMs: 97_000 }, { positionMs: 30_000, watched: false });
  assert.equal(r.positionMs, 97_000);
  // Forward is fine.
  const fwd = mergeImplicitProgress({ watched: true, positionMs: 0 }, { positionMs: 30_000, watched: false });
  assert.equal(fwd.positionMs, 30_000);
  assert.equal(fwd.watched, true);
});

test("stale offline replay (watched=false) after finishing elsewhere keeps the mark", () => {
  const r = mergeImplicitProgress({ watched: true, positionMs: 0 }, { positionMs: 5_000, watched: false });
  assert.deepEqual(r, { positionMs: 5_000, watched: true, completed: false });
});

test("rewatch crossing the threshold within its session counts as a completion", () => {
  const r = mergeImplicitProgress(
    { watched: true, positionMs: 97_000 },
    { positionMs: 96_000, watched: true, crossedThreshold: true },
  );
  assert.equal(r.completed, true);
  assert.equal(r.watched, true);
  assert.equal(r.positionMs, 97_000);
});
