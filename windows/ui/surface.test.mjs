import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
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

test("Surface drops late error and change messages from a retiring frame and accepts current-frame errors before ready", (t) => {
  const previous = globalThis.window;
  globalThis.window = {};
  t.after(() => { globalThis.window = previous; });

  const oldRealm = vm.createContext({});
  const newRealm = vm.createContext({});
  const oldDoc = { name: "old" };
  const newDoc = { name: "new" };
  const oldWindow = Object.assign(new EventTarget(), { Object: vm.runInContext("Object", oldRealm) });
  const newWindow = Object.assign(new EventTarget(), { Object: vm.runInContext("Object", newRealm) });
  const iframe = Object.assign(new EventTarget(), {
    contentWindow: oldWindow,
    contentDocument: oldDoc,
    style: { opacity: "1" },
    src: "",
  });

  const surface = new Surface(iframe);
  const received = [];
  surface.onMessage = (m) => received.push(m);

  // Ready and synchronous final change on the active frame pass through.
  window.__kissmarkReceive(vm.runInContext('({ type: "ready" })', oldRealm));
  window.__kissmarkReceive(vm.runInContext('({ type: "change", markdown: "final-old", final: true })', oldRealm));
  assert.deepEqual(received.map((m) => m.type), ["ready", "change"]);

  // Start loading the new Document (oldDoc is now retiring).
  surface.load({ text: "", mode: "edit", viewMode: "render" });
  assert.equal(iframe.style.opacity, "0");

  // Injected late signals from the retiring frame before navigation swaps contentDocument.
  window.__kissmarkReceive(vm.runInContext('({ type: "error", message: "stale-err-1" })', oldRealm));
  window.__kissmarkReceive(vm.runInContext('({ type: "change", markdown: "stale-body-1", final: false })', oldRealm));
  assert.equal(received.length, 2, "stale error and change while retiringDocument is active are dropped");
  assert.equal(iframe.style.opacity, "0", "stale error does not flip opacity to 1");

  // Navigation swaps to the new frame; a late message from the old realm is still dropped.
  iframe.contentWindow = newWindow;
  iframe.contentDocument = newDoc;
  window.__kissmarkReceive(vm.runInContext('({ type: "error", message: "stale-err-2" })', oldRealm));
  window.__kissmarkReceive(vm.runInContext('({ type: "change", markdown: "stale-body-2", final: false })', oldRealm));
  assert.equal(received.length, 2, "stale messages from old realm after swap are dropped");
  assert.equal(iframe.style.opacity, "0");

  // An error from the current (new) frame BEFORE ready passes through and reveals the frame.
  window.__kissmarkReceive(vm.runInContext('({ type: "error", message: "new-frame-err" })', newRealm));
  assert.equal(received.length, 3);
  assert.equal(received[2].message, "new-frame-err");
  assert.equal(iframe.style.opacity, "1");
});
