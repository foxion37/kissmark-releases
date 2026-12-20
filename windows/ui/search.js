// 문서 검색: the Folder search model and the sheet.
// Port of DocumentSearchModel.swift and DocumentSearchSheet.swift for the Folder scope (the only v1 scope).
// Rust streams `search-result` batches and one `search-done`, both tagged with `searchId`; every query change
// cancels the running search and bumps the id, so a slow scan can never put results under a newer query.
// Node can import this file: `document` is only touched inside functions.

import { formatNumber, t } from "./i18n.js";

const nameOf = (p) => p.split(/[\\/]/).pop();

/**
 * @typedef {{ path: string, title: string, snippet: string }} SearchResult
 * phase: "idle" (blank query) | "pending" (typing, debounce not over) | "loading" | "done"
 */
export class SearchModel {
  query = "";
  phase = "idle";
  /** @type {SearchResult[]} */
  results = [];
  /** Paths Rust could not read (a file, or a Folder whose listing failed). */
  failures = [];
  skippedOnline = 0;
  /** Set when the search could not even be started. */
  error = null;
  /** Path of the highlighted result. */
  selection = null;
  #id = 0;
  #io;
  #changed;

  /** @param {{ searchFolder(query: string, id: number): Promise<void>, cancelSearch(id: number): Promise<void>, onChange?: () => void }} o */
  constructor({ searchFolder, cancelSearch, onChange = () => {} }) {
    this.#io = { searchFolder, cancelSearch };
    this.#changed = onChange;
  }

  get id() { return this.#id; }
  get selected() { return this.results.find((r) => r.path === this.selection) ?? null; }

  /** Any input changed: cancel what runs, forget its results. Call `start()` when the typing debounce is over. */
  setQuery(query) {
    this.#stop();
    this.query = query;
    this.results = [];
    this.failures = [];
    this.skippedOnline = 0;
    this.error = null;
    this.selection = null;
    this.phase = query.trim() ? "pending" : "idle";
    this.#changed();
  }

  #stop() {
    if (this.phase === "loading") Promise.resolve(this.#io.cancelSearch(this.#id)).catch(() => {});
    this.#id += 1; // late events of the stopped search carry the old id
  }

  /** The sheet closed: stop the search, keep the query. */
  cancel() {
    this.#stop();
    this.phase = this.query.trim() ? "pending" : "idle";
    this.#changed();
  }

  start() {
    if (this.phase !== "pending") return;
    this.phase = "loading";
    const id = this.#id;
    Promise.resolve(this.#io.searchFolder(this.query.trim(), id)).catch((e) => {
      console.error(e); // Rust's detail stays in the log; the sheet shows localized text
      if (id !== this.#id) return;
      this.phase = "done";
      this.error = t("검색을 시작하지 못했습니다.");
      this.#changed();
    });
    this.#changed();
  }

  /** @returns {boolean} false for an event of an older search */
  receiveResult({ searchId, results }) {
    if (searchId !== this.#id || this.phase !== "loading") return false;
    this.results.push(...results); // in place: the sheet appends rows for the new tail only (a new query gets a new array)
    this.selection ??= this.results[0]?.path ?? null;
    this.#changed();
    return true;
  }

  /** @returns {boolean} false for an event of an older search */
  receiveDone({ searchId, failures, skippedOnline }) {
    if (searchId !== this.#id || this.phase !== "loading") return false;
    this.phase = "done";
    this.failures = failures ?? [];
    this.skippedOnline = skippedOnline ?? 0;
    this.#changed();
    return true;
  }

  moveSelection(offset) {
    if (!this.results.length) return;
    const at = this.results.findIndex((r) => r.path === this.selection);
    const from = at < 0 ? (offset > 0 ? -1 : this.results.length) : at;
    this.selection = this.results[Math.min(Math.max(from + offset, 0), this.results.length - 1)].path;
    this.#changed();
  }

  /**
   * Return in the query field: the highlighted result of the finished search (partial results included), else
   * search now (skips the debounce). Nothing while a search is running.
   * @returns {SearchResult | null} the result to open
   */
  submit() {
    if (this.phase === "done" && this.selected) return this.selected;
    if (this.phase === "done") this.setQuery(this.query);
    this.start();
    return null;
  }
}

/**
 * What the sheet says. Loading, no match, failure and partial failure stay distinct; online-only files are a
 * separate line, never a failure.
 * @returns {{ kind: "idle"|"loading"|"none"|"results"|"failed"|"partial", lines: string[] }}
 */
export function describeSearch(m) {
  const online = m.skippedOnline ? [t("OneDrive에서 내려받지 않은 문서 %lld개는 검색하지 않았습니다.", formatNumber(m.skippedOnline))] : [];
  if (m.phase === "idle") return { kind: "idle", lines: [t("검색어를 입력하세요.")] };
  if (m.phase !== "done") return { kind: "loading", lines: [t("검색 중…")] };
  const count = t("%lld개 결과", formatNumber(m.results.length));
  const failed = m.error != null || m.failures.length > 0;
  const detail = m.error ?? t("읽지 못한 항목 %lld개: %@", formatNumber(m.failures.length), m.failures.slice(0, 3).map(nameOf).join(", "));
  if (failed && !m.results.length) return { kind: "failed", lines: [t("검색하지 못했습니다."), detail, ...online] };
  if (failed) return { kind: "partial", lines: [t("일부 항목을 읽지 못했습니다."), count, detail, ...online] };
  if (!m.results.length) return { kind: "none", lines: [t("일치하는 문서가 없습니다."), ...online] };
  return { kind: "results", lines: [count, ...online] };
}

/**
 * The sheet: a modal dialog over the shell. Return opens the highlighted result, Up and Down move it, a click
 * opens a row at any time (partial results included). Escape is handled by the shell's key handler.
 * @param {{ model: SearchModel, open(path: string): void, close(): void, rel(path: string): string, onQuery(query: string): void, debounceMs?: number }} h
 * @returns {{ el: HTMLElement, show(query: string): void, hide(): void, focus(): void, readonly isOpen: boolean, refresh(): void }}
 */
export function buildSearchSheet({ model, open, close, rel, onQuery, debounceMs = 250 }) {
  const mk = (tag, cls, parent) => { const e = document.createElement(tag); if (cls) e.className = cls; parent?.append(e); return e; };
  const el = mk("div", "");
  el.id = "search-sheet";
  el.hidden = true;
  const panel = mk("div", "km-sheet", el);
  panel.setAttribute("role", "dialog");
  panel.setAttribute("aria-modal", "true");
  panel.setAttribute("aria-label", t("문서 검색"));
  const head = mk("div", "km-sheet-head", panel);
  mk("h2", "", head).textContent = t("문서 검색");
  const closeBtn = mk("button", "km-action", head);
  closeBtn.type = "button";
  closeBtn.textContent = t("닫기");
  closeBtn.addEventListener("click", () => close());
  const input = mk("input", "km-sheet-query", panel);
  input.type = "text";
  input.placeholder = t("제목과 본문 검색");
  input.setAttribute("aria-label", t("제목과 본문 검색"));
  input.spellcheck = false;
  const status = mk("div", "km-sheet-status", panel);
  status.setAttribute("role", "status");
  const list = mk("div", "km-sheet-results", panel);
  list.id = "search-results";
  list.setAttribute("role", "listbox");
  // The focus stays in the field while the arrows move the highlight: the field is a combobox over the list.
  input.setAttribute("role", "combobox");
  input.setAttribute("aria-autocomplete", "list");
  input.setAttribute("aria-controls", list.id);
  input.setAttribute("aria-expanded", "false");
  list.setAttribute("aria-label", t("검색 결과"));

  let timer = null;
  // What the list shows: the results array it was built from, how many of its entries have rows, and the rows by path.
  let shown = null;
  let built = 0;
  let rows = new Map();
  let selectedRow = null;
  let rowId = 0; // never reused, so a new query's rows do not take over an id the field still points at
  const settle = () => { clearTimeout(timer); timer = null; };

  input.addEventListener("input", () => {
    model.setQuery(input.value);
    onQuery(input.value);
    settle();
    if (model.phase === "pending") timer = setTimeout(() => model.start(), debounceMs);
  });
  input.addEventListener("keydown", (e) => {
    if (e.isComposing) return;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      model.moveSelection(e.key === "ArrowDown" ? 1 : -1);
    } else if (e.key === "Enter") {
      e.preventDefault();
      settle();
      const r = model.submit();
      if (r) open(r.path);
    }
  });

  function refresh() {
    const d = describeSearch(model);
    status.replaceChildren(...d.lines.map((t) => { const p = mk("div", ""); p.textContent = t; return p; }));
    status.dataset.kind = d.kind;
    // Rows are appended for new results only (streamed batches); a new results array (new query) starts over. A
    // selection move restyles the old and the new row only.
    if (shown !== model.results) {
      shown = model.results;
      built = 0;
      rows = new Map();
      selectedRow = null;
      list.replaceChildren();
    }
    if (built < shown.length) {
      const frag = document.createDocumentFragment();
      for (const r of shown.slice(built)) {
        const row = mk("div", "km-hit", frag);
        row.id = `search-hit-${rowId++}`;
        row.setAttribute("role", "option");
        row.setAttribute("aria-selected", "false");
        row.dataset.path = r.path;
        mk("div", "km-hit-title", row).textContent = r.title;
        if (r.snippet) mk("div", "km-hit-snippet", row).textContent = r.snippet;
        const path = mk("div", "km-hit-path", row);
        path.textContent = rel(r.path);
        path.title = r.path;
        row.addEventListener("click", () => { model.selection = r.path; open(r.path); });
        rows.set(r.path, row);
      }
      list.append(frag);
      built = shown.length;
    }
    const next = rows.get(model.selection) ?? null;
    if (next !== selectedRow) {
      if (selectedRow) { selectedRow.classList.remove("selected"); selectedRow.setAttribute("aria-selected", "false"); }
      if (next) { next.classList.add("selected"); next.setAttribute("aria-selected", "true"); next.scrollIntoView({ block: "nearest" }); }
      selectedRow = next;
    }
    input.setAttribute("aria-expanded", String(shown.length > 0));
    if (selectedRow) input.setAttribute("aria-activedescendant", selectedRow.id);
    else input.removeAttribute("aria-activedescendant");
  }

  return {
    el,
    get isOpen() { return !el.hidden; },
    refresh,
    show(query) {
      el.hidden = false;
      input.value = query;
      model.setQuery(query);
      settle();
      model.start(); // the sheet opens on a finished search of what was typed, no debounce
      focus();
    },
    hide() { settle(); model.cancel(); el.hidden = true; },
    focus,
  };
  function focus() { input.focus(); input.setSelectionRange(input.value.length, input.value.length); }
}
