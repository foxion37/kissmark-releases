import { mk } from "./dialog.js";
import { t } from "./i18n.js";

// Action bar: the 28 px outlined Lucide buttons in the Mac window toolbar's slot order for v1.
// Tokens come from shell.css; nothing here knows a pixel value. Node can import this file:
// `document` is only touched inside functions.

/** A Lucide glyph as a CSS mask, so it takes currentColor. The SVGs are the ones sync-editor.mjs copies to dist/editor/. */
export function icon(name, cls = "") {
  const s = document.createElement("span");
  s.className = `km-ico ${cls}`.trim();
  s.dataset.glyph = name;
  s.style.setProperty("--km-mask", `url("editor/${name}.svg")`);
  s.setAttribute("aria-hidden", "true");
  return s;
}

/** Reads the layout tokens (px numbers) from the computed style of `el`. */
export function readTokens(el = document.documentElement) {
  const cs = getComputedStyle(el);
  const n = (v) => parseFloat(cs.getPropertyValue(v));
  return {
    btn: n("--km-toolbar-btn"), gap: n("--km-toolbar-gap"), trailing: n("--km-toolbar-trailing"),
    titleMin: n("--km-toolbar-title-min"), titleCompact: n("--km-toolbar-title-compact-min"),
    inset: n("--km-sidebar-inset"), iconLabelGap: n("--km-icon-label-gap"),
    dividerWidth: n("--km-sidebar-divider-w"), dividerInset: n("--km-sidebar-divider-inset"),
    autoCollapse: n("--km-auto-collapse-w"),
    sidebarMin: n("--km-sidebar-min"), sidebarIdeal: n("--km-sidebar-ideal"), sidebarMax: n("--km-sidebar-max"),
  };
}

/** Port of KissmarkMetrics.macHeaderWidth: content width of the bar. `sidebarWidth` null = sidebar hidden. */
export function headerWidth(t, sidebarWidth, titleMin, buttons) {
  const leading = sidebarWidth == null
    ? 2 * t.inset + 2 * t.btn + t.iconLabelGap
    : sidebarWidth + t.dividerWidth + t.dividerInset;
  return leading + titleMin + 2 * t.gap + buttons * t.btn + (buttons - 1) * t.gap + t.trailing;
}

/** The wide bar keeps six primary actions, plus the `>` button (the Mac's `macHeaderPrimaryActionCount`). */
export const PRIMARY_COUNT = 6;

/** Port of KissmarkSidebarPresentation: the width auto-collapse is temporary and never overrides what the user chose. */
export class SidebarPresentation {
  userWantsVisible = true; tempCollapsed = false;
  constructor(autoCollapse) { this.autoCollapse = autoCollapse; }
  get isVisible() { return this.userWantsVisible && !this.tempCollapsed; }
  update(width) { if (width > 0) this.tempCollapsed = this.userWantsVisible && width < this.autoCollapse; }
  toggle() { this.userWantsVisible = !this.isVisible; this.tempCollapsed = false; }
}

/** The wide bar needs the window at least `macHeaderWideWidth` wide; `sidebarShown` is the sidebar's actual visibility. */
export function chooseLayout(t, { windowWidth, sidebarShown, sidebarWidth, primary = PRIMARY_COUNT }) {
  const wide = windowWidth >= headerWidth(t, sidebarShown ? sidebarWidth : null, t.titleMin, primary + 1);
  return { sidebar: sidebarShown, wide };
}

// Slot order of the Mac window toolbar. `bar` = sits in the wide bar (the Mac's `primary` flag).
export const SLOTS = [
  { id: "new", glyph: "plus", bar: true },
  { id: "source", glyph: "code", bar: false },
  { id: "changes", glyph: "diff", bar: false },
  { id: "find", glyph: "search", bar: true },
  { id: "mode", glyph: "pencil", bar: true },
  { id: "pin", glyph: "pin", bar: true },
  { id: "archive", glyph: "archive", bar: false },
  // Windows only: the Mac reaches 내보내기 from its File menu, which Windows has no counterpart of.
  { id: "export", glyph: "share", bar: false, windowsOnly: true },
  { id: "copyPath", glyph: "copy", bar: true },
  { id: "reveal", glyph: "folder-open", bar: true },
  { id: "settings", glyph: "settings", bar: false },
  { id: "close", glyph: "x", bar: false },
];

/** A Document above this many UTF-8 bytes opens in 코드 보기 and stays there. The Mac holds the same value (`DocumentSession.sourceOnlyByteLimit`). */
export const SOURCE_ONLY_BYTES = 2 * 1024 * 1024;
export const sourceOnlyHint = () => t("큰 문서는 코드 보기로만 열 수 있습니다");
export const isSourceOnly = (text) => new TextEncoder().encode(text).length > SOURCE_ONLY_BYTES;

/**
 * Shows `text` in the title field. A focused field keeps what the user is typing while the same Document stays open
 * (a refresh, a rename, a Draft saved under another name); when a different Document is shown (`doc` changed), it is
 * overwritten even if focused, so the blur that follows does not rename the new Document with the old field text.
 * @param {{ value: string, dataset: Record<string, string> }} field
 * @param {string} text
 * @param {boolean} focused
 * @param {number|string} doc  identity of the shown Document, changed by the shell when another one replaces it
 */
export function syncTitleField(field, text, focused, doc) {
  const changed = String(doc) !== (field.dataset.doc ?? "");
  field.dataset.doc = String(doc);
  field.dataset.value = text;
  if (!focused || changed) field.value = text;
}

/** Labels, glyph, toggle state and availability of each slot for `s`. Pure. */
export function describeSlots(s) {
  const editing = s.mode === "edit";
  return {
    new: { title: t("새 문서"), glyph: "plus", disabled: !s.hasFolder },
    // A source-only Document keeps the toggle on and disabled; the hint says why.
    source: { title: s.sourceOnly ? sourceOnlyHint() : s.viewMode === "source" ? t("렌더 보기") : t("코드 보기"), glyph: "code", on: s.viewMode === "source", disabled: !s.hasDocument || !!s.sourceOnly },
    changes: { title: t("변경 표시"), glyph: "diff", on: !!s.showsChanges, disabled: !s.hasDocument },
    // 문서 내 검색 needs a Document; `on` while the find bar is open. Pin needs a saved Document that exists.
    find: { title: t("문서 내 검색"), glyph: "search", on: !!s.findShown, disabled: !s.hasDocument },
    mode: { title: editing ? t("저장") : t("수정"), glyph: editing ? "save" : "pencil", on: editing, disabled: !s.hasDocument },
    pin: { title: s.pinned ? t("고정 해제") : t("문서 고정"), glyph: "pin", on: !!s.pinned, disabled: !s.canPin },
    archive: { title: t("보관"), glyph: "archive", disabled: !s.hasDocument },
    export: { title: t("내보내기"), glyph: "share", disabled: !s.hasDocument },
    // A Draft has no file yet: nothing to copy or reveal until its first 저장.
    copyPath: { title: t("경로 복사"), glyph: "copy", disabled: !s.hasFile },
    reveal: { title: t("탐색기에서 열기"), glyph: "folder-open", disabled: !s.hasFile },
    settings: { title: t("설정"), glyph: "settings" },
    close: { title: t("닫기"), glyph: "x", disabled: !s.hasDocument },
  };
}

/** A popover row that carries an on/off state is a checkbox for assistive tech; the drawn check mirrors `aria-checked`. */
export const popRole = (d) => (d.on === undefined ? "menuitem" : "menuitemcheckbox");

/** The menu keys: the enabled row to focus next (`at` = the focused one, -1 for none), or null for any other key. */
export function popMove(key, count, at) {
  if (count < 1) return null;
  switch (key) {
    case "ArrowDown": return (at + 1) % count;
    case "ArrowUp": return at < 1 ? count - 1 : at - 1;
    case "Home": return 0;
    case "End": return count - 1;
    default: return null;
  }
}

/**
 * @param {{ toggleSidebar, toggleSearch, chooseFolder, rename(title: string, doc: (string | null)), onTitleBlur?: (title: string, doc: (string | null)) => (boolean | void), onCompositionEnd?: (title: string, doc: (string | null)) => (boolean | void), new, source, changes, find, mode, pin, archive, export, copyPath, reveal, settings, close }} handlers
 * @returns {{ el: HTMLElement, update(state): void, applyLayout({sidebar: boolean, wide: boolean, sidebarWidth: number}): void, focusTitle(): void, endComposition(): void, titleValue(): string, hasEditedTitle(): boolean, isComposing(): boolean, pendingTitle(): (string | null), syncTitle(text: string, expected?: (string | null)): void }}
 */
export function buildActionBar(handlers) {
  const el = document.createElement("header");
  el.id = "bar";
  const button = (label, glyph, onClick, cls = "km-btn") => {
    const b = mk("button", cls);
    b.type = "button";
    b.setAttribute("aria-label", label);
    b.dataset.hint = label;
    b.append(icon(glyph));
    b.addEventListener("click", onClick);
    return b;
  };

  const lane = mk("div", "km-lane", el);
  const sidebarBtn = button(t("사이드바 숨기기"), "panel-left", () => handlers.toggleSidebar());
  const searchBtn = button(t("문서 검색"), "file-search", () => handlers.toggleSearch());
  // `data-slot` names each control for the E2E run (scripts/e2e.mjs); labels and glyphs change with state and language.
  sidebarBtn.dataset.slot = "sidebar";
  searchBtn.dataset.slot = "search";
  searchBtn.setAttribute("aria-pressed", "false");
  const folderCtl = mk("button", "km-folder-ctl", lane);
  folderCtl.type = "button";
  folderCtl.dataset.hint = t("폴더 선택"); // the Mac's FolderControl hint
  folderCtl.addEventListener("click", () => handlers.chooseFolder());
  const folderName = document.createElement("span");
  folderName.className = "km-name";
  folderCtl.append(icon("folder-open", "lead"), folderName, icon("chevrons-up-down", "switch"));
  lane.prepend(sidebarBtn, searchBtn);

  const main = mk("div", "km-main-bar", el);
  const title = mk("input", "km-title", main);
  title.type = "text";
  title.placeholder = t("문서 없음");
  title.setAttribute("aria-label", t("파일 이름"));
  title.spellcheck = false;
  // Only typing (input) makes the field's text the user's; focusing or blurring alone never does.
  let edited = false;
  let composing = false;
  let wantReadOnly = false;
  let hasFile = false;
  let suppressBlurRename = false;
  let deferredSync = null;
  title.addEventListener("input", () => { edited = true; });
  title.addEventListener("keydown", (e) => {
    if (e.key === "Enter") { e.preventDefault(); title.blur(); }
    else if (e.key === "Escape") { title.value = title.dataset.value ?? ""; edited = false; title.blur(); }
  });
  title.addEventListener("blur", () => {
    const doc = title.dataset.doc ?? null;
    if (wantReadOnly) title.readOnly = true;
    if (suppressBlurRename) { edited = false; return; }
    if (!edited) return;
    edited = false;
    if (handlers.onTitleBlur?.(title.value, doc) === true) return;
    if (title.value !== (title.dataset.value ?? "")) handlers.rename(title.value, doc);
  });
  title.addEventListener("compositionstart", () => { composing = true; });
  title.addEventListener("compositionend", () => {
    composing = false;
    const doc = title.dataset.doc ?? "";
    if (deferredSync) {
      const { expected, text, doc: syncDoc } = deferredSync;
      deferredSync = null;
      if (doc === syncDoc && title.value === expected && title.value !== text) {
        title.value = text;
        edited = false;
      }
    }
    if (wantReadOnly) title.readOnly = true;
    if (handlers.onCompositionEnd?.(title.value, doc) === true) {
      edited = false;
    } else if (hasFile && !title.value.trim() && (title.dataset.value ?? "")) {
      title.value = title.dataset.value ?? "";
      edited = false;
    }
  });

  const cluster = mk("div", "km-cluster", main);
  const buttons = {};
  for (const slot of SLOTS) {
    buttons[slot.id] = button(slot.id, slot.glyph, () => handlers[slot.id]());
    buttons[slot.id].dataset.slot = slot.id;
    cluster.append(buttons[slot.id]);
  }
  const more = button(t("더보기"), "chevron-right", () => togglePopover(), "km-btn more");
  more.dataset.slot = "more";
  more.setAttribute("aria-haspopup", "menu");
  more.setAttribute("aria-expanded", "false");
  cluster.append(more);

  let slots = describeSlots({ hasFolder: false, hasDocument: false, mode: "read", viewMode: "render" });
  let wide = true;
  let pop = null;
  let popSig = "";

  // What the open popover shows; a refresh that leaves it unchanged keeps it open.
  const shown = () => SLOTS.filter((x) => !wide || !x.bar).map((x) => slots[x.id]);
  function closePopover() {
    pop?.remove(); pop = null;
    more.setAttribute("aria-expanded", "false");
    document.removeEventListener("pointerdown", onOutside, true);
    document.removeEventListener("keydown", onPopKey, true);
    window.removeEventListener("blur", closePopover);
  }
  const onOutside = (e) => { if (pop && !pop.contains(e.target) && !more.contains(e.target)) closePopover(); };
  const onPopKey = (e) => {
    if (e.key === "Escape") { closePopover(); more.focus(); return; }
    const rows = [...pop.querySelectorAll("button:not(:disabled)")];
    const to = popMove(e.key, rows.length, rows.indexOf(document.activeElement));
    if (to === null) return;
    e.preventDefault();
    rows[to].focus();
  };

  function togglePopover() {
    if (pop) { closePopover(); return; }
    pop = mk("div", "", document.body);
    pop.id = "pop";
    pop.setAttribute("role", "menu");
    // Wide: only what the bar does not hold. Narrow: every action, in slot order.
    for (const slot of SLOTS.filter((x) => !wide || !x.bar)) {
      const d = slots[slot.id];
      const row = mk("button", "km-pop-row", pop);
      row.type = "button";
      row.dataset.slot = slot.id;
      row.disabled = !!d.disabled;
      row.setAttribute("role", popRole(d));
      if (d.on !== undefined) row.setAttribute("aria-checked", String(!!d.on));
      const name = document.createElement("span");
      name.className = "km-name";
      name.textContent = d.title;
      row.append(icon(d.glyph), name);
      if (d.on) row.append(icon("check"));
      // The row is about to vanish: the focus goes back to ›, and an action that opens a window or moves the focus
      // into the Document (설정, 수정, 새 문서, 문서 내 검색) takes it from there.
      row.addEventListener("click", () => { closePopover(); more.focus(); handlers[slot.id](); });
    }
    const r = more.getBoundingClientRect();
    pop.style.top = `${r.bottom + 4}px`;
    pop.style.right = `${document.documentElement.clientWidth - r.right}px`;
    more.setAttribute("aria-expanded", "true");
    document.addEventListener("pointerdown", onOutside, true);
    document.addEventListener("keydown", onPopKey, true);
    window.addEventListener("blur", closePopover); // the editor iframe taking focus blurs the shell window
    popSig = JSON.stringify(shown());
    pop.querySelector("button:not(:disabled)")?.focus();
  }

  attachHints(el);

  return {
    el,
    update(s) {
      slots = describeSlots(s);
      for (const slot of SLOTS) {
        const d = slots[slot.id], b = buttons[slot.id];
        b.disabled = !!d.disabled;
        b.classList.toggle("active", !!d.on);
        b.setAttribute("aria-label", d.title);
        b.dataset.hint = d.title;
        // Only when the glyph changes: a button rebuilt between mousedown and mouseup (a rename the title field's blur
        // started, say) loses the click, because mousedown and mouseup then land on different nodes.
        if (b.firstChild?.dataset.glyph !== d.glyph) b.replaceChildren(icon(d.glyph));
        if (d.on !== undefined) b.setAttribute("aria-pressed", String(!!d.on));
      }
      folderName.textContent = s.folderName ?? t("폴더 선택");
      folderCtl.setAttribute("aria-label", s.folderName ? t("폴더 %@, 다른 폴더 열기", s.folderName) : t("폴더 선택"));
      const label = s.sidebarShown ? t("사이드바 숨기기") : t("사이드바 보기");
      sidebarBtn.setAttribute("aria-label", label);
      sidebarBtn.setAttribute("aria-pressed", String(!!s.sidebarShown));
      sidebarBtn.dataset.hint = label;
      searchBtn.disabled = !s.hasFolder; // the Folder is the search scope
      searchBtn.classList.toggle("active", !!s.searchShown);
      searchBtn.setAttribute("aria-pressed", String(!!s.searchShown));
      const docChanged = String(s.doc ?? "") !== (title.dataset.doc ?? "");
      title.disabled = !s.hasDocument;
      hasFile = !!s.hasFile;
      wantReadOnly = s.mode !== "edit"; // the Mac's isEditable: mode == .edit
      if (docChanged) {
        edited = false;
        deferredSync = null;
      }
      if (!wantReadOnly || docChanged || title.disabled || !composing || title.readOnly) {
        title.readOnly = wantReadOnly;
      }
      syncTitleField(title, s.title ?? "", (edited || composing) && document.activeElement === title, s.doc ?? "");
      if (pop && JSON.stringify(shown()) !== popSig) closePopover();
    },
    applyLayout(l) {
      if (pop && l.wide !== wide) closePopover();
      wide = l.wide;
      el.classList.toggle("sidebar-hidden", !l.sidebar);
      lane.classList.toggle("sidebar-hidden", !l.sidebar);
      folderCtl.hidden = !l.sidebar; // the lane shrinks to the two toggles alone
      el.classList.toggle("compact", !l.wide);
      if (l.sidebar) lane.style.setProperty("--km-lane-w", `${l.sidebarWidth}px`);
      for (const slot of SLOTS) buttons[slot.id].hidden = !(l.wide && slot.bar);
    },
    focusTitle() { title.focus(); title.select(); },
    endComposition() {
      if (document.activeElement === title) {
        suppressBlurRename = true;
        try { title.blur(); } finally { suppressBlurRename = false; }
      }
      if (wantReadOnly) title.readOnly = true;
    },
    focusTitleAtEnd() {
      if (title.disabled || title.readOnly) return;
      if (document.activeElement === title) return;
      title.focus();
      const end = title.value.length;
      title.setSelectionRange(end, end);
    },
    titleValue() { return title.value; },
    hasEditedTitle() { return edited && document.activeElement === title; },
    isComposing() { return composing; },
    pendingTitle() {
      return !title.disabled && edited && title.value !== (title.dataset.value ?? "") ? title.value : null;
    },
    syncTitle(text, expected = null) {
      const doc = title.dataset.doc ?? "";
      title.dataset.value = text;
      deferredSync = null;
      if (expected !== null && title.value !== expected) return;
      if (composing) {
        if (expected !== null && title.value !== text) deferredSync = { expected, text, doc };
        return;
      }
      edited = false;
      if (title.value === text) return;
      title.value = text;
    },
  };
}

/** macOS-style hover hint: shown after hoverHintDelay (0.1 s), at once when the last one closed under 0.6 s ago. */
function attachHints(root) {
  const hint = document.createElement("div");
  hint.id = "hint";
  hint.setAttribute("aria-hidden", "true");
  document.body.append(hint);
  let timer = null, closedAt = 0;
  const hide = () => {
    clearTimeout(timer);
    if (hint.classList.contains("show")) closedAt = performance.now();
    hint.classList.remove("show");
  };
  root.addEventListener("pointerover", (e) => {
    const t = e.target instanceof Element ? e.target.closest("[data-hint]") : null;
    if (!t) return;
    const show = () => {
      hint.textContent = t.dataset.hint;
      const r = t.getBoundingClientRect();
      const gap = parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--km-hint-gap"));
      hint.style.top = `${r.bottom + gap}px`;
      hint.style.left = "0px";
      const w = hint.offsetWidth;
      hint.style.left = `${Math.max(4, Math.min(r.left + r.width / 2 - w / 2, document.documentElement.clientWidth - w - 4))}px`;
      hint.classList.add("show");
    };
    clearTimeout(timer);
    timer = setTimeout(show, performance.now() - closedAt < 600 ? 0 : 100);
  });
  root.addEventListener("pointerout", (e) => { if (e.target instanceof Element && e.target.closest("[data-hint]")) hide(); });
  root.addEventListener("pointerdown", hide);
}
