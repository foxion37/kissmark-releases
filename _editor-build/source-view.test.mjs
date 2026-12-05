import assert from "node:assert/strict";
import test from "node:test";

import { isLargeText } from "./source-view.mjs";

test("isLargeText counts UTF-8 bytes against the 2 MiB source-only limit", () => {
  const limit = 2 * 1024 * 1024;
  assert.equal(isLargeText("a".repeat(limit)), false);
  assert.equal(isLargeText("a".repeat(limit + 1)), true);
  // 가 is 3 bytes: under the limit in characters, over it in bytes.
  assert.equal(isLargeText("가".repeat(Math.floor(limit / 3) + 1)), true);
  assert.equal(isLargeText("가".repeat(Math.floor(limit / 3))), false);
  // A surrogate pair is 4 bytes.
  assert.equal(isLargeText("😀".repeat(limit / 4)), false);
  assert.equal(isLargeText("😀".repeat(limit / 4) + "a"), true);
});
