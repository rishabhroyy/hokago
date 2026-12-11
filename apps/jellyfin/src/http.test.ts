import { test } from "node:test";
import assert from "node:assert/strict";
import { redactUrl } from "./http.js";

test("redactUrl strips tokens from logged URLs", () => {
  assert.equal(redactUrl("/Videos/a/stream?static=true&api_key=SECRET"), "/Videos/a/stream?static=true&api_key=[redacted]");
  assert.equal(redactUrl("/Items/a/Images/Primary?ApiKey=SECRET&tag=x"), "/Items/a/Images/Primary?ApiKey=[redacted]&tag=x");
  assert.equal(redactUrl("/x?TOKEN=SECRET"), "/x?TOKEN=[redacted]");
  assert.equal(redactUrl("/System/Info/Public"), "/System/Info/Public");
});
