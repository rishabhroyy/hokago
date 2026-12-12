import { test } from "node:test";
import assert from "node:assert/strict";
import {
  savedBeatsStream,
  CHUNK_BYTES,
  QUOTA_HEADROOM_BYTES,
  deviceNameFromUA,
  interpretRangeResponse,
  isIosSafari,
  nextRange,
  originalIsBrowserPlayable,
  parseContentRange,
  qualityOptions,
  quotaShortfall,
  variantFor,
  fmtEta,
  rateTracker,
} from "./download-logic";

test("parseContentRange", () => {
  assert.deepEqual(parseContentRange("bytes 0-99/1000"), { start: 0, end: 99, total: 1000 });
  assert.deepEqual(parseContentRange("bytes 100-199/*"), { start: 100, end: 199, total: null });
  assert.equal(parseContentRange(null), null);
  assert.equal(parseContentRange("bytes */1000"), null);
  assert.equal(parseContentRange("bytes 9-3/10"), null);
});

test("nextRange resumes from what's on disk and clamps to the total", () => {
  assert.equal(nextRange(0, 10 * CHUNK_BYTES), `bytes=0-${CHUNK_BYTES - 1}`);
  assert.equal(nextRange(5000, 6000), "bytes=5000-5999");
  assert.equal(nextRange(5000, null, 100), "bytes=5000-5099");
  assert.equal(nextRange(6000, 6000), null);
  assert.equal(nextRange(7000, 6000), null);
});

test("interpretRangeResponse: 206 aligned appends, from-zero rewinds, other chunks never land", () => {
  assert.deepEqual(interpretRangeResponse(206, "bytes 500-999/2000", 500), { action: "append", total: 2000 });
  assert.deepEqual(interpretRangeResponse(206, "bytes 0-999/2000", 500), { action: "rewind", total: 2000 });
  assert.equal(interpretRangeResponse(206, "bytes 1000-1999/2000", 500).action, "error");
  assert.equal(interpretRangeResponse(206, null, 500).action, "error");
});

test("interpretRangeResponse: server ignoring Range means a full-body restart", () => {
  assert.deepEqual(interpretRangeResponse(200, null, 12345), { action: "restart" });
});

test("interpretRangeResponse: 416 is done only if we hold bytes", () => {
  assert.deepEqual(interpretRangeResponse(416, "bytes */2000", 2000), { action: "complete" });
  assert.deepEqual(interpretRangeResponse(416, "bytes */2000", 2000, 2000), { action: "complete" });
  assert.deepEqual(interpretRangeResponse(416, "bytes */1500", 2000, 1500), { action: "discard" }, "size mismatch: never a finished download");
  assert.equal(interpretRangeResponse(416, null, 0).action, "error");
});

test("interpretRangeResponse: auth and errors", () => {
  assert.deepEqual(interpretRangeResponse(401, null, 0), { action: "auth" });
  const gone = interpretRangeResponse(404, null, 0);
  assert.equal(gone.action === "error" && gone.retryable, false);
  const busy = interpretRangeResponse(503, null, 0);
  assert.equal(busy.action === "error" && busy.retryable, true);
  const bad = interpretRangeResponse(400, null, 0);
  assert.equal(bad.action === "error" && bad.retryable, false);
});

test("quotaShortfall", () => {
  const GB = 1024 ** 3;
  assert.equal(quotaShortfall(1 * GB, { usage: 1 * GB, quota: 10 * GB }), null);
  assert.deepEqual(quotaShortfall(4 * GB, { usage: 8 * GB, quota: 10 * GB }), { needed: 4 * GB, free: 2 * GB });
  // headroom: exactly-fits still refuses
  assert.notEqual(quotaShortfall(2 * GB, { usage: 8 * GB, quota: 10 * GB }), null);
  assert.equal(quotaShortfall(2 * GB - QUOTA_HEADROOM_BYTES, { usage: 8 * GB, quota: 10 * GB }), null);
  // no quota reported — can't judge, let the write try
  assert.equal(quotaShortfall(100 * GB, {}), null);
  // usage over quota never reports negative free space
  assert.deepEqual(quotaShortfall(1, { usage: 11, quota: 10 }), { needed: 1, free: 0 });
});

const mp4 = { container: "mov,mp4,m4a,3gp,3g2,mj2", video: { codec: "h264", height: 1080, isHdr: false }, audioTracks: [{ codec: "aac" }] };

test("original is only offered when the browser can play the source as-is", () => {
  assert.equal(originalIsBrowserPlayable(mp4, ["h264"]), true);
  assert.equal(originalIsBrowserPlayable({ ...mp4, container: "matroska,webm" }, ["h264"]), false);
  assert.equal(originalIsBrowserPlayable({ ...mp4, video: { ...mp4.video, codec: "hevc" } }, ["h264"]), false);
  assert.equal(originalIsBrowserPlayable({ ...mp4, video: { ...mp4.video, codec: "hevc" } }, ["h264", "hevc"]), true);
  assert.equal(originalIsBrowserPlayable({ ...mp4, video: { ...mp4.video, isHdr: true } }, ["h264"]), false);
  assert.equal(originalIsBrowserPlayable({ ...mp4, audioTracks: [{ codec: "dts" }] }, ["h264"]), false);
  assert.equal(originalIsBrowserPlayable({ ...mp4, audioTracks: [] }, ["h264"]), true);
  assert.equal(originalIsBrowserPlayable({ ...mp4, container: null }, ["h264"]), false);
});

test("qualityOptions: 1080p default, MKV never offers original", () => {
  assert.deepEqual(qualityOptions(mp4, ["h264"]), ["1080p", "720p", "original"]);
  assert.deepEqual(qualityOptions({ ...mp4, container: "matroska,webm" }, ["h264"]), ["1080p", "720p"]);
  assert.deepEqual(qualityOptions({ ...mp4, container: "matroska", video: { ...mp4.video, height: 480 } }, ["h264"]), ["720p"]);
  assert.deepEqual(variantFor("720p"), { kind: "transcode", maxHeight: 720 });
  assert.deepEqual(variantFor("original"), { kind: "original" });
});

test("deviceNameFromUA / isIosSafari", () => {
  const iphoneSafari = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1";
  const iphoneChrome = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/130.0 Mobile/15E148 Safari/604.1";
  const ipadDesktop = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15";
  const macChrome = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36";
  assert.equal(deviceNameFromUA(iphoneSafari), "Safari on iPhone");
  assert.equal(deviceNameFromUA(iphoneChrome), "Chrome on iPhone");
  assert.equal(deviceNameFromUA(ipadDesktop, 5), "Safari on iPad");
  assert.equal(deviceNameFromUA(ipadDesktop, 0), "Safari on Mac");
  assert.equal(deviceNameFromUA(macChrome), "Chrome on Mac");
  assert.equal(isIosSafari(iphoneSafari), true);
  assert.equal(isIosSafari(iphoneChrome), false);
  assert.equal(isIosSafari(ipadDesktop, 5), true);
  assert.equal(isIosSafari(ipadDesktop, 0), false);
});

test("savedBeatsStream: play the download unless streaming would look better", () => {
  assert.equal(savedBeatsStream("original", 2160, null), true);
  assert.equal(savedBeatsStream("720p", 2160, null), false); // 4K source streams better
  assert.equal(savedBeatsStream("1080p", 1080, null), true); // tie → download
  assert.equal(savedBeatsStream("720p", 720, null), true);
  assert.equal(savedBeatsStream("720p", 2160, 720), true); // viewer caps streams at 720p
  assert.equal(savedBeatsStream("720p", 2160, 480), true);
  assert.equal(savedBeatsStream("1080p", null, null), false); // unknown source: assume stream can do better
});

test("rateTracker smooths the byte rate and ignores samples closer than the gap", () => {
  const rate = rateTracker(500);
  assert.equal(rate(0, 0), undefined);
  assert.equal(rate(100, 100), undefined); // too soon
  assert.equal(rate(1000, 1000), 1000); // 1000 B over 1 s
  assert.equal(rate(4000, 2000), 1000 * 0.7 + 3000 * 0.3);
  assert.equal(rate(0, 3000), 1600); // restart (bytes went backwards): rebase, keep rate
});

test("fmtEta", () => {
  assert.equal(fmtEta(100, undefined), null);
  assert.equal(fmtEta(0, 100), null);
  assert.equal(fmtEta(30, 1), "under a minute left");
  assert.equal(fmtEta(600, 1), "10 min left");
  assert.equal(fmtEta(3600 + 1800, 1), "1 h 30 min left");
});
