import { test } from "node:test";
import assert from "node:assert/strict";
import { Surface } from "./surface.js";
import { isSourceOnly, SOURCE_ONLY_BYTES } from "./actionbar.js";
import { routeKey } from "./keys.js";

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

test("Ctrl+Shift+L is routed from the ready editor before and after iframe load", (t) => {
  const previous = globalThis.window;
  globalThis.window = {};
  t.after(() => { globalThis.window = previous; });
  const contentWindow = Object.assign(new EventTarget(), { Object });
  const iframe = Object.assign(new EventTarget(), { contentWindow, contentDocument: {}, style: {} });
  const surface = new Surface(iframe);
  const actions = [];
  surface.onKeyDown = (event) => actions.push(routeKey(event, "edit"));
  const shortcut = () => Object.assign(new Event("keydown"), { code: "KeyL", ctrlKey: true, shiftKey: true });

  window.__kissmarkReceive({ type: "ready" });
  contentWindow.dispatchEvent(shortcut());
  assert.deepEqual(actions, ["cleanTypography"]);

  iframe.dispatchEvent(new Event("load"));
  contentWindow.dispatchEvent(shortcut());
  assert.deepEqual(actions, ["cleanTypography", "cleanTypography"]);
});
