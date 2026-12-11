import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { scopeAllowsRoute, scopeProfileMatches, JELLYFIN_SCOPE } from "./scope-guard.js";

const J = JELLYFIN_SCOPE;

test("unknown scopes are denied everything", () => {
  assert.equal(scopeAllowsRoute("other", "GET", "/libraries"), false);
  assert.equal(scopeAllowsRoute("", "GET", "/libraries"), false);
});

test("profile-level reads are allowed", () => {
  for (const url of [
    "/libraries",
    "/media-items/:id",
    "/media-items/:id/files",
    "/catalog/items",
    "/media-files/:id/direct",
    "/media-files/:id/subtitle-tracks/:trackId",
    "/artwork/:id",
    "/continue-watching",
    "/profiles",
  ]) {
    assert.equal(scopeAllowsRoute(J, "GET", url), true, url);
    assert.equal(scopeAllowsRoute(J, "HEAD", url), true, url);
  }
});

test("admin and side-effectful reads are denied", () => {
  for (const url of [
    "/admin/queues",
    "/admin/queues/:name/jobs",
    "/admin-api/summary",
    "/admin-api/sessions",
    "/ws/presence",
    "/ws/party/:partyId",
    "/acquire/providers",
    "/downloads",
    "/downloads/:id/artifact/media",
    "/metadata/search",
    "/metadata/artwork-proxy",
    "/setup/state",
  ]) {
    assert.equal(scopeAllowsRoute(J, "GET", url), false, url);
  }
});

test("exactly the four writes are allowed", () => {
  assert.equal(scopeAllowsRoute(J, "POST", "/playback/start"), true);
  assert.equal(scopeAllowsRoute(J, "POST", "/playback/:sessionId/heartbeat"), true);
  assert.equal(scopeAllowsRoute(J, "POST", "/playback/:sessionId/stop"), true);
  assert.equal(scopeAllowsRoute(J, "POST", "/watch-state/:mediaItemId"), true);
  // Same paths, other methods.
  assert.equal(scopeAllowsRoute(J, "DELETE", "/watch-state/:mediaItemId"), false);
  assert.equal(scopeAllowsRoute(J, "PUT", "/playback/start"), false);
});

test("other writes are denied, including unknown/future ones", () => {
  for (const [m, url] of [
    ["POST", "/watch-state/sync"],
    ["POST", "/playback/:sessionId/seek"],
    ["POST", "/playback/:sessionId/quality"],
    ["POST", "/auth/password"],
    ["POST", "/auth/sessions/:id/revoke"],
    ["DELETE", "/auth/devices/:id"],
    ["POST", "/profiles"],
    ["PATCH", "/profiles/:id"],
    ["DELETE", "/profiles/:id"],
    ["POST", "/avatars"],
    ["POST", "/downloads"],
    ["POST", "/parties"],
    ["POST", "/media-items/:id/metadata-match"],
    ["PUT", "/admin-api/settings"],
    ["POST", "/some/route/added/next/year"],
    ["POST", undefined],
  ] as const) {
    assert.equal(scopeAllowsRoute(J, m, url), false, `${m} ${url}`);
  }
});

// Guards the allowlist against the real route table: scan every route file
// for mutating registrations and check the scoped token reaches exactly the
// four intended ones — a newly added write route shows up here as denied.
test("against the real route table: only the four writes pass", () => {
  const dir = new URL(".", import.meta.url);
  const writes: string[] = [];
  const re = /app\.(post|put|patch|delete)(?:<[^(]*?>)?\(\s*"([^"]+)"/g;
  for (const f of readdirSync(dir)) {
    if (!f.endsWith(".ts") || f.endsWith(".test.ts")) continue;
    const src = readFileSync(new URL(f, dir), "utf8");
    for (const m of src.matchAll(re)) writes.push(`${m[1]!.toUpperCase()} ${m[2]}`);
  }
  assert.ok(writes.length > 30, `found ${writes.length} write routes — scanner broken?`);
  const allowed = writes.filter((w) => {
    const [method, url] = w.split(" ");
    return scopeAllowsRoute(J, method!, url);
  });
  assert.deepEqual(allowed.sort(), [
    "POST /playback/:sessionId/heartbeat",
    "POST /playback/:sessionId/stop",
    "POST /playback/start",
    "POST /watch-state/:mediaItemId",
  ]);
});

test("profile binding: any profileId carried must be the bound one", () => {
  const p = "11111111-1111-1111-1111-111111111111";
  assert.equal(scopeProfileMatches(p, { body: { profileId: p } }), true);
  assert.equal(scopeProfileMatches(p, { query: {} , body: undefined }), true);
  assert.equal(scopeProfileMatches(p, { query: { profileId: "other" } }), false);
  assert.equal(scopeProfileMatches(p, { body: { profileId: "other" } }), false);
  assert.equal(scopeProfileMatches(p, { params: { profileId: "other" } }), false);
});
