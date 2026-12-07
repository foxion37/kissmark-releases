// 문서 내 검색: the find model and the bar below the action bar.
// Port of Kissmark/Features/Document/DocumentFindModel.swift and DocumentFindBar.swift. The editor does the
// matching (`KissmarkEditor.find`); nothing here touches the Markdown text. Node can import this file:
// `document` is only touched inside functions.

import { formatNumber, t } from "./i18n.js";

/** Next active index after `step` (wraps both ways); -1 when nothing matches. Same rule as the editor's `stepIndex`. */
export function stepIndex(active, total, step) {
  if (total <= 0) return -1;
  const base = active < 0 ? (step < 0 ? 0 : -1) : active;
  return (((base + step) % total) + total) % total;
}

/**
 * One document's find state. `request(step)` returns the command for `KissmarkEditor.find`; `receive(result)` takes the
 * editor's answer and ignores any whose `id` is not the newest request's.
 * `step`: 0 = search from the first match, 1 / -1 = next / previous (wraps).
 */
export class FindModel {
  query = "";
  caseSensitive = false;
  wholeWord = false;
  regex = false;
  isPresented = false;
  total = 0;
  /** 0-based index of the active match, -1 when there is none. */
  active = -1;
  /** null | "invalid-regex" */
  error = null;
  /** Bumped by `present()` so an already open bar takes the focus again. */
  focusToken = 0;
  #id = 0;
  #last = null;

  /** The newest request, re-sent after every editor `ready` (DocumentSurfaceView.resendFind); null before the first. */
  get last() { return this.#last; }
  get invalidRegex() { return this.error === "invalid-regex"; }

  /** @returns {{id: number, query: string, caseSensitive: boolean, wholeWord: boolean, regex: boolean, step: 0|1|-1}} */
  request(step = 0) {
    // A step moves the shown index at once (the editor wraps the same way); `receive` then confirms it.
    if (step) this.active = stepIndex(this.active, this.total, step);
    return this.#issue(step, this.query);
  }

  #issue(step, query) {
    this.#last = { id: ++this.#id, query, caseSensitive: this.caseSensitive, wholeWord: this.wholeWord, regex: this.regex, step };
    return this.#last;
  }

  #reset() { this.total = 0; this.active = -1; this.error = null; }

  /** Ctrl+F: shows the bar and re-runs a remembered query. Returns the request to send, if any. */
  present() {
    this.isPresented = true;
    this.focusToken += 1;
    return this.query ? this.search() : null;
  }

  /** The query or an option changed: search again from the first match. */
  search() {
    this.#reset();
    return this.request(0);
  }

  next() { return this.#step(1); }
  previous() { return this.#step(-1); }

  #step(direction) {
    if (!this.isPresented) return this.present();
    return this.query ? this.request(direction) : null;
  }

  /** Hides the bar and clears the highlights (an empty query closes find in the editor); the query text stays. */
  close() {
    this.isPresented = false;
    this.#reset();
    return this.#issue(0, "");
  }

  /** @param {{id: number, total: number, active: number, error?: string | null}} result @returns {boolean} false for a stale id */
  receive(result) {
    if (!this.isPresented || result?.id !== this.#id) return false;
    this.total = result.total;
    this.active = result.active >= 0 && result.active < result.total ? result.active : -1;
    this.error = result.error ?? null;
    return true;
  }
}

/** The status next to the query: "", "결과 없음", "n/total" or the regex error. */
export function findStatus(m) {
  if (!m.query) return "";
  if (m.invalidRegex) return t("올바르지 않은 정규식");
  return m.active < 0 ? t("결과 없음") : t("%lld/%lld", formatNumber(m.active + 1), formatNumber(m.total));
}

/**
 * The bar: visible 문서 내 검색 heading, then query + status + 닫기, then Aa / 단어 / .* and 이전 / 다음
 * (two rows, so the query stays usable at the 430 px minimum width). Return = next, Shift+Return = previous;
 * Escape is handled by the shell's key handler, which also sees it while the editor has the focus.
 * @param {{ model: FindModel, send(request: object): void, close(): void }} h
 * @returns {{ el: HTMLElement, refresh(): void, focus(): void }}
 */
export function buildFindBar({ model, send, close }) {
  const mk = (tag, cls, parent) => { const e = document.createElement(tag); if (cls) e.className = cls; parent?.append(e); return e; };
  const el = mk("section", "");
  el.id = "findbar";
  el.hidden = true;
  el.setAttribute("aria-label", t("문서 내 검색"));
  const heading = mk("h2", "km-find-heading", el);
  heading.textContent = t("문서 내 검색");

  const top = mk("div", "km-find-row", el);
  const query = mk("input", "km-find-query", top);
  query.type = "text";
  query.placeholder = t("문서에서 찾기");
  query.setAttribute("aria-label", t("문서에서 찾기"));
  query.spellcheck = false;
  const status = mk("span", "km-find-status", top);
  status.setAttribute("role", "status");
  const closeBtn = mk("button", "km-action", top);
  closeBtn.type = "button";
  closeBtn.textContent = t("닫기");
  closeBtn.setAttribute("aria-label", t("찾기 닫기"));
  closeBtn.addEventListener("click", () => close());

  const opts = mk("div", "km-find-row", el);
  const toggle = (label, aria, key) => {
    const b = mk("button", "km-chip", opts);
    b.type = "button";
    b.textContent = label;
    b.setAttribute("aria-label", aria);
    b.addEventListener("click", () => { model[key] = !model[key]; send(model.search()); refresh(); });
    return [b, key];
  };
  const chips = [toggle("Aa", t("대소문자 구분"), "caseSensitive"), toggle(t("단어"), t("단어 단위"), "wholeWord"), toggle(".*", t("정규식"), "regex")];
  mk("span", "km-find-spacer", opts);
  const prev = mk("button", "km-action", opts);
  prev.type = "button";
  prev.textContent = t("이전");
  prev.setAttribute("aria-label", t("이전 결과"));
  prev.addEventListener("click", () => { send(model.previous()); refresh(); });
  const next = mk("button", "km-action", opts);
  next.type = "button";
  next.textContent = t("다음");
  next.setAttribute("aria-label", t("다음 결과"));
  next.addEventListener("click", () => { send(model.next()); refresh(); });

  query.addEventListener("input", () => { model.query = query.value; send(model.search()); refresh(); });
  query.addEventListener("keydown", (e) => {
    if (e.key !== "Enter" || e.isComposing) return;
    e.preventDefault();
    send(e.shiftKey ? model.previous() : model.next());
    refresh();
  });

  let token = model.focusToken;
  function refresh() {
    el.hidden = !model.isPresented;
    if (document.activeElement !== query) query.value = model.query;
    status.textContent = findStatus(model);
    status.classList.toggle("error", model.invalidRegex);
    for (const [b, key] of chips) { b.classList.toggle("on", model[key]); b.setAttribute("aria-pressed", String(model[key])); }
    prev.disabled = next.disabled = model.total === 0;
    if (model.focusToken !== token) { token = model.focusToken; focus(); }
  }
  function focus() { query.focus(); query.select(); }
  return { el, refresh, focus };
}
