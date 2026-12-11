import { test } from "node:test";
import assert from "node:assert/strict";
import { toJellyfinId, toUuid, msToTicks, ticksToMs, imageTag, artworkIdFromTag } from "./ids.js";
import { parseMediaBrowserHeader, readClientAuth } from "./auth-header.js";

const U = "0f8fad5b-d9cb-469f-a165-70867728950e";

test("uuid ↔ jellyfin id round-trips", () => {
  const jf = toJellyfinId(U);
  assert.equal(jf, "0f8fad5bd9cb469fa16570867728950e");
  assert.equal(toUuid(jf), U);
  assert.equal(toUuid(jf.toUpperCase()), U);
  assert.equal(toUuid(U), U);
  assert.equal(toUuid("not-an-id"), null);
  assert.equal(toUuid(""), null);
  assert.equal(toUuid(undefined), null);
});

test("ticks are 100ns", () => {
  assert.equal(msToTicks(1500), 15_000_000);
  assert.equal(ticksToMs(15_000_000), 1500);
  assert.equal(msToTicks(null), undefined);
  assert.equal(ticksToMs(-5), 0);
  assert.equal(ticksToMs(Number.NaN), 0);
});

test("image tag carries the artwork id and changes with the bytes", () => {
  const a = imageTag(U, "abcdef0123456789");
  const b = imageTag(U, "ffffff0123456789");
  assert.notEqual(a, b);
  assert.equal(artworkIdFromTag(a), U);
  assert.equal(artworkIdFromTag("short"), null);
});

test("MediaBrowser header parsing", () => {
  const h = parseMediaBrowserHeader(
    'MediaBrowser Client="Infuse-Direct", Device="Apple%20TV", DeviceId="abc-123", Version="8.1", Token="tok"',
  );
  assert.deepEqual(h, { client: "Infuse-Direct", device: "Apple TV", deviceId: "abc-123", version: "8.1", token: "tok" });
  assert.deepEqual(parseMediaBrowserHeader("Bearer xyz"), {});
  assert.equal(parseMediaBrowserHeader('Emby Token="t2"').token, "t2");
});

test("token sources: headers, then query (case-insensitive)", () => {
  assert.equal(readClientAuth({ "x-emby-authorization": 'MediaBrowser Token="a"' }, {}).token, "a");
  assert.equal(readClientAuth({ "x-emby-token": "b" }, {}).token, "b");
  assert.equal(readClientAuth({ "x-mediabrowser-token": "c" }, {}).token, "c");
  assert.equal(readClientAuth({}, { api_key: "d" }).token, "d");
  assert.equal(readClientAuth({}, { ApiKey: "e" }).token, "e");
  assert.equal(readClientAuth({}, { API_KEY: "f" }).token, "f");
  assert.equal(readClientAuth({}, {}).token, undefined);
  // Authorization header wins over the query.
  assert.equal(readClientAuth({ authorization: 'MediaBrowser Token="h"' }, { api_key: "q" }).token, "h");
});
