import { icon, popMove } from "./actionbar.js";
import { t } from "./i18n.js";
import { clampRecentCount, normalizePath, pinnedRows, recentRows, stripExt } from "./settings.js";

/**
 * @typedef {{ path: string, name: string, kind: "folder"|"document"|"error", depth: number, expanded: boolean, selected: boolean }} Row
 */
export class FolderTree {
  #root; #list; #nodes = new Map(); #inflight = new Map(); #selected = null;

  // listDir(path) -> Promise<{ name, path, kind }[]>; rejects with { code }
  constructor(root, listDir) {
    this.#root = root; this.#list = listDir;
    this.#nodes.set(root, { entry: null, expanded: false, children: null, error: null });
  }

  get selected() { return this.#selected; }

  toggle(path) {
    const n = this.#nodes.get(path);
    if (!n || (n.entry && n.entry.kind !== "folder")) return Promise.resolve();
    if (this.#inflight.has(path)) return this.#inflight.get(path);
    if (n.expanded) { n.expanded = false; return Promise.resolve(); }
    if (n.children) { n.expanded = true; return Promise.resolve(); }
    const p = this.#list(path).then(
      (entries) => {
        n.children = entries.map((e) => e.path);
        for (const e of entries) if (!this.#nodes.has(e.path)) this.#nodes.set(e.path, { entry: e, expanded: false, children: null, error: null });
        n.error = null; n.expanded = true;
      },
      (err) => { n.error = String(err?.code ?? "error"); },
    ).finally(() => this.#inflight.delete(path));
    this.#inflight.set(path, p);
    return p;
  }

  select(path) {
    if (path == null) { this.#selected = null; return; }
    if (path !== this.#root && this.#nodes.has(path)) this.#selected = path;
  }

  /** @returns {Row[]} */
  rows() {
    const out = [];
    const walk = (path, depth) => {
      const n = this.#nodes.get(path);
      if (n.error) out.push({ path: `${path}/error`, name: n.error, kind: "error", depth, expanded: false, selected: false });
      if (!n.expanded) return;
      for (const cp of n.children) {
        const c = this.#nodes.get(cp), e = c.entry;
        out.push({
          path: cp, name: e.kind === "document" ? stripExt(e.name) : e.name, kind: e.kind,
          depth, expanded: c.expanded, selected: cp === this.#selected,
        });
        if (e.kind === "folder") walk(cp, depth + 1);
      }
    };
    walk(this.#root, 0);
    return out;
  }
}

export function listErrorText(code) {
  if (code === "notFound") return t("폴더를 찾을 수 없습니다");
  if (code === "outsideFolder") return t("열 수 없는 위치입니다");
  return t("목록을 읽지 못했습니다");
}

const pinLabel = (pinned) => pinned ? t("고정 해제") : t("문서 고정");

export function rowMenuItems({ kind, pinned, expanded }) {
  if (kind === "folder") {
    return [{ id: "toggle", label: expanded ? t("폴더 접기") : t("폴더 펼치기"), glyph: expanded ? "folder" : "folder-open" }];
  }
  if (kind !== "document") return [];
  return [
    { id: "pin", label: pinLabel(pinned), glyph: "pin" },
    { id: "open", label: t("문서 열기"), glyph: "file-text" },
    { id: "archive", label: t("보관"), glyph: "archive" },
    { id: "copyPath", label: t("경로 복사"), glyph: "copy" },
    { id: "reveal", label: t("탐색기에서 열기"), glyph: "folder-open" },
    { id: "rename", label: t("이름 바꾸기"), glyph: "pencil" },
  ];
}

function addRowPin(row, { pinned, pin }) {
  const isPinned = pinned(row.dataset.path);
  const button = document.createElement("button");
  button.className = "km-row-pin";
  button.type = "button";
  button.tabIndex = -1; // the focused tree row's Tab leads here without adding a stop for every Document
  button.title = pinLabel(isPinned);
  button.setAttribute("aria-label", button.title);
  button.setAttribute("aria-pressed", String(isPinned));
  button.append(icon("pin"));
  button.addEventListener("click", (event) => { event.stopPropagation(); pin(row.dataset.path); });
  row.append(button);
}

const rowOf = (event) => (event.target instanceof Element ? event.target.closest(".km-row[role=treeitem]") : null);
const rowPin = (row) => row.querySelector(".km-row-pin");

function showRowMenu(event, row, actions) {
  const path = row.dataset.path;
  if (!path || event.target.closest(".km-row-menu")) return;
  event.preventDefault();
  const isFolder = row.hasAttribute("aria-expanded");
  const items = rowMenuItems({
    kind: isFolder ? "folder" : "document",
    expanded: row.getAttribute("aria-expanded") === "true",
    pinned: !isFolder && actions.pinned(path),
  });
  const anchor = row.getBoundingClientRect();
  const pointer = event.type === "contextmenu" && (event.clientX || event.clientY);
  const menu = document.createElement("div");
  menu.className = "km-row-menu";
  menu.setAttribute("role", "menu");
  menu.setAttribute("aria-label", row.getAttribute("aria-label"));
  menu.popover = "auto";
  const close = () => { if (menu.matches(":popover-open")) menu.hidePopover(); };
  const buttons = items.map(({ id, label, glyph }) => {
    const button = document.createElement("button");
    button.type = "button";
    button.tabIndex = -1;
    button.className = "km-pop-row";
    button.setAttribute("role", "menuitem");
    button.append(icon(glyph), label);
    button.addEventListener("click", (e) => {
      e.stopPropagation();
      close();
      row.focus({ preventScroll: true });
      actions[id](path);
    });
    return button;
  });
  menu.append(...buttons);
  menu.addEventListener("pointerdown", (e) => { if (e.target === menu) e.preventDefault(); });
  menu.addEventListener("click", (e) => e.stopPropagation());
  menu.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      e.stopPropagation();
      e.preventDefault();
      close();
      row.focus({ preventScroll: true });
      return;
    }
    const next = popMove(e.key, buttons.length, buttons.indexOf(document.activeElement));
    if (next === null) return;
    e.stopPropagation();
    e.preventDefault();
    buttons[next].focus();
  });
  menu.addEventListener("focusout", (e) => { if (!menu.contains(e.relatedTarget)) close(); });
  menu.addEventListener("toggle", () => { if (!menu.matches(":popover-open")) menu.remove(); });
  row.append(menu);
  menu.showPopover();
  const { clientWidth, clientHeight } = document.documentElement;
  menu.style.left = `${Math.max(0, Math.min(pointer ? event.clientX : anchor.left, clientWidth - menu.offsetWidth))}px`;
  menu.style.top = `${Math.max(0, Math.min(pointer ? event.clientY : anchor.bottom, clientHeight - menu.offsetHeight))}px`;
  buttons[0].focus();
}

function wireRowMenu(container, actions) {
  container.oncontextmenu = (event) => {
    const row = rowOf(event);
    if (row) showRowMenu(event, row, actions);
  };
}

// Return true for keys owned by the menu or the trailing button, leaving the row's navigation alone.
function rowActionKey(event, row, actions) {
  if (event.target.closest(".km-row-menu")) return true;
  if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
    showRowMenu(event, row, actions);
    return true;
  }
  const pin = rowPin(row);
  if (event.key === "Tab" && pin) {
    const target = event.target === row && !event.shiftKey ? pin : event.target === pin && event.shiftKey ? row : null;
    if (target) { event.preventDefault(); target.focus(); }
  }
  return event.target === pin;
}

/**
 * Renders `tree.rows()` into `container` as a Finder-style tree (the Mac sidebar rows, FolderBrowserTree.swift):
 * disclosure slot, Lucide glyph, one-line name, no row separators. Keyboard: Up/Down move,
 * Right expands (or enters), Left collapses (or goes to the parent), Return or Space opens.
 * Call again after every tree change; focus stays on the same path.
 * @param {HTMLElement} container
 * @param {FolderTree} tree
 * @param {object} actions Row action callbacks and `pinned(path)`.
 */
export function renderTree(container, tree, actions) {
  const { open, toggle } = actions;
  const focused = document.activeElement;
  const active = container.contains(focused) ? focused.closest(".km-row")?.dataset.path : null;
  const rows = tree.rows();
  const stop = rows.find((r) => r.selected) ?? rows.find((r) => r.kind !== "error");
  container.setAttribute("role", "tree");
  container.replaceChildren(...rows.map((r) => {
    const el = document.createElement("div");
    el.className = r.kind === "error" ? "km-row error" : "km-row";
    el.dataset.path = r.path;
    el.dataset.depth = String(r.depth);
    el.style.setProperty("--depth", String(r.depth));
    const name = document.createElement("span");
    name.className = "km-name";
    if (r.kind === "error") {
      el.setAttribute("role", "none");
      name.textContent = listErrorText(r.name);
      el.append(name);
      return el;
    }
    el.setAttribute("role", "treeitem");
    el.setAttribute("aria-level", String(r.depth + 1));
    el.tabIndex = r === stop ? 0 : -1;
    name.textContent = r.name;
    el.setAttribute("aria-label", r.name);
    name.title = r.path;
    const disc = document.createElement("span");
    disc.className = "km-disc";
    if (r.kind === "folder") {
      el.setAttribute("aria-expanded", String(r.expanded));
      disc.append(icon("chevron-right"));
    } else {
      el.setAttribute("aria-selected", String(r.selected));
    }
    el.append(disc, icon(r.kind === "folder" ? (r.expanded ? "folder-open" : "folder") : "file-text"), name);
    if (r.kind === "document") addRowPin(el, actions);
    return el;
  }));
  const at = (p) => [...container.children].find((c) => c.dataset.path === p);
  // The section rule between root Folders and root Documents (FolderBrowserTree: Divider with sidebarSectionGap above and below).
  const firstDoc = rows.find((r) => r.kind === "document" && r.depth === 0);
  if (firstDoc && rows.some((r) => r.kind === "folder" && r.depth === 0)) {
    const rule = document.createElement("div");
    rule.className = "km-rule";
    rule.setAttribute("role", "separator");
    container.insertBefore(rule, at(firstDoc.path));
  }
  if (active) {
    const row = at(active);
    (focused.classList.contains("km-row-pin") && row ? rowPin(row) : row)?.focus({ preventScroll: true });
  }
  wireRowMenu(container, actions);

  const act = (el) => (el.hasAttribute("aria-expanded") ? toggle : open)(el.dataset.path);
  container.onclick = (e) => { const el = rowOf(e); if (el) act(el); };
  container.onkeydown = (e) => {
    const el = rowOf(e);
    if (!el || e.ctrlKey || e.altKey || e.metaKey) return;
    if (rowActionKey(e, el, actions)) return;
    const items = [...container.children].filter((c) => c.getAttribute("role") === "treeitem");
    const i = items.indexOf(el);
    const go = (n) => { if (n) { n.focus(); e.preventDefault(); } };
    const expanded = el.getAttribute("aria-expanded");
    switch (e.key) {
      case "ArrowDown": go(items[i + 1]); break;
      case "ArrowUp": go(items[i - 1]); break;
      case "ArrowRight":
        e.preventDefault();
        if (expanded === "false") toggle(el.dataset.path);
        else if (expanded === "true" && items[i + 1] && +items[i + 1].dataset.depth > +el.dataset.depth) items[i + 1].focus();
        break;
      case "ArrowLeft":
        e.preventDefault();
        if (expanded === "true") toggle(el.dataset.path);
        else go(items.slice(0, i).reverse().find((n) => +n.dataset.depth < +el.dataset.depth));
        break;
      case "Enter": case " ": e.preventDefault(); act(el); break;
    }
  };
}

// ---- settings queue ----
/**
 * The shell's copy of settings.json. Tauri does not order back-to-back invokes, so every save goes through one
 * promise chain. A save sends what the shell holds when it runs; what Rust returns is what it wrote and replaces
 * the copy, unless the shell changed again meanwhile (the save queued behind carries that change).
 * `load` failing (unreadable file) leaves `defaults` and skips every save: the app starts on the picker,
 * does not crash, and never writes defaults over a settings file it could not read (no backup exists then).
 */
export class SettingsStore {
  value; #load; #save; #chain = Promise.resolve(); #rev = 0; #saved = 0; #loaded = false;
  constructor({ load, save, defaults }) { this.#load = load; this.#save = save; this.value = defaults; }

  async init() {
    try { this.value = await this.#load(); this.#loaded = true; } catch (e) { console.error(e); }
    return this.value;
  }

  /** Resolves when every queued save has settled (window close waits for it). */
  idle() { return this.#chain; }

  /** `fn(settings) -> settings`. Resolves when the save it queued has settled; never rejects. */
  update(fn) {
    this.value = fn(this.value);
    this.#rev++;
    return (this.#chain = this.#chain.then(async () => {
      const rev = this.#rev;
      if (!this.#loaded || rev === this.#saved) return;
      try {
        const written = await this.#save({ ...this.value, recentCount: clampRecentCount(this.value.recentCount) });
        this.#saved = rev;
        if (rev === this.#rev) this.value = written;
      } catch (e) { console.error(e); }
    }));
  }
}

/** A Document renamed inside Kissmark keeps its pin and 최근 row under the new path. */
export function movePath(settings, from, to) {
  const key = normalizePath(from);
  const mv = (r) => (normalizePath(r.path) === key ? { ...r, path: to } : r);
  return { ...settings, pinned: (settings.pinned ?? []).map(mv), recent: (settings.recent ?? []).map(mv) };
}

/**
 * Rows of 고정됨 and 최근 with one `existing()` call; `extra` paths (the open Document) are checked in the same call.
 * `known` maps a normalized path to whether the file exists; a failed call lists nothing and knows nothing.
 * @returns {Promise<{ pinned: {path,title}[], recents: {path,title}[], known: Map<string, boolean> }>}
 */
export async function buildSections(settings, existing, extra = []) {
  const paths = [...new Set([...(settings.pinned ?? []), ...(settings.recent ?? [])].map((r) => r.path).concat(extra))];
  let known = new Map();
  try {
    const flags = paths.length ? await existing(paths) : [];
    known = new Map(paths.map((p, i) => [normalizePath(p), flags[i] === true]));
  } catch { /* hide the rows; the records stay */ }
  const exists = (p) => known.get(normalizePath(p)) === true;
  return { pinned: pinnedRows(settings, exists), recents: recentRows(settings, exists), known };
}

/**
 * 고정됨 and 최근 (the Mac sidebar section headers): an accordion caption row per section,
 * hidden while it has no rows, Document rows under it, a rule after an expanded section. Call again after every change.
 * @param {HTMLElement} container
 * @param {{ sections: { id: string, title: string, rows: { path: string, title: string }[], expanded: boolean }[], selected: string | null }} model
 * @param {object} actions Row action callbacks and `pinned(path)`.
 */
export function renderSections(container, { sections, selected }, actions) {
  const { open, toggle } = actions;
  const focused = document.activeElement;
  const active = container.contains(focused) ? focused.closest(".km-row") : null;
  const sel = selected ? normalizePath(selected) : null;
  const items = [];
  const mk = (cls, key) => {
    const el = document.createElement("div");
    el.className = cls; el.dataset.key = key; el.setAttribute("role", "treeitem"); el.tabIndex = -1;
    items.push(el);
    return el;
  };
  const out = [];
  for (const s of sections) {
    if (!s.rows.length) continue;
    const head = mk("km-row km-section", `s:${s.id}`);
    head.setAttribute("aria-expanded", String(s.expanded));
    const disc = document.createElement("span");
    disc.className = "km-disc";
    disc.append(icon("chevron-right"));
    const label = document.createElement("span");
    label.className = "km-name";
    label.textContent = s.title;
    head.append(disc, label);
    out.push(head);
    if (!s.expanded) continue;
    for (const r of s.rows) {
      const el = mk("km-row", `p:${s.id}:${r.path}`);
      el.dataset.path = r.path;
      el.setAttribute("aria-selected", String(sel !== null && normalizePath(r.path) === sel));
      el.setAttribute("aria-label", r.title);
      const slot = document.createElement("span");
      slot.className = "km-disc";
      const name = document.createElement("span");
      name.className = "km-name";
      name.textContent = r.title;
      name.title = r.path;
      el.append(slot, icon("file-text"), name);
      addRowPin(el, actions);
      out.push(el);
    }
    const rule = document.createElement("div");
    rule.className = "km-rule";
    rule.setAttribute("role", "separator");
    out.push(rule);
  }
  if (items[0]) items[0].tabIndex = 0;
  container.setAttribute("role", "tree");
  container.hidden = out.length === 0;
  container.replaceChildren(...out);
  if (active) {
    const row = items.find((e) => e.dataset.key === active.dataset.key) ?? items[0];
    (focused.classList.contains("km-row-pin") && row ? rowPin(row) ?? row : row)?.focus({ preventScroll: true });
  }
  wireRowMenu(container, actions);

  const act = (el) => (el.classList.contains("km-section") ? toggle(el.dataset.key.slice(2)) : open(el.dataset.path));
  container.onclick = (e) => { const el = rowOf(e); if (el) act(el); };
  container.onkeydown = (e) => {
    const el = rowOf(e);
    if (!el || e.ctrlKey || e.altKey || e.metaKey) return;
    if (rowActionKey(e, el, actions)) return;
    const i = items.indexOf(el);
    const go = (n) => { if (n) { n.focus(); e.preventDefault(); } };
    if (e.key === "ArrowDown") go(items[i + 1]);
    else if (e.key === "ArrowUp") go(items[i - 1]);
    else if (e.key === "Enter" || e.key === " ") { e.preventDefault(); act(el); }
  };
}

/**
 * The sidebar's 문서 검색 field: hidden by default, a capsule like FolderControl with the
 * file-search magnifier at its end. Hiding and revealing keep the typed text. Return or the magnifier submits.
 * @param {{ onInput(query: string): void, onSubmit(query: string): void }} handlers
 * @returns {{ el: HTMLElement, show(on: boolean): void, setQuery(q: string): void, focus(): void }}
 */
export function buildSearchField({ onInput, onSubmit }) {
  const el = document.createElement("div");
  el.id = "sfield";
  el.hidden = true;
  const box = document.createElement("div");
  box.className = "km-sfield";
  const input = document.createElement("input");
  input.type = "text";
  input.placeholder = t("문서 검색…");
  input.setAttribute("aria-label", t("문서 검색"));
  input.spellcheck = false;
  const go = document.createElement("button");
  go.type = "button";
  go.setAttribute("aria-label", t("문서 검색"));
  go.append(icon("file-search"));
  box.append(input, go);
  el.append(box);
  input.addEventListener("input", () => onInput(input.value));
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.isComposing) { e.preventDefault(); onSubmit(input.value); }
  });
  go.addEventListener("click", () => onSubmit(input.value));
  return {
    el,
    show(on) { el.hidden = !on; },
    setQuery(q) { if (input.value !== q) input.value = q; },
    focus() { input.focus(); },
  };
}

/**
 * Rebuilds a Folder's tree while preserving expanded folders; if a newer reload starts before an older one finishes,
 * the older result is discarded so it cannot restore a stale filename or selection.
 */
export function createTreeReloader({ getFolder, listDir, onReloaded }) {
  let seq = 0;
  return async function reloadTree(select = null) {
    const current = getFolder();
    if (!current) return;
    const mySeq = ++seq;
    const root = current.root;
    const open = current.tree.rows().filter((r) => r.kind === "folder" && r.expanded).map((r) => r.path);
    const tree = new FolderTree(root, listDir);
    await tree.toggle(root);
    for (const p of open) await tree.toggle(p);
    const latest = getFolder();
    if (mySeq !== seq || !latest || latest.root !== root) return;
    if (select) tree.select(select);
    latest.tree = tree;
    onReloaded();
  };
}
