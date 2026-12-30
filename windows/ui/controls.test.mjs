// Control wiring: what each button, field and key of the shell does, checked in Node.
// The first half is pure logic. The second half builds the real controls (actionbar.js, dialog.js, findbar.js,
// sidebar.js, search.js) on a small stand-in DOM, presses them and reads the handlers and attributes back. Layout, focus
// rings and the real event pipeline belong to scripts/e2e.mjs, which drives the running app.
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildActionBar, describeSlots, SLOTS } from "./actionbar.js";
import { buildDialog } from "./dialog.js";
import { buildFindBar, FindModel } from "./findbar.js";
import { initI18n, t } from "./i18n.js";
import { routeKey, shortcutLabel, SHORTCUTS, sidebarShortcutProblem } from "./keys.js";
import { createLeave } from "./leave.js";
import { createActionQueue, createTitleFlow } from "./title.js";
import { requestNewDocument } from "./draft-start.js";
import { buildSearchSheet, SearchModel } from "./search.js";
import { DocumentSession } from "./session.js";
import { buildSearchField, FolderTree, listErrorText, renderSections, renderTree } from "./sidebar.js";

// ---------------------------------------------------------------- a stand-in DOM, just large enough for the builders

class Event {
  constructor(type, init = {}) {
    Object.assign(this, { key: "", code: "", shiftKey: false, ctrlKey: false, altKey: false, metaKey: false, isComposing: false, repeat: false, button: 0, clientX: 0, clientY: 0, relatedTarget: null }, init);
    this.type = type; this.defaultPrevented = false; this.stopped = false; this.target = null;
  }
  preventDefault() { this.defaultPrevented = true; }
  stopPropagation() { this.stopped = true; }
}

class Target {
  #listeners = [];
  addEventListener(type, fn, capture = false) { this.#listeners.push({ type, fn, capture: capture === true || capture?.capture === true }); }
  removeEventListener(type, fn, capture = false) { this.#listeners = this.#listeners.filter((l) => !(l.type === type && l.fn === fn && l.capture === (capture === true))); }
  run(event, capture) {
    for (const l of [...this.#listeners]) if (l.type === event.type && l.capture === capture) l.fn.call(this, event);
    if (!capture) this[`on${event.type}`]?.call(this, event);
  }
}

class Text { nodeType = 3; parentNode = null; constructor(text) { this.textContent = String(text); } }

class Element extends Target {
  nodeType = 1; parentNode = null; childNodes = []; hidden = false; disabled = false; inert = false; value = ""; tabIndex = -1;
  #attrs = new Map();
  constructor(tag) {
    super();
    this.tagName = tag.toUpperCase();
    const el = this;
    this.style = { values: new Map(), setProperty(k, v) { this.values.set(k, v); }, getPropertyValue(k) { return this.values.get(k) ?? ""; }, removeProperty(k) { this.values.delete(k); } };
    this.dataset = new Proxy({}, {
      get: (_, key) => (typeof key === "string" ? el.#attrs.get(`data-${kebab(key)}`) : undefined),
      set: (_, key, v) => { el.#attrs.set(`data-${kebab(key)}`, String(v)); return true; },
    });
    this.classList = {
      contains: (c) => el.className.split(/\s+/).includes(c),
      add: (c) => { if (!this.classList.contains(c)) el.className = `${el.className} ${c}`.trim(); },
      remove: (c) => { el.className = el.className.split(/\s+/).filter((x) => x && x !== c).join(" "); },
      toggle: (c, on = !this.classList.contains(c)) => { if (on) this.classList.add(c); else this.classList.remove(c); return on; },
    };
  }
  className = "";
  get id() { return this.#attrs.get("id") ?? ""; }
  set id(v) { this.#attrs.set("id", String(v)); }
  setAttribute(k, v) { this.#attrs.set(k, String(v)); }
  getAttribute(k) { return this.#attrs.get(k) ?? null; }
  hasAttribute(k) { return this.#attrs.has(k); }
  removeAttribute(k) { this.#attrs.delete(k); }

  get children() { return this.childNodes.filter((n) => n.nodeType === 1); }
  get firstChild() { return this.childNodes[0] ?? null; }
  get firstElementChild() { return this.children[0] ?? null; }
  get lastElementChild() { return this.children.at(-1) ?? null; }
  get isConnected() { for (let n = this; n; n = n.parentNode) if (n === document.documentElement) return true; return false; }
  get textContent() { return this.childNodes.map((n) => n.textContent).join(""); }
  set textContent(v) { this.replaceChildren(...(v === "" ? [] : [v])); }
  #adopt(nodes) {
    return nodes.flatMap((n) => (n instanceof Fragment ? n.childNodes.splice(0) : [n])).map((n) => {
      const node = typeof n === "string" ? new Text(n) : n;
      node.parentNode?.removeChild(node);
      node.parentNode = this;
      return node;
    });
  }
  removeChild(n) { this.childNodes = this.childNodes.filter((x) => x !== n); n.parentNode = null; }
  remove() { this.parentNode?.removeChild(this); }
  append(...nodes) { this.childNodes.push(...this.#adopt(nodes)); }
  prepend(...nodes) { this.childNodes.unshift(...this.#adopt(nodes)); }
  replaceChildren(...nodes) { for (const n of this.childNodes) n.parentNode = null; this.childNodes = []; this.append(...nodes); }
  insertBefore(node, ref) { const [n] = this.#adopt([node]); this.childNodes.splice(this.childNodes.indexOf(ref), 0, n); }
  contains(n) { for (let x = n; x; x = x.parentNode) if (x === this) return true; return false; }

  matches(selector) { return selector.split(",").some((s) => matchCompound(this, s.trim())); }
  closest(selector) { for (let n = this; n && n.nodeType === 1; n = n.parentNode) if (n.matches(selector)) return n; return null; }
  querySelectorAll(selector) {
    const out = [];
    const walk = (n) => { for (const c of n.children) { if (c.matches(selector)) out.push(c); walk(c); } };
    walk(this);
    return out;
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; }

  getBoundingClientRect() { return { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 }; }
  get offsetWidth() { return 0; }
  get offsetHeight() { return 0; }
  scrollIntoView() {}
  selectionStart = 0; selectionEnd = 0;
  setSelectionRange(start, end) { this.selectionStart = start; this.selectionEnd = end; }
  select() { this.selectionStart = 0; this.selectionEnd = this.value.length; }
  focus() {
    if (document.activeElement === this) return;
    const previous = document.activeElement;
    if (previous && previous !== document.body && previous._composing) {
      fire(previous, "compositionend", { data: previous.value }, false);
    }
    document.activeElement = this;
    if (previous && previous !== document.body) fire(previous, "blur", {}, false);
  }
  blur() {
    if (document.activeElement !== this) return;
    if (this._composing) fire(this, "compositionend", { data: this.value }, false);
    document.activeElement = document.body;
    fire(this, "blur", {}, false);
  }
  click() { if (!this.disabled) fire(this, "click"); }
}
class Fragment extends Element { constructor() { super("#fragment"); } }

const kebab = (key) => key.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);
// tag, #id, .class, [attr], [attr=value] and :not(:disabled); nothing else is used by the code under test.
function matchCompound(el, selector) {
  let rest = selector;
  const tag = /^[a-z]+/i.exec(rest)?.[0];
  if (tag) { if (el.tagName !== tag.toUpperCase()) return false; rest = rest.slice(tag.length); }
  for (const [part] of rest.matchAll(/#[\w-]+|\.[\w-]+|\[[^\]]+\]|:not\(:disabled\)/g)) {
    if (part[0] === "#" && el.id !== part.slice(1)) return false;
    if (part[0] === "." && !el.classList.contains(part.slice(1))) return false;
    if (part === ":not(:disabled)" && el.disabled) return false;
    if (part[0] === "[") {
      const [name, value] = part.slice(1, -1).split("=");
      if (!el.hasAttribute(name) || (value !== undefined && el.getAttribute(name) !== value.replace(/^"|"$/g, ""))) return false;
    }
  }
  return true;
}

const windowTarget = new Target();
Object.assign(windowTarget, { innerWidth: 1000, __TAURI__: undefined });
const documentTarget = new Target();
const html = new Element("html");
const body = new Element("body");
html.append(body);
html.clientWidth = 1000; html.clientHeight = 700;
Object.assign(documentTarget, {
  documentElement: html, body, activeElement: body,
  createElement: (tag) => new Element(tag), createDocumentFragment: () => new Fragment(),
});
Object.assign(globalThis, {
  window: windowTarget, document: documentTarget, Element, Node: { TEXT_NODE: 3 },
  getComputedStyle: () => ({ getPropertyValue: () => "4" }),
});

/** Dispatches like the browser: capture from the window down, then bubbling up (`bubbles: false` stays on the target). */
function fire(target, type, init = {}, bubbles = true) {
  if (type === "compositionstart") target._composing = true;
  else if (type === "compositionend") target._composing = false;
  const event = new Event(type, init);
  event.target = target;
  const path = [];
  for (let n = target; n; n = n.parentNode) path.push(n);
  path.push(document, window);
  for (const n of [...path].reverse()) { if (event.stopped) break; if (n === target || bubbles || n === document || n === window) n.run(event, true); }
  for (const n of bubbles ? path : [target]) { if (event.stopped) break; n.run(event, false); }
  return event;
}
const key = (target, name, init = {}) => fire(target, "keydown", { key: name, ...init });
const type = (input, text) => { input.value = text; fire(input, "input"); };
const mount = (el) => { body.append(el); return el; };

initI18n("ko", "ko-KR"); // the catalog's source language, whatever this machine speaks

// ---------------------------------------------------------------- pure logic

const codeOf = (name) => ({ ",": "Comma", "=": "Equal", "-": "Minus", "0": "Digit0", "+": "Equal", "/": "Slash", ".": "Period" }[name]
  ?? (/^F\d+$/.test(name) ? name : /^\d$/.test(name) ? `Digit${name}` : `Key${name}`));
/** A Settings shortcut text ("Ctrl+Shift+F") as the keydown the user would produce. */
function eventFor(text) {
  const plus = text.endsWith("++");
  const parts = (plus ? text.slice(0, -2) : text).split("+").filter(Boolean);
  const name = plus ? "+" : parts.pop();
  return {
    code: codeOf(name), key: name, ctrlKey: parts.includes("Ctrl"), altKey: parts.includes("Alt"),
    shiftKey: parts.includes("Shift") || plus, metaKey: false,
  };
}
const SHELL_ACTIONS = ["openFolder", "reloadDocument", "newDocument", "edit", "save", "find", "searchFolder", "toggleChanges", "actualSize", "zoomIn", "zoomOut", "cleanTypography", "openSettings"];

test("every shell shortcut the Settings list shows does that action", () => {
  for (const action of SHELL_ACTIONS) {
    const row = SHORTCUTS.find((s) => s.action === action);
    assert.ok(row, `${action} is listed in Settings`);
    for (const text of row.keys.split(" / ")) {
      const mode = action === "edit" ? "read" : "edit"; // 수정 only starts from Read Mode; text cleanup only while editing
      assert.equal(routeKey(eventFor(text), mode), action, `${text} -> ${action}`);
    }
  }
});

test("no two listed actions share a key, except Ctrl+E which changes meaning with the mode", () => {
  const seen = new Map();
  for (const s of SHORTCUTS) {
    for (const text of (s.keys ?? "").split(" / ").filter(Boolean)) {
      const combo = text.replace(/ \(.*\)$/, "");
      seen.set(combo, [...(seen.get(combo) ?? []), s.action]);
    }
  }
  const shared = [...seen].filter(([, actions]) => actions.length > 1);
  assert.deepEqual(shared, [["Ctrl+E", ["edit", "inlineCode"]]]);
  assert.equal(routeKey(eventFor("Ctrl+E"), "read"), "edit");
  assert.equal(routeKey(eventFor("Ctrl+E"), "edit"), null, "while editing the key goes to the editor");
});

test("every listed shortcut is refused as the sidebar shortcut, so the user cannot shadow it", () => {
  const expand = (text) => (text === "Ctrl+Alt+0~6" ? [0, 1, 2, 3, 4, 5, 6].map((n) => `Ctrl+Alt+${n}`) : text.split(" / "));
  for (const s of SHORTCUTS) {
    if (!s.keys) continue;
    for (const text of expand(s.keys.replace(/ \(.*\)$/, ""))) {
      const e = eventFor(text);
      const value = `${e.ctrlKey ? "Ctrl+" : ""}${e.altKey ? "Alt+" : ""}${e.shiftKey ? "Shift+" : ""}${e.code}`;
      assert.notEqual(sidebarShortcutProblem(value), null, `${text} (${value}) is taken by ${s.action}`);
    }
  }
  assert.equal(sidebarShortcutProblem("Alt+F4"), "reserved");
  assert.equal(sidebarShortcutProblem("Ctrl+Alt+KeyK"), null);
});

test("the configured sidebar shortcut never takes a key away from a shell action", () => {
  // A stale or hand-edited setting that names a shell key still runs the shell action.
  assert.equal(routeKey(eventFor("Ctrl+S"), "edit", "Ctrl+KeyS"), "save");
  assert.equal(routeKey({ code: "F5", key: "F5" }, "read", "F5"), "reloadDocument");
  assert.equal(routeKey({ code: "KeyK", key: "k", ctrlKey: true, altKey: true }, "read", "Ctrl+Alt+KeyK"), "toggleSidebar");
  assert.equal(routeKey({ code: "KeyK", key: "k", ctrlKey: true, altKey: true }, "edit", "Ctrl+Alt+KeyK"), "toggleSidebar");
  assert.equal(routeKey({ code: "KeyK", key: "k", ctrlKey: true, altKey: true }, "read", null), null);
});

test("shortcut labels read as keys, not codes", () => {
  assert.equal(shortcutLabel("Ctrl+Alt+KeyK"), "Ctrl+Alt+K");
  assert.equal(shortcutLabel("Ctrl+Shift+Digit7"), "Ctrl+Shift+7");
  assert.equal(shortcutLabel("Ctrl+Backquote"), "Ctrl+`");
  assert.equal(shortcutLabel("Alt+PageDown"), "Alt+Page Down");
  assert.equal(shortcutLabel("Ctrl+ArrowLeft"), "Ctrl+←");
  assert.equal(shortcutLabel("F9"), "F9");
  assert.equal(shortcutLabel("Ctrl+NumpadMultiply"), `Ctrl+${t("숫자 패드 %@", "*")}`);
  assert.equal(shortcutLabel("Alt+Numpad7"), `Alt+${t("숫자 패드 %@", "7")}`);
  assert.equal(shortcutLabel(null), "");
  assert.equal(shortcutLabel(""), "");
});

test("the Settings shortcut list is grouped 문서, 보기, 편집 모드, 앱 and leaves only the sidebar key open", () => {
  assert.deepEqual([...new Set(SHORTCUTS.map((s) => s.group))], [t("문서"), t("보기"), t("편집 모드"), t("앱")]);
  assert.deepEqual(SHORTCUTS.filter((s) => s.keys === null).map((s) => s.action), ["toggleSidebar"]);
  assert.ok(SHORTCUTS.every((s) => s.label && typeof s.label === "string"));
  assert.equal(new Set(SHORTCUTS.map((s) => s.action)).size, SHORTCUTS.length, "one row per action");
});

test("새 문서 needs a Folder; 문서 내 검색, 수정 / 저장 and 닫기 need a Document", () => {
  const none = describeSlots({ hasFolder: false, hasDocument: false, mode: "read", viewMode: "render" });
  assert.deepEqual([none.new.disabled, none.find.disabled, none.mode.disabled, none.close.disabled], [true, true, true, true]);
  const folder = describeSlots({ hasFolder: true, hasDocument: false, mode: "read", viewMode: "render" });
  assert.deepEqual([folder.new.disabled, folder.find.disabled, folder.mode.disabled, folder.close.disabled], [false, true, true, true]);
  const read = describeSlots({ hasFolder: true, hasDocument: true, hasFile: true, mode: "read", viewMode: "render" });
  assert.deepEqual([read.mode.title, read.mode.glyph, read.mode.on, read.mode.disabled], [t("수정"), "pencil", false, false]);
  assert.deepEqual([read.find.on, read.find.disabled, read.close.disabled], [false, false, false]);
  const edit = describeSlots({ hasFolder: true, hasDocument: true, hasFile: true, mode: "edit", viewMode: "source", findShown: true });
  assert.deepEqual([edit.mode.title, edit.mode.glyph, edit.mode.on], [t("저장"), "save", true]);
  assert.deepEqual([edit.find.on, edit.source.on, edit.source.title], [true, true, t("렌더 보기")]);
});

test("every slot has a label and a glyph in every state, and toggles say whether they are on", () => {
  const states = [
    { hasFolder: false, hasDocument: false, mode: "read", viewMode: "render" },
    { hasFolder: true, hasDocument: true, hasFile: false, mode: "edit", viewMode: "render" },
    { hasFolder: true, hasDocument: true, hasFile: true, canPin: true, pinned: true, mode: "read", viewMode: "source", showsChanges: true, findShown: true, sourceOnly: true },
  ];
  for (const s of states) {
    const d = describeSlots(s);
    assert.deepEqual(Object.keys(d), SLOTS.map((x) => x.id), "one description per slot, in slot order");
    for (const slot of SLOTS) {
      assert.ok(d[slot.id].title && d[slot.id].glyph, `${slot.id} has a label and a glyph`);
      assert.notEqual(d[slot.id].title, slot.id, `${slot.id} never shows its id as a label`);
    }
    for (const id of ["source", "changes", "find", "mode", "pin"]) assert.equal(typeof d[id].on, "boolean", `${id} is a toggle`);
    for (const id of ["new", "archive", "copyPath", "reveal", "settings", "close"]) assert.equal(d[id].on, undefined, `${id} is a plain action`);
  }
});

test("a Folder listing failure names what went wrong", () => {
  assert.equal(listErrorText("notFound"), t("폴더를 찾을 수 없습니다"));
  assert.equal(listErrorText("outsideFolder"), t("열 수 없는 위치입니다"));
  assert.equal(listErrorText("error"), t("목록을 읽지 못했습니다"));
  assert.equal(listErrorText(undefined), t("목록을 읽지 못했습니다"));
});

// ---------------------------------------------------------------- action bar

function bar() {
  const calls = [];
  const handlers = Object.fromEntries(["toggleSidebar", "toggleSearch", "chooseFolder", ...SLOTS.map((s) => s.id)].map((id) => [id, () => calls.push(id)]));
  handlers.rename = (title) => calls.push(`rename:${title}`);
  const b = buildActionBar(handlers);
  mount(b.el);
  const slot = (id) => b.el.querySelector(`[data-slot="${id}"]`);
  return { b, calls, slot, title: b.el.querySelector(".km-title"), folder: b.el.querySelector(".km-folder-ctl"), pop: () => body.querySelector("#pop") };
}
const SAVED = { hasFolder: true, folderName: "docs", hasDocument: true, hasFile: true, canPin: true, title: "alpha", doc: 1, mode: "read", viewMode: "render", sidebarShown: true };

test("action bar: every button is wired to its own handler", () => {
  const { b, calls, slot, folder } = bar();
  b.update(SAVED);
  b.applyLayout({ sidebar: true, wide: true, sidebarWidth: 260 });
  for (const id of ["sidebar", "search", ...SLOTS.map((s) => s.id)]) {
    assert.ok(slot(id), `${id} has a data-slot`);
    slot(id).click();
  }
  folder.click();
  assert.deepEqual(calls, ["toggleSidebar", "toggleSearch", ...SLOTS.map((s) => s.id), "chooseFolder"]);
  assert.equal(body.querySelectorAll("[data-slot]").filter((e) => e.closest("#bar")).length, SLOTS.length + 3, "the 11 slots, the two sidebar toggles and ›");
});

test("action bar: update() carries labels, pressed state and availability to the buttons", () => {
  const { b, calls, slot, title, folder } = bar();
  b.update({ hasFolder: false, hasDocument: false, mode: "read", viewMode: "render", sidebarShown: true });
  for (const id of ["search", "new", "source", "changes", "find", "mode", "pin", "archive", "copyPath", "reveal", "close"]) {
    assert.equal(slot(id).disabled, true, `${id} is off with nothing open`);
    slot(id).click();
  }
  assert.deepEqual(calls, [], "a disabled button does nothing");
  assert.deepEqual([slot("settings").disabled, title.disabled, folder.getAttribute("aria-label")], [false, true, t("폴더 선택")]);
  assert.deepEqual([slot("sidebar").getAttribute("aria-label"), slot("sidebar").getAttribute("aria-pressed")], [t("사이드바 숨기기"), "true"]);

  b.update({ ...SAVED, mode: "edit", pinned: true, showsChanges: true, findShown: true, searchShown: true, sidebarShown: false });
  assert.deepEqual([slot("mode").getAttribute("aria-label"), slot("mode").getAttribute("aria-pressed"), slot("mode").firstChild.dataset.glyph], [t("저장"), "true", "save"]);
  assert.deepEqual([slot("pin").getAttribute("aria-label"), slot("pin").getAttribute("aria-pressed")], [t("고정 해제"), "true"]);
  assert.deepEqual(["changes", "find", "search"].map((id) => slot(id).getAttribute("aria-pressed")), ["true", "true", "true"]);
  assert.deepEqual([slot("sidebar").getAttribute("aria-label"), slot("sidebar").getAttribute("aria-pressed")], [t("사이드바 보기"), "false"]);
  assert.equal(slot("new").dataset.hint, t("새 문서"), "the hover hint follows the label");
  assert.deepEqual([title.value, title.readOnly, title.disabled], ["alpha", false, false]);
  assert.equal(folder.getAttribute("aria-label"), t("폴더 %@, 다른 폴더 열기", "docs"));
  for (const s of SLOTS) assert.notEqual(slot(s.id).getAttribute("aria-label"), s.id);
});

test("action bar: the title field renames on Return or blur, and Escape puts the name back", () => {
  const { b, calls, title } = bar();
  b.update({ ...SAVED, mode: "edit" });
  b.focusTitle();
  assert.equal(document.activeElement, title);
  type(title, "renamed");
  assert.equal(key(title, "Enter").defaultPrevented, true);
  assert.deepEqual(calls, ["rename:renamed"]);
  b.update({ ...SAVED, mode: "edit", title: "renamed" });

  title.focus();
  type(title, "thrown away");
  key(title, "Escape");
  assert.deepEqual([title.value, calls.length, document.activeElement === title], ["renamed", 1, false]);

  title.focus();
  title.blur();
  assert.equal(calls.length, 1, "leaving an unchanged title renames nothing");
  title.focus();
  type(title, "by blur");
  title.blur();
  assert.deepEqual(calls, ["rename:renamed", "rename:by blur"]);
});

test("action bar: pendingTitle reports uncommitted edits and syncTitle prevents a duplicate rename on blur", () => {
  const { b, calls, title } = bar();
  b.update({ ...SAVED, hasFile: false, title: "제목 없음", mode: "edit" });
  assert.equal(b.pendingTitle(), null);

  b.focusTitle();
  type(title, "typed-without-blur");
  assert.equal(b.pendingTitle(), "typed-without-blur");

  b.syncTitle("typed-without-blur");
  assert.equal(b.pendingTitle(), null);
  title.blur();
  assert.deepEqual(calls, [], "blur after syncTitle does not queue a second rename");

  // syncTitle overwrites even while focused (e.g. deduplicated filename or discarded Draft).
  b.focusTitle();
  type(title, "discarded-title");
  b.syncTitle("제목 없음");
  assert.deepEqual([title.value, b.pendingTitle()], ["제목 없음", null]);
  title.blur();
  assert.deepEqual(calls, []);

  // Read-only or disabled title field without user input never reports a pending title,
  // but an uncommitted user edit still reports even if readOnly flips before leave() runs.
  b.update({ ...SAVED, mode: "read", title: "alpha" });
  title.value = "changed";
  assert.equal(b.pendingTitle(), null);

  b.update({ ...SAVED, hasFile: false, title: "제목 없음", doc: 2, mode: "edit" });
  b.focusTitle();
  type(title, "frozen-mid-edit");
  b.update({ ...SAVED, hasFile: false, title: "제목 없음", doc: 2, mode: "read" });
  assert.equal(title.readOnly, true);
  assert.equal(b.pendingTitle(), "frozen-mid-edit");
});

test("action bar: syncTitle with expected keeps text typed during save, respects IME composition, and skips redundant value writes", () => {
  const { b, calls, title } = bar();
  b.update({ ...SAVED, hasFile: false, title: "제목 없음", doc: 1, mode: "edit" });
  b.focusTitle();

  // Spy on title.value setter to confirm redundant writes and writes during composition never happen.
  let raw = title.value;
  let writes = 0;
  Object.defineProperty(title, "value", {
    configurable: true,
    get() { return raw; },
    set(v) { writes++; raw = String(v); },
  });

  // 1) User types "한", save starts with expected "한", user types "글" before save finishes.
  type(title, "한");
  const writesBeforeSync = writes;
  b.syncTitle("한", "한");
  assert.equal(writes, writesBeforeSync, "syncTitle does not write title.value when it already equals text");
  assert.equal(b.titleValue(), "한");

  type(title, "한글");
  const writesBeforeFinish = writes;
  b.syncTitle("한", "한"); // save finished with "한"
  assert.equal(writes, writesBeforeFinish, "syncTitle does not overwrite user text typed after expected");
  assert.equal(title.value, "한글");
  assert.equal(title.dataset.value, "한");
  title.blur();
  assert.deepEqual(calls, ["rename:한글"], "blur renames to the text typed during save");

  // 2) Deduplicated filename ("한 2") updates title.value when user did NOT type more and is not composing.
  calls.length = 0;
  b.update({ ...SAVED, hasFile: false, title: "제목 없음", doc: 2, mode: "edit" });
  b.focusTitle();
  type(title, "한");
  b.syncTitle("한", "한");
  b.syncTitle("한 2", "한");
  assert.equal(title.value, "한 2");
  assert.equal(title.dataset.value, "한 2");
  title.blur();
  assert.deepEqual(calls, [], "no spurious rename when deduplicated filename was synced");

  // 3) IME composition: never write title.value while composing; if user commits "한글", keep it.
  b.update({ ...SAVED, hasFile: false, title: "제목 없음", doc: 3, mode: "edit" });
  b.focusTitle();
  fire(title, "compositionstart");
  type(title, "한그");
  fire(title, "compositionupdate");
  const writesDuringComp = writes;
  b.syncTitle("한그", "한그");
  b.syncTitle("한그 2", "한그"); // deduplicated while still composing
  assert.equal(writes, writesDuringComp, "no title.value write during active composition");
  assert.equal(title.dataset.value, "한그 2");
  type(title, "한글");
  fire(title, "compositionend");
  assert.equal(title.value, "한글", "committed text differing from expected is preserved");
  title.blur();
  assert.deepEqual(calls, ["rename:한글"]);

  // 4) IME composition committed unchanged ("한그"): deferred deduplicated filename ("한그 2") applies on compositionend.
  calls.length = 0;
  b.update({ ...SAVED, hasFile: false, title: "제목 없음", doc: 4, mode: "edit" });
  b.focusTitle();
  fire(title, "compositionstart");
  type(title, "한그");
  b.syncTitle("한그", "한그");
  b.syncTitle("한그 2", "한그");
  assert.equal(title.value, "한그");
  fire(title, "compositionend");
  assert.equal(title.value, "한그 2", "deferred deduplicated title applies once composition ends unchanged");
  assert.equal(b.hasEditedTitle(), false, "deferredSync overwrite clears edited flag");
  title.blur();
  assert.deepEqual(calls, []);

  // 5) Saved Document with focus only (no input): outside title update updates field and blur triggers no rename.
  calls.length = 0;
  b.update({ ...SAVED, title: "alpha", doc: 5, mode: "edit" });
  title.focus();
  assert.equal(b.hasEditedTitle(), false);
  b.update({ ...SAVED, title: "beta", doc: 5, mode: "edit" });
  assert.equal(title.value, "beta", "focused but unedited field follows updated title");
  title.blur();
  assert.deepEqual(calls, [], "blurring focused unedited field triggers no rename");
});

test("action bar: focusTitleAtEnd places caret at end without selecting, keeps existing focus/selection, and ignores read-only/disabled", () => {
  const { b, title } = bar();

  // Disabled (no document): no-op.
  b.update({ hasFolder: true, hasDocument: false, hasFile: false, title: "", doc: 0, mode: "read", viewMode: "render", sidebarShown: true });
  b.focusTitleAtEnd();
  assert.notEqual(document.activeElement, title);

  // Read-only (Read Mode): no-op.
  b.update({ ...SAVED, title: "report", doc: 1, mode: "read" });
  b.focusTitleAtEnd();
  assert.notEqual(document.activeElement, title);

  // Edit Mode (e.g. recovered Draft with original title): focuses title at end without selecting or marking edited.
  b.update({ ...SAVED, hasFile: false, title: "report", doc: 2, mode: "edit" });
  b.focusTitleAtEnd();
  assert.equal(document.activeElement, title);
  assert.equal(title.selectionStart, 6);
  assert.equal(title.selectionEnd, 6);
  assert.equal(b.hasEditedTitle(), false);
  assert.equal(b.pendingTitle(), null);

  // Already focused in title: leaves cursor and selection untouched.
  title.setSelectionRange(1, 4);
  b.focusTitleAtEnd();
  assert.equal(document.activeElement, title);
  assert.equal(title.selectionStart, 1);
  assert.equal(title.selectionEnd, 4);
});

/** Wires the real buildActionBar + DocumentSession + createActionQueue + createTitleFlow + createLeave with controllable IPC gates. */
function titleHarness() {
  const gate = () => { let go; const p = new Promise((r) => (go = r)); return { p, go }; };
  let session = null;
  let shellMode = "read";
  let pendingBodyClear = false;
  const actionQueue = createActionQueue({ onError: (e) => { throw e; } });
  const serial = actionQueue.serial;
  const h = {
    gate,
    disk: new Map(),
    renameCalls: [],
    notices: [],
    archived: [],
    dialogScript: [],
    destroyed: 0,
    createGate: null,
    createResultName: null,
    createFail: null,
    writeFail: null,
    openGate: null,
    deleteGate: null,
    renameGate: null,
    renameFail: null,
    get session() { return session; },
    set session(s) { session = s; },
    get queue() { return actionQueue.queue; },
    actionQueue,
    serial,
  };
  const ipc = {
    async writeDocument() {
      if (h.writeFail) throw { code: h.writeFail };
      return { mtimeMs: 2, size: 0, createdMs: null };
    },
    async createDocument(dir, tName, text) {
      if (h.createGate) await h.createGate.p;
      if (h.createFail) throw { code: h.createFail };
      const finalTitle = h.createResultName ?? tName;
      const p = `${dir}\\${finalTitle}.md`;
      h.disk.set(p, text);
      syncBar(); // mirrors main.js touch(f.path) -> bar.update() before createDocument returns
      return { path: p, relative: `${finalTitle}.md`, text, bom: false, version: { mtimeMs: 1, size: text.length, createdMs: null } };
    },
    async renameDocument(from, proposed) {
      h.renameCalls.push([from, proposed]);
      if (h.renameGate) await h.renameGate.p;
      if (h.renameFail) throw { code: h.renameFail };
      const to = `C:\\d\\${proposed}.md`;
      if (h.disk.has(to)) throw { code: "alreadyExists" };
      const text = h.disk.get(from) ?? "";
      h.disk.delete(from);
      h.disk.set(to, text);
      return { path: to, relative: `${proposed}.md`, text, bom: false, version: { mtimeMs: 2, size: text.length, createdMs: null } };
    },
    async saveDraftRecovery() {},
    async deleteDraftRecovery() { if (h.deleteGate) await h.deleteGate.p; },
  };
  const editorMode = {
    async toRead() { shellMode = "read"; },
    async toEdit() { shellMode = "edit"; },
  };

  const b = buildActionBar({
    toggleSidebar() {}, toggleSearch() {}, chooseFolder() {}, new() {}, source() {}, changes() {}, find() {},
    mode: serial(() => titleFlow.doSave()),
    pin() {},
    archive: serial(async () => {
      if (!session) return;
      if (session.mode === "edit" || session.path === null) {
        if (!(await titleFlow.saveActive())) return;
      }
      if (titleFlow.hasPendingComposition?.() && !(await titleFlow.flushPendingComposition())) { syncBar(); return; }
      h.archived.push(session.path);
      syncBar();
    }),
    export() {}, copyPath() {}, reveal() {}, settings() {}, close() {},
    rename: (val, doc) => titleFlow.onBlurRename(val, doc),
    onTitleBlur: (val, doc) => titleFlow.onTitleBlur(val, doc),
    onCompositionEnd: (val, doc) => titleFlow.onCompositionEnd(val, doc),
  });
  mount(b.el);
  const title = b.el.querySelector(".km-title");
  const syncBar = () => b.update({
    hasFolder: true, folderName: "d", hasDocument: !!session, hasFile: session?.path != null,
    title: titleFlow.shownTitle?.() ?? session?.title ?? "", doc: titleFlow.shownDoc, mode: shellMode, viewMode: "render", sidebarShown: true,
  });

  const titleFlow = createTitleFlow({
    session: () => session,
    bar: () => b,
    leave: () => flow.leave(),
    async renameFile(proposed) {
      const file = await ipc.renameDocument(session.path, proposed);
      session = DocumentSession.open(file, { ipc, editorMode, changeBaseline: session.changeBaseline });
    },
    notice: (s) => h.notices.push(s),
    failureText: () => "save-failed",
    refresh: syncBar,
    render: syncBar,
    resumeEdit: () => { session?.edit({ resume: true }); shellMode = "edit"; },
    onTitleFailure: () => actionQueue.markFailure(),
    serial,
  });

  const flow = createLeave({
    session: () => session, folder: () => ({}),
    dialog: { async ask() { return h.dialogScript.shift(); }, cancel() {} },
    ipc, notice: (s) => h.notices.push(s), refresh: syncBar, updateEditor() {},
    flushPendingComposition: titleFlow.flushPendingComposition,
    flushTitle: titleFlow.flushDraftTitle,
    captureTitle: titleFlow.captureDraftTitle,
    syncTitle: titleFlow.syncDraftTitle,
    beginDraftSave: titleFlow.beginDraftSave,
    finishDraftSave: titleFlow.finishDraftSave,
    shouldBlockLeave: () => actionQueue.isStaleAfterFailure(),
    failReasons: {}, openRecovered: async () => {}, settle: async () => {}, destroy: async () => { h.destroyed++; session = null; }, serial,
  });

  h.ipc = ipc;
  h.editorMode = editorMode;
  h.b = b;
  h.title = title;
  h.titleFlow = titleFlow;
  h.flow = flow;
  h.syncBar = syncBar;
  h.openDraft = (extra = {}) => {
    session = DocumentSession.draft({ ipc, editorMode, dir: "C:\\d", ...extra });
    titleFlow.nextDoc();
    shellMode = "edit";
    pendingBodyClear = false;
    syncBar();
    b.focusTitle();
  };
  h.openSaved = (name, text = "") => {
    const p = `C:\\d\\${name}.md`;
    h.disk.set(p, text);
    session = DocumentSession.open({ path: p, text, bom: false, version: { mtimeMs: 1, size: text.length } }, { ipc, editorMode });
    titleFlow.nextDoc();
    shellMode = "read";
    pendingBodyClear = false;
    syncBar();
  };
  h.openOther = serial(async (name) => {
    if (!(await flow.leave())) return;
    if (h.openGate) await h.openGate.p;
    const p = `C:\\d\\${name}.md`;
    session = DocumentSession.open({ path: p, text: h.disk.get(p) ?? "", bom: false, version: { mtimeMs: 1, size: 0 } }, { ipc, editorMode });
    titleFlow.nextDoc();
    shellMode = "read";
    pendingBodyClear = false;
    syncBar();
  });
  const queuedNewDocument = serial(async () => {
    if (!(await flow.leave())) {
      if (session?.mode === "edit" && shellMode !== "edit") {
        shellMode = "edit";
        syncBar();
      }
      return;
    }
    session = DocumentSession.draft({ ipc, editorMode, dir: "C:\\d" });
    titleFlow.nextDoc();
    shellMode = "edit";
    pendingBodyClear = false;
    syncBar();
    b.focusTitle();
  });
  h.requestNewDocument = () => requestNewDocument({
    hasFolder: true,
    session,
    getShellMode: () => shellMode,
    setShellMode: (mode) => { shellMode = mode; },
    updateBridge: () => {
      if (pendingBodyClear && session) {
        pendingBodyClear = false;
        session.setText("");
        syncBar();
      }
    },
    enqueue: queuedNewDocument,
  });
  h.markPendingBodyClear = () => { pendingBodyClear = true; };
  return h;
}

test("titleFlow integration: save failure keeps typing, doc switch ignores stale save, discard keeps typed title, and retry syncs deduplicated name", async () => {
  const h = titleHarness();
  const { b, title, titleFlow, flow, gate } = h;

  // Save failure keeps text typed during save, and next save uses it.
  h.openDraft();
  type(title, "한");
  h.createGate = gate(); h.createFail = "writeFailed";
  const pFail = h.serial(() => titleFlow.doSave())();
  await Promise.resolve();
  type(title, "한글");
  h.createGate.go();
  await pFail;
  assert.equal(title.value, "한글");
  h.createGate = null; h.createFail = null;
  await h.serial(() => titleFlow.doSave())();
  assert.equal(h.session.path, "C:\\d\\한글.md");

  // Document switch during save never writes old title into the new Document.
  h.openDraft();
  type(title, "old");
  h.createGate = gate(); h.createResultName = "old 2";
  const pSwitch = titleFlow.doSave();
  await Promise.resolve();
  h.openSaved("other");
  h.createGate.go();
  await pSwitch;
  assert.equal(title.value, "other");
  h.createResultName = null;

  // Saved Document discard does NOT erase newly typed title; Draft discard resets unless user typed during discard.
  h.openSaved("saved", "a");
  h.session.edit(); h.session.setText("b");
  h.writeFail = "writeFailed";
  h.syncBar();
  b.focusTitle();
  h.deleteGate = gate();
  h.dialogScript = ["discard"];
  const pSavedDiscard = flow.leave();
  await new Promise((r) => setImmediate(r));
  type(title, "newly-typed-on-saved");
  h.deleteGate.go();
  assert.equal(await pSavedDiscard, true);
  assert.equal(title.value, "newly-typed-on-saved", "saved Document discard leaves typed title intact");
  h.writeFail = null;

  h.openDraft({ recovered: true });
  type(title, "draft-a");
  h.deleteGate = gate();
  h.dialogScript = ["discard"];
  const pDraftDiscard = flow.leave();
  await new Promise((r) => setImmediate(r));
  type(title, "typed-after-discard");
  h.deleteGate.go();
  assert.equal(await pDraftDiscard, true);
  assert.equal(title.value, "typed-after-discard", "Draft discard does not erase text typed after choosing discard");
  h.deleteGate = null;

  // escapeFailure retry succeeding with deduplicated name syncs title field and prevents spurious rename on blur.
  h.renameCalls.length = 0;
  h.openDraft();
  type(title, "보고서");
  h.dialogScript = ["save", "retry"];
  const origCreate = h.ipc.createDocument;
  let callsCreate = 0;
  h.ipc.createDocument = async (dir, tName, text) => {
    callsCreate++;
    if (callsCreate === 1) throw { code: "writeFailed" };
    if (h.createGate) await h.createGate.p;
    return { path: `${dir}\\보고서 2.md`, relative: "보고서 2.md", text, bom: false, version: { mtimeMs: 2, size: 0, createdMs: null } };
  };
  h.createGate = gate();
  const pRetry = flow.leave();
  await new Promise((r) => setImmediate(r));
  b.focusTitle(); // user clicked back into title field before retry resolved
  h.createGate.go();
  assert.equal(await pRetry, true);
  assert.equal(title.value, "보고서 2");
  assert.equal(title.dataset.value, "보고서 2");
  title.blur();
  await h.queue;
  assert.deepEqual(h.renameCalls, [], "no spurious rename on blur after retry created deduplicated filename");
  h.ipc.createDocument = origCreate;
});

test("titleFlow integration: doc-bound rename, post-save apply without blur, rename failure, discard/cancel, blank, and saved-doc switch", async () => {
  const h = titleHarness();
  const { b, title, titleFlow, gate } = h;

  // (1) Draft "한" -> open other.md -> 저장 -> add "글" + blur during createDocument -> 한글.md created, other.md untouched, rename once.
  h.disk.set("C:\\d\\other.md", "other-body");
  h.openDraft();
  type(title, "한");
  h.dialogScript = ["save"];
  h.createGate = gate();
  const pOpen = h.openOther("other");
  await new Promise((r) => setImmediate(r));
  b.focusTitle();
  type(title, "한글");
  title.blur();
  h.createGate.go();
  await pOpen;
  await h.queue;
  assert.equal(h.session.path, "C:\\d\\other.md");
  assert.equal(h.disk.get("C:\\d\\other.md"), "other-body");
  assert.equal(h.disk.has("C:\\d\\한글.md"), true);
  assert.equal(h.disk.has("C:\\d\\한.md"), false);
  assert.deepEqual(h.renameCalls, [["C:\\d\\한.md", "한글"]]);

  // (2) Ctrl+S, 저장 button, 보관 all apply in-flight title WITHOUT blur, and later blur does not rename again.
  for (const [label, trigger, base, extra] of [
    ["ctrl-s", () => h.serial(() => titleFlow.doSave())(), "가", "나"],
    ["button", () => b.el.querySelector('[data-slot="mode"]').click(), "다", "라"],
    ["archive", () => b.el.querySelector('[data-slot="archive"]').click(), "마", "바"],
  ]) {
    h.renameCalls.length = 0;
    h.openDraft();
    type(title, base);
    h.createGate = gate();
    trigger();
    await Promise.resolve();
    type(title, base + extra);
    h.createGate.go();
    await h.queue;
    assert.equal(h.disk.has(`C:\\d\\${base + extra}.md`), true, `${label}: renamed without blur`);
    assert.equal(h.disk.has(`C:\\d\\${base}.md`), false);
    assert.equal(h.renameCalls.length, 1);
    title.blur();
    await h.queue;
    assert.equal(h.renameCalls.length, 1, `${label}: later blur does not rename a second time`);
  }
  assert.deepEqual(h.archived, ["C:\\d\\마바.md"]);

  // (3) Blank, whitespace, or same title typed during save does NOT rename.
  for (const nextVal of ["", "   ", "그대로"]) {
    h.renameCalls.length = 0;
    h.disk.delete("C:\\d\\그대로.md");
    h.openDraft();
    type(title, "그대로");
    h.createGate = gate();
    const p = h.serial(() => titleFlow.doSave())();
    await Promise.resolve();
    type(title, nextVal);
    h.createGate.go();
    await p;
    assert.deepEqual(h.renameCalls, [], `no rename for "${nextVal}"`);
    assert.equal(h.disk.has("C:\\d\\그대로.md"), true);
  }

  // (4) Rename failure (alreadyExists) keeps saved file, does not overwrite existing file, stays on saved doc, and next leave succeeds.
  h.disk.set("C:\\d\\충돌.md", "existing-keep");
  h.renameCalls.length = 0; h.notices.length = 0;
  h.openDraft();
  type(title, "임시");
  h.dialogScript = ["save"];
  h.createGate = gate();
  const pFailRename = h.openOther("other");
  await new Promise((r) => setImmediate(r));
  b.focusTitle();
  type(title, "충돌");
  title.blur(); // queued blur must also NOT trigger a second rename/error
  h.createGate.go();
  await pFailRename;
  await h.queue;
  assert.equal(h.session.path, "C:\\d\\임시.md", "stayed on saved file after rename failure");
  assert.equal(h.disk.get("C:\\d\\충돌.md"), "existing-keep", "existing file was not overwritten");
  assert.equal(h.notices.length, 1, "one error notice, no duplicate from queued blur");
  assert.equal(title.value, "임시");
  h.createGate = null;
  await h.openOther("other");
  assert.equal(h.session.path, "C:\\d\\other.md", "next leave is not blocked");

  // (5) "저장 안 함": typing and blurring while discarding does NOT affect next Document or disk.
  h.renameCalls.length = 0;
  h.openDraft({ recovered: true });
  type(title, "버릴것");
  h.dialogScript = ["discard"];
  h.deleteGate = gate();
  const pDisc = h.openOther("other");
  await new Promise((r) => setImmediate(r));
  b.focusTitle();
  type(title, "버리는중입력");
  title.blur();
  h.deleteGate.go();
  await pDisc;
  await h.queue;
  assert.equal(h.session.path, "C:\\d\\other.md");
  assert.equal(h.disk.has("C:\\d\\버리는중입력.md"), false);
  assert.deepEqual(h.renameCalls, []);
  h.deleteGate = null;

  // (6) "취소": keeps typed title on Draft.
  h.openDraft();
  type(title, "취소유지");
  h.dialogScript = ["cancel"];
  await h.openOther("other");
  assert.equal(h.session.path, null);
  assert.equal(h.session.title, "취소유지");
  assert.equal(title.value, "취소유지");

  // (7) Saved Document: editing title and pressing Tab while openOther is in flight never renames the newly opened Document.
  h.disk.set("C:\\d\\docB.md", "B");
  h.openSaved("docA", "A");
  h.session.edit();
  h.syncBar();
  h.renameCalls.length = 0;
  h.openGate = gate();
  const pOpenB = h.openOther("docB");
  await new Promise((r) => setImmediate(r));
  b.focusTitle();
  type(title, "stale-for-A");
  title.blur();
  h.openGate.go();
  await pOpenB;
  await h.queue;
  assert.equal(h.session.path, "C:\\d\\docB.md");
  assert.equal(h.disk.get("C:\\d\\docB.md"), "B");
  assert.equal(h.disk.has("C:\\d\\stale-for-A.md"), false);
  assert.deepEqual(h.renameCalls, [], "stale blur from docA is dropped once docB opened");
});

test("regression 1: typing (with or without blur) during a failed Draft save is preserved on retry for openOther and closeWindow", async () => {
  for (const [withBlur, viaClose] of [[true, false], [false, false], [true, true]]) {
    const h = titleHarness();
    const { b, title, flow, gate } = h;
    h.disk.set("C:\\d\\other.md", "other-body");
    h.openDraft();
    type(title, "한");
    h.dialogScript = ["save", "retry"];
    let calls = 0;
    const origCreate = h.ipc.createDocument;
    h.ipc.createDocument = async (dir, tName, text) => {
      calls++;
      if (calls === 1) {
        if (h.createGate) await h.createGate.p;
        throw { code: "writeFailed" };
      }
      return origCreate(dir, tName, text);
    };
    h.createGate = gate();
    const p = viaClose ? h.serial(() => flow.closeWindow())() : h.openOther("other");
    await new Promise((r) => setImmediate(r));
    b.focusTitle();
    type(title, "한글");
    if (withBlur) title.blur();
    h.createGate.go();
    await p;
    await h.queue;
    assert.equal(h.disk.has("C:\\d\\한글.md"), true, `withBlur=${withBlur} viaClose=${viaClose}: retry saved 한글.md`);
    assert.equal(h.disk.has("C:\\d\\한.md"), false, `withBlur=${withBlur} viaClose=${viaClose}: stale 한.md not created`);
  }
});

test("regression 2: rename failure blocks already-queued leave and closeWindow, then allows a fresh request", async () => {
  const h = titleHarness();
  const { title, titleFlow, flow, gate } = h;
  h.disk.set("C:\\d\\충돌.md", "keep-conflict");
  h.disk.set("C:\\d\\other.md", "keep-other");
  h.openDraft();
  type(title, "한");
  h.createGate = gate();
  const pSave = h.serial(() => titleFlow.doSave())();
  await Promise.resolve();
  type(title, "충돌");
  const pQueuedLeave = h.openOther("other"); // queued before rename fails
  const closeEvent = { preventDefault() {} };
  flow.requestClose(closeEvent);             // closeWindow also queued before rename fails
  h.createGate.go();
  await pSave;
  await pQueuedLeave;
  await h.queue;
  assert.equal(h.session.path, "C:\\d\\한.md", "queued openOther was blocked after rename failure");
  assert.equal(h.destroyed, 0, "queued closeWindow was blocked after rename failure");
  assert.equal(h.disk.get("C:\\d\\충돌.md"), "keep-conflict");

  // Fresh close request after the failure succeeds (closeQueued and closing were not stuck).
  flow.requestClose(closeEvent);
  await new Promise((r) => setImmediate(r));
  await h.queue;
  assert.equal(h.destroyed, 1, "fresh closeWindow after failure closes the window");
});

test("regression 3: reverting title back to baseline during save (한 -> 한글 Tab -> 한 Tab) does not rename to 한글", async () => {
  const h = titleHarness();
  const { b, title, titleFlow, gate } = h;
  h.openDraft();
  type(title, "한");
  h.createGate = gate();
  const pSave = h.serial(() => titleFlow.doSave())();
  await Promise.resolve();
  type(title, "한글");
  title.blur();
  b.focusTitle();
  type(title, "한");
  title.blur();
  h.createGate.go();
  await pSave;
  await h.queue;
  assert.equal(h.disk.has("C:\\d\\한.md"), true);
  assert.equal(h.disk.has("C:\\d\\한글.md"), false, "reverted title must not rename to 한글.md");
  assert.deepEqual(h.renameCalls, []);
});

test("regression 4: blur after #create sets path while deleteDraftRecovery is awaited is still applied", async () => {
  const h = titleHarness();
  const { title, titleFlow, gate } = h;
  h.openDraft({ recovered: true });
  type(title, "한");
  h.deleteGate = gate();
  const pSave = h.serial(() => titleFlow.doSave())();
  await new Promise((r) => setImmediate(r));
  assert.equal(h.session.path, "C:\\d\\한.md", "#create already set session.path before deleteDraftRecovery finished");
  type(title, "한글");
  title.blur();
  h.syncBar(); // external refresh overwrites unfocused title field during recovery delete
  h.deleteGate.go();
  await pSave;
  await h.queue;
  assert.equal(h.disk.has("C:\\d\\한글.md"), true, "blur during deleteDraftRecovery renamed file to 한글.md");
  assert.equal(h.disk.has("C:\\d\\한.md"), false);
});

test("Draft save interleaving matrix: triggers x timings x actions x outcomes", async () => {
  const triggers = ["ctrl-s", "leave-save", "archive"];
  const timings = ["before-create", "during-recovery", "during-rename"];
  const actions = ["type-blur", "type-noblur", "revert-blur", "external-refresh", "queued-leave"];
  const outcomes = ["create-ok-rename-ok", "create-ok-rename-fail", "create-fail-retry", "create-fail-cancel"];
  let ran = 0;

  for (const trigger of triggers) {
    for (const timing of timings) {
      for (const action of actions) {
        for (const outcome of outcomes) {
          // Exclude meaningless combinations:
          // 1) create-fail-retry / create-fail-cancel only exist on leave-save (ctrl-s / archive have no retry/cancel dialog).
          if ((outcome === "create-fail-retry" || outcome === "create-fail-cancel") && trigger !== "leave-save") continue;
          // 2) On create-fail-*, create never succeeds so during-recovery and during-rename phases never happen.
          if ((outcome === "create-fail-retry" || outcome === "create-fail-cancel") && timing !== "before-create") continue;
          // 3) create-ok-rename-fail requires a rename to actually be attempted (not revert-blur / external-refresh / queued-leave alone on before-create/during-recovery).
          if (outcome === "create-ok-rename-fail" && timing !== "during-rename" && !["type-blur", "type-noblur"].includes(action)) continue;

          ran++;
          const label = `${trigger} | ${timing} | ${action} | ${outcome}`;
          const h = titleHarness();
          const { b, title, titleFlow, gate } = h;
          h.disk.set("C:\\d\\other.md", "other-exact");
          if (outcome === "create-ok-rename-fail") h.disk.set("C:\\d\\충돌.md", "conflict-exact");
          h.openDraft({ recovered: true });
          type(title, "한");

          const targetTitle = outcome === "create-ok-rename-fail" ? "충돌" : (timing === "during-rename" ? "한글2" : "한글");
          let createCalls = 0;
          const origCreate = h.ipc.createDocument;
          h.ipc.createDocument = async (dir, tName, text) => {
            createCalls++;
            if ((outcome === "create-fail-retry" || outcome === "create-fail-cancel") && createCalls === 1) {
              if (h.createGate) await h.createGate.p;
              throw { code: "writeFailed" };
            }
            return origCreate(dir, tName, text);
          };

          if (timing === "before-create") h.createGate = gate();
          if (timing === "during-recovery") h.deleteGate = gate();
          if (timing === "during-rename") {
            h.createGate = gate();
            h.renameGate = gate();
          }
          if (trigger === "leave-save") {
            h.dialogScript = outcome === "create-fail-retry" ? ["save", "retry"]
              : outcome === "create-fail-cancel" ? ["save", "cancel"]
              : ["save"];
          }

          const startOp = () => {
            if (trigger === "ctrl-s") return h.serial(() => titleFlow.doSave())();
            if (trigger === "archive") return b.el.querySelector('[data-slot="archive"]').click();
            return h.openOther("other");
          };
          const p = startOp();
          await new Promise((r) => setImmediate(r));

          if (timing === "during-rename") {
            // Trigger an initial rename ("한" -> "중간") so renameDocument is entered, then pause inside renameGate.
            b.focusTitle();
            type(title, "중간");
            h.createGate.go();
            await new Promise((r) => setImmediate(r));
            await new Promise((r) => setImmediate(r));
          }

          const baseForRevert = timing === "during-rename" ? "중간" : "한";
          if (action === "type-blur") {
            b.focusTitle();
            type(title, targetTitle);
            title.blur();
          } else if (action === "type-noblur") {
            b.focusTitle();
            type(title, targetTitle);
          } else if (action === "revert-blur") {
            b.focusTitle();
            type(title, "임시변경");
            title.blur();
            b.focusTitle();
            type(title, baseForRevert);
            title.blur();
          } else if (action === "external-refresh") {
            h.syncBar();
          } else if (action === "queued-leave") {
            h.openOther("other");
          }

          if (timing === "before-create") h.createGate.go();
          if (timing === "during-recovery") h.deleteGate.go();
          if (timing === "during-rename") {
            // For rename-fail during-rename, make the first or second rename collide.
            if (outcome === "create-ok-rename-fail" && !["type-blur", "type-noblur"].includes(action)) h.renameFail = "invalidName";
            h.renameGate.go();
          }

          await p;
          await h.queue;

          // Universal invariant: other.md is NEVER renamed or modified.
          assert.equal(h.disk.get("C:\\d\\other.md"), "other-exact", `${label}: other.md unchanged`);
          if (outcome === "create-ok-rename-fail") {
            assert.equal(h.disk.get("C:\\d\\충돌.md"), "conflict-exact", `${label}: conflict file untouched`);
          }

          const draftFiles = [...h.disk.keys()].filter((k) => k !== "C:\\d\\other.md" && k !== "C:\\d\\충돌.md");
          if (outcome === "create-fail-cancel") {
            assert.deepEqual(draftFiles, [], `${label}: cancel created no file`);
            assert.equal(h.session.path, null, `${label}: Draft stays open`);
            const expectedTitle = (action === "type-blur" || action === "type-noblur") ? targetTitle : "한";
            assert.equal(h.session.title, expectedTitle, `${label}: cancel kept last committed title`);
          } else if (outcome === "create-ok-rename-fail") {
            assert.ok(h.notices.length >= 1, `${label}: rename failure raised notice`);
            assert.equal(draftFiles.length, 1, `${label}: exactly one saved file remains`);
            assert.equal(h.session.path, draftFiles[0], `${label}: stayed on saved file`);
          } else {
            const expectedFinal = (action === "type-blur" || action === "type-noblur") ? targetTitle : baseForRevert;
            assert.deepEqual(draftFiles, [`C:\\d\\${expectedFinal}.md`], `${label}: exactly one file with final committed title`);
            if (trigger === "leave-save" || action === "queued-leave") {
              assert.equal(h.session.path, "C:\\d\\other.md", `${label}: other.md opened after save`);
            } else if (trigger === "archive") {
              assert.deepEqual(h.archived, [`C:\\d\\${expectedFinal}.md`], `${label}: archived final file`);
            }
          }
        }
      }
    }
  }
  assert.ok(ran >= 60, `matrix ran ${ran} valid combinations`);
});

test("regression busy-queue 1: Draft blur while queue is busy with Ctrl+S does not later overwrite a newer title", async () => {
  const h = titleHarness();
  const { b, title, titleFlow, gate } = h;
  h.openDraft();
  type(title, "한");
  const busy = gate();
  h.serial(() => busy.p)();
  h.serial(() => titleFlow.doSave())(); // Ctrl+S queued behind busy
  title.blur();                         // blur while queue is busy
  b.focusTitle();
  type(title, "한글");                  // user edits to 한글 before queue drains
  busy.go();
  await h.queue;
  assert.equal(h.disk.has("C:\\d\\한글.md"), true, "saved as 한글.md, not overwritten back to 한.md by a late queued rename");
  assert.equal(h.disk.has("C:\\d\\한.md"), false);
});

test("regression busy-queue 2: Draft blur + refresh while openOther is queued behind busy queue still asks and saves", async () => {
  const h = titleHarness();
  const { title, gate } = h;
  h.disk.set("C:\\d\\other.md", "other-exact");
  h.openDraft();
  type(title, "한");
  const busy = gate();
  h.serial(() => busy.p)();
  h.dialogScript = ["save"];
  const pOpen = h.openOther("other"); // queued behind busy
  title.blur();                       // blur while queue is busy
  h.syncBar();                        // external refresh must not revert the title field to "제목 없음"
  busy.go();
  await pOpen;
  await h.queue;
  assert.equal(h.disk.has("C:\\d\\한.md"), true, "Draft was saved as 한.md instead of silently discarded");
  assert.equal(h.session.path, "C:\\d\\other.md");
});

test("regression busy-queue 3: Draft blur + refresh + refocus while queue is busy keeps the typed title on save", async () => {
  const h = titleHarness();
  const { b, title, titleFlow, gate } = h;
  h.openDraft();
  type(title, "한");
  const busy = gate();
  h.serial(() => busy.p)();
  title.blur();
  h.syncBar();
  b.focusTitle();
  busy.go();
  await h.serial(() => titleFlow.doSave())();
  await h.queue;
  assert.equal(h.disk.has("C:\\d\\한.md"), true, "saved as 한.md, not 제목 없음.md");
  assert.equal(h.disk.has("C:\\d\\제목 없음.md"), false);
});

// Chromium-like IME helpers: unlike the fake DOM's plain value assignment, a readOnly or disabled field
// ignores IME composition edits and late insertText commits.
function imeStart(el, text) {
  if (el.readOnly || el.disabled) return false;
  fire(el, "compositionstart");
  el.value = text;
  fire(el, "compositionupdate");
  fire(el, "input");
  return true;
}
function imeUpdate(el, text) {
  if (el.readOnly || el.disabled) return false;
  el.value = text;
  fire(el, "compositionupdate");
  fire(el, "input");
  return true;
}
function imeCommit(el, text) {
  if (el.readOnly || el.disabled) return false;
  el.value = text;
  fire(el, "input");
  fire(el, "compositionend");
  return true;
}
function imeCancel(el, fallback = "") {
  if (el.readOnly || el.disabled) return false;
  el.value = fallback;
  fire(el, "input");
  fire(el, "compositionend");
  return true;
}

/** Shared deterministic fuzz runner for random user/IPC orderings against the real title modules. */
async function runTitleFuzz({ mode, runs, fromSeed = 0, prefix = [], failFirst = null }) {
  const tick = () => new Promise((r) => setImmediate(r));
  const rng = (seed) => () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296);
  const conflict = mode === "conflict";
  const decisions = mode === "decisions";
  const VALUES = conflict ? ["한", "한글", "충돌", "충돌"]
    : decisions ? ["한", "한글", "", "   "]
    : ["한", "한글", "한나"];
  const STEPS = [
    "type", "type", "imeStart", "imeUpdate", "imeCommit", "imeCancel",
    "blur", "enter", "escape", "focus", "refresh", "save", "archive", "leave", "ctrln", "lateClear", "close", "release", "busy",
  ];

  async function runOnce(steps, { failFirst, leaveChoice }) {
    const h = titleHarness();
    const { b, title, titleFlow, flow } = h;
    const held = [];
    const hold = (name) => new Promise((r) => held.push({ name, r }));
    const orig = { ...h.ipc };
    const ignoredFiles = new Set(["C:\\d\\other.md", ...(conflict ? ["C:\\d\\충돌.md"] : [])]);
    let creates = 0;
    h.ipc.createDocument = async (...a) => {
      const fromOrig = titleFlow.shownDoc === doc;
      if (fromOrig) creates++;
      await hold("create");
      if (failFirst && fromOrig && creates === 1) throw { code: "writeFailed" };
      if (h.disk.has(`C:\\d\\${a[1]}.md`)) a[1] = `${a[1]} 2`;
      const res = await orig.createDocument(...a);
      if (!fromOrig) ignoredFiles.add(res.path);
      else {
        confirmed = a[1];
        if (!last.trim()) last = a[1];
      }
      return res;
    };
    if (conflict) h.disk.set("C:\\d\\충돌.md", "conflict-exact");
    let leaveAfterFailure = false;
    let discardedByDialog = false;
    let cancelledByDialog = false;
    let explicitSave = false;
    h.ipc.renameDocument = async (...a) => { await hold("rename"); return orig.renameDocument(...a); };
    h.ipc.deleteDraftRecovery = async () => { await hold("recovery"); };
    h.dialogScript = {
      shift: () => {
        h.asked = (h.asked ?? 0) + 1;
        if (decisions && leaveChoice !== "save") {
          if (leaveChoice === "discard") discardedByDialog = true;
          if (leaveChoice === "cancel") cancelledByDialog = true;
          return leaveChoice;
        }
        return h.asked === 1 || !failFirst ? "save" : "retry";
      },
    };
    h.disk.set("C:\\d\\other.md", "other-exact");
    h.openDraft({ recovered: true });
    const doc = titleFlow.shownDoc;
    const origDiscard = h.session.discard.bind(h.session);
    h.session.discard = () => origDiscard().then((r) => { confirmed = "제목 없음"; return r; });
    type(title, "한");
    let last = "한";
    const trace = ["type:한"];
    let since = ["한"], confirmed = title.dataset.value ?? "";
    const escapeBad = [];
    const mine = () => titleFlow.shownDoc === doc && !title.readOnly && !title.disabled;

    for (const [s, v] of steps) {
      if (s === "type") {
        if (!mine() || document.activeElement !== title || b.isComposing()) continue;
        type(title, v); last = v; since.push(v); trace.push(`type:${JSON.stringify(v)}`);
      } else if (s === "imeStart") {
        if (!mine() || document.activeElement !== title || b.isComposing()) continue;
        imeStart(title, v); last = v; since.push(v); trace.push(`imeStart:${JSON.stringify(v)}`);
      } else if (s === "imeUpdate") {
        if (titleFlow.shownDoc !== doc || document.activeElement !== title || !b.isComposing()) continue;
        if (!imeUpdate(title, v)) { last = v; trace.push(`imeUpdate(IGNORED readOnly):${JSON.stringify(v)}`); continue; }
        last = v; since.push(v); trace.push(`imeUpdate:${JSON.stringify(v)}`);
      } else if (s === "imeCommit") {
        if (titleFlow.shownDoc !== doc || document.activeElement !== title || !b.isComposing()) continue;
        if (!imeCommit(title, v)) { last = v; trace.push(`imeCommit(IGNORED readOnly):${JSON.stringify(v)}`); continue; }
        // Blank/whitespace commit on an already-saved doc keeps the saved filename (no rename).
        if (h.session?.path != null && !v.trim()) last = h.session.title;
        else last = v;
        since.push(last);
        trace.push(`imeCommit:${JSON.stringify(v)}`);
      } else if (s === "imeCancel") {
        if (titleFlow.shownDoc !== doc || document.activeElement !== title || !b.isComposing()) continue;
        if (!imeCancel(title, "")) { trace.push("imeCancel(IGNORED readOnly)"); continue; }
        if (h.session?.path != null) last = h.session.title;
        else last = "";
        since.push(last);
        trace.push("imeCancel");
      } else if (s === "blur") {
        if (document.activeElement !== title) continue;
        const wasComp = b.isComposing();
        const val = title.value;
        title.blur(); trace.push("blur"); since = [];
        if (wasComp && titleFlow.shownDoc === doc && h.session?.path != null && !val.trim()) last = h.session.title;
        if (titleFlow.shownDoc === doc) confirmed = val;
      } else if (s === "enter") {
        if (!mine() || document.activeElement !== title) continue;
        const wasComp = b.isComposing();
        const val = title.value;
        key(title, "Enter"); trace.push("Enter"); since = [];
        if (wasComp && h.session?.path != null && !val.trim()) last = h.session.title;
        if (titleFlow.shownDoc === doc) confirmed = val;
      } else if (s === "escape") {
        if (!mine() || document.activeElement !== title) continue;
        const reverted = title.dataset.value ?? "";
        key(title, "Escape");
        if (since.length) {
          const norm = (x) => x.trim() || "제목 없음";
          if (!h.notices.length && ![confirmed, ...since].map(norm).includes(norm(reverted))) {
            escapeBad.push(`Escape went to ${reverted}, confirmed=${confirmed}`);
          }
          last = reverted;
        }
        since = []; confirmed = last;
        trace.push(`Escape(->${reverted})`);
      } else if (s === "focus") {
        if (titleFlow.shownDoc !== doc || title.disabled || document.activeElement === title) continue;
        title.focus(); trace.push(`focus(field=${title.value}${title.readOnly ? " readOnly" : ""})`);
      } else if (s === "refresh") {
        h.syncBar();
        if (titleFlow.shownDoc === doc && discardedByDialog && title.dataset.value === "제목 없음") confirmed = "제목 없음";
        trace.push("refresh");
      } else if (s === "save") {
        if (titleFlow.shownDoc !== doc) continue;
        explicitSave = true; h.serial(() => titleFlow.doSave())(); trace.push("Ctrl+S");
      } else if (s === "archive") {
        if (titleFlow.shownDoc !== doc) continue;
        explicitSave = true; b.el.querySelector('[data-slot="archive"]').click(); trace.push("archive");
      } else if (s === "leave") {
        if (h.notices.length) leaveAfterFailure = true;
        h.openOther("other"); trace.push("open other");
      } else if (s === "ctrln") {
        if (h.notices.length) leaveAfterFailure = true;
        h.requestNewDocument(); trace.push("Ctrl+N");
      } else if (s === "lateClear") {
        if (titleFlow.shownDoc !== doc || h.session?.path !== null) continue;
        h.session.setText("tmp"); h.markPendingBodyClear(); trace.push("lateClear");
      } else if (s === "close") {
        if (h.notices.length) leaveAfterFailure = true;
        flow.requestClose({ preventDefault() {} }); trace.push("close window");
      } else if (s === "busy") {
        h.serial(() => hold("busy"))(); trace.push("queue busy");
      } else if (s === "release") {
        const g = held.shift(); if (!g) continue; g.r(); trace.push(`release ${g.name}`);
      }
      await tick();
    }

    trace.push("| drain");
    const drain = async () => {
      for (let quiet = 0; quiet < 4;) { const g = held.shift(); if (g) { g.r(); quiet = 0; } else quiet++; await tick(); }
    };
    await drain();
    // If an IME composition remained open on the saved doc after all steps, commit it now (post-save commit).
    if (titleFlow.shownDoc === doc && b.isComposing()) {
      if (imeCommit(title, last)) {
        if (h.session?.path != null && !last.trim()) last = h.session.title;
        trace.push(`drain:imeCommit:${JSON.stringify(last)}`);
      } else {
        trace.push(`drain:imeCommit(IGNORED readOnly):${JSON.stringify(last)}`);
      }
      await drain();
    }
    if (!decisions || leaveChoice === "save") {
      if (titleFlow.shownDoc === doc && h.session?.path === null) { h.serial(() => titleFlow.doSave())(); await drain(); }
      if (titleFlow.shownDoc === doc && h.session?.path === null) { h.serial(() => titleFlow.doSave())(); await drain(); }
    }

    const files = [...h.disk.keys()].filter((k) => !ignoredFiles.has(k)).map((k) => k.slice(5, -3));
    const bad = [...escapeBad];
    const left = titleFlow.shownDoc !== doc || h.destroyed > 0;
    if (!left && h.session?.path != null && title.value !== h.session.title) bad.push(`field shows ${title.value}, file is ${h.session.title}`);
    const expectedNorm = last.trim() || "제목 없음";
    if (h.disk.get("C:\\d\\other.md") !== "other-exact") bad.push("other.md changed");
    if (conflict) {
      if (h.disk.get("C:\\d\\충돌.md") !== "conflict-exact") bad.push("충돌.md changed");
      if (expectedNorm === "제목 없음" && left && files.length === 0) return { bad, trace };
      if (files.length !== 1) bad.push(`files=${JSON.stringify(files)}`);
      const kept = files[0] === expectedNorm || (expectedNorm === "충돌" && files[0] === "충돌 2");
      if (!kept && !h.notices.length) bad.push(`silent: files=${JSON.stringify(files)} expected=${expectedNorm}`);
      if (!kept && left && !leaveAfterFailure) bad.push(`left after a failed rename: files=${JSON.stringify(files)} expected=${expectedNorm}`);
      return { bad, trace };
    }
    if (decisions) {
      if (files.length > 1) bad.push(`multiple files=${JSON.stringify(files)}`);
      if (discardedByDialog && !explicitSave && files.length !== 0) bad.push(`discarded Draft still created files=${JSON.stringify(files)}`);
      if (cancelledByDialog && !explicitSave && files.length !== 0) bad.push(`cancel created files=${JSON.stringify(files)}`);
      return { bad, trace };
    }
    if (expectedNorm === "제목 없음" && left && files.length === 0) return { bad, trace };
    if (files.length !== 1 || files[0] !== expectedNorm) bad.push(`files=${JSON.stringify(files)} expected=${expectedNorm}`);
    return { bad, trace };
  }

  for (let seed = fromSeed + 1; seed <= fromSeed + runs; seed++) {
    const r = rng(seed * 7919);
    for (let i = 0; i < 5; i++) r();
    const len = 2 + Math.floor(r() * 9);
    const steps = [...prefix, ...Array.from({ length: len }, () => [STEPS[Math.floor(r() * STEPS.length)], VALUES[Math.floor(r() * VALUES.length)]])];
    const leaveChoices = ["save", "discard", "cancel"];
    const randomFail = !decisions && r() < 0.3;
    const opt = {
      failFirst: failFirst ?? randomFail,
      leaveChoice: decisions ? leaveChoices[Math.floor(r() * leaveChoices.length)] : "save",
    };
    let res = await runOnce(steps, opt);
    if (!res.bad.length) continue;
    let cur = steps;
    for (let again = true; again;) {
      again = false;
      for (let i = 0; i < cur.length; i++) {
        const next = cur.filter((_, j) => j !== i);
        const rr = await runOnce(next, opt);
        if (rr.bad.length) { cur = next; res = rr; again = true; break; }
      }
    }
    assert.fail(`[mode=${mode} seed=${seed}${opt.failFirst ? " failFirst" : ""}] ${res.trace.join(" > ")} => ${res.bad.join("; ")}`);
  }
}

test("regression ctrln-title-loss: late body clear or busy-queue refresh keeps title-only Draft across cancel, discard, and save", async () => {
  for (const trigger of ["lateClear", "busyRefresh"]) {
    // 1) Cancel keeps the original Draft, title, body, and Edit Mode, and allows editing + saving next.
    {
      const h = titleHarness();
      h.openDraft();
      const origId = h.session.id;
      if (trigger === "lateClear") {
        h.session.setText("typed-then-cleared");
        h.markPendingBodyClear();
      }
      type(h.title, "지켜야할제목");
      h.dialogScript = ["cancel"];
      let releaseBusy = null;
      let pBusy = Promise.resolve();
      if (trigger === "busyRefresh") {
        const g = h.gate();
        releaseBusy = g.go;
        pBusy = h.serial(() => g.p)();
      }
      const pNew = h.requestNewDocument();
      if (trigger === "busyRefresh") {
        h.syncBar();
        assert.equal(h.title.readOnly, true);
        releaseBusy();
      }
      await Promise.all([pBusy, pNew]);
      assert.equal(h.session.id, origId, `${trigger}: cancel keeps original Draft`);
      assert.equal(h.session.mode, "edit", `${trigger}: cancel keeps Edit Mode`);
      assert.equal(h.title.readOnly, false, `${trigger}: cancel restores editable title`);
      assert.equal(h.title.value, "지켜야할제목", `${trigger}: cancel keeps typed title`);
      assert.equal(h.session.text, "", `${trigger}: body stays empty`);
      assert.equal(h.disk.size, 0, `${trigger}: cancel creates no file`);

      // User can keep editing the title and save via Ctrl+N -> save.
      type(h.title, "이어서고친제목");
      h.dialogScript = ["save"];
      await h.requestNewDocument();
      assert.equal(h.disk.has("C:\\d\\이어서고친제목.md"), true, `${trigger}: follow-up save creates file`);
      assert.equal(h.disk.get("C:\\d\\이어서고친제목.md"), "");
      assert.notEqual(h.session.id, origId, `${trigger}: new Draft opens after save`);
    }

    // 2) Discard drops the Draft and opens a fresh Draft without creating a file.
    {
      const h = titleHarness();
      h.openDraft();
      const origId = h.session.id;
      if (trigger === "lateClear") {
        h.session.setText("tmp");
        h.markPendingBodyClear();
      }
      type(h.title, "버릴제목");
      h.dialogScript = ["discard"];
      let releaseBusy = null;
      let pBusy = Promise.resolve();
      if (trigger === "busyRefresh") {
        const g = h.gate();
        releaseBusy = g.go;
        pBusy = h.serial(() => g.p)();
      }
      const pNew = h.requestNewDocument();
      if (trigger === "busyRefresh") {
        h.syncBar();
        releaseBusy();
      }
      await Promise.all([pBusy, pNew]);
      assert.notEqual(h.session.id, origId, `${trigger}: discard opens new Draft`);
      assert.equal(h.disk.size, 0, `${trigger}: discard creates no file`);
    }

    // 3) Save creates the file under the typed title.
    {
      const h = titleHarness();
      h.openDraft();
      const origId = h.session.id;
      if (trigger === "lateClear") {
        h.session.setText("tmp");
        h.markPendingBodyClear();
      }
      type(h.title, "저장할제목");
      h.dialogScript = ["save"];
      let releaseBusy = null;
      let pBusy = Promise.resolve();
      if (trigger === "busyRefresh") {
        const g = h.gate();
        releaseBusy = g.go;
        pBusy = h.serial(() => g.p)();
      }
      const pNew = h.requestNewDocument();
      if (trigger === "busyRefresh") {
        h.syncBar();
        releaseBusy();
      }
      await Promise.all([pBusy, pNew]);
      assert.notEqual(h.session.id, origId, `${trigger}: save opens new Draft`);
      assert.deepEqual([...h.disk.keys()], ["C:\\d\\저장할제목.md"], `${trigger}: saves under typed title`);
    }
  }
});

test("regression ctrln-title-loss: Ctrl+N during in-flight Draft save preserves continued typing even after refresh", async () => {
  const h = titleHarness();
  h.openDraft();
  type(h.title, "한");
  h.createGate = h.gate();
  const pSave = h.serial(() => h.titleFlow.doSave())();
  await new Promise((r) => setImmediate(r));
  type(h.title, "한글");
  const pNew = h.requestNewDocument();
  h.syncBar();
  assert.equal(h.title.value, "한글", "refresh during in-flight save + Ctrl+N does not revert title to 한");
  h.createGate.go();
  await Promise.all([pSave, pNew]);
  assert.deepEqual([...h.disk.keys()], ["C:\\d\\한글.md"], "continued typing during activeSave is renamed to 한글.md");
});

test("regression ctrln-title-loss: IME composition during Ctrl+N keeps visible text and late compositionend never mutates new Draft", async () => {
  // 1) Cancel keeps visible composing text.
  {
    const h = titleHarness();
    h.openDraft();
    const origId = h.session.id;
    h.session.setText("tmp");
    h.markPendingBodyClear();
    h.title.focus();
    fire(h.title, "compositionstart");
    h.title.value = "한";
    fire(h.title, "input");
    h.dialogScript = ["cancel"];
    await h.requestNewDocument();
    assert.equal(h.session.id, origId, "cancel keeps original Draft");
    assert.equal(h.title.value, "한", "visible composing text is preserved on cancel");
    fire(h.title, "compositionend");
    assert.equal(h.title.value, "한");
  }
  // 2) Discard opens a new Draft and late compositionend never mutates the new Draft's title.
  {
    const h = titleHarness();
    h.openDraft();
    const origId = h.session.id;
    h.session.setText("tmp");
    h.markPendingBodyClear();
    h.title.focus();
    fire(h.title, "compositionstart");
    h.title.value = "한";
    fire(h.title, "input");
    h.dialogScript = ["discard"];
    await h.requestNewDocument();
    assert.notEqual(h.session.id, origId, "new Draft opened after discard");
    fire(h.title, "compositionend");
    assert.equal(h.title.value, t("제목 없음"));
    assert.equal(h.session.title, t("제목 없음"));
  }
});

test("regression ctrln-title-loss: empty Draft still leaves without asking; saved Document with title edit behaves unchanged", async () => {
  // Empty Draft with late body clear still leaves without asking.
  {
    const h = titleHarness();
    h.openDraft();
    const origId = h.session.id;
    h.session.setText("tmp");
    h.markPendingBodyClear();
    let asked = 0;
    h.dialogScript = { shift: () => { asked++; return "cancel"; } };
    await h.requestNewDocument();
    assert.equal(asked, 0, "empty Draft does not ask");
    assert.notEqual(h.session.id, origId, "empty Draft transitions to new Draft");
  }
  // Saved Document with unblurred title edit + Ctrl+N leaves cleanly without renaming the new Draft.
  {
    const h = titleHarness();
    h.openSaved("alpha", "body");
    h.session.edit();
    await h.editorMode.toEdit();
    h.syncBar();
    h.b.focusTitle();
    type(h.title, "alpha-edited");
    await h.requestNewDocument();
    assert.equal(h.session.path, null, "switched to new Draft");
    assert.equal(h.title.value, t("제목 없음"), "new Draft title is untouched");
    assert.equal(h.disk.has("C:\\d\\alpha.md"), true);
  }
});

test("regression ime-post-save: composing across Draft Ctrl+S commits after save, locks synchronously before next syllable, and never blocks the queue", async () => {
  const h = titleHarness();
  const { b, title, titleFlow, gate } = h;
  h.disk.set("C:\\d\\other.md", "other-exact");
  h.openDraft();
  h.session.setText("draft body kept");
  assert.equal(imeStart(title, "한그"), true);
  h.createGate = gate();
  const pSave = h.serial(() => titleFlow.doSave())();
  await Promise.resolve();
  h.createGate.go();
  await pSave;
  await h.queue;

  // Save finished while composition is still open: file is 한그.md, field stays unlocked for this composition, queue is free.
  assert.equal(h.session.path, "C:\\d\\한그.md");
  assert.equal(title.readOnly, false, "readOnly is deferred while the open composition finishes");
  assert.equal(b.isComposing(), true);
  let queueRan = false;
  await h.serial(async () => { queueRan = true; })();
  assert.equal(queueRan, true, "action queue is not blocked waiting for compositionend");

  // Commit the syllable after save finished: field locks synchronously before the next syllable can start.
  assert.equal(imeCommit(title, "한글"), true, "post-save insertText is accepted while composition is still open");
  assert.equal(title.readOnly, true, "title locks synchronously on compositionend");
  assert.equal(imeStart(title, "한글자"), false, "a new composition immediately after compositionend is ignored in Read Mode");
  await h.queue;
  assert.equal(h.session.path, "C:\\d\\한글.md");
  assert.equal(h.disk.get("C:\\d\\한글.md"), "draft body kept");
  assert.equal(h.disk.has("C:\\d\\한그.md"), false);
  assert.equal(h.disk.get("C:\\d\\other.md"), "other-exact");
  assert.equal(title.value, "한글");
  assert.equal(h.renameCalls.length, 1);

  // Subsequent blur triggers no duplicate rename.
  title.blur();
  await h.queue;
  assert.equal(h.renameCalls.length, 1);
});

test("regression ime-post-save: leaving or archiving without commit (queued during save or after save) applies visible text and never mutates another doc", async () => {
  for (const timing of ["queuedDuringSave", "afterSave"]) {
    for (const trigger of ["ctrln", "openOther", "closeWindow", "archive"]) {
      const h = titleHarness();
      const { b, title, titleFlow, flow, gate } = h;
      h.disk.set("C:\\d\\other.md", "other-exact");
      h.openDraft();
      h.session.setText(`body-${timing}-${trigger}`);
      assert.equal(imeStart(title, "메"), true);
      h.createGate = gate();
      const pSave = h.serial(() => titleFlow.doSave())();
      await Promise.resolve();

      const fireTrigger = () => trigger === "ctrln" ? h.requestNewDocument()
        : trigger === "openOther" ? h.openOther("other")
        : trigger === "closeWindow" ? h.serial(() => flow.closeWindow())()
        : b.el.querySelector('[data-slot="archive"]').click();

      let pAction;
      if (timing === "queuedDuringSave") {
        assert.equal(imeUpdate(title, "메모"), true);
        pAction = fireTrigger();
        h.createGate.go();
        await Promise.all([pSave, pAction]);
      } else {
        h.createGate.go();
        await pSave;
        assert.equal(imeUpdate(title, "메모"), true);
        pAction = fireTrigger();
        await pAction;
      }
      await h.queue;

      assert.equal(h.disk.get("C:\\d\\메모.md"), `body-${timing}-${trigger}`, `${timing}/${trigger}: 메모.md saved with body`);
      assert.equal(h.disk.has("C:\\d\\메.md"), false, `${timing}/${trigger}: intermediate 메.md renamed away`);
      assert.equal(h.disk.get("C:\\d\\other.md"), "other-exact", `${timing}/${trigger}: other.md untouched`);
      if (trigger === "archive") assert.deepEqual(h.archived, ["C:\\d\\메모.md"]);

      // A late compositionend / blur after leaving must never rename the new Draft or other.md.
      if (trigger === "ctrln" || trigger === "openOther") {
        fire(title, "compositionend");
        title.blur();
        await h.queue;
        assert.equal(h.disk.get("C:\\d\\other.md"), "other-exact");
        if (trigger === "openOther") assert.equal(h.session.path, "C:\\d\\other.md");
        if (trigger === "ctrln") assert.equal(h.session.title, t("제목 없음"));
      }
    }
  }
});

test("regression ime-post-save: conflict blocks queued leave once, cancel/unchanged skips rename, dedup obeys deferredSync, failed save retries, saved doc unchanged", async () => {
  // 1) Rename conflict blocks already-queued leave with one notice and allows a fresh leave afterward.
  {
    const h = titleHarness();
    const { title, titleFlow, gate } = h;
    h.disk.set("C:\\d\\충돌.md", "keep-conflict");
    h.disk.set("C:\\d\\other.md", "keep-other");
    h.openDraft();
    imeStart(title, "한");
    h.createGate = gate();
    const pSave = h.serial(() => titleFlow.doSave())();
    await Promise.resolve();
    imeUpdate(title, "충돌");
    const pLeave = h.openOther("other"); // queued before rename fails
    h.createGate.go();
    await Promise.all([pSave, pLeave]);
    await h.queue;
    assert.equal(h.session.path, "C:\\d\\한.md", "queued openOther blocked after post-save IME rename conflict");
    assert.equal(h.notices.length, 1, "rename conflict raises exactly one notice");
    assert.equal(h.disk.get("C:\\d\\충돌.md"), "keep-conflict");
    // Ending composition and blurring after failure reverts to 한 and raises no second notice.
    fire(title, "compositionend");
    title.blur();
    await h.queue;
    assert.equal(title.value, "한");
    assert.equal(title.readOnly, true);
    assert.equal(h.notices.length, 1, "no second failure notice on compositionend/blur");
    // Fresh leave succeeds.
    await h.openOther("other");
    assert.equal(h.session.path, "C:\\d\\other.md");
  }

  // 2) Cancel ("") or unchanged commit sends no rename request and locks field.
  for (const mode of ["cancel", "unchanged"]) {
    const h = titleHarness();
    const { title, titleFlow, gate } = h;
    h.openDraft();
    imeStart(title, "한그");
    h.createGate = gate();
    const pSave = h.serial(() => titleFlow.doSave())();
    await Promise.resolve();
    h.createGate.go();
    await pSave;
    if (mode === "cancel") assert.equal(imeCancel(title, ""), true);
    else assert.equal(imeCommit(title, "한그"), true);
    await h.queue;
    assert.equal(h.renameCalls.length, 0, `${mode}: no rename request`);
    assert.equal(title.value, "한그");
    assert.equal(title.readOnly, true);
    title.blur();
    await h.queue;
    assert.equal(h.renameCalls.length, 0);
  }

  // 3) Deduplicated filename ("한그 2.md"): unchanged shows "한그 2" with no rename; changed renames to "한글.md".
  for (const commitText of ["한그", "한글"]) {
    const h = titleHarness();
    const { title, titleFlow, gate } = h;
    h.disk.set("C:\\d\\한그.md", "existing");
    h.createResultName = "한그 2";
    h.openDraft();
    imeStart(title, "한그");
    h.createGate = gate();
    const pSave = h.serial(() => titleFlow.doSave())();
    await Promise.resolve();
    h.createGate.go();
    await pSave;
    assert.equal(imeCommit(title, commitText), true);
    await h.queue;
    if (commitText === "한그") {
      assert.equal(h.renameCalls.length, 0);
      assert.equal(title.value, "한그 2");
      assert.equal(h.disk.has("C:\\d\\한그 2.md"), true);
    } else {
      assert.equal(h.renameCalls.length, 1);
      assert.equal(title.value, "한글");
      assert.equal(h.disk.has("C:\\d\\한글.md"), true);
      assert.equal(h.disk.has("C:\\d\\한그 2.md"), false);
    }
    assert.equal(title.readOnly, true);
  }

  // 4) Failed Draft save keeps Draft open and composing text intact; retry saves under the committed title.
  {
    const h = titleHarness();
    const { title, titleFlow, gate } = h;
    h.openDraft();
    imeStart(title, "한그");
    h.createGate = gate();
    h.createFail = "writeFailed";
    const pFail = h.serial(() => titleFlow.doSave())();
    await Promise.resolve();
    h.createGate.go();
    await pFail;
    assert.equal(h.session.path, null, "failed save keeps Draft");
    assert.equal(title.readOnly, false, "title stays editable after failed save");
    assert.equal(imeCommit(title, "한글"), true);
    assert.equal(title.readOnly, false, "title stays editable in Edit Mode after compositionend");
    h.createGate = null;
    h.createFail = null;
    await h.serial(() => titleFlow.doSave())();
    assert.equal(h.session.path, "C:\\d\\한글.md");
  }

  // 5) Saved Document composing in Edit Mode + Ctrl+S: does not rename on Ctrl+S, unlocks until compositionend, then locks.
  {
    const h = titleHarness();
    const { title, titleFlow } = h;
    h.openSaved("alpha", "body");
    h.session.edit();
    await h.editorMode.toEdit();
    h.syncBar();
    h.b.focusTitle();
    assert.equal(imeStart(title, "베"), true);
    await h.serial(() => titleFlow.doSave())();
    assert.equal(h.renameCalls.length, 0, "Ctrl+S on saved Document does not rename");
    assert.equal(title.readOnly, false, "open composition on saved Document stays unlocked until compositionend");
    assert.equal(imeCommit(title, "베타"), true);
    assert.equal(title.readOnly, true, "locks synchronously on compositionend");
    assert.equal(h.renameCalls.length, 0, "compositionend alone on saved Document does not rename");
  }

  // 6) Seed 17115 regression: composing during openOther save finalizes via blur before rename,
  //    locking the field so late imeUpdate/imeCancel cannot mutate the finalized 한글.md during in-flight rename.
  {
    const h = titleHarness();
    const { b, title, gate } = h;
    h.disk.set("C:\\d\\other.md", "other-exact");
    h.openDraft();
    type(title, "한");
    h.createGate = gate();
    h.renameGate = gate();
    h.dialogScript = ["save"];
    const pLeave = h.openOther("other");
    await new Promise((r) => setImmediate(r));
    assert.equal(imeStart(title, "한글"), true);
    h.createGate.go();
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    assert.equal(b.isComposing(), false, "composition ended synchronously before rename started");
    assert.equal(title.readOnly, true, "title field locked before rename started");
    assert.equal(imeUpdate(title, "한나"), false, "late imeUpdate is ignored while rename is in flight");
    assert.equal(imeCancel(title, ""), false, "late imeCancel is ignored while rename is in flight");
    h.syncBar(); // external refresh during in-flight rename must not revert 한글.md back to 한.md (seed 9237340)
    h.renameGate.go();
    await pLeave;
    await h.queue;
    assert.equal(h.session.path, "C:\\d\\other.md", "switched to other.md");
    assert.equal(h.disk.get("C:\\d\\other.md"), "other-exact", "other.md untouched");
    const draftFiles = [...h.disk.keys()].filter((k) => k !== "C:\\d\\other.md");
    assert.deepEqual(draftFiles, ["C:\\d\\한글.md"], "final file stays 한글.md");
  }
});

test("regression ime-post-save-review: leaving while composing ends composition first across all paths (with and without conflict)", async () => {
  for (const withConflict of [false, true]) {
    for (const trigger of ["ctrln", "openOther", "closeWindow", "archive"]) {
      const h = titleHarness();
      const { b, title, titleFlow, flow, gate } = h;
      h.disk.set("C:\\d\\other.md", "other-exact");
      if (withConflict) h.disk.set("C:\\d\\충돌.md", "conflict-exact");
      h.openDraft();
      type(title, "한");
      h.createGate = gate();
      h.dialogScript = ["save"];
      const pAction = trigger === "ctrln" ? h.requestNewDocument()
        : trigger === "openOther" ? h.openOther("other")
        : trigger === "closeWindow" ? h.serial(() => flow.closeWindow())()
        : b.el.querySelector('[data-slot="archive"]').click();
      await new Promise((r) => setImmediate(r));
      const nextName = withConflict ? "충돌" : "한나";
      assert.equal(imeStart(title, nextName), true, `${withConflict}/${trigger}: start composition during in-flight save`);
      h.createGate.go();
      await pAction;
      await h.queue;

      // Composition was finalized via blur before renaming; a subsequent imeCancel is impossible (field is readOnly/not composing).
      assert.equal(b.isComposing(), false, `${withConflict}/${trigger}: composition ended on leave/archive`);
      if (withConflict) {
        assert.equal(h.notices.length, 1, `${trigger}: exactly one conflict notice`);
        assert.equal(h.session.path, "C:\\d\\한.md", `${trigger}: stayed on 한.md after conflict`);
        assert.equal(title.value, "한", `${trigger}: title field immediately shows actual filename 한`);
        assert.equal(title.readOnly, true, `${trigger}: title field locked in Read Mode`);
        assert.equal(imeCancel(title, ""), false, `${trigger}: late imeCancel ignored on locked field`);
        h.syncBar();
        assert.equal(title.value, "한", `${trigger}: title field remains 한 after refresh`);
        assert.equal(h.disk.get("C:\\d\\충돌.md"), "conflict-exact");
      } else {
        assert.equal(h.notices.length, 0, `${trigger}: no error notice`);
        assert.equal(h.disk.has("C:\\d\\한나.md"), true, `${trigger}: finalized composition saved as 한나.md`);
        assert.equal(h.disk.has("C:\\d\\한.md"), false, `${trigger}: 한.md renamed away`);
        if (trigger === "archive") assert.deepEqual(h.archived, ["C:\\d\\한나.md"]);
      }
      assert.equal(h.disk.get("C:\\d\\other.md"), "other-exact");
    }
  }
});

test("regression ime-post-save-review: repeated Ctrl+S (2x and 3x) while composing keeps pendingComp alive until commit", async () => {
  for (const saves of [2, 3]) {
    const h = titleHarness();
    const { b, title, titleFlow } = h;
    h.openDraft();
    h.session.setText(`body-saves-${saves}`);
    assert.equal(imeStart(title, "한그"), true);
    for (let i = 0; i < saves; i++) {
      await h.serial(() => titleFlow.doSave())();
      assert.equal(b.isComposing(), true, `saves=${saves} #${i + 1}: composition stays open`);
      assert.equal(title.readOnly, false, `saves=${saves} #${i + 1}: title stays unlocked while composing`);
    }
    assert.equal(imeCommit(title, "한글"), true);
    assert.equal(title.readOnly, true);
    await h.requestNewDocument();
    await h.queue;
    assert.equal(h.disk.get("C:\\d\\한글.md"), `body-saves-${saves}`, `saves=${saves}: 한글.md saved with body`);
    assert.equal(h.disk.has("C:\\d\\한그.md"), false, `saves=${saves}: intermediate 한그.md renamed away`);
    assert.equal(h.renameCalls.length, 1, `saves=${saves}: single rename on commit`);
  }
});

test("regression ime-post-save-review: applyPostSaveComposition resumes Edit Mode on rename failure and handles leave() reentrancy", async () => {
  for (const failRename of [false, true]) {
    const h = titleHarness();
    const { title, titleFlow } = h;
    if (failRename) h.disk.set("C:\\d\\충돌.md", "conflict-exact");
    h.openDraft();
    assert.equal(imeStart(title, "한그"), true);
    await h.serial(() => titleFlow.doSave())();
    assert.equal(h.session.path, "C:\\d\\한그.md");

    // Re-enter Edit Mode while composition is still open so applyPostSaveComposition hits wasEditing=true -> d.leave() -> flushPendingComposition().
    h.session.edit();
    await h.editorMode.toEdit();
    h.syncBar();
    assert.equal(h.session.mode, "edit");

    const target = failRename ? "충돌" : "한글";
    assert.equal(imeCommit(title, target), true);
    await h.queue;

    assert.equal(h.renameCalls.length, 1, `failRename=${failRename}: no duplicate rename on reentrant leave()`);
    assert.equal(h.session.mode, "edit", `failRename=${failRename}: resumes Edit Mode after post-save composition rename`);
    if (failRename) {
      assert.equal(h.notices.length, 1);
      assert.equal(h.session.path, "C:\\d\\한그.md");
      assert.equal(title.value, "한그");
      assert.equal(h.disk.get("C:\\d\\충돌.md"), "conflict-exact");
    } else {
      assert.equal(h.notices.length, 0);
      assert.equal(h.session.path, "C:\\d\\한글.md");
      assert.equal(title.value, "한글");
    }
  }
});

test("regression ime-post-save-review: imeCancel before queued leave/rename keeps saved filename and reverts blank saved-doc title without affecting Drafts or plain edits", async () => {
  // 1) imeCancel before queued openOther / Ctrl+N never renames to the cancelled text.
  for (const trigger of ["openOther", "ctrln"]) {
    const h = titleHarness();
    const { title, titleFlow, gate } = h;
    h.disk.set("C:\\d\\other.md", "other-exact");
    h.openDraft();
    assert.equal(imeStart(title, "한"), true);
    await h.serial(() => titleFlow.doSave())();
    assert.equal(h.session.path, "C:\\d\\한.md");
    const busy = gate();
    h.serial(() => busy.p)();
    assert.equal(imeUpdate(title, "한나"), true);
    const pLeave = trigger === "openOther" ? h.openOther("other") : h.requestNewDocument();
    assert.equal(imeCancel(title, ""), true, `${trigger}: cancel before queued leave runs`);
    assert.equal(title.value, "한", `${trigger}: title reverts to dataset.value on compositionend`);
    busy.go();
    await pLeave;
    await h.queue;
    assert.equal(h.disk.has("C:\\d\\한.md"), true, `${trigger}: cancelled text never became filename`);
    assert.equal(h.disk.has("C:\\d\\한나.md"), false);
    assert.equal(h.renameCalls.length, 0);
    assert.equal(h.disk.get("C:\\d\\other.md"), "other-exact");
  }

  // 2) Saved Document in Edit Mode: imeCancel without blur reverts empty title to dataset.value; plain empty edit is unchanged.
  {
    const h = titleHarness();
    const { title } = h;
    h.openSaved("alpha", "body");
    h.session.edit();
    await h.editorMode.toEdit();
    h.syncBar();
    h.b.focusTitle();
    assert.equal(imeStart(title, "베타"), true);
    assert.equal(imeCancel(title, ""), true);
    assert.equal(title.value, "alpha", "saved Document composition cancel reverts blank field to dataset.value");
    title.blur();
    await h.queue;
    assert.equal(h.renameCalls.length, 0);

    // Plain non-IME clearing stays empty until blur (existing behavior unchanged).
    h.b.focusTitle();
    type(title, "");
    assert.equal(title.value, "", "plain non-IME clearing is not auto-reverted before blur");
  }

  // 3) Unsaved Draft: imeCancel leaves blank field as before (does not force dataset.value).
  {
    const h = titleHarness();
    const { title } = h;
    h.openDraft();
    assert.equal(imeStart(title, "임시"), true);
    assert.equal(imeCancel(title, ""), true);
    assert.equal(title.value, "", "unsaved Draft composition cancel behavior is unchanged");
  }
});

test("regression ime-queued-leave (#122): a title committed after another action was queued is applied by whichever runs first", async () => {
  for (const conflict of [false, true]) {
    for (const refresh of [false, true]) {
      for (const trigger of ["ctrln", "openOther", "closeWindow", "archive", "save"]) {
        const at = `conflict=${conflict} refresh=${refresh} ${trigger}`;
        const h = titleHarness();
        const { b, title, titleFlow, flow, gate } = h;
        h.disk.set("C:\\d\\other.md", "other-exact");
        if (conflict) h.disk.set("C:\\d\\한글.md", "conflict-exact");
        h.openDraft();
        h.session.setText("body");
        assert.equal(imeStart(title, "한그"), true);
        await h.serial(() => titleFlow.doSave())();
        assert.equal(h.session.path, "C:\\d\\한그.md");

        const busy = gate();
        h.serial(() => busy.p)();
        const pAction = trigger === "ctrln" ? h.requestNewDocument()
          : trigger === "openOther" ? h.openOther("other")
          : trigger === "closeWindow" ? h.serial(() => flow.closeWindow())()
          : trigger === "archive" ? b.el.querySelector('[data-slot="archive"]').click()
          : h.serial(() => titleFlow.doSave())();
        assert.equal(imeCommit(title, "한글"), true, at);
        if (refresh) h.syncBar();
        assert.equal(title.value, "한글", `${at}: the field shows the committed title while its rename waits`);
        busy.go();
        await pAction;
        await h.queue;

        assert.equal(h.renameCalls.length, 1, `${at}: exactly one rename`);
        assert.equal(h.disk.get("C:\\d\\other.md"), "other-exact", at);
        if (conflict) {
          assert.equal(h.notices.length, 1, `${at}: one conflict notice`);
          assert.equal(h.disk.get("C:\\d\\한글.md"), "conflict-exact", at);
          assert.equal(h.disk.get("C:\\d\\한그.md"), "body", at);
          assert.equal(h.session.path, "C:\\d\\한그.md", `${at}: stays on the Document whose rename failed`);
          assert.equal(title.value, "한그", at);
          assert.deepEqual([h.destroyed, h.archived.length], [0, 0], at);
          continue;
        }
        assert.equal(h.notices.length, 0, at);
        assert.equal(h.disk.get("C:\\d\\한글.md"), "body", `${at}: saved under the committed title`);
        assert.equal(h.disk.has("C:\\d\\한그.md"), false, at);
        if (trigger === "ctrln") assert.equal(h.session.path, null, at);
        if (trigger === "openOther") assert.equal(h.session.path, "C:\\d\\other.md", at);
        if (trigger === "closeWindow") assert.equal(h.destroyed, 1, at);
        if (trigger === "archive") assert.deepEqual(h.archived, ["C:\\d\\한글.md"], at);
        if (trigger === "save") assert.equal(title.value, "한글", at);
      }
    }
  }
});

test("regression ime-queued-leave (#122): Edit Mode text and a later title edit survive a queued save or leave", async () => {
  for (const trigger of ["save", "openOther"]) {
    for (const later of [null, "한글자", "한그"]) {
      const at = `${trigger} later=${later}`;
      const h = titleHarness();
      const { title, titleFlow, gate } = h;
      h.disk.set("C:\\d\\other.md", "other-exact");
      const written = new Map();
      h.ipc.writeDocument = async (path, text) => {
        assert.equal(h.disk.has(path), true, `${at}: wrote to a renamed-away path ${path}`);
        h.disk.set(path, text);
        written.set(path, text);
        return { mtimeMs: 2, size: text.length, createdMs: null };
      };
      h.openDraft();
      h.session.setText("body");
      imeStart(title, "한그");
      await h.serial(() => titleFlow.doSave())();
      h.session.edit(); // back in Edit Mode with the composition still open
      await h.editorMode.toEdit();
      h.syncBar();
      const busy = gate();
      h.serial(() => busy.p)();
      const pAction = trigger === "save" ? h.serial(() => titleFlow.doSave())() : h.openOther("other");
      h.session.setText("body edited");
      assert.equal(imeCommit(title, "한글"), true, at);
      if (later !== null) type(title, later);
      busy.go();
      await pAction;
      if (trigger === "save") assert.equal(h.session.mode, "read", `${at}: Ctrl+S ends in Read Mode after the rename`);
      await h.queue;
      const name = later ?? "한글";
      assert.deepEqual([...h.disk.keys()].sort(), [`C:\\d\\${name}.md`, "C:\\d\\other.md"].sort(), at);
      assert.equal(h.disk.get(`C:\\d\\${name}.md`), "body edited", at);
      assert.equal(h.disk.get("C:\\d\\other.md"), "other-exact", at);
      assert.equal(h.notices.length, 0, at);
    }
  }
});

test("regression ime-queued-leave (#122): a cancelled second composition keeps the committed title, and leave() ends the renamed session's Edit Mode", async () => {
  for (const cancelTo of ["field", "blank"]) {
    for (const refresh of [false, true]) {
      const at = `cancelTo=${cancelTo} refresh=${refresh}`;
      const h = titleHarness();
      const { title, titleFlow, gate } = h;
      h.openDraft();
      h.session.setText("body");
      imeStart(title, "한그");
      await h.serial(() => titleFlow.doSave())();
      h.session.edit();
      await h.editorMode.toEdit();
      h.syncBar();
      const busy = gate();
      h.serial(() => busy.p)();
      const pLeave = h.serial(async () => {
        assert.equal(await h.flow.leave(), true, at);
        assert.equal(h.session.path, "C:\\d\\한글.md", at);
        assert.equal(h.session.mode, "read", `${at}: leave() commits the session the rename opened`);
      })();
      imeCommit(title, "한글");
      if (refresh) h.syncBar();
      const before = title.value;
      assert.equal(imeStart(title, `${before}ㅈ`), true, at);
      imeCancel(title, cancelTo === "blank" ? "" : before);
      assert.equal(title.value, "한글", `${at}: the field is back on the committed title`);
      busy.go();
      await pLeave;
      await h.queue;
      assert.deepEqual([...h.disk.keys()], ["C:\\d\\한글.md"], at);
      assert.equal(h.renameCalls.length, 1, at);
    }
  }
});

test("regression failed-save-ime: title committed during a failed Draft save survives re-composition across all follow-up actions", async () => {
  for (const firstTrigger of ["archive", "save"]) {
    for (const trigger of ["save", "ctrln", "openOther", "closeWindow", "archive"]) {
      for (const [label, committed, composed, commitKind, commitVal, expectedFile] of [
        ["same-text", "한나", "한나", "commit", "한나", "한나"],
        ["different-text", "한나", "한그", "commit", "한글", "한글"],
        ["cancel-empty", "한나", "한그", "cancel", "", "제목 없음"],
        ["cancel-keep", "한나", "한나ㅈ", "cancel", "한나", "한나"],
        ["blank-commit", "한나", "한나", "commit", "", "제목 없음"],
        ["whitespace-commit", "한나", "한나", "commit", "   ", "제목 없음"],
        ["same-as-initial", "한", "한", "commit", "한", "한"],
        ["blank-committed-then-recompose", "", "한나", "commit", "한나", "한나"],
      ]) {
        const at = `${firstTrigger} -> ${trigger} | ${label}`;
        const h = titleHarness();
        const { b, title, titleFlow, flow, gate } = h;
        h.disk.set("C:\\d\\other.md", "other-exact");
        h.openDraft();
        h.session.setText(`body-${at}`);
        type(title, "한");

        // 1) First Draft save starts and will fail.
        h.createGate = gate();
        h.createFail = "writeFailed";
        const pFail = firstTrigger === "archive"
          ? b.el.querySelector('[data-slot="archive"]').click()
          : h.serial(() => titleFlow.doSave())();
        await Promise.resolve();

        // 2) While save is in flight, commit `committed` (blur).
        type(title, committed);
        title.blur();

        // 3) Refocus and start composing `composed` before the failed save finishes.
        title.focus();
        assert.equal(imeStart(title, composed), true, `${at}: start composing before failure finishes`);
        h.createGate.go();
        await pFail;
        await h.queue;

        // Failure must persist the committed title into the session and must not overwrite the composing text.
        assert.equal(h.session.path, null, `${at}: Draft stays unsaved after failed save`);
        assert.equal(b.isComposing(), true, `${at}: composition stays active`);
        assert.equal(title.value, composed, `${at}: composing text is not overwritten by failure`);
        assert.equal(h.session.title, committed.trim() || t("제목 없음"), `${at}: committed title moved to session`);
        assert.equal(title.dataset.value, h.session.title, `${at}: field baseline synced to session title`);

        // 4) Finish composition and run the follow-up action.
        if (commitKind === "cancel") assert.equal(imeCancel(title, commitVal), true, at);
        else assert.equal(imeCommit(title, commitVal), true, at);

        h.createGate = null;
        h.createFail = null;
        h.dialogScript = ["save"];
        const pNext = trigger === "save" ? h.serial(() => titleFlow.doSave())()
          : trigger === "ctrln" ? h.requestNewDocument()
          : trigger === "openOther" ? h.openOther("other")
          : trigger === "closeWindow" ? h.serial(() => flow.closeWindow())()
          : b.el.querySelector('[data-slot="archive"]').click();
        await pNext;
        await h.queue;

        assert.equal(h.disk.get("C:\\d\\other.md"), "other-exact", `${at}: other.md untouched`);
        const draftFiles = [...h.disk.keys()].filter((k) => k !== "C:\\d\\other.md");
        assert.deepEqual(draftFiles, [`C:\\d\\${expectedFile}.md`], `${at}: saved under expected filename`);
        assert.equal(h.disk.get(`C:\\d\\${expectedFile}.md`), `body-${at}`, `${at}: body intact`);
        if (trigger === "save") {
          assert.equal(h.session.path, `C:\\d\\${expectedFile}.md`, at);
          assert.equal(title.value, expectedFile, `${at}: field matches saved filename`);
        } else if (trigger === "ctrln") {
          assert.equal(h.session.path, null, at);
        } else if (trigger === "openOther") {
          assert.equal(h.session.path, "C:\\d\\other.md", at);
        } else if (trigger === "closeWindow") {
          assert.equal(h.destroyed, 1, at);
        } else if (trigger === "archive") {
          assert.deepEqual(h.archived, [`C:\\d\\${expectedFile}.md`], at);
          assert.equal(title.value, expectedFile, `${at}: field matches archived filename`);
        }
      }
    }
  }
});

test("regression failed-save-ime: leave-triggered failed save retry and Escape keep committed title", async () => {
  // 1) openOther -> save fails while re-composing committed "한나" -> retry saves 한나.md.
  for (const trigger of ["openOther", "closeWindow", "ctrln"]) {
    const h = titleHarness();
    const { b, title, flow, gate } = h;
    h.disk.set("C:\\d\\other.md", "other-exact");
    h.openDraft();
    h.session.setText(`retry-body-${trigger}`);
    type(title, "한");
    h.dialogScript = ["save", "retry"];
    let createCalls = 0;
    const origCreate = h.ipc.createDocument;
    h.ipc.createDocument = async (dir, tName, text) => {
      createCalls++;
      if (createCalls === 1) {
        if (h.createGate) await h.createGate.p;
        throw { code: "writeFailed" };
      }
      return origCreate(dir, tName, text);
    };
    h.createGate = gate();
    const p = trigger === "openOther" ? h.openOther("other")
      : trigger === "closeWindow" ? h.serial(() => flow.closeWindow())()
      : h.requestNewDocument();
    await new Promise((r) => setImmediate(r));
    b.focusTitle();
    type(title, "한나");
    title.blur();
    title.focus();
    assert.equal(imeStart(title, "한나"), true, `${trigger}: re-compose during failed save`);
    h.createGate.go();
    await p;
    await h.queue;
    assert.equal(h.disk.get("C:\\d\\한나.md"), `retry-body-${trigger}`, `${trigger}: retry saved 한나.md`);
    assert.equal(h.disk.has("C:\\d\\한.md"), false, `${trigger}: stale 한.md not created`);
    assert.equal(h.disk.get("C:\\d\\other.md"), "other-exact", `${trigger}: other.md untouched`);
  }

  // 2) Pressing Escape after save fails while re-composing reverts to committed "한나", not initial "한".
  {
    const h = titleHarness();
    const { title, titleFlow, gate } = h;
    h.openDraft();
    type(title, "한");
    h.createGate = gate();
    h.createFail = "writeFailed";
    const pFail = h.serial(() => titleFlow.doSave())();
    await Promise.resolve();
    type(title, "한나");
    title.blur();
    title.focus();
    assert.equal(imeStart(title, "한글"), true);
    h.createGate.go();
    await pFail;
    assert.equal(title.value, "한글", "composing text kept on failure");
    key(title, "Escape");
    assert.equal(title.value, "한나", "Escape reverts to committed 한나, not initial 한");
    h.createGate = null;
    h.createFail = null;
    await h.serial(() => titleFlow.doSave())();
    assert.equal(h.session.path, "C:\\d\\한나.md");
  }
});

test("fuzz title orderings (basic, conflict, decisions) with fixed seeds", async () => {
  await runTitleFuzz({ mode: "basic", runs: 1500 });
  await runTitleFuzz({ mode: "conflict", runs: 1500 });
  await runTitleFuzz({ mode: "decisions", runs: 500 });
  // Saved while composing, then the queue is held (#122): too rare for the random steps alone.
  const prefix = [["imeStart", "한"], ["save"], ["release"], ["release"], ["busy"]];
  await runTitleFuzz({ mode: "basic", runs: 500, prefix });
  await runTitleFuzz({ mode: "conflict", runs: 500, prefix });
  // First Draft save fails while re-composing a title committed during that save.
  const failPrefix = [["archive"], ["type", "한나"], ["blur"], ["focus"], ["imeStart", "한나"], ["release"], ["release"]];
  await runTitleFuzz({ mode: "basic", runs: 500, prefix: failPrefix, failFirst: true });
  await runTitleFuzz({ mode: "conflict", runs: 500, prefix: failPrefix, failFirst: true });
});

test("regression refocus-readonly: clicking (and Tabbing) read-only title during in-flight rename never reverts 한글.md back to 한.md across all 4 paths", async () => {
  for (const trigger of ["save", "openOther", "closeWindow", "archive"]) {
    for (const withTab of [false, true]) {
      const h = titleHarness();
      const { b, title, titleFlow, flow, gate } = h;
      h.disk.set("C:\\d\\other.md", "other-exact");
      h.openDraft();
      type(title, "한");
      h.createGate = gate();
      h.renameGate = gate();
      h.dialogScript = ["save"];
      const p = trigger === "save" ? h.serial(() => titleFlow.doSave())()
        : trigger === "openOther" ? h.openOther("other")
        : trigger === "closeWindow" ? h.serial(() => flow.closeWindow())()
        : b.el.querySelector('[data-slot="archive"]').click();
      await new Promise((r) => setImmediate(r));
      b.focusTitle();
      type(title, "한글");
      title.blur();
      h.createGate.go();
      // Wait for createDocument to finish and renameDocument to be entered (title is now readOnly).
      await new Promise((r) => setImmediate(r));
      await new Promise((r) => setImmediate(r));
      h.syncBar();
      assert.equal(title.readOnly, true, `${trigger}/${withTab}: title is readOnly while rename is in flight`);
      title.focus(); // click read-only title without typing
      if (withTab) title.blur();
      h.renameGate.go();
      await p;
      await h.queue;
      const draftFiles = [...h.disk.keys()].filter((k) => k !== "C:\\d\\other.md");
      assert.deepEqual(draftFiles, ["C:\\d\\한글.md"], `${trigger}/withTab=${withTab}: file stays 한글.md`);
      assert.equal(h.renameCalls.length, 1, `${trigger}/withTab=${withTab}: rename called exactly once`);
      if (trigger === "save" || trigger === "archive") {
        assert.equal(title.value, "한글", `${trigger}/withTab=${withTab}: title field shows 한글`);
      }
      assert.equal(h.disk.get("C:\\d\\other.md"), "other-exact");
    }
  }
});

test("regression refocus-readonly: editing back to baseline still saves 한.md, and Escape during save keeps confirmed 한글", async () => {
  // 1) Actually editing back to baseline ("한" -> "한글" Tab -> "한" Tab) still saves 한.md.
  {
    const h = titleHarness();
    const { b, title, titleFlow, gate } = h;
    h.openDraft();
    type(title, "한");
    h.createGate = gate();
    const p = h.serial(() => titleFlow.doSave())();
    await Promise.resolve();
    type(title, "한글");
    title.blur();
    b.focusTitle();
    type(title, "한");
    title.blur();
    h.createGate.go();
    await p;
    await h.queue;
    assert.deepEqual([...h.disk.keys()], ["C:\\d\\한.md"]);
    assert.equal(title.value, "한");
    assert.equal(h.renameCalls.length, 0);
  }
  // 2) Confirming "한글" during save, refocusing, typing "임시", and pressing Escape restores "한글" (not "한").
  {
    const h = titleHarness();
    const { b, title, titleFlow, gate } = h;
    h.openDraft();
    type(title, "한");
    h.createGate = gate();
    const p = h.serial(() => titleFlow.doSave())();
    await Promise.resolve();
    type(title, "한글");
    title.blur();
    h.syncBar(); // refresh during save must keep showing "한글"
    assert.equal(title.value, "한글");
    b.focusTitle();
    type(title, "임시");
    key(title, "Escape");
    assert.equal(title.value, "한글", "Escape restores last confirmed title 한글, not initial 한");
    h.createGate.go();
    await p;
    await h.queue;
    assert.deepEqual([...h.disk.keys()], ["C:\\d\\한글.md"]);
    assert.equal(title.value, "한글");
  }
});

test("action bar: › holds what the bar hides, runs the action and closes; a compact bar holds everything", () => {
  const { b, calls, slot, pop } = bar();
  b.update(SAVED);
  b.applyLayout({ sidebar: true, wide: true, sidebarWidth: 260 });
  const hidden = SLOTS.filter((s) => !s.bar).map((s) => s.id);
  assert.deepEqual(SLOTS.filter((s) => slot(s.id).hidden).map((s) => s.id), hidden);
  slot("more").click();
  assert.deepEqual(pop().children.map((r) => r.dataset.slot), hidden);
  assert.deepEqual([slot("more").getAttribute("aria-expanded"), pop().getAttribute("role"), document.activeElement.dataset.slot], ["true", "menu", hidden[0]]);
  assert.equal(pop().querySelector('[data-slot="source"]').getAttribute("role"), "menuitemcheckbox");
  assert.equal(pop().querySelector('[data-slot="settings"]').getAttribute("role"), "menuitem");
  key(document.activeElement, "ArrowDown");
  assert.equal(document.activeElement.dataset.slot, hidden[1]);
  key(document.activeElement, "End");
  assert.equal(document.activeElement.dataset.slot, hidden.at(-1));
  pop().querySelector('[data-slot="settings"]').click();
  assert.deepEqual([calls, pop(), slot("more").getAttribute("aria-expanded"), document.activeElement === slot("more")], [["settings"], null, "false", true]);

  slot("more").click();
  key(document.activeElement, "Escape");
  assert.equal(pop(), null, "Escape closes the popover");
  slot("more").click();
  fire(body, "pointerdown");
  assert.equal(pop(), null, "a press outside closes the popover");
  slot("more").click();
  fire(window, "blur", {}, false);
  assert.equal(pop(), null, "the editor frame taking the focus closes the popover");
  slot("more").click();
  slot("more").click();
  assert.equal(pop(), null, "› toggles");

  slot("more").click();
  b.update({ ...SAVED, showsChanges: true });
  assert.equal(pop(), null, "a row that changed closes the open popover, so it never shows a stale state");
  slot("more").click();
  b.update({ ...SAVED, showsChanges: true });
  assert.ok(pop(), "a refresh that changes nothing keeps it open");
  b.applyLayout({ sidebar: false, wide: false, sidebarWidth: 260 });
  assert.equal(pop(), null, "a layout change closes it");
  assert.ok(SLOTS.every((s) => slot(s.id).hidden) && !slot("more").hidden);
  slot("more").click();
  assert.deepEqual(pop().children.map((r) => r.dataset.slot), SLOTS.map((s) => s.id));
  assert.equal(pop().querySelector('[data-slot="changes"]').getAttribute("aria-checked"), "true");
  slot("more").click();
});

test("action bar: a disabled popover row cannot run and the arrow keys skip it", () => {
  const { b, calls, slot, pop } = bar();
  b.update({ hasFolder: true, folderName: "docs", hasDocument: false, mode: "read", viewMode: "render", sidebarShown: true });
  b.applyLayout({ sidebar: true, wide: true, sidebarWidth: 260 });
  slot("more").click();
  const enabled = pop().children.filter((r) => !r.disabled).map((r) => r.dataset.slot);
  assert.deepEqual(enabled, ["settings"], "with no Document only 설정 is available");
  assert.equal(document.activeElement.dataset.slot, "settings");
  key(document.activeElement, "ArrowDown");
  assert.equal(document.activeElement.dataset.slot, "settings");
  pop().querySelector('[data-slot="close"]').click();
  assert.deepEqual(calls, []);
  slot("more").click();
});

// ---------------------------------------------------------------- dialog

test("dialog: a button answers, Escape answers only when the dialog has an Escape answer, Tab cycles", async () => {
  const app = mount(new Element("div"));
  const opener = mount(new Element("button"));
  const dlg = buildDialog(app);
  mount(dlg.el);
  opener.focus();
  const buttons = [{ label: "저장", value: "save" }, { label: "저장 안 함", value: "discard", danger: true }, { label: "취소", value: "cancel" }];
  const nodes = () => dlg.el.querySelectorAll("button");

  let answer = dlg.ask({ title: "T", body: "B", buttons, escape: "cancel" });
  assert.deepEqual([dlg.isOpen, dlg.el.hidden, app.inert, nodes().map((n) => n.textContent)], [true, false, true, ["저장", "저장 안 함", "취소"]]);
  assert.equal(document.activeElement, nodes()[0], "the first button has the focus");
  assert.ok(nodes()[1].classList.contains("danger"));
  const tab = new Event("keydown", { key: "Tab" });
  dlg.handleKey(tab);
  assert.deepEqual([tab.defaultPrevented, document.activeElement === nodes()[1]], [true, true]);
  dlg.handleKey(new Event("keydown", { key: "Tab" }));
  dlg.handleKey(new Event("keydown", { key: "Tab" }));
  assert.equal(document.activeElement, nodes()[0], "Tab wraps");
  dlg.handleKey(new Event("keydown", { key: "Tab", shiftKey: true }));
  assert.equal(document.activeElement, nodes()[2], "Shift+Tab wraps the other way");
  dlg.handleKey(new Event("keydown", { key: "Escape", isComposing: true }));
  assert.equal(dlg.isOpen, true, "Escape that ends an IME composition is not an answer");
  dlg.handleKey(new Event("keydown", { key: "Escape" }));
  assert.equal(await answer, "cancel");
  assert.deepEqual([dlg.isOpen, dlg.el.hidden, app.inert, document.activeElement === opener], [false, true, false, true]);

  answer = dlg.ask({ title: "T", buttons });
  assert.equal(dlg.el.querySelector("p").hidden, true, "no body, no paragraph");
  dlg.handleKey(new Event("keydown", { key: "Escape" }));
  assert.equal(dlg.isOpen, true, "without an Escape answer the dialog stays");
  nodes()[1].click();
  assert.equal(await answer, "discard");

  app.inert = true; // stacked on the 문서 검색 sheet
  answer = dlg.ask({ title: "T", buttons: buttons.slice(0, 2) });
  dlg.cancel("later");
  assert.equal(await answer, "later");
  assert.equal(app.inert, true, "the shell stays inert for the sheet underneath");
  dlg.cancel("again"); // nothing open: ignored
  assert.equal(dlg.isOpen, false);
});

// ---------------------------------------------------------------- find bar

test("find bar: typing searches, the options search again, Return and the buttons step, 닫기 closes", () => {
  const model = new FindModel();
  const sent = [];
  let closed = 0;
  const ui = buildFindBar({ model, send: (r) => sent.push(r), close: () => { closed++; } });
  mount(ui.el);
  const query = ui.el.querySelector(".km-find-query");
  const [aa, word, regex] = ui.el.querySelectorAll(".km-chip");
  const [closeBtn, prev, next] = ui.el.querySelectorAll(".km-action");
  const status = ui.el.querySelector(".km-find-status");
  assert.equal(ui.el.hidden, true);
  assert.deepEqual([closeBtn.getAttribute("aria-label"), prev.getAttribute("aria-label"), next.getAttribute("aria-label")], [t("찾기 닫기"), t("이전 결과"), t("다음 결과")]);

  model.present();
  ui.refresh();
  assert.deepEqual([ui.el.hidden, document.activeElement === query, prev.disabled, next.disabled, status.textContent], [false, true, true, true, ""]);

  type(query, "alpha");
  assert.deepEqual([sent.at(-1).query, sent.at(-1).step, sent.at(-1).caseSensitive], ["alpha", 0, false]);
  model.receive({ id: sent.at(-1).id, total: 3, active: 0 });
  ui.refresh();
  assert.deepEqual([status.textContent, prev.disabled, next.disabled], [t("%lld/%lld", 1, 3), false, false]);

  next.click();
  assert.deepEqual([sent.at(-1).step, status.textContent], [1, t("%lld/%lld", 2, 3)]);
  prev.click();
  assert.equal(sent.at(-1).step, -1);
  assert.equal(key(query, "Enter").defaultPrevented, true);
  assert.equal(sent.at(-1).step, 1);
  key(query, "Enter", { shiftKey: true });
  assert.equal(sent.at(-1).step, -1);
  const before = sent.length;
  key(query, "Enter", { isComposing: true });
  assert.equal(sent.length, before, "Return that commits an IME composition does not step");

  for (const [chip, flag] of [[aa, "caseSensitive"], [word, "wholeWord"], [regex, "regex"]]) {
    chip.click();
    assert.deepEqual([model[flag], chip.getAttribute("aria-pressed"), chip.classList.contains("on"), sent.at(-1)[flag], sent.at(-1).step], [true, "true", true, true, 0]);
    chip.click();
    assert.deepEqual([model[flag], chip.getAttribute("aria-pressed"), sent.at(-1)[flag]], [false, "false", false]);
  }
  assert.deepEqual([prev.disabled, next.disabled], [true, true], "a new search has no result yet");

  model.receive({ id: sent.at(-1).id, total: 0, active: -1, error: "invalid-regex" });
  ui.refresh();
  assert.deepEqual([status.textContent, status.classList.contains("error")], [t("올바르지 않은 정규식"), true]);

  closeBtn.click();
  assert.equal(closed, 1);
  model.close();
  ui.refresh();
  assert.equal(ui.el.hidden, true);
});

// ---------------------------------------------------------------- sidebar: search field, tree, sections

test("sidebar search field: hidden until shown, reports typing, submits on Return and on its button", () => {
  const seen = [];
  const field = buildSearchField({ onInput: (q) => seen.push(`input:${q}`), onSubmit: (q) => seen.push(`submit:${q}`) });
  mount(field.el);
  const input = field.el.querySelector("input");
  const go = field.el.querySelector("button");
  assert.deepEqual([field.el.hidden, input.placeholder, go.getAttribute("aria-label")], [true, t("문서 검색…"), t("문서 검색")]);
  field.show(true);
  field.focus();
  assert.deepEqual([field.el.hidden, document.activeElement === input], [false, true]);
  type(input, "gamma");
  assert.equal(key(input, "Enter").defaultPrevented, true);
  key(input, "Enter", { isComposing: true });
  go.click();
  assert.deepEqual(seen, ["input:gamma", "submit:gamma", "submit:gamma"]);
  field.setQuery("delta");
  field.show(false);
  field.show(true);
  assert.equal(input.value, "delta", "hiding keeps the text");
});

async function tree() {
  const entries = {
    root: [{ name: "sub", path: "root/sub", kind: "folder" }, { name: "alpha.md", path: "root/alpha.md", kind: "document" }, { name: "beta.md", path: "root/beta.md", kind: "document" }],
    "root/sub": [{ name: "gamma.md", path: "root/sub/gamma.md", kind: "document" }],
  };
  const model = new FolderTree("root", async (p) => entries[p]);
  await model.toggle("root");
  const calls = [];
  const el = mount(new Element("div"));
  const pinned = new Set(["root/beta.md"]);
  const actions = {
    open: (p) => { calls.push(`open:${p}`); model.select(p); paint(); },
    toggle: async (p) => { calls.push(`toggle:${p}`); await model.toggle(p); paint(); },
    pin: (p) => calls.push(`pin:${p}`), pinned: (p) => pinned.has(p),
  };
  function paint() { renderTree(el, model, actions); }
  paint();
  const row = (name) => el.children.find((r) => r.getAttribute("aria-label") === name);
  return { el, calls, row, settle: () => new Promise((r) => setTimeout(r, 0)) };
}

test("tree: a click opens a Document or toggles a Folder; the pin button pins without opening", async () => {
  const { el, calls, row, settle } = await tree();
  assert.deepEqual(el.children.map((r) => r.getAttribute("aria-label") ?? r.getAttribute("role")), ["sub", "separator", "alpha", "beta"]);
  assert.deepEqual([row("sub").getAttribute("aria-expanded"), row("alpha").getAttribute("aria-selected"), row("sub").tabIndex, row("alpha").tabIndex], ["false", "false", 0, -1]);
  row("alpha").click();
  assert.deepEqual([calls, row("alpha").getAttribute("aria-selected"), row("alpha").tabIndex], [["open:root/alpha.md"], "true", 0]);
  row("sub").click();
  await settle();
  assert.deepEqual([calls.at(-1), row("sub").getAttribute("aria-expanded"), row("gamma").dataset.depth], ["toggle:root/sub", "true", "1"]);

  const pin = (name) => row(name).querySelector(".km-row-pin");
  assert.deepEqual([pin("alpha").getAttribute("aria-pressed"), pin("alpha").getAttribute("aria-label"), pin("beta").getAttribute("aria-pressed"), pin("beta").getAttribute("aria-label")],
    ["false", t("문서 고정"), "true", t("고정 해제")]);
  assert.equal(row("sub").querySelector(".km-row-pin"), null, "a Folder has no pin");
  pin("beta").click();
  assert.equal(calls.at(-1), "pin:root/beta.md", "the pin press does not reach the row");
});

test("tree: the keyboard walks rows, opens and closes Folders, opens a Document, and Tab reaches the pin", async () => {
  const { el, calls, row, settle } = await tree();
  const at = () => document.activeElement.getAttribute("aria-label");
  row("sub").focus();
  assert.equal(key(row("sub"), "ArrowRight").defaultPrevented, true);
  await settle();
  assert.deepEqual([calls.at(-1), row("sub").getAttribute("aria-expanded"), at()], ["toggle:root/sub", "true", "sub"]);
  key(document.activeElement, "ArrowRight");
  assert.equal(at(), "gamma", "→ on an open Folder enters it");
  key(document.activeElement, "ArrowLeft");
  assert.equal(at(), "sub", "← on a child goes to the parent");
  key(document.activeElement, "ArrowDown");
  key(document.activeElement, "ArrowDown");
  assert.equal(at(), "alpha");
  key(document.activeElement, "ArrowUp");
  assert.equal(at(), "gamma");
  key(document.activeElement, "ArrowDown");
  key(document.activeElement, " ");
  assert.equal(calls.at(-1), "open:root/alpha.md", "Space opens");
  key(row("beta"), "Enter");
  assert.equal(calls.at(-1), "open:root/beta.md", "Return opens");

  const before = calls.length;
  key(row("alpha"), "ArrowDown", { ctrlKey: true });
  assert.equal(calls.length, before, "a modified key is left to the shell");
  row("alpha").focus();
  assert.equal(key(row("alpha"), "Tab").defaultPrevented, true);
  assert.equal(document.activeElement, row("alpha").querySelector(".km-row-pin"), "Tab moves to the row's pin");
  key(document.activeElement, "Tab", { shiftKey: true });
  assert.equal(document.activeElement, row("alpha"), "Shift+Tab returns to the row");
  key(row("sub"), "ArrowLeft");
  await settle();
  assert.equal(row("sub").getAttribute("aria-expanded"), "false", "← closes an open Folder");
  assert.equal(el.getAttribute("role"), "tree");
});

test("고정됨 / 최근: empty sections are hidden, a header toggles, a row opens, the keys work", () => {
  const el = mount(new Element("div"));
  const calls = [];
  const actions = { open: (p) => calls.push(`open:${p}`), toggle: (id) => calls.push(`toggle:${id}`), pin: (p) => calls.push(`pin:${p}`), pinned: (p) => p === "a.md" };
  const paint = (sections, selected = null) => renderSections(el, { sections, selected }, actions);

  paint([{ id: "pinned", title: "고정됨", rows: [], expanded: true }, { id: "recents", title: "최근", rows: [], expanded: true }]);
  assert.deepEqual([el.hidden, el.children.length], [true, 0]);

  paint([
    { id: "pinned", title: "고정됨", rows: [{ path: "a.md", title: "a" }], expanded: false },
    { id: "recents", title: "최근", rows: [{ path: "b.md", title: "b" }, { path: "C.MD", title: "c" }], expanded: true },
  ], "c.md");
  const keys = el.children.map((r) => r.dataset.key ?? r.getAttribute("role"));
  assert.deepEqual(keys, ["s:pinned", "s:recents", "p:recents:b.md", "p:recents:C.MD", "separator"], "a collapsed section shows its header only");
  const [pinnedHead, recentsHead, b, c] = el.children;
  assert.deepEqual([el.hidden, pinnedHead.getAttribute("aria-expanded"), recentsHead.getAttribute("aria-expanded"), pinnedHead.tabIndex, recentsHead.tabIndex], [false, "false", "true", 0, -1]);
  assert.deepEqual([b.getAttribute("aria-selected"), c.getAttribute("aria-selected")], ["false", "true"], "the open Document is selected whatever its spelling");
  assert.equal(pinnedHead.querySelector(".km-row-pin"), null);
  assert.equal(b.querySelector(".km-row-pin").getAttribute("aria-pressed"), "false");

  pinnedHead.click();
  b.click();
  b.querySelector(".km-row-pin").click();
  assert.deepEqual(calls, ["toggle:pinned", "open:b.md", "pin:b.md"]);

  recentsHead.focus();
  key(recentsHead, "ArrowDown");
  assert.equal(document.activeElement, b);
  key(b, "ArrowDown");
  key(document.activeElement, "ArrowDown");
  assert.equal(document.activeElement, c, "↓ stops at the last row");
  key(c, "Enter");
  key(recentsHead, " ");
  key(c, "ArrowUp");
  assert.deepEqual([calls.slice(3), document.activeElement === b], [["open:C.MD", "toggle:recents"], true]);
});

// ---------------------------------------------------------------- 문서 검색 sheet

test("search sheet: opens on a started search, lists results, arrows move, Return and a click open, 닫기 closes", async () => {
  const started = [];
  const model = new SearchModel({ searchFolder: async (q, id) => { started.push([q, id]); }, cancelSearch: async () => {}, onChange: () => sheet.refresh() });
  const opened = [];
  const queries = [];
  let closed = 0;
  const sheet = buildSearchSheet({ model, rel: (p) => p.replace("root/", ""), open: (p) => opened.push(p), close: () => { closed++; }, onQuery: (q) => queries.push(q), debounceMs: 0 });
  mount(sheet.el);
  const input = sheet.el.querySelector(".km-sheet-query");
  const status = sheet.el.querySelector(".km-sheet-status");
  const hits = () => sheet.el.querySelectorAll(".km-hit");
  assert.deepEqual([sheet.isOpen, sheet.el.querySelector(".km-sheet").getAttribute("aria-modal")], [false, "true"]);

  sheet.show("");
  assert.deepEqual([sheet.isOpen, document.activeElement === input, status.dataset.kind, status.textContent], [true, true, "idle", t("검색어를 입력하세요.")]);
  type(input, "body");
  assert.deepEqual([queries, model.phase], [["body"], "pending"]);
  await new Promise((r) => setTimeout(r, 5)); // the typing debounce
  assert.deepEqual([started.at(-1)[0], status.dataset.kind, status.textContent], ["body", "loading", t("검색 중…")]);
  key(input, "Enter");
  assert.deepEqual(opened, [], "Return does nothing while the search runs");

  model.receiveResult({ searchId: model.id, results: [{ path: "root/a.md", title: "a", snippet: "a body" }, { path: "root/sub/b.md", title: "b", snippet: "" }] });
  model.receiveDone({ searchId: model.id, failures: [], skippedOnline: 0 });
  assert.deepEqual([status.dataset.kind, status.textContent, hits().length], ["results", t("%lld개 결과", 2), 2]);
  assert.deepEqual(hits().map((h) => [h.querySelector(".km-hit-title").textContent, h.querySelector(".km-hit-path").textContent, h.getAttribute("aria-selected")]),
    [["a", "a.md", "true"], ["b", "sub/b.md", "false"]]);
  assert.equal(hits()[1].querySelector(".km-hit-snippet"), null, "no snippet, no line");
  assert.equal(key(input, "ArrowDown").defaultPrevented, true);
  assert.deepEqual(hits().map((h) => h.classList.contains("selected")), [false, true]);
  key(input, "ArrowDown");
  key(input, "ArrowUp");
  assert.deepEqual(hits().map((h) => h.getAttribute("aria-selected")), ["true", "false"]);
  key(input, "Enter");
  hits()[1].click();
  assert.deepEqual(opened, ["root/a.md", "root/sub/b.md"]);

  type(input, "nothing");
  await new Promise((r) => setTimeout(r, 5));
  model.receiveDone({ searchId: model.id, failures: [], skippedOnline: 0 });
  assert.deepEqual([status.dataset.kind, status.textContent, hits().length], ["none", t("일치하는 문서가 없습니다."), 0]);

  sheet.el.querySelector(".km-sheet-head").querySelector("button").click();
  assert.equal(closed, 1);
  sheet.hide();
  assert.deepEqual([sheet.isOpen, model.phase], [false, "pending"], "closing stops the search and keeps the query");
});

test("the debug build's windows match the release config except for the CDP port arguments", async () => {
  const { readFileSync } = await import("node:fs");
  const read = (name) => JSON.parse(readFileSync(new URL(`../src-tauri/${name}`, import.meta.url), "utf8"));
  const release = read("tauri.conf.json").app.windows;
  const debug = read("tauri.debug.conf.json").app.windows;
  // A JSON merge patch replaces the whole array, so the debug copy must not drift from the release windows.
  assert.deepEqual(debug.map(({ additionalBrowserArgs, ...w }) => w), release);
  // WebView2 ignores WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS once the app passes its own arguments, and every webview
  // sharing one profile needs identical arguments.
  assert.equal(new Set(debug.map((w) => w.additionalBrowserArgs)).size, 1);
  assert.match(debug[0].additionalBrowserArgs, /--remote-debugging-port=9222\b/);
});
