// Shell wiring: Folder, tree, action bar, Document read / edit / 저장, 문서 정보.
// Settings, 고정됨 / 최근 and the pin, 문서 검색 and 문서 내 검색, the Draft and failed-write dialogs,
// window close and the recovery offer live here too.
import "./shell.css";
import { Surface } from "./surface.js";
import { SurfaceBridge } from "./surface-bridge.js";
import { DocumentSession } from "./session.js";
import * as realIpc from "./ipc.js";
import { buildSections, buildSearchField, FolderTree, listErrorText, movePath, renderSections, renderTree, SettingsStore } from "./sidebar.js";
import { normalizePath, togglePin, touchRecent } from "./settings.js";
import { routeKey } from "./keys.js";
import { buildActionBar, chooseLayout, icon, isSourceOnly, readTokens, SidebarPresentation } from "./actionbar.js";
import { buildFindBar, FindModel } from "./findbar.js";
import { buildDialog } from "./dialog.js";
import { buildSearchSheet, SearchModel } from "./search.js";
import { createLeave } from "./leave.js";

const $ = (id) => document.getElementById(id);
const tokens = readTokens();
const READY_TIMEOUT_MS = 5000;

let folder = null;              // { root, name, tree }
let session = null;             // DocumentSession | null
let shownDoc = 0;               // bumped when a different Document (or Draft) replaces the open one; not on rename or a Draft save
let shellMode = "read";         // what the editor was last told; the session's mode lags it inside commit()
let viewMode = "render";
let sourceOnly = false;         // the open Document is above the size limit: 코드 보기 only, the toggle is disabled
const sidebarPres = new SidebarPresentation(tokens.autoCollapse);
sidebarPres.update(window.innerWidth);
let relative = null;            // the open Document's path inside the Folder, from the read / create / rename result
let sidebarWidth = tokens.sidebarIdeal;
let readyTimer = null;
const LOG_MAX = 500;
const log = [];                 // editor messages (newest 500), for the CDP checks

// ---- one queue for every action that can leave or replace the open Document ----
let queue = Promise.resolve();
const serial = (fn) => (...a) => (queue = queue.then(() => fn(...a)).then(() => flow.offerRecovery()).catch((e) => console.error(e)));

// ---- settings (shape: `Settings` in src-tauri/src/settings.rs): one chained save queue; a failed load starts from these ----
const store = new SettingsStore({
  load: realIpc.loadSettings,
  save: realIpc.saveSettings,
  defaults: {
    version: 1, folder: null, sidebarWidth: tokens.sidebarIdeal, sidebar: { pinnedExpanded: false, recentsExpanded: true },
    recentCount: 8, infoExpanded: true, pinned: [], recent: [],
  },
});
let model = { pinned: [], recents: [] };  // 고정됨 / 최근 rows from the last buildSections
let known = new Map();                    // normalized path -> file exists, same call
let sectionSeq = 0;
const sectionsEl = document.createElement("div");
sectionsEl.id = "sections";
sectionsEl.hidden = true;
$("sidebar").prepend(sectionsEl);

// ---- document info (DocumentEditorScreen.info) ----
const date = (ms) => (ms == null ? "없음" : new Intl.DateTimeFormat("ko-KR", { dateStyle: "long", timeStyle: "short" }).format(ms));
const SAVE_LABEL = { saved: "저장됨", saving: "저장 중", failed: "저장 실패", unsaved: "저장 안 됨" };
function info() {
  if (!session) return null;
  if (session.path === null) {
    return { path: "새 문서", saveState: "unsaved", saveLabel: SAVE_LABEL.unsaved, modified: "없음", created: "없음", expanded: store.value.infoExpanded };
  }
  const saveState = session.saveError ? "failed" : session.isDirty && session.mode === "edit" ? "saving" : "saved";
  return {
    path: relative ?? session.path, saveState, saveLabel: SAVE_LABEL[saveState],
    modified: date(session.version?.mtimeMs), created: date(session.version?.createdMs), expanded: store.value.infoExpanded,
  };
}

// ---- editor + bridge ----
const surface = new Surface($("doc"));
const edit = () => surface.editor;
const bridge = new SurfaceBridge({
  commands: {
    setMode: (m) => edit()?.setMode(m),
    setViewMode: (m) => edit()?.setViewMode(m),
    setMarkdown: (t) => edit()?.setMarkdown(t),
    setDocumentInfo: (i) => edit()?.setDocumentInfo(i),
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
    const el = $("doc-error");
    el.textContent = message ?? "";
    el.hidden = !message;
  },
  onReady: () => { clearTimeout(readyTimer); resendFind(); },
});
const current = (text = session.text) => ({ text, mode: shellMode, viewMode });

surface.onMessage = (m) => {
  log.push({ t: Math.round(performance.now()), type: m.type, mode: m.mode, final: m.final, len: m.markdown?.length });
  if (log.length > LOG_MAX) log.splice(0, log.length - LOG_MAX);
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
const ipc = {
  ...realIpc,
  async writeDocument(...a) { try { return await realIpc.writeDocument(...a); } finally { setTimeout(refresh, 0); } },
  async createDocument(...a) {
    try { const f = await realIpc.createDocument(...a); relative = f.relative; touch(f.path); return f; }
    finally { setTimeout(() => { reloadTree(session?.path); refresh(); }, 0); }
  },
};

function loadSurface() {
  bridge.didStartLoading(viewMode);
  bridge.update(current());
  bridge.updateInfo(info());
  $("doc").classList.remove("gone");
  surface.load({ text: session.text, mode: shellMode, viewMode });
  clearTimeout(readyTimer);
  readyTimer = setTimeout(() => bridge.readyTimedOut(), READY_TIMEOUT_MS);
}

function unload() {
  session = null; shownDoc++; shellMode = "read"; viewMode = "render"; sourceOnly = false; relative = null;
  clearTimeout(readyTimer);
  bridge.didStartLoading();
  $("doc-error").hidden = true;
  $("doc").classList.add("gone");
  $("doc").src = "about:blank";
}

// ---- notices ----
function notice(text) {
  const n = $("notice");
  n.firstElementChild.textContent = text;
  n.hidden = false;
}
$("notice").lastElementChild.addEventListener("click", () => { $("notice").hidden = true; });
const READ_ERROR = { notUtf8: "UTF-8 문서만 열 수 있습니다.", notFound: "문서를 찾을 수 없습니다.", outsideFolder: "선택한 폴더 밖의 문서입니다." };
const FAIL_REASON = {
  invalidName: "새 문서 이름을 다시 확인하세요.",
  changedExternally: "문서가 Kissmark 밖에서 바뀌었습니다. 문서를 다시 열거나, 편집 내용을 다른 곳에 복사해 두세요.",
};
// Why a write failed, for the open session.
function failureText() {
  return FAIL_REASON[session.saveError] ?? "문서를 저장하지 못했습니다.";
}

// ---- chrome ----
const bar = buildActionBar({
  toggleSidebar: () => { sidebarPres.toggle(); render(); },
  toggleSearch,
  chooseFolder: serial(chooseFolder),
  rename: serial(rename),
  new: serial(newDocument),
  source: () => { if (!session || sourceOnly) return; viewMode = viewMode === "source" ? "render" : "source"; bridge.update(current()); render(); },
  find: openFind,
  mode: serial(toggleMode),
  pin: serial(pinDocument),
  close: serial(closeDocument),
});
$("app").prepend(bar.el);

function barState() {
  return {
    hasFolder: !!folder, folderName: folder?.name ?? null, hasDocument: !!session,
    canPin: session?.path != null && known.get(normalizePath(session.path)) !== false,
    pinned: session?.path != null && store.value.pinned.some((r) => normalizePath(r.path) === normalizePath(session.path)),
    title: session?.title ?? "", doc: shownDoc, mode: shellMode, viewMode, sourceOnly, sidebarShown: sidebarPres.isVisible,
    searchShown: searchShown && !!folder, findShown: findModel.isPresented && !!session,
  };
}

function renderEmpty() {
  const el = $("empty");
  el.hidden = !!session;
  if (session) return;
  let glyph, title, body, label, action;
  if (!folder) {
    glyph = "folder-open"; title = "폴더를 여세요"; body = "폴더를 고르면 그 안의 Markdown 문서를 볼 수 있습니다.";
    label = "열기"; action = "folder"; el.dataset.action = "open";
  } else if (folder.tree.rows().length && folder.tree.rows().every((r) => r.kind === "error")) {
    glyph = "folder-open"; title = "폴더를 열 수 없습니다"; body = listErrorText(folder.tree.rows()[0].name);
    label = "열기"; action = "folder"; el.dataset.action = "open";
  } else if (!folder.tree.rows().length) {
    glyph = "file-text"; title = "문서가 없습니다"; body = "이 폴더에는 Markdown 문서가 없습니다. 새로 만드세요.";
    label = "새 문서"; action = "plus"; el.dataset.action = "new";
  } else {
    glyph = "file-text"; title = "문서를 선택하세요"; body = "폴더 트리에서 Markdown 문서를 고르거나, 새로 만드세요.";
    label = "새 문서"; action = "plus"; el.dataset.action = "new";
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
$("empty-action").addEventListener("click", () => ($("empty").dataset.action === "open" ? serial(chooseFolder) : serial(newDocument))());

// Settings changed: save (chained), then rebuild 고정됨 / 최근 from what Rust actually wrote.
function changeSettings(fn) {
  const done = store.update(fn);
  bar.update(barState());
  return done.then(rebuildSections);
}
const touch = (path) => changeSettings((s) => touchRecent(s, path, Date.now()));

async function rebuildSections() {
  const seq = ++sectionSeq;
  const m = await buildSections(store.value, realIpc.existing, session?.path != null ? [session.path] : []);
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
      { id: "pinned", title: "고정됨", rows: model.pinned, expanded: sb.pinnedExpanded },
      { id: "recents", title: "최근", rows: model.recents, expanded: sb.recentsExpanded },
    ],
    selected: session?.path ?? null,
  }, { open: serial(openDocument), toggle: toggleSection });
}

function renderSidebar() {
  paintSections();
  if (folder) renderTree($("tree"), folder.tree, { open: serial(openDocument), toggle: toggleFolder });
  else $("tree").replaceChildren();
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
  if (!folder) return;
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
  bar.update(barState());
}

function layout() {
  const l = chooseLayout(tokens, { windowWidth: window.innerWidth, sidebarShown: sidebarPres.isVisible, sidebarWidth });
  $("body").classList.toggle("sidebar-hidden", !l.sidebar);
  document.documentElement.style.setProperty("--km-sidebar-w", l.sidebar ? `${sidebarWidth}px` : "0px");
  bar.applyLayout({ ...l, sidebarWidth });
}
let resizeTimer = null;
window.addEventListener("resize", () => {
  // A window resize never animates.
  $("body").classList.add("km-resizing");
  const was = sidebarPres.isVisible;
  sidebarPres.update(window.innerWidth);
  layout();
  if (sidebarPres.isVisible !== was) bar.update(barState());
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => $("body").classList.remove("km-resizing"), 150);
});

// Sidebar resize by the divider's hit zone, clamped to the idiom's limits.
$("divider").addEventListener("pointerdown", (e) => {
  const div = $("divider");
  div.setPointerCapture(e.pointerId);
  div.classList.add("drag");
  $("body").classList.add("km-resizing");
  const move = (ev) => { sidebarWidth = Math.round(Math.min(Math.max(ev.clientX, tokens.sidebarMin), tokens.sidebarMax)); layout(); };
  const up = () => {
    div.classList.remove("drag");
    $("body").classList.remove("km-resizing");
    div.removeEventListener("pointermove", move);
    div.removeEventListener("pointerup", up);
    store.update((s) => ({ ...s, sidebarWidth }));
  };
  div.addEventListener("pointermove", move);
  div.addEventListener("pointerup", up);
});

// ---- tree ----
async function toggleFolder(path) {
  await folder.tree.toggle(path);
  renderSidebar();
  renderEmpty();
}

// FolderTree has no reload: rebuild it, re-expanding what was open, to show a new or renamed file.
async function reloadTree(select = null) {
  if (!folder) return;
  const open = folder.tree.rows().filter((r) => r.kind === "folder" && r.expanded).map((r) => r.path);
  const tree = new FolderTree(folder.root, realIpc.listDir);
  await tree.toggle(folder.root);
  for (const p of open) await tree.toggle(p);
  if (select) tree.select(select);
  folder.tree = tree;
  renderSidebar();
  renderEmpty();
}

// ---- actions ----
// Leaving the open Document, the window close and the recovery offer: leave.js.
const flow = createLeave({
  session: () => session, folder: () => folder, dialog: dlg, ipc: realIpc, notice, refresh,
  updateEditor: () => bridge.update(current()),
  failReasons: FAIL_REASON, openRecovered,
  settle: () => store.idle(), destroy: () => win.destroy(), serial,
});
const leave = flow.leave;

// An action that left the Document and then aborted puts the user back where they were, as rename() does.
const resume = (wasEditing) => { if (wasEditing) startEdit(); };

// Opens `root` as the Folder (Rust already holds it as the root: pick_folder or the launch-time load_settings).
async function setFolder(root) {
  const name = root.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || root;
  folder = { root, name, tree: new FolderTree(root, realIpc.listDir) };
  await folder.tree.toggle(root);
  render();
}

async function chooseFolder() {
  const wasEditing = session?.mode === "edit";
  if (!(await leave())) return;
  let picked;
  try { picked = await realIpc.pickFolder(); } catch { notice("폴더를 선택하지 못했습니다"); return resume(wasEditing); }
  if (!picked) return resume(wasEditing);
  unload();
  await setFolder(picked);
  changeSettings((s) => s); // Rust's root changed: the save writes the new `folder`
}

// A different Document owns its own find state: 문서 내 검색 belongs to the focused session.
function resetFind() {
  findModel.close();
  findModel.query = "";
  findUI.refresh();
}

async function openDocument(path) {
  if (session?.path != null && normalizePath(session.path) === normalizePath(path)) return;
  const wasEditing = session?.mode === "edit";
  if (!(await leave())) return;
  resetFind();
  let file;
  try { file = await realIpc.readDocument(path); } catch (e) { notice(READ_ERROR[e?.code] ?? "문서를 열지 못했습니다."); return resume(wasEditing); }
  session = DocumentSession.open(file, { ipc, editorMode }); shownDoc++;
  relative = file.relative;
  sourceOnly = isSourceOnly(file.text);
  shellMode = "read"; viewMode = sourceOnly ? "source" : "render";
  folder?.tree.select(path); // a pinned Document outside the Folder has no tree row
  loadSurface();
  render();
  touch(file.path);
}

async function newDocument() {
  if (!folder) return;
  if (!(await leave())) return;
  resetFind();
  session = DocumentSession.draft({ ipc, editorMode, dir: folder.root }); shownDoc++;
  sourceOnly = false;
  shellMode = "edit"; viewMode = "render";
  await reloadTree(null);
  loadSurface();
  render();
  bar.focusTitle();
}

// A Draft in Edit Mode that keeps the leftover's file as its mirror. Its 저장 creates a new Document in the Folder
// root; it never writes to the original path.
async function openRecovered(r) {
  resetFind();
  const title = r.originalPath ? r.originalPath.replace(/^.*[\\/]/, "").replace(/\.[^.]*$/, "") : undefined;
  session = DocumentSession.draft({ ipc, editorMode, dir: folder.root, title, id: r.id, text: r.text, originalPath: r.originalPath, recovered: true }); shownDoc++;
  sourceOnly = false;
  shellMode = "edit"; viewMode = "render";
  await reloadTree(null);
  loadSurface();
  render();
  notice(`복구한 내용입니다. ${r.originalPath ? `원래 문서: ${r.originalPath} ` : ""}저장하면 폴더에 새 문서로 만들어집니다.`);
}

async function closeDocument() {
  if (!session || !(await leave())) return;
  unload();
  await reloadTree(null);
  render();
}

// 수정: the focus is still on the shell, so it moves into the editor frame.
function startEdit() {
  if (!session || session.mode === "edit") return;
  session.edit();
  shellMode = "edit";
  bridge.update(current());
  surface.focus();
  refresh();
}

// 저장 returns to Read Mode through commit(); a failed write has already put the editor back in Edit Mode.
async function doSave() {
  if (!session) return;
  if (!(await session.save())) notice(failureText());
  render();
}

async function toggleMode() {
  if (!session) return;
  if (session.mode === "edit") await doSave();
  else startEdit();
}

async function rename(value) {
  if (!session) return;
  const proposed = value.trim();
  if (session.path === null) { session.title = proposed || "제목 없음"; refresh(); return; }
  if (!proposed || proposed === session.title) { refresh(); return; }
  const wasEditing = session.mode === "edit";
  if (!(await leave())) return;
  try {
    const from = session.path;
    const file = await realIpc.renameDocument(from, proposed);
    session = DocumentSession.open(file, { ipc, editorMode });
    relative = file.relative;
    changeSettings((s) => movePath(s, from, file.path));
    await reloadTree(file.path);
  } catch (e) {
    notice(`이름을 바꾸지 못했습니다. ${e?.code === "destinationExists" ? "같은 이름의 문서가 이미 있습니다." : "문서 이름을 다시 확인하세요."}`);
  }
  if (wasEditing) startEdit();
  render();
}

// ---- keys: one capture-phase handler on the shell window and on every editor frame ----
const KEY_ACTIONS = {
  openFolder: serial(chooseFolder),
  newDocument: serial(newDocument),
  edit: serial(async () => startEdit()),
  save: serial(doSave),
  find: openFind,
  searchFolder: () => openSheet(),
};
function onKey(e) {
  const escape = e.key === "Escape" && !e.isComposing;
  if (dlg.isOpen) { dlg.handleKey(e); return; } // modal: nothing else sees a key while it is up
  if (sheet.isOpen) { // modal: only Escape and Ctrl+Shift+F mean anything while it is up
    if (escape) { e.preventDefault(); closeSheet(); }
    else if (routeKey(e, shellMode) === "searchFolder") { e.preventDefault(); sheet.focus(); }
    return;
  }
  // Escape closes the find bar wherever the focus is, the editor frame included.
  if (escape && findModel.isPresented) { e.preventDefault(); closeFind(); return; }
  const action = routeKey(e, shellMode);
  if (!action) return;
  e.preventDefault();
  if (!e.repeat) KEY_ACTIONS[action]();
}
window.addEventListener("keydown", onKey, true);
surface.onKeyDown = onKey;

// Shell: no default context menu (the editor frame's own rule lives in bridge-shim.js).
window.addEventListener("contextmenu", (e) => e.preventDefault(), true);

// Close (X, Alt+F4) runs through leave.js, then destroys the window (needs core:window:allow-destroy). A Draft's text
// and a failed write's text are mirrored, at most 400 ms behind.
const win = window.__TAURI__?.window?.getCurrentWindow();
win?.onCloseRequested(flow.requestClose);

// Test hooks for the CDP checks on Windows. tauri.conf.json builds with __KM_DEBUG__=false, so the release bundle holds
// `if (false) window.__kmShell = ...` (dead code, never runs); `tauri build --debug --config src-tauri/tauri.debug.conf.json`
// defines it true. Undefined (plain `npm run build:ui`, node tests) also leaves window.__kmShell unset.
if (typeof __KM_DEBUG__ !== "undefined" && __KM_DEBUG__) window.__kmShell = {
  log, bridge, surface, session: () => session, folder: () => folder, mode: () => shellMode,
  /** Reloads the open Document with the editor booted in Edit Mode (the `change` after `ready` check). */
  bootEdit() { session.edit(); shellMode = "edit"; loadSurface(); render(); },
  store: () => store.value, sections: () => model, find: findModel, search: searchModel, sheet, dialog: dlg, leftovers: () => flow.leftovers,
};

// Launch: settings first. A saved Folder reopens; null (or one that is gone) shows the picker.
// The sidebar width is applied while `km-resizing` still holds, so it does not animate. Every action queues behind it.
async function launch() {
  try {
    const s = await store.init();
    const w = Number(s.sidebarWidth);
    sidebarWidth = Number.isFinite(w) ? Math.round(Math.min(Math.max(w, tokens.sidebarMin), tokens.sidebarMax)) : tokens.sidebarIdeal;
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
serial(launch)();

// 문서 고정: toggles the open saved Document. Rust may drop a pin it does not allow; the written result decides.
async function pinDocument() {
  if (session?.path == null) return;
  const path = session.path;
  await changeSettings((s) => togglePin(s, path, Date.now()));
}
