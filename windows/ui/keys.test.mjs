import { test } from "node:test";
import assert from "node:assert/strict";
import { routeKey, shortcutFromEvent, sidebarShortcutProblem, SHORTCUTS } from "./keys.js";

const ev = (code, o = {}) => ({ key: "", code, ctrlKey: true, shiftKey: false, altKey: false, metaKey: false, ...o });

test("mappings", () => {
  assert.equal(routeKey(ev("KeyO"), "read"), "openFolder");
  assert.equal(routeKey(ev("KeyN"), "read"), "newDocument");
  assert.equal(routeKey(ev("KeyS"), "edit"), "save");
  assert.equal(routeKey(ev("KeyF"), "read"), "find");
  assert.equal(routeKey(ev("KeyF", { shiftKey: true }), "read"), "searchFolder");
  assert.equal(routeKey(ev("Backslash"), "edit"), null);
  assert.equal(routeKey(ev("Backslash", { shiftKey: true }), "read"), null);
  assert.equal(routeKey(ev("KeyD", { shiftKey: true }), "edit"), "toggleChanges");
  assert.equal(routeKey(ev("KeyD"), "read"), null);
  assert.equal(routeKey(ev("KeyD", { shiftKey: true, altKey: true }), "read"), null);
});

test("Ctrl+E: edit in read, null in edit", () => {
  assert.equal(routeKey(ev("KeyE"), "read"), "edit");
  assert.equal(routeKey(ev("KeyE"), "edit"), null);
});

test("Ctrl+Shift+L routes text cleanup only while editing", () => {
  const chord = ev("KeyL", { shiftKey: true, key: "ㅣ" });
  assert.equal(routeKey(chord, "edit"), "cleanTypography");
  assert.equal(routeKey(chord, "read", "Ctrl+Shift+KeyL"), null);
  assert.equal(routeKey({ ...chord, isComposing: true }, "edit"), null);
  assert.equal(sidebarShortcutProblem("Ctrl+Shift+KeyL"), "reserved");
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

test("Ctrl+R and bare F5 reload in both modes", () => {
  for (const mode of ["read", "edit"]) {
    assert.equal(routeKey(ev("KeyR"), mode), "reloadDocument");
    assert.equal(routeKey(ev("F5", { ctrlKey: false }), mode), "reloadDocument");
  }
  assert.equal(routeKey(ev("F5"), "read"), null);
  assert.equal(routeKey(ev("KeyR", { shiftKey: true }), "read"), null);
  assert.deepEqual(SHORTCUTS.find((s) => s.action === "reloadDocument"),
    { group: "문서", action: "reloadDocument", label: "새로고침", keys: "Ctrl+R / F5" });
  assert.equal(SHORTCUTS.find((s) => s.action === "toggleSidebar").keys, null);
});

test("the configured sidebar key matches its physical code and exact modifiers", () => {
  const event = ev("KeyK", { altKey: true, key: "ㅏ" });
  assert.equal(shortcutFromEvent(event), "Ctrl+Alt+KeyK");
  assert.equal(routeKey(event, "read"), null);
  assert.equal(routeKey(event, "read", "Ctrl+Alt+KeyK"), "toggleSidebar");
  assert.equal(routeKey(event, "edit", "Ctrl+Alt+KeyK"), "toggleSidebar");
  assert.equal(routeKey({ ...event, shiftKey: true }, "read", "Ctrl+Alt+KeyK"), null);
  assert.equal(routeKey({ ...event, metaKey: true }, "read", "Ctrl+Alt+KeyK"), null);
  assert.equal(routeKey(ev("F8", { ctrlKey: false }), "read", "F8"), "toggleSidebar");
});

test("shortcut capture rejects editor, shell, and reload conflicts", () => {
  for (const chord of ["Ctrl+KeyE", "Ctrl+Shift+KeyF", "Ctrl+KeyR", "F5", "Ctrl+KeyB", "Ctrl+Shift+Slash",
    "Ctrl+Alt+Digit6", "Ctrl+Alt+Shift+KeyC", "Ctrl+Alt+NumpadSubtract", "Ctrl+Alt+Digit8", "Ctrl+BracketLeft",
    "Ctrl+Enter", "Ctrl+Equal", "Ctrl+Shift+Equal", "Ctrl+Shift+NumpadAdd", "Ctrl+Minus", "Ctrl+Digit0", "Alt+F4"]) {
    assert.equal(sidebarShortcutProblem(chord), "reserved", chord);
  }
  assert.equal(routeKey(ev("KeyB"), "edit", "Ctrl+KeyB"), null);
  assert.equal(routeKey(ev("F5", { ctrlKey: false }), "read", "F5"), "reloadDocument");
  assert.equal(sidebarShortcutProblem("KeyK"), "invalid");
  assert.equal(sidebarShortcutProblem("Shift+F8"), "invalid");
  assert.equal(sidebarShortcutProblem("Alt+KeyK"), null);
});

test("F3 / Ctrl+G step to the next match and Shift+F3 / Ctrl+Shift+G to the previous, in both modes", () => {
  for (const mode of ["read", "edit"]) {
    assert.equal(routeKey(ev("F3", { ctrlKey: false }), mode), "findNext");
    assert.equal(routeKey(ev("KeyG", { key: "ㅎ" }), mode), "findNext");
    assert.equal(routeKey(ev("F3", { ctrlKey: false, shiftKey: true }), mode), "findPrevious");
    assert.equal(routeKey(ev("KeyG", { shiftKey: true }), mode), "findPrevious");
  }
  assert.equal(routeKey(ev("F3"), "read"), null);
  assert.equal(routeKey(ev("F3", { ctrlKey: false, altKey: true }), "read"), null);
  assert.equal(routeKey(ev("KeyG", { altKey: true }), "read"), null);
  assert.equal(routeKey(ev("KeyG", { ctrlKey: false }), "read"), null);
  assert.equal(sidebarShortcutProblem("F3"), "reserved");
  assert.equal(sidebarShortcutProblem("Ctrl+KeyG"), "reserved");
  assert.equal(sidebarShortcutProblem("Ctrl+Shift+KeyG"), "reserved");
  assert.equal(routeKey(ev("F3", { ctrlKey: false }), "read", "F3"), "findNext");
  assert.equal(sidebarShortcutProblem("F4"), null);
  assert.deepEqual(SHORTCUTS.filter((s) => s.action.startsWith("find")).map((s) => [s.group, s.label, s.keys]), [
    ["문서", "문서 내 검색", "Ctrl+F"],
    ["문서", "다음 찾기", "F3 / Ctrl+G"],
    ["문서", "이전 찾기", "Shift+F3 / Ctrl+Shift+G"],
  ]);
});
