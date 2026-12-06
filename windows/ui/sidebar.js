import { icon } from "./actionbar.js";
import { normalizePath, pinnedRows, recentRows } from "./settings.js";

/**
 * @typedef {{ path: string, name: string, kind: "folder"|"document"|"error", depth: number, expanded: boolean, selected: boolean }} Row
 */
const stripExt = (n) => n.replace(/\.(md|markdown)$/i, "");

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

  select(path) { if (path !== this.#root && this.#nodes.has(path)) this.#selected = path; }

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

const LIST_ERROR = { notFound: "폴더를 찾을 수 없습니다", outsideFolder: "열 수 없는 위치입니다" };
export const listErrorText = (code) => LIST_ERROR[code] ?? "목록을 읽지 못했습니다";

/**
 * Renders `tree.rows()` into `container` as a Finder-style tree (the Mac sidebar rows, FolderBrowserTree.swift):
 * disclosure slot, Lucide glyph, one-line name, no row separators. Keyboard: Up/Down move,
 * Right expands (or enters), Left collapses (or goes to the parent), Return or Space opens.
 * Call again after every tree change; focus stays on the same path.
 * @param {HTMLElement} container
 * @param {FolderTree} tree
 * @param {{ open(path: string): void, toggle(path: string): void }} handlers
 */
export function renderTree(container, tree, { open, toggle }) {
  const active = container.contains(document.activeElement) ? document.activeElement.dataset.path : null;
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
  if (active) at(active)?.focus({ preventScroll: true });

  const rowOf = (e) => (e.target instanceof Element ? e.target.closest(".km-row[role=treeitem]") : null);
  const act = (el) => (el.hasAttribute("aria-expanded") ? toggle : open)(el.dataset.path);
  container.onclick = (e) => { const el = rowOf(e); if (el) act(el); };
  container.onkeydown = (e) => {
    const el = rowOf(e);
    if (!el || e.ctrlKey || e.altKey || e.metaKey) return;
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
const DEFAULT_RECENT = 8;
/** Rust rejects a non-integer `recentCount`: an integer in 0..30, the default for anything else. */
export const clampRecentCount = (n) => (Number.isFinite(n) ? Math.min(30, Math.max(0, Math.trunc(n))) : DEFAULT_RECENT);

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
 * @param {{ open(path: string): void, toggle(id: string): void }} handlers
 */
export function renderSections(container, { sections, selected }, { open, toggle }) {
  const active = container.contains(document.activeElement) ? document.activeElement.dataset.key : null;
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
      const slot = document.createElement("span");
      slot.className = "km-disc";
      const name = document.createElement("span");
      name.className = "km-name";
      name.textContent = r.title;
      name.title = r.path;
      el.append(slot, icon("file-text"), name);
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
  if (active) items.find((e) => e.dataset.key === active)?.focus({ preventScroll: true });

  const rowOf = (e) => (e.target instanceof Element ? e.target.closest(".km-row[role=treeitem]") : null);
  const act = (el) => (el.classList.contains("km-section") ? toggle(el.dataset.key.slice(2)) : open(el.dataset.path));
  container.onclick = (e) => { const el = rowOf(e); if (el) act(el); };
  container.onkeydown = (e) => {
    const el = rowOf(e);
    if (!el || e.ctrlKey || e.altKey || e.metaKey) return;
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
  input.placeholder = "문서 검색…";
  input.setAttribute("aria-label", "문서 검색");
  input.spellcheck = false;
  const go = document.createElement("button");
  go.type = "button";
  go.setAttribute("aria-label", "문서 검색");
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
