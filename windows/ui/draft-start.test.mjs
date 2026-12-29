import { test } from "node:test";
import assert from "node:assert/strict";
import { createDraftLoadingGuard, finishDraftStart, freezeEditorForDraft } from "./draft-start.js";
import { createActionQueue } from "./title.js";
import { DocumentSession } from "./session.js";
import { createLeave } from "./leave.js";
import { SurfaceBridge } from "./surface-bridge.js";

function makeFakeEls() {
  const classes = new Set();
  const listeners = new Map();
  const docEl = {
    classList: {
      toggle(name, force) {
        const on = force === undefined ? !classes.has(name) : !!force;
        if (on) classes.add(name);
        else classes.delete(name);
      },
      contains(name) { return classes.has(name); },
    },
  };
  const mainEl = {
    addEventListener(type, fn) { listeners.set(type, fn); },
    fireMouseDown(init = {}) {
      const event = { target: mainEl, button: 0, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, ...init };
      listeners.get("mousedown")?.(event);
      return event;
    },
  };
  return { docEl, mainEl };
}

test("createDraftLoadingGuard: hold blocks mousedown without focusing title; focus-title focuses on left click only", () => {
  const { docEl, mainEl } = makeFakeEls();
  let focused = 0;
  const guard = createDraftLoadingGuard({ docEl, mainEl, focusTitleAtEnd: () => { focused++; } });

  assert.equal(guard.mode, null);
  assert.equal(docEl.classList.contains("draft-loading"), false);
  assert.equal(mainEl.fireMouseDown().defaultPrevented, false);
  assert.equal(focused, 0);

  guard.set(true);
  assert.equal(guard.mode, "hold");
  assert.equal(docEl.classList.contains("draft-loading"), true);
  assert.equal(mainEl.fireMouseDown().defaultPrevented, true);
  assert.equal(focused, 0);

  guard.set("focus-title");
  assert.equal(guard.mode, "focus-title");
  assert.equal(docEl.classList.contains("draft-loading"), true);

  // Left click on #main prevents blur and focuses title at end.
  assert.equal(mainEl.fireMouseDown({ button: 0 }).defaultPrevented, true);
  assert.equal(focused, 1);

  // Right click prevents default without focusing title.
  assert.equal(mainEl.fireMouseDown({ button: 2 }).defaultPrevented, true);
  assert.equal(focused, 1);

  // Clicks on children (e.g. #notice) are untouched.
  const child = {};
  assert.equal(mainEl.fireMouseDown({ target: child }).defaultPrevented, false);
  assert.equal(focused, 1);

  // Clearing (ready, error, timeout, open, close) removes the class and unblocks clicks.
  guard.set(false);
  assert.equal(guard.mode, null);
  assert.equal(docEl.classList.contains("draft-loading"), false);
  assert.equal(mainEl.fireMouseDown().defaultPrevented, false);
  assert.equal(focused, 1);
});

test("finishDraftStart: closes previous file before reloadTree and before any queued serial action", async () => {
  const events = [];
  let releaseClose;
  const closeGate = new Promise((r) => { releaseClose = r; });
  const queue = createActionQueue({ onError: (e) => { throw e; } });

  const startDraft = queue.serial(async () => {
    events.push("draft-active");
    await finishDraftStart({
      hadFile: true,
      closeDocument: async () => {
        events.push("close-start");
        await closeGate;
        events.push("close-done");
      },
      reloadTree: async (sel) => {
        events.push(`reload:${sel}`);
      },
    });
  });

  const openNext = queue.serial(async () => {
    events.push("open-next");
  });

  const p1 = startDraft();
  const p2 = openNext();
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(events, ["draft-active", "close-start"], "Draft is active while closeDocument is still pending; next action waits");

  releaseClose();
  await Promise.all([p1, p2]);
  assert.deepEqual(events, ["draft-active", "close-start", "close-done", "reload:null", "open-next"]);
});

test("finishDraftStart: skips closeDocument when no previous file was open", async () => {
  const events = [];
  await finishDraftStart({
    hadFile: false,
    closeDocument: async () => { events.push("close"); },
    reloadTree: async (sel) => { events.push(`reload:${sel}`); },
  });
  assert.deepEqual(events, ["reload:null"]);
});

test("finishDraftStart: a closeDocument failure still reloads the tree and keeps the serial queue running", async () => {
  const events = [];
  const errors = [];
  const queue = createActionQueue({ onError: (e) => { throw e; } });

  const startDraft = queue.serial(async () => {
    events.push("draft-active");
    await finishDraftStart({
      hadFile: true,
      closeDocument: async () => {
        events.push("close-fail");
        throw new Error("ipc failed");
      },
      reloadTree: async (sel) => { events.push(`reload:${sel}`); },
      onCloseError: (e) => { errors.push(e.message); },
    });
  });

  const saveDraft = queue.serial(async () => {
    events.push("save-draft");
  });

  await Promise.all([startDraft(), saveDraft()]);
  assert.deepEqual(errors, ["ipc failed"]);
  assert.deepEqual(events, ["draft-active", "close-fail", "reload:null", "save-draft"]);
});

test("freezeEditorForDraft: synchronously blocks post-Ctrl+N edits while queue is busy and preserves pre-Ctrl+N edits", async () => {
  const written = [];
  let shellMode = "read";
  let editorEditable = false;
  let editorText = "# Source\n";
  let session = null;

  const bridge = new SurfaceBridge({
    commands: {
      setMode(m) {
        if (editorEditable && m === "read") {
          editorEditable = false;
          // Mirror bridge-shim.js contract: setMode("read") synchronously posts the final text.
          bridge.receive({ type: "change", markdown: editorText, final: true });
        } else {
          editorEditable = m === "edit";
        }
      },
      setViewMode() {}, setMarkdown() {}, setDocumentInfo() {}, setChanges() {}, setReview() {}, setStyle() {},
    },
    onTextChange: (t) => { session?.setText(t); bridge.update({ text: t, mode: shellMode, viewMode: "render" }); },
    onError() {}, onReady() {},
  });
  bridge.receive({ type: "ready", markdown: editorText, mode: "read" });
  const editorMode = {
    toRead: async () => { shellMode = "read"; bridge.update({ text: session.text, mode: shellMode, viewMode: "render" }); },
    toEdit: async () => { shellMode = "edit"; bridge.update({ text: session.text, mode: shellMode, viewMode: "render" }); },
  };
  const ipc = {
    writeDocument: async (path, text) => { written.push({ path, text }); return { mtimeMs: 2, size: text.length }; },
    createDocument: async () => { throw new Error("unused"); },
    saveDraftRecovery: async () => {},
    deleteDraftRecovery: async () => {},
    closeDocument: async () => {},
  };
  const q = createActionQueue({ onError: (e) => { throw e; } });
  const flow = createLeave({
    session: () => session, folder: () => ({ root: "/f" }),
    dialog: { ask: async () => "cancel", cancel() {} }, ipc, notice() {}, refresh() {}, updateEditor() {},
    failReasons: {}, openRecovered: async () => {}, settle: async () => {}, destroy: async () => {}, serial: q.serial,
  });

  // Case 1: Clean Edit Mode + busy queue -> post-Ctrl+N typing never enters source.md, no write occurs.
  session = DocumentSession.open({ path: "/f/source.md", text: "# Source\n", bom: false, version: { mtimeMs: 1, size: 9 } }, { ipc, editorMode });
  session.edit(); shellMode = "edit"; bridge.update({ text: session.text, mode: "edit", viewMode: "render" });
  assert.equal(editorEditable, true);

  let release1;
  const gate1 = new Promise((r) => { release1 = r; });
  const pBusy1 = q.serial(() => gate1)();
  const froze1 = freezeEditorForDraft({
    hasFolder: true, session, getShellMode: () => shellMode,
    setShellMode: (m) => { shellMode = m; },
    updateBridge: () => bridge.update({ text: session.text, mode: shellMode, viewMode: "render" }),
  });
  assert.equal(froze1, true);
  assert.equal(editorEditable, false, "editor is read-only synchronously on Ctrl+N");
  const pNew1 = q.serial(async () => {
    if (!(await flow.leave())) return;
    const hadFile = session?.path != null;
    session = DocumentSession.draft({ ipc, editorMode, dir: "/f" });
    shellMode = "edit";
    await finishDraftStart({ hadFile, closeDocument: ipc.closeDocument, reloadTree: async () => {} });
  })();

  // Typing after Ctrl+N while busy job is still pending: dropped by both read-only editor and bridge.
  bridge.receive({ type: "change", markdown: "# Source\nLEAKED" });
  release1();
  await Promise.all([pBusy1, pNew1]);
  assert.deepEqual(written, [], "clean source.md is never written");

  // Case 2: Dirty Edit Mode + busy queue -> pre-Ctrl+N edit is flushed and saved, post-Ctrl+N edit is blocked.
  editorText = "# Source\n";
  session = DocumentSession.open({ path: "/f/source.md", text: "# Source\n", bom: false, version: { mtimeMs: 1, size: 9 } }, { ipc, editorMode });
  session.edit(); shellMode = "edit"; bridge.update({ text: session.text, mode: "edit", viewMode: "render" });
  // Simulate an unflushed edit typed right before Ctrl+N (still in editor buffer, not yet posted).
  editorText = "# Source\nBEFORE-CTRLN";

  let release2;
  const gate2 = new Promise((r) => { release2 = r; });
  const pBusy2 = q.serial(() => gate2)();
  freezeEditorForDraft({
    hasFolder: true, session, getShellMode: () => shellMode,
    setShellMode: (m) => { shellMode = m; },
    updateBridge: () => bridge.update({ text: session.text, mode: shellMode, viewMode: "render" }),
  });
  const pNew2 = q.serial(async () => {
    if (!(await flow.leave())) return;
    const hadFile = session?.path != null;
    session = DocumentSession.draft({ ipc, editorMode, dir: "/f" });
    shellMode = "edit";
    await finishDraftStart({ hadFile, closeDocument: ipc.closeDocument, reloadTree: async () => {} });
  })();

  bridge.receive({ type: "change", markdown: "# Source\nBEFORE-CTRLN-AFTER-LEAK" });
  release2();
  await Promise.all([pBusy2, pNew2]);
  assert.deepEqual(written, [{ path: "/f/source.md", text: "# Source\nBEFORE-CTRLN" }]);
});
