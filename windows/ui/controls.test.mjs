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
import { buildSearchSheet, SearchModel } from "./search.js";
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
  setSelectionRange() {}
  select() {}
  focus() {
    if (document.activeElement === this) return;
    const previous = document.activeElement;
    document.activeElement = this;
    if (previous && previous !== document.body) fire(previous, "blur", {}, false);
  }
  blur() { if (document.activeElement !== this) return; document.activeElement = document.body; fire(this, "blur", {}, false); }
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
