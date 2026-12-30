// Shell wiring: Folder, tree, action bar, Document read / edit / 저장, 문서 정보.
// Settings, 고정됨 / 최근 and the pin, 문서 검색 and 문서 내 검색, the Draft and failed-write dialogs,
// window close and the recovery offer live here too.
import "./shell.css";
import { Surface } from "./surface.js";
import { READY_TIMEOUT_SECONDS, SurfaceBridge } from "./surface-bridge.js";
import { DocumentSession, titleFromPath } from "./session.js";
import * as realIpc from "./ipc.js";
import { buildSections, buildSearchField, createTreeReloader, FolderTree, listErrorText, movePath, renderSections, renderTree, SettingsStore } from "./sidebar.js";
import { normalizePath, sanitizeSidebarShortcut, textLintEnabled, togglePin, touchRecent } from "./settings.js";
import { routeKey } from "./keys.js";
import { DocumentZoom } from "./zoom.js";
import { buildActionBar, chooseLayout, icon, isSourceOnly, readTokens, SidebarPresentation } from "./actionbar.js";
import { buildFindBar, FindModel } from "./findbar.js";
import { buildDialog } from "./dialog.js";
import { createExporter } from "./export.js";
import { buildSearchSheet, SearchModel } from "./search.js";
import { createLeave } from "./leave.js";
import { createActionQueue, createTitleFlow } from "./title.js";
import { createDraftLoadingGuard, finishDraftStart, requestNewDocument as requestDraftStart } from "./draft-start.js";
import { mountSettings } from "./settings-window.js";
import { createMirrorQueue, failureNotice, targetName } from "./mirror.js";
import { createNoticeTimer, NOTICE_HIDE_MS } from "./notices.js";
import { applyChrome, documentStyle, effectiveScheme, resolveSystemPalette, setEditorStyle, watchSystemAppearance } from "./style.js";
import { createUpdateChecker, newVersionText, openReleaseFailedText, openReleasePage } from "./update.js";
import { initI18n, t } from "./i18n.js";
import { Review } from "./review.js";
import { ChangeView } from "./seen.js";
import { startDiskWatch, DISK_POLL_MS } from "./disk-watch.js";

// Both Tauri windows use the same bundled entry. Only the main window starts the document shell.
// An unknown asset path answers with index.html, so the editor frame can end up loading this page: a nested shell
// must not start, or its settings load would close the open Document's grant.
if (window === window.top) {
  if (new URLSearchParams(location.search).has("settings")) mountSettings();
  else void mountMain().catch(console.error);
}

async function mountMain() {

const $ = (id) => document.getElementById(id);
const tokens = readTokens();

let folder = null;              // { root, name, tree }
let session = null;             // DocumentSession | null
let shellMode = "read";         // what the editor was last told; the session's mode lags it inside commit()
let viewMode = "render";
let sourceOnly = false;         // the open Document is above the size limit: 코드 보기 only, the toggle is disabled
const changes = new ChangeView(); // 변경 표시 of the open Document (off at open) and the 지난번 본 뒤 바뀐 곳 notice
const sidebarPres = new SidebarPresentation(tokens.autoCollapse);
sidebarPres.update(window.innerWidth);
let relative = null;            // the open Document's path inside the Folder, from the read / create / rename result
let sidebarWidth = tokens.sidebarIdeal;
const clampWidth = (w) => Math.round(Math.min(Math.max(w, tokens.sidebarMin), tokens.sidebarMax));
let readyTimer = null;
const draftGuard = createDraftLoadingGuard({
  docEl: $("doc"),
  mainEl: $("main"),
  focusTitleAtEnd: () => bar.focusTitleAtEnd(),
});

// ---- one queue for every action that can leave or replace the open Document ----
const actionQueue = createActionQueue({ onSettled: () => flow.offerRecovery() });
const serial = actionQueue.serial;
// Waits for what is queued (a rename the title field's blur just scheduled) without joining the queue: a clipboard write
// that hangs on a permission prompt must not hold up every other action.
const afterQueue = actionQueue.afterQueue;

// ---- settings (shape: `Settings` in src-tauri/src/settings.rs): one chained save queue; a failed load starts from these ----
const store = new SettingsStore({
  load: realIpc.loadSettings,
  save: realIpc.saveSettings,
  defaults: {
    version: 1, folder: null, sidebarWidth: tokens.sidebarIdeal, sidebar: { pinnedExpanded: false, recentsExpanded: true },
    recentCount: 8, infoExpanded: true, pinned: [], recent: [],
  },
});
const startupSettings = await store.init();
const language = initI18n(startupSettings.language);
window.__kissmarkLocalization = { language, t };
$("doc").title = t("문서");
$("notice").lastElementChild.textContent = t("확인");
let model = { pinned: [], recents: [] };  // 고정됨 / 최근 rows from the last buildSections
let known = new Map();                    // normalized path -> file exists, same call
let sectionSeq = 0;
const sectionsEl = document.createElement("div");
sectionsEl.id = "sections";
sectionsEl.hidden = true;
$("sidebar").prepend(sectionsEl);

// ---- document info (DocumentEditorScreen.info) ----
const dateFormat = new Intl.DateTimeFormat(language, { dateStyle: "long", timeStyle: "short" });
const date = (ms) => (ms == null ? t("없음") : dateFormat.format(ms));
const SAVE_LABEL = { saved: t("저장됨"), saving: t("저장 중"), failed: t("저장 실패"), unsaved: t("저장 안 됨") };
function info() {
  if (!session) return null;
  if (session.path === null) {
    return { path: t("새 문서"), saveState: "unsaved", saveLabel: SAVE_LABEL.unsaved, modified: date(null), created: date(null), expanded: store.value.infoExpanded };
  }
  const saveState = session.saveError ? "failed" : session.isDirty && session.mode === "edit" ? "saving" : "saved";
  return {
    path: relative ?? session.path, saveState, saveLabel: SAVE_LABEL[saveState],
    modified: date(session.version?.mtimeMs), created: date(session.version?.createdMs), expanded: store.value.infoExpanded,
  };
}

// ---- editor + bridge ----
const surface = new Surface($("doc"));
const zoom = new DocumentZoom(window.localStorage);
surface.setZoom(zoom.level);
function applyZoom(command) {
  if (zoom.perform(command)) surface.setZoom(zoom.level);
}
const edit = () => surface.editor;
const bridge = new SurfaceBridge({
  commands: {
    setMode: (m) => edit()?.setMode(m),
    setViewMode: (m) => edit()?.setViewMode(m),
    setMarkdown: (t) => edit()?.setMarkdown(t),
    setDocumentInfo: (i) => edit()?.setDocumentInfo(i),
    setChanges: (c) => edit()?.setChanges(c),
    setReview: (payload) => edit()?.setReview(payload),
    setStyle: (variables, removed, crossfade) => setEditorStyle($("doc"), variables, removed, crossfade),
  },
  // Order matters: bridge.update({ text }) first, any info push after it, or the info push consumes
  // the pending echo suppression and the next push sends stale text.
  onTextChange: (t) => {
    if (!session) return;
    session.setText(t);
    bridge.update(current(t));
    refresh();
  },
  onError: (message) => {
    if (message) draftGuard.set(false);
    const el = $("doc-error");
    el.textContent = message ?? "";
    el.hidden = !message;
  },
  onReady: () => { draftGuard.set(false); clearTimeout(readyTimer); resendFind(); },
  onReview: (message) => {
    if (message.type === "reviewComplete") { changes.completed(); refresh(); } // Rust stores the text as seen with it
    review.receive(message, reviewText);
  },
  onChangesSeen: changesSeen,
});
const review = new Review({
  ipc: realIpc,
  storage: window.localStorage,
  push: (payload) => bridge.updateReview(payload),
  enqueue: (job) => serial(job)(),
  onError: (kind) => notice(kind === "open" ? t("검토 기록을 불러오지 못했습니다.") : t("검토 기록을 저장하지 못했습니다.")),
  formatDate: (ms) => dateFormat.format(ms),
});
function reviewText() {
  return shellMode === "edit" ? edit()?.getMarkdown() ?? session.text : session.text;
}
const osScheme = matchMedia("(prefers-color-scheme: dark)");
let preferences = {};
let sidebarShortcut = null;
function applyAppearance() {
  const root = document.documentElement;
  const scheme = effectiveScheme(preferences.appearance, osScheme.matches);
  const palette = applyChrome(root, preferences, scheme, resolveSystemPalette(root, scheme));
  bridge.updateStyle(documentStyle(preferences.typography, scheme, palette));
}
osScheme.addEventListener("change", applyAppearance);
window.addEventListener("focus", applyAppearance);
const appVersion = watchSystemAppearance(applyAppearance, window.__TAURI__.window?.getCurrentWindow?.());
const runUpdateCheck = createUpdateChecker();
const current = (text = session.text) => ({ text, mode: shellMode, viewMode });

surface.onMessage = (m) => {
  if (m.type === "infoExpanded") { store.update((s) => ({ ...s, infoExpanded: !!m.expanded })); bridge.updateInfo(info()); return; }
  // A stale id changes nothing. `find` is not a bridge message; it goes to the model,
  // whose newest request `ready` re-sends after every load.
  if (m.type === "find") { if (findModel.receive(m)) findUI.refresh(); return; }
  bridge.receive(m);
};

// What DocumentSession calls around a write: after toRead() resolves the pending `final` text has reached setText.
const editorMode = {
  toRead: async () => { shellMode = "read"; bridge.update(current()); },
  toEdit: async () => { shellMode = "edit"; bridge.update(current()); surface.focus(); },
};
// The session has no change event: after a write or create settles (and the session has taken its result), refresh.
const mirrorQueue = createMirrorQueue(realIpc.mirrorDocument);
const ipc = {
  ...realIpc,
  mirrorDocument: mirrorQueue.enqueue, // returns at once; saves never wait for the mirror
  async writeDocument(...a) {
    try {
      const version = await realIpc.writeDocument(...a);
      // The reader's own save: they have seen this text. Awaited and outside the queue, so a save made while leaving
      // the Document is recorded before the switch.
      if (session?.path === a[0]) await review.markSaved(a[0], a[1]);
      return version;
    } finally { setTimeout(refresh, 0); }
  },
  async createDocument(...a) {
    try {
      const f = await realIpc.createDocument(...a);
      relative = f.relative;
      touch(f.path);
      await review.open(f);
      review.markSeen(f.text);
      return f;
    } finally { setTimeout(() => { reloadTree(session?.path); refresh(); }, 0); }
  },
};

function loadSurface({ holdFocus = false } = {}) {
  draftGuard.set(holdFocus);
  $("doc-error").textContent = "";
  $("doc-error").hidden = true;
  bridge.didStartLoading(viewMode);
  bridge.update(current());
  bridge.updateInfo(info());
  pushChanges();
  $("doc").classList.remove("gone");
  surface.load({ text: session.text, mode: shellMode, viewMode });
  clearTimeout(readyTimer);
  readyTimer = setTimeout(() => bridge.readyTimedOut(), READY_TIMEOUT_SECONDS * 1000);
}

// The baseline lives in the session (the text when 수정 last started, or what the reader last saw); the bridge resends
// it after every load.
function pushChanges() {
  bridge.updateChanges(changes.payload(session));
}

// A normal open: Rust has answered with the text the reader last acknowledged. If the Document differs from it and is
// still on screen in Read Mode, 변경 표시 turns on against that text with the notice card; else this text is the one seen.
function reviewOpened({ path, text, seen }) {
  if (session?.path !== path) return;
  const reading = shellMode === "read" && session.mode === "read" && session.text === text;
  const { baseline, store } = changes.opened({ seen, text, reading, huge: sourceOnly });
  if (baseline != null) { session.setChangeBaseline(baseline); refresh(); }
  else if (store != null) review.markSeen(store);
}

// 본 것으로 표시: the text on screen is the one seen, and the next comparison starts from it.
function changesSeen() {
  if (!session) return;
  const text = reviewText();
  review.markSeen(text);
  session.setChangeBaseline(text);
  changes.acknowledged();
  refresh();
}

async function unload() {
  draftGuard.set(false);
  if (session?.path != null) await ipc.closeDocument();
  review.clear();
  session = null; titleFlow.nextDoc(); shellMode = "read"; viewMode = "render"; sourceOnly = false; changes.reset(); relative = null;
  clearTimeout(readyTimer);
  bridge.didStartLoading();
  $("doc-error").hidden = true;
  $("doc").classList.add("gone");
  $("doc").src = "about:blank";
}

// ---- notices ----
// A success notice hides by itself unless the pointer or the focus is on it; an error stays until dismissed.
const noticeTimer = createNoticeTimer({
  hide: () => { $("notice").hidden = true; },
  isHeld: () => $("notice").contains(document.activeElement) || $("notice").matches(":hover"),
});
function notice(text, ok = false, hideAfter = NOTICE_HIDE_MS) {
  const n = $("notice");
  n.firstElementChild.textContent = text;
  n.setAttribute("role", ok ? "status" : "alert");
  n.classList.toggle("ok", ok);
  n.hidden = false;
  noticeTimer.arm(ok ? hideAfter : 0);
}
$("notice").lastElementChild.addEventListener("click", () => { noticeTimer.cancel(); $("notice").hidden = true; });

let archiveMirrorFailures = null;
function reportMirrorFailures(paths) {
  if (archiveMirrorFailures && Array.isArray(paths)) {
    paths.forEach((path) => archiveMirrorFailures.add(path));
    return;
  }
  const text = failureNotice(paths);
  if (!text) return;
  const n = $("notice");
  // Text nodes only: the update notice keeps a button inside the span, and its label is not part of the message.
  const existing = n.hidden ? "" : [...n.firstElementChild.childNodes].filter((c) => c.nodeType === Node.TEXT_NODE)
    .map((c) => c.textContent).join("").trim();
  if (!existing.split("\n").includes(text)) notice(existing ? `${existing}\n${text}` : text);
}

function showUpdateNotice(version) {
  const n = $("notice");
  if (!n.hidden) return; // Leave any active document notice visible.
  notice(newVersionText(version), true, 10_000); // news, not an error: the neutral status notice
  const action = document.createElement("button");
  action.type = "button";
  action.textContent = t("업데이트");
  action.addEventListener("click", async () => {
    try {
      await openReleasePage();
      if (action.isConnected) n.hidden = true;
    } catch {
      if (action.isConnected) { notice(openReleaseFailedText()); n.lastElementChild.focus(); } // the button is gone: keep focus in the notice
    }
  });
  n.firstElementChild.append(" ", action);
}

async function checkForUpdateAtLaunch() {
  if (!preferences.updates) return; // settings did not load: the user's 업데이트 확인 choice is unknown, so do not ask GitHub
  const result = await runUpdateCheck(await appVersion, preferences.updates.enabled);
  if (result?.latest && preferences.updates?.enabled !== false) showUpdateNotice(result.latest);
}
const READ_ERROR = {
  notUtf8: t("UTF-8 문서만 열 수 있습니다."),
  notFound: t("문서를 찾을 수 없습니다."),
  outsideFolder: t("선택한 폴더 밖의 문서입니다."),
};
const FAIL_REASON = {
  invalidName: t("새 문서 이름을 다시 확인하세요."),
  changedExternally: [t("문서가 Kissmark 밖에서 바뀌었습니다."), t("문서를 다시 열거나, 편집 내용을 다른 곳에 복사해 두세요.")].join(" "),
};
// Why a write failed, for the open session.
function failureText() {
  return FAIL_REASON[session.saveError] ?? t("문서를 저장하지 못했습니다.");
}

// ---- chrome ----
const toggleSidebar = () => { sidebarPres.toggle(); render(); };
const bar = buildActionBar({
  toggleSidebar,
  toggleSearch,
  chooseFolder: serial(chooseFolder),
  rename: (value, doc) => titleFlow.onBlurRename(value, doc),
  onTitleBlur: (value, doc) => titleFlow.onTitleBlur(value, doc),
  onCompositionEnd: (value, doc) => titleFlow.onCompositionEnd(value, doc),
  new: requestNewDocument,
  source: () => { if (!session || sourceOnly) return; viewMode = viewMode === "source" ? "render" : "source"; bridge.update(current()); render(); },
  changes: toggleChanges,
  find: openFind,
  mode: serial(toggleMode),
  pin: serial(pinDocument),
  archive: serial(archiveDocument),
  // 내보내기 reads the open text (unsaved edits included) and changes nothing on disk.
  export: () => { if (session) exporter.open({ markdown: session.text ?? "", title: session.title ?? "" }); },
  copyPath: afterQueue(copyPath), // behind a pending rename: the path is the renamed one
  reveal: afterQueue(revealInExplorer),
  settings: serial(openSettings),
  close: serial(closeDocument),
});
$("app").prepend(bar.el);

function barState() {
  return {
    hasFolder: !!folder, folderName: folder?.name ?? null, hasDocument: !!session, hasFile: session?.path != null, showsChanges: changes.shows,
    canPin: session?.path != null && known.get(normalizePath(session.path)) !== false,
    pinned: session?.path != null && store.value.pinned.some((r) => normalizePath(r.path) === normalizePath(session.path)),
    title: titleFlow.shownTitle(), doc: titleFlow.shownDoc, mode: shellMode, viewMode, sourceOnly, sidebarShown: sidebarPres.isVisible,
    searchShown: searchShown && !!folder, findShown: findModel.isPresented && !!session,
  };
}

function renderEmpty() {
  const el = $("empty");
  el.hidden = !!session;
  if (session) return;
  let glyph, title, body, label, action;
  if (!folder) {
    glyph = "folder-open"; title = t("폴더를 여세요"); body = t("폴더를 고르면 그 안의 Markdown 문서를 볼 수 있습니다.");
    label = t("열기"); action = "folder"; el.dataset.action = "open";
  } else if (folder.tree.rows().length && folder.tree.rows().every((r) => r.kind === "error")) {
    glyph = "folder-open"; title = t("폴더를 열 수 없습니다"); body = listErrorText(folder.tree.rows()[0].name);
    label = t("열기"); action = "folder"; el.dataset.action = "open";
  } else if (!folder.tree.rows().length) {
    glyph = "file-text"; title = t("문서가 없습니다"); body = t("이 폴더에는 Markdown 문서가 없습니다. 새로 만드세요.");
    label = t("새 문서"); action = "plus"; el.dataset.action = "new";
  } else {
    glyph = "file-text"; title = t("문서를 선택하세요"); body = t("폴더 트리에서 Markdown 문서를 고르거나, 새로 만드세요.");
    label = t("새 문서"); action = "plus"; el.dataset.action = "new";
  }
  $("empty-icon").replaceChildren(icon(glyph, "empty"));
  $("empty-icon").firstChild.style.setProperty("--km-i", "var(--km-empty-icon)");
  $("empty-title").textContent = title;
  $("empty-body").textContent = body;
  const b = $("empty-action");
  const text = document.createElement("span");
  text.textContent = label;
  b.replaceChildren(icon(action), text);
}
$("empty-action").addEventListener("click", () => ($("empty").dataset.action === "open" ? serial(chooseFolder) : requestNewDocument)());

// Settings changed: save (chained), then rebuild 고정됨 / 최근 from what Rust actually wrote.
function changeSettings(fn) {
  const done = store.update(fn);
  bar.update(barState());
  return done.then(rebuildSections);
}
const touch = (path) => changeSettings((s) => touchRecent(s, path, Date.now()));

async function rebuildSections() {
  const seq = ++sectionSeq;
  const settings = { ...store.value, recentCount: preferences.recentCount ?? store.value.recentCount };
  const m = await buildSections(settings, realIpc.existing, session?.path != null ? [session.path] : []);
  if (seq !== sectionSeq) return;
  model = m; known = m.known;
  paintSections();
  bar.update(barState());
}

function toggleSection(id) {
  const k = id === "pinned" ? "pinnedExpanded" : "recentsExpanded";
  store.update((s) => ({ ...s, sidebar: { ...s.sidebar, [k]: !s.sidebar[k] } }));
  paintSections();
}

function paintSections() {
  const sb = store.value.sidebar;
  renderSections(sectionsEl, {
    sections: [
      { id: "pinned", title: t("고정됨"), rows: model.pinned, expanded: sb.pinnedExpanded },
      { id: "recents", title: t("최근"), rows: model.recents, expanded: sb.recentsExpanded },
    ],
    selected: session?.path ?? null,
  }, sidebarActions(toggleSection));
}

const rowActions = {
  open: serial(openDocument),
  pin: serial(pinDocument),
  archive: serial(archiveDocument),
  copyPath: afterQueue(copyPath),
  reveal: afterQueue(revealInExplorer),
  rename: serial(async (path) => {
    await openDocument(path);
    if (session?.path == null || normalizePath(session.path) !== normalizePath(path)) return;
    startEdit();
    bar.focusTitle();
  }),
};

function sidebarActions(toggle) {
  const pinned = new Set(store.value.pinned.map((row) => normalizePath(row.path)));
  return { ...rowActions, toggle, pinned: (path) => pinned.has(normalizePath(path)) };
}

function paintTree() {
  if (folder) renderTree($("tree"), folder.tree, sidebarActions(toggleFolder));
  else $("tree").replaceChildren();
}

function renderSidebar() {
  paintSections();
  paintTree();
}

// ---- 문서 검색 (sheet + sidebar field) and 문서 내 검색 (find bar) ----
// Search never changes Markdown, saving state or undo history: the sheet only reads through Rust and opens a
// Document through openDocument; the find bar only calls KissmarkEditor.find (decorations).
let searchQuery = "";     // shared by the sidebar field and the sheet
let searchShown = false;  // the sidebar field's visibility; not persisted
let sheetOpener = null;   // what had the focus before the sheet opened
const listen = window.__TAURI__?.event?.listen;
// Listeners first: the first batch can arrive before `invoke` returns. A failed listen makes every search report it.
const searchEvents = listen
  ? Promise.all([
    listen("search-result", (e) => searchModel.receiveResult(e.payload)),
    listen("search-done", (e) => searchModel.receiveDone(e.payload)),
  ])
  : Promise.resolve();
// Rust emits the full target paths whenever new mirror failures arise (saves, archive and rename included).
void listen?.("mirror-failures", (e) => reportMirrorFailures(e.payload)).catch(console.error);
const searchModel = new SearchModel({
  searchFolder: async (q, id) => { await searchEvents; return realIpc.searchFolder(q, id); },
  cancelSearch: realIpc.cancelSearch,
  onChange: () => sheet.refresh(),
});
const folderRelative = (p) => {
  const r = folder?.root;
  return r && p.toLowerCase().startsWith(r.toLowerCase()) ? p.slice(r.length).replace(/^[\\/]+/, "") : p;
};
const searchField = buildSearchField({
  onInput: (q) => { searchQuery = q; },
  onSubmit: (q) => openSheet(q),
});
$("sidebar").prepend(searchField.el);
const sheet = buildSearchSheet({
  model: searchModel,
  rel: folderRelative,
  open: (path) => { closeSheet(); serial(openDocument)(path); },
  close: () => closeSheet(),
  onQuery: (q) => { searchQuery = q; searchField.setQuery(q); },
});
document.body.append(sheet.el);

// ---- dialogs: one at a time, because every action that can raise one runs through `serial` ----
// 내보내기 goes in first, so a confirm dialog raised while it is up (closing the window) paints above it.
const exporter = createExporter({ host: $("app"), notice });
document.body.append(exporter.el);
const dlg = buildDialog($("app"));
document.body.append(dlg.el);

// The field sits beside the sidebar toggle's magnifier; with the sidebar hidden, the magnifier reveals both.
function toggleSearch() {
  if (!folder) return;
  if (!sidebarPres.isVisible) { sidebarPres.toggle(); searchShown = true; }
  else searchShown = !searchShown;
  render();
  if (searchShown) searchField.focus();
}
function openSheet(query = searchQuery) {
  if (!folder) { notice(t("먼저 Folder를 여세요.")); return; }
  if (sheet.isOpen) { sheet.focus(); return; }
  sheetOpener = document.activeElement;
  searchQuery = query;
  searchField.setQuery(query);
  $("app").inert = true; // modal: the shell behind it takes no focus or clicks
  sheet.show(query);
}
function closeSheet() {
  if (!sheet.isOpen) return false;
  sheet.hide();
  $("app").inert = false;
  if (sheetOpener?.isConnected) sheetOpener.focus();
  sheetOpener = null;
  return true;
}

const findModel = new FindModel();
const findUI = buildFindBar({ model: findModel, send: (req) => sendFind(req), close: () => closeFind() });
$("app").insertBefore(findUI.el, $("body"));
// Only a ready editor can search; `onReady` sends the last request again after every load (DocumentSurfaceView.resendFind).
function sendFind(req) {
  if (!req || !bridge.isReady) return;
  Promise.resolve(edit()?.find?.(req)).catch((e) => console.error(e));
}
function resendFind() { if (findModel.last) sendFind(findModel.last); }
function openFind() {
  if (!session) return;
  sendFind(findModel.present());
  findUI.refresh();
  bar.update(barState());
}
// F3 / Ctrl+G and Shift+F3 / Ctrl+Shift+G: the same step as Return / Shift+Return in the bar, from anywhere.
// Without a query there is nothing to step to: the bar opens (or takes the focus again) instead.
function stepFind(direction) {
  if (!session) return;
  if (!findModel.isPresented || !findModel.query) { openFind(); return; }
  sendFind(direction < 0 ? findModel.previous() : findModel.next());
  findUI.refresh();
}
function closeFind() {
  if (!findModel.isPresented) return false;
  const inBar = findUI.el.contains(document.activeElement);
  sendFind(findModel.close());
  findUI.refresh();
  bar.update(barState());
  if (inBar && session) surface.focus(); // the bar is about to be hidden: the focus goes back to the Document
  return true;
}
// Find belongs to the open Document: it ends with it. The sidebar field belongs to the Folder.
function syncSearch() {
  if (findModel.isPresented && !session) findModel.close();
  findUI.refresh();
  searchField.show(searchShown && !!folder);
}

function render() {
  layout();
  bar.update(barState());
  renderSidebar();
  renderEmpty();
  syncSearch();
}
// Info, bar and the title; no tree rebuild (keeps hover and focus while typing).
function refresh() {
  bridge.updateInfo(info());
  pushChanges();
  bar.update(barState());
}

function layout() {
  const l = chooseLayout(tokens, { windowWidth: window.innerWidth, sidebarShown: sidebarPres.isVisible, sidebarWidth });
  $("body").classList.toggle("sidebar-hidden", !l.sidebar);
  document.documentElement.style.setProperty("--km-sidebar-w", l.sidebar ? `${sidebarWidth}px` : "0px");
  bar.applyLayout({ ...l, sidebarWidth });
}
let resizeTimer = null;
function endResizingSoon() {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => $("body").classList.remove("km-resizing"), 150);
}
window.addEventListener("resize", () => {
  // A window resize never animates.
  $("body").classList.add("km-resizing");
  const was = sidebarPres.isVisible;
  sidebarPres.update(window.innerWidth);
  layout();
  if (sidebarPres.isVisible !== was) bar.update(barState());
  endResizingSoon();
});

// Sidebar resize by the divider's hit zone, clamped to the idiom's limits.
$("divider").addEventListener("pointerdown", (e) => {
  const div = $("divider");
  if (e.button !== 0 || div.classList.contains("drag")) return;
  clearTimeout(resizeTimer); // a pending double-click reset must not end km-resizing mid-drag
  div.setPointerCapture(e.pointerId);
  div.classList.add("drag");
  $("body").classList.add("km-resizing");
  const move = (ev) => { sidebarWidth = clampWidth(ev.clientX); layout(); };
  const up = () => {
    div.classList.remove("drag");
    $("body").classList.remove("km-resizing");
    div.removeEventListener("pointermove", move);
    div.removeEventListener("lostpointercapture", up);
    store.update((s) => ({ ...s, sidebarWidth }));
  };
  div.addEventListener("pointermove", move);
  div.addEventListener("lostpointercapture", up);
});
// Double-click returns to the default width, without a width animation (a drag has none either).
$("divider").addEventListener("dblclick", () => {
  sidebarWidth = tokens.sidebarIdeal;
  $("body").classList.add("km-resizing");
  layout();
  endResizingSoon();
  store.update((s) => ({ ...s, sidebarWidth }));
});

// ---- tree ----
async function toggleFolder(path) {
  await folder.tree.toggle(path);
  renderSidebar();
  renderEmpty();
}

// FolderTree has no reload: rebuild it, re-expanding what was open, to show a new or renamed file.
// Only the latest reload applies to folder.tree so an older reload finishing late never revives a stale filename.
const reloadTree = createTreeReloader({
  getFolder: () => folder,
  listDir: realIpc.listDir,
  onReloaded: () => { renderSidebar(); renderEmpty(); },
});

// ---- actions ----
// Title synchronization, Draft save finalization and doc-bound rename: title.js.
const titleFlow = createTitleFlow({
  session: () => session,
  bar: () => bar,
  leave: () => leave(),
  async renameFile(proposed) {
    const from = session.path;
    const file = await ipc.renameDocument(from, proposed);
    session = DocumentSession.open(file, { ipc, editorMode, changeBaseline: session.changeBaseline });
    relative = file.relative;
    changeSettings((s) => movePath(s, from, file.path));
    await review.open(session);
    // The new name has no stored text yet: while a notice waits it is the baseline, else what is on screen.
    review.markSeen(changes.notice ? session.changeBaseline : session.text);
    await reloadTree(file.path);
  },
  notice,
  failureText,
  refresh,
  render,
  resumeEdit: () => startEdit({ resume: true }),
  onTitleFailure: () => actionQueue.markFailure(),
  serial,
});

// Leaving the open Document, the window close and the recovery offer: leave.js.
const flow = createLeave({
  session: () => session, folder: () => folder, dialog: dlg, ipc: realIpc, notice, refresh,
  updateEditor: () => bridge.update(current()),
  flushPendingComposition: titleFlow.flushPendingComposition,
  flushTitle: titleFlow.flushDraftTitle,
  captureTitle: titleFlow.captureDraftTitle,
  syncTitle: titleFlow.syncDraftTitle,
  beginDraftSave: titleFlow.beginDraftSave,
  finishDraftSave: titleFlow.finishDraftSave,
  shouldBlockLeave: () => actionQueue.isStaleAfterFailure(),
  failReasons: FAIL_REASON, openRecovered,
  settle: () => store.idle(), destroy: async () => { await mirrorQueue.idle(); await win.destroy(); }, serial,
});
const leave = flow.leave;

// An action that left the Document and then aborted puts the user back where they were, as rename() does.
const resume = (wasEditing) => { if (wasEditing) startEdit({ resume: true }); };

// Opens `root` as the Folder (Rust already holds it as the root: pick_folder or the launch-time load_settings).
async function setFolder(root) {
  folder = { root, name: targetName(root), tree: new FolderTree(root, realIpc.listDir) };
  await folder.tree.toggle(root);
  render();
}

async function chooseFolder() {
  const wasEditing = session?.mode === "edit";
  if (!(await leave())) return;
  let picked;
  try { picked = await realIpc.pickFolder(t("폴더 열기")); } catch { notice(t("폴더를 선택하지 못했습니다")); return resume(wasEditing); }
  if (!picked) return resume(wasEditing);
  await unload();
  await setFolder(picked);
  changeSettings((s) => s); // Rust's root changed: the save writes the new `folder`
}

// A different Document owns its own find state: 문서 내 검색 belongs to the focused session.
function resetFind() {
  findModel.close();
  findModel.query = "";
  findUI.refresh();
}

function mayReloadDocument() {
  if (shellMode === "edit" && !session.isDirty) {
    const editor = edit();
    // Leaving edit in the editor synchronously posts an actual pending change.
    // Restore it in the same turn, leaving the shell and session in Edit Mode.
    editor?.setMode("read");
    editor?.setMode("edit");
  }
  const titleField = bar.el.querySelector(".km-title");
  const pendingTitle = !titleField.readOnly && titleField.value !== titleField.dataset.value;
  if (!session.isDirty && !pendingTitle) return true;
  notice(t("저장되지 않은 변경이 있어 새로고침하지 않았습니다."));
  return false;
}

// `outside`: a reload because the file changed on disk (disk-watch.js). It keeps 코드 보기, turns 변경 표시 on with the
// 지난번 본 뒤 바뀐 곳 notice, and the text shown before becomes the baseline (a baseline whose notice still waits stays).
// What the reader last acknowledged is not touched. Every other open asks Rust for it (`reviewOpened`).
// A source-only file (before or after the write) is not tracked: its reload only moves the baseline, as before.
async function openDocument(path, { reload = false, outside = false, load = realIpc.openDocument } = {}) {
  if (reload) {
    if (!mayReloadDocument()) return;
  } else if (load === realIpc.openDocument && session?.path != null) {
    const currentPath = session.path;
    // A saved row may use another spelling. Rust decides whether it resolves to the same file.
    const same = currentPath === path || (normalizePath(currentPath) === normalizePath(path) &&
      (await realIpc.readDocument(path).catch(() => null))?.path === currentPath);
    if (same) {
      await review.open({ path: currentPath, text: reviewText() });
      return;
    }
  }
  const wasEditing = session?.mode === "edit";
  if (!reload && !(await leave())) return;
  if (!reload) resetFind();
  const reloadText = reload ? session.text : null;
  let file;
  try {
    file = await load(path);
  } catch (e) {
    notice(READ_ERROR[e?.code] ?? t("문서를 열지 못했습니다"));
    if (!reload) resume(wasEditing);
    return;
  }
  if (reload) {
    if (!mayReloadDocument()) return;
    if (session.text !== reloadText) {
      notice(t("새로고침하는 동안 편집 내용이 바뀌었습니다."));
      return;
    }
    if (outside && file.text === reloadText) { session.version = file.version; return; } // touched, not changed
    if (!outside) resetFind();
  }
  const kept = reload && outside
    ? { viewMode, baseline: changes.reloadedOutside({ baseline: session.changeBaseline, shown: reloadText, huge: sourceOnly || isSourceOnly(file.text) }) } : null;
  if (!kept) changes.reset();
  session = DocumentSession.open(file, { ipc, editorMode, changeBaseline: kept?.baseline }); titleFlow.nextDoc();
  relative = file.relative;
  sourceOnly = isSourceOnly(file.text);
  shellMode = "read"; viewMode = sourceOnly ? "source" : (kept?.viewMode ?? "render");
  folder?.tree.select(path); // a pinned Document outside the Folder has no tree row
  const pendingReview = review.open(session, kept ? undefined : { onOpened: reviewOpened });
  loadSurface();
  render();
  touch(file.path);
  await pendingReview;
}

function reloadDocument() {
  if (session?.path != null) return openDocument(session.path, { reload: true });
}

// An outside write (an agent rewriting the open file) shows without Ctrl+R in Read Mode with nothing unsaved. While
// editing the user's text stays: one notice per write, and the next save reports the conflict as before.
startDiskWatch({
  current: () => session?.path == null ? null
    : { path: session.path, version: session.version, editing: shellMode === "edit", dirty: session.isDirty, saving: session.isSaving },
  version: realIpc.documentVersion,
  reload: serial(() => {
    if (session?.path != null && shellMode === "read" && !session.isDirty) {
      return openDocument(session.path, { reload: true, outside: true });
    }
  }),
  notify: () => notice(t("다른 곳에서 이 문서가 바뀌었습니다. 수정 중이어서 화면을 새로고침하지 않았습니다.")),
});
// An agent's reply to a comment shows on the card, also in Edit Mode. Only the card is redrawn.
setInterval(() => review.refresh(), DISK_POLL_MS);

const queuedNewDocument = serial(newDocument);
function requestNewDocument() {
  return requestDraftStart({
    hasFolder: !!folder,
    session,
    getShellMode: () => shellMode,
    setShellMode: (mode) => { shellMode = mode; },
    updateBridge: () => bridge.update(current()),
    enqueue: queuedNewDocument,
  });
}

async function newDocument() {
  if (!folder) { notice(t("먼저 Folder를 여세요.")); return; }
  if (!(await leave())) {
    if (session?.mode === "edit" && shellMode !== "edit") {
      shellMode = "edit";
      bridge.update(current());
      refresh();
    }
    return;
  }
  const hadFile = session?.path != null;
  review.clear();
  resetFind();
  session = DocumentSession.draft({ ipc, editorMode, dir: folder.root }); titleFlow.nextDoc();
  relative = null;
  sourceOnly = false; changes.reset();
  shellMode = "edit"; viewMode = "render";
  folder.tree.select(null);
  loadSurface({ holdFocus: "hold" });
  render();
  bar.focusTitle();
  await finishDraftStart({ hadFile, closeDocument: () => ipc.closeDocument(), reloadTree });
}

// A Draft in Edit Mode that keeps the leftover's file as its mirror. Its 저장 creates a new Document in the Folder
// root; it never writes to the original path.
async function openRecovered(r) {
  const hadFile = session?.path != null;
  review.clear();
  resetFind();
  const title = r.originalPath ? titleFromPath(r.originalPath) : undefined;
  session = DocumentSession.draft({ ipc, editorMode, dir: folder.root, title, id: r.id, text: r.text, originalPath: r.originalPath, recovered: true }); titleFlow.nextDoc();
  relative = null;
  sourceOnly = false; changes.reset();
  shellMode = "edit"; viewMode = "render";
  folder.tree.select(null);
  loadSurface({ holdFocus: "focus-title" });
  render();
  notice(r.originalPath
    ? t("복구한 내용입니다. 원래 문서: %@ 저장하면 폴더에 새 문서로 만들어집니다.", r.originalPath)
    : t("복구한 내용입니다. 저장하면 폴더에 새 문서로 만들어집니다."));
  await finishDraftStart({ hadFile, closeDocument: () => ipc.closeDocument(), reloadTree });
}

async function closeDocument() {
  if (!session || !(await leave())) return;
  if (session.path != null) await mirrorQueue.idle(session.path);
  await unload();
  await reloadTree(null);
  render();
}

// 수정: the focus is still on the shell, so it moves into the editor frame.
function startEdit(opts) {
  if (!session || session.mode === "edit") return;
  session.edit(opts);
  changes.editing();
  shellMode = "edit";
  bridge.update(current());
  surface.focus();
  refresh();
}

async function toggleMode() {
  if (!session) return;
  if (session.mode === "edit") await titleFlow.doSave();
  else startEdit();
}

// 변경 표시: the baseline is the session's; only the on/off state is the shell's.
function toggleChanges() {
  if (!session) return;
  changes.toggle();
  refresh();
}

async function archiveDocument(path = session?.path) {
  let active = false;
  let wasEditing = false;
  const mirrorFailures = new Set();
  archiveMirrorFailures = mirrorFailures;
  try {
    const openPath = session?.path;
    if (session?.mode === "edit" && path != null && openPath != null && path !== openPath
        && normalizePath(path) === normalizePath(openPath)) {
      path = await realIpc.archiveSource(path);
    }
    active = !!session && path === openPath;
    wasEditing = active && session.mode === "edit";
    if (active && (wasEditing || path === null)) {
      if (!(await titleFlow.saveActive())) return;
      path = session.path;
    }
    if (active && titleFlow.hasPendingComposition()) {
      if (!(await titleFlow.flushPendingComposition())) { render(); return; }
      path = session.path;
    }
    if (path == null) return;
    let copied = await realIpc.archiveDocument(path);
    if (copied === null) {
      if (!(await realIpc.pickArchiveFolder(t("보관 폴더 선택")))) return;
      copied = await realIpc.archiveDocument(path);
      if (copied === null) { notice(t("보관 폴더를 찾을 수 없습니다.")); return; }
    }
    if (folder && normalizePath(copied).startsWith(normalizePath(folder.root).replace(/\\$/, "") + "\\")) {
      await reloadTree(session?.path);
    }
    notice(t("보관 폴더로 복사했습니다: %@", copied), true);
  } catch {
    notice(t("문서를 보관하지 못했습니다."));
  } finally {
    archiveMirrorFailures = null;
    reportMirrorFailures([...mirrorFailures]);
    if (wasEditing) resume(true);
    if (active) render();
  }
}

// 경로 복사: the Document's file path, and a notice that repeats it (the copy itself is invisible).
async function copyPath(path = session?.path) {
  if (path == null) return;
  try {
    await navigator.clipboard.writeText(path);
    notice(t("클립보드에 복사했습니다: %@", path), true);
  } catch {
    notice(t("경로를 복사하지 못했습니다."));
  }
}

// 탐색기에서 열기: Rust checks the path against the open Folder and the pinned Documents.
async function revealInExplorer(path = session?.path) {
  if (path == null) return;
  try {
    await window.__TAURI__.core.invoke("reveal_in_explorer", { path });
  } catch {
    notice(t("탐색기에서 열지 못했습니다."));
  }
}

// ---- keys: one capture-phase handler on the shell window and on every editor frame ----
async function openSettings() {
  try {
    await preferencesEvents;
    await window.__TAURI__.core.invoke("open_settings");
  } catch {
    notice(t("설정을 열지 못했습니다."));
  }
}

const KEY_ACTIONS = {
  openFolder: serial(chooseFolder),
  newDocument: requestNewDocument,
  edit: serial(async () => startEdit()),
  save: serial(titleFlow.doSave),
  find: openFind,
  findNext: () => stepFind(1),
  findPrevious: () => stepFind(-1),
  searchFolder: () => openSheet(),
  zoomIn: () => applyZoom("zoomIn"),
  zoomOut: () => applyZoom("zoomOut"),
  actualSize: () => applyZoom("actualSize"),
  toggleChanges,
  toggleSidebar,
  cleanTypography: () => { if (textLintEnabled(preferences)) edit()?.cleanTypography(); },
  reloadDocument: serial(reloadDocument),
  openSettings: serial(openSettings),
};
function onKey(e) {
  const escape = e.key === "Escape" && !e.isComposing;
  if (dlg.isOpen) { dlg.handleKey(e); return; } // modal: nothing else sees a key while it is up
  if (exporter.isOpen) { exporter.handleKey(e); return; }
  if (sheet.isOpen) { // modal: only Escape and Ctrl+Shift+F mean anything while it is up
    if (escape) { e.preventDefault(); closeSheet(); }
    else if (routeKey(e, shellMode) === "searchFolder") { e.preventDefault(); sheet.focus(); }
    return;
  }
  // A row menu, the › popover and the title field take their own Escape; the find bar waits for the next one.
  if (escape && e.target.closest?.(".km-row-menu, #pop, .km-title")) return;
  // Escape closes the find bar wherever the focus is, the editor frame included.
  if (escape && findModel.isPresented) { e.preventDefault(); closeFind(); return; }
  const action = routeKey(e, shellMode, sidebarShortcut);
  if (!action) return;
  e.preventDefault();
  if (action === "reloadDocument" || action === "toggleSidebar") {
    e.stopPropagation();
    if (e.isComposing) return;
  }
  if (!e.repeat || action === "findNext" || action === "findPrevious") KEY_ACTIONS[action](); // a held F3 keeps stepping
}
window.addEventListener("keydown", onKey, true);
surface.onKeyDown = onKey;

// Shell: no default context menu (the editor frame's own rule lives in bridge-shim.js).
window.addEventListener("contextmenu", (e) => e.preventDefault(), true);
window.addEventListener("blur", () => document.querySelector(".km-row-menu:popover-open")?.hidePopover());

// Close (X, Alt+F4) runs through leave.js, then destroys the window (needs core:window:allow-destroy). A Draft's text
// and a failed write's text are mirrored, at most 400 ms behind.
const win = window.__TAURI__?.window?.getCurrentWindow();
win?.onCloseRequested(flow.requestClose);

// Test hooks for the CDP checks on Windows. tauri.conf.json builds with __KM_DEBUG__=false, so the release bundle holds
// `if (false) window.__kmShell = ...` (dead code, never runs); `tauri build --debug --config src-tauri/tauri.debug.conf.json`
// defines it true. Undefined (plain `npm run build:ui`, node tests) also leaves window.__kmShell unset.
if (typeof __KM_DEBUG__ !== "undefined" && __KM_DEBUG__) window.__kmShell = {
  bridge, surface, ipc, session: () => session, folder: () => folder, mode: () => shellMode,
  store: () => store.value, find: findModel, sheet, dialog: dlg,
  /** For scripts/e2e.mjs: what Settings last sent, the Document zoom, and the sidebar the layout uses. */
  preferences: () => preferences, zoom: () => zoom.level, sidebar: () => ({ shown: sidebarPres.isVisible, width: sidebarWidth }),
  /** Resolves when every queued shell action (open, save, rename, close) has settled. */
  idle: () => actionQueue.queue,
  enqueue: (fn) => serial(fn)(),
  leftovers: () => flow.leftovers,
  offerRecovery: serial(() => {}),
};

const preferencesEvents = listen?.("preferences-changed", ({ payload }) => {
  const rebuild = preferences.recentCount !== payload.recentCount;
  preferences = payload;
  sidebarShortcut = sanitizeSidebarShortcut(payload.sidebarShortcut);
  applyAppearance();
  if (rebuild) void rebuildSections();
});

// Launch: settings first. A saved Folder reopens; null (or one that is gone) shows the picker.
// The sidebar width is applied while `km-resizing` still holds, so it does not animate. Every action queues behind it.
async function launch(s) {
  try {
    preferences = s;
    sidebarShortcut = sanitizeSidebarShortcut(s.sidebarShortcut);
    applyAppearance();
    void checkForUpdateAtLaunch();
    const w = Number(s.sidebarWidth);
    sidebarWidth = Number.isFinite(w) ? clampWidth(w) : tokens.sidebarIdeal;
    if (s.folder) await setFolder(s.folder);
    flow.leftovers = await realIpc.listDraftRecovery().catch(() => []);
  } finally {
    render();
    requestAnimationFrame(() => $("body").classList.remove("km-resizing"));
  }
  await rebuildSections();
}
layout();
bar.update(barState());
serial(launch)(startupSettings);

// One immediate drain covers a request received before the shell subscribed.
const onExternalOpen = serial(() => realIpc.dispatchExternalOpen(
  (path, load) => openDocument(path, { load }),
  (path, commit) => review.addIncoming(path, reviewText, commit),
));
void listen?.("external-open", onExternalOpen).then(onExternalOpen).catch(console.error);

// 문서 고정: the saved settings decide which rows keep their pin.
async function pinDocument(path = session?.path) {
  if (path == null) return;
  await changeSettings((s) => togglePin(s, path, Date.now()));
  paintTree();
}
}
