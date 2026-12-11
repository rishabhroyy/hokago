import { test } from "node:test";
import assert from "node:assert/strict";
import { isPageLoad } from "./web-routes.js";

test("isPageLoad: navigations get the app, fetches get the API", () => {
  assert.equal(isPageLoad({ "sec-fetch-mode": "navigate", accept: "text/html" }), true);
  assert.equal(isPageLoad({ "sec-fetch-mode": "cors", accept: "*/*" }), false);
  assert.equal(isPageLoad({ "sec-fetch-mode": "same-origin" }), false);
  // older clients without Fetch Metadata: fall back to Accept
  assert.equal(isPageLoad({ accept: "text/html,application/xhtml+xml" }), true);
  assert.equal(isPageLoad({ accept: "application/json" }), false);
  assert.equal(isPageLoad({}), false);
});
