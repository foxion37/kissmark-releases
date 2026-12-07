import { test } from "node:test";
import assert from "node:assert/strict";
import { routeKey } from "./keys.js";
import { DocumentZoom } from "./zoom.js";

function storage(initial) {
  const values = new Map(initial === undefined ? [] : [["kissmark.documentZoom", initial]]);
  return {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, String(value)),
  };
}

const steps = [0.5, 0.75, 0.85, 1, 1.15, 1.25, 1.5, 1.75, 2, 2.5, 3];

test("zoom follows every Mac step in both directions and stops at 50% and 300%", () => {
  const zoom = new DocumentZoom(storage("0.5"));
  assert.equal(zoom.perform("zoomOut"), false);
  for (const level of steps.slice(1)) {
    assert.equal(zoom.perform("zoomIn"), true);
    assert.equal(zoom.level, level);
  }
  assert.equal(zoom.perform("zoomIn"), false);
  for (const level of steps.slice(0, -1).reverse()) {
    assert.equal(zoom.perform("zoomOut"), true);
    assert.equal(zoom.level, level);
  }
});

test("a saved zoom is global across instances and reset persists 100%", () => {
  const saved = storage();
  const first = new DocumentZoom(saved);
  assert.equal(first.level, 1);
  first.perform("zoomIn");
  const later = new DocumentZoom(saved);
  assert.equal(later.level, 1.15);
  assert.equal(later.perform("actualSize"), true);
  assert.equal(new DocumentZoom(saved).level, 1);
  assert.equal(later.perform("actualSize"), false);
});

test("stored values clamp at the ends and an in-between value uses the next step", () => {
  assert.equal(new DocumentZoom(storage("0.1")).level, 0.5);
  assert.equal(new DocumentZoom(storage("4")).level, 3);
  assert.equal(new DocumentZoom(storage("invalid")).level, 1);
  const zoom = new DocumentZoom(storage("1.2"));
  assert.equal(zoom.level, 1.2);
  zoom.perform("zoomOut");
  assert.equal(zoom.level, 1.15);
  const up = new DocumentZoom(storage("1.2"));
  up.perform("zoomIn");
  assert.equal(up.level, 1.25);
});

test("Ctrl routes the main and numeric keypad zoom keys in both modes", () => {
  const ctrl = (code, key, extra = {}) => ({ code, key, ctrlKey: true, ...extra });
  for (const mode of ["read", "edit"]) {
    for (const event of [ctrl("Equal", "="), ctrl("Equal", "+", { shiftKey: true }), ctrl("NumpadAdd", "+")]) {
      assert.equal(routeKey(event, mode), "zoomIn");
    }
    assert.equal(routeKey(ctrl("Minus", "-"), mode), "zoomOut");
    assert.equal(routeKey(ctrl("NumpadSubtract", "-"), mode), "zoomOut");
    assert.equal(routeKey(ctrl("Digit0", "0"), mode), "actualSize");
    assert.equal(routeKey(ctrl("Numpad0", "0"), mode), "actualSize");
    assert.equal(routeKey(ctrl("Numpad0", "Insert"), mode), null);
    assert.equal(routeKey(ctrl("Minus", "_", { shiftKey: true }), mode), null);
    assert.equal(routeKey(ctrl("Equal", "=", { altKey: true }), mode), null);
    assert.equal(routeKey(ctrl("Digit0", "0", { ctrlKey: false }), mode), null);
  }
});
