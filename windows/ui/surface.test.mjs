import { test } from "node:test";
import assert from "node:assert/strict";
import { Surface } from "./surface.js";
import { isSourceOnly, SOURCE_ONLY_BYTES } from "./actionbar.js";

test("Surface.load boots a source-only Document in source before the frame loads", () => {
  globalThis.window = {};
  let bootAtLoad = null;
  const iframe = {
    style: {},
    addEventListener() {},
    set src(url) { bootAtLoad = { url, ...window.__kissmarkBoot }; },
  };
  const text = "a".repeat(SOURCE_ONLY_BYTES + 1);
  new Surface(iframe).load({ text, mode: "read", viewMode: isSourceOnly(text) ? "source" : "render" });
  assert.equal(bootAtLoad.url, "editor/editor.html");
  assert.equal(bootAtLoad.viewMode, "source");
  assert.equal(bootAtLoad.mode, "read");
});
