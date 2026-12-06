import { test } from "node:test";
import assert from "node:assert/strict";
import { routeKey } from "./keys.js";

const ev = (code, o = {}) => ({ key: "", code, ctrlKey: true, shiftKey: false, altKey: false, metaKey: false, ...o });

test("mappings", () => {
  assert.equal(routeKey(ev("KeyO"), "read"), "openFolder");
  assert.equal(routeKey(ev("KeyN"), "read"), "newDocument");
  assert.equal(routeKey(ev("KeyS"), "edit"), "save");
  assert.equal(routeKey(ev("KeyF"), "read"), "find");
  assert.equal(routeKey(ev("KeyF", { shiftKey: true }), "read"), "searchFolder");
});

test("Ctrl+E: edit in read, null in edit", () => {
  assert.equal(routeKey(ev("KeyE"), "read"), "edit");
  assert.equal(routeKey(ev("KeyE"), "edit"), null);
});

test("modifier rules", () => {
  assert.equal(routeKey(ev("KeyS", { altKey: true }), "edit"), null);
  assert.equal(routeKey(ev("KeyS", { metaKey: true }), "edit"), null);
  assert.equal(routeKey(ev("KeyS", { shiftKey: true }), "edit"), null);
  assert.equal(routeKey(ev("KeyS", { ctrlKey: false }), "edit"), null);
  assert.equal(routeKey(ev("KeyF", { shiftKey: true, altKey: true }), "read"), null);
  assert.equal(routeKey(ev("KeyX"), "read"), null);
});

test("Korean layout maps by code", () => {
  assert.equal(routeKey({ ...ev("KeyO"), key: "ㅐ" }, "read"), "openFolder");
});
