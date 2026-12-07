// Settings › 미러 logic (mirror.js) and the mirror hooks of DocumentSession (copies go out only after a successful write).
import { test, mock, afterEach } from "node:test";
import assert from "node:assert/strict";
import { createMirror, createMirrorQueue, describeMirror, failureNotice, formatTime, reasonText, targetName } from "./mirror.js";
import { DocumentSession } from "./session.js";
import { createLeave } from "./leave.js";
import { formatNumber, t } from "./i18n.js";

const gate = () => { let go; const p = new Promise((r) => (go = r)); return { p, go }; };
const tick = () => new Promise((r) => setImmediate(r));
afterEach(() => mock.timers.reset());

/* ---- settings section ---- */
const at = Date.UTC(2026, 11, 7, 3, 4);
const result = (over = {}) => ({ timeMs: at, sent: 2, skipped: 0, failures: [], ...over });
const target = (path, r = null) => ({ path, result: r });
const state = (...targets) => ({ hasFolder: true, targets });

function controller(api = {}) {
  const calls = { load: 0, pick: 0, remove: [], sendAll: 0 };
  const c = createMirror({
    api: {
      async load() { calls.load++; return state(); },
      async pick() { calls.pick++; return null; },
      async remove(path) { calls.remove.push(path); return state(); },
      async sendAll() { calls.sendAll++; return state(); },
      ...api,
    },
    changed: () => {},
  });
  return { c, calls, view: () => describeMirror(c.model, "en") };
}

test("targets are named by their last folder, also with a trailing separator or a drive root", () => {
  assert.equal(targetName("C:\\Users\\a\\Obsidian Vault"), "Obsidian Vault");
  assert.equal(targetName("C:\\Mirror\\"), "Mirror");
  assert.equal(targetName("D:\\"), "D:");
});

test("every backend reason has its own text; same-name file and external edit are told apart", () => {
  const codes = ["overlap", "unsafePath", "unavailable", "alreadyAdded", "noFolder", "existingFile", "changedExternally", "notUtf8", "readFailed", "writeFailed", "onlineOnlyCopy", "storageFailed"];
  assert.equal(new Set(codes.map((code) => reasonText(code))).size, codes.length);
  assert.notEqual(reasonText("existingFile"), reasonText("changedExternally"));
  assert.equal(reasonText("overlap"), t("미러 폴더가 Folder와 겹칩니다."));
});

test("a target shows its last time, counts, skipped count and each failure with its reason", () => {
  const failures = [{ path: "a.md", code: "existingFile" }, { path: "sub\\b.md", code: "changedExternally" }];
  const m = { loaded: true, loadFailed: null, busy: null, message: null,
    state: state(target("C:\\Mirror A\\", result({ sent: 3, skipped: 1234, failures })), target("D:\\")) };
  const [a, b] = describeMirror(m, "en").targets;
  assert.deepEqual([a.name, a.path], ["Mirror A", "C:\\Mirror A\\"]);
  assert.equal(a.result.failed, true);
  assert.equal(a.result.status, t("실패 %@: %@", formatTime(at, "en"), `${reasonText("existingFile")} ${reasonText("changedExternally")}`));
  assert.equal(a.result.counts, t("보냄 %@, 내려받지 않아 건너뜀 %@, 실패 %@", "3", "1,234", "2"));
  assert.deepEqual(a.result.failures, [
    { path: "a.md", reason: reasonText("existingFile") },
    { path: "sub\\b.md", reason: reasonText("changedExternally") },
  ]);
  assert.equal(b.result, null);
  assert.match(a.removeLabel, /Mirror A/);
});

test("a clean result reads as last written; every failed path remains visible", () => {
  const clean = describeMirror({ loaded: true, busy: null, state: state(target("C:\\M", result())) }, "en").targets[0].result;
  assert.equal(clean.failed, false);
  assert.equal(clean.status, t("마지막으로 쓴 시각 %@", formatTime(at, "en")));
  const many = Array.from({ length: 25 }, (_, i) => ({ path: `${i}.md`, code: "writeFailed" }));
  const failed = describeMirror({ loaded: true, busy: null, state: state(target("C:\\M", result({ failures: many }))) }, "en").targets[0].result;
  assert.deepEqual(failed.failures.map((failure) => failure.path), many.map((failure) => failure.path));
  assert.equal(failed.counts, t("보냄 %@, 내려받지 않아 건너뜀 %@, 실패 %@", "2", "0", "25"));
});

test("a bounded result shows the full failure count and how many were left out of the list", () => {
  const failures = [{ path: "a.md", code: "onlineOnlyCopy" }];
  const r = describeMirror({ loaded: true, busy: null, state: state(target("C:\\M", result({ failures, omittedFailures: 1234 }))) }, "en").targets[0].result;
  assert.equal(r.failed, true);
  assert.equal(r.counts, t("보냄 %@, 내려받지 않아 건너뜀 %@, 실패 %@", "2", "0", "1,235"));
  assert.equal(r.omitted, t("목록에 표시하지 않은 실패 %@건", "1,234"));
  assert.equal(r.failures.length, 1);
  assert.equal(r.failures[0].reason, reasonText("onlineOnlyCopy"));
  const none = describeMirror({ loaded: true, busy: null, state: state(target("C:\\M", result({ omittedFailures: 0 }))) }, "en").targets[0].result;
  assert.deepEqual([none.failed, none.omitted], [false, null]);
});

test("the main notice names each failing target once, by its folder name", () => {
  assert.equal(failureNotice(["C:\\A\\", "D:\\B", "C:\\A"]), t("미러 폴더에 쓰지 못했습니다: %@", "A, B"));
  assert.equal(failureNotice([]), null);
  assert.equal(failureNotice(null), null);
});

test("times follow the app language", () => {
  assert.match(formatTime(at, "en"), /Dec/);
  assert.notEqual(formatTime(at, "en"), formatTime(at, "ko"));
  assert.equal(formatNumber(1234), "1,234");
});

test("first load: loading, then the targets; a failed first load offers a retry that shows loading again", async () => {
  const g = gate();
  let fail = true;
  const { c, view } = controller({ async load() { await g.p; if (fail) throw { code: "storageFailed" }; return state(target("C:\\M")); } });
  assert.equal(view().loading, true);
  assert.equal(view().canAdd, false);
  const first = c.refresh();
  g.go();
  await first;
  assert.deepEqual([view().loading, view().loadError], [false, reasonText("storageFailed")]);
  assert.equal(view().canAdd, false);
  fail = false;
  const retry = c.refresh();
  assert.deepEqual([view().loading, view().loadError], [true, null]);
  await retry;
  assert.deepEqual([view().loadError, view().targets.map((x) => x.name), view().canAdd], [null, ["M"], true]);
});

test("empty list is its own state; a refresh failing after a good load keeps what is shown", async () => {
  let fail = false;
  const { c, view } = controller({ async load() { if (fail) throw { code: "writeFailed" }; return state(); } });
  await c.refresh();
  assert.equal(view().empty, true);
  assert.equal(view().canSend, false);
  fail = true;
  await c.refresh();
  assert.deepEqual([view().empty, view().loadError, view().loading], [true, null, false]);
});

test("a load that returns after a newer load is dropped", async () => {
  const gates = [gate(), gate()];
  let n = 0;
  const { c, view } = controller({ async load() { const i = n++; await gates[i].p; return state(target(i === 0 ? "C:\\old" : "C:\\new")); } });
  const older = c.refresh();
  const newer = c.refresh();
  gates[1].go();
  await newer;
  gates[0].go();
  await older;
  assert.deepEqual(view().targets.map((x) => x.name), ["new"]);
});

test("a load started before an operation cannot overwrite the operation's result", async () => {
  const g = gate();
  const { c, view } = controller({
    async load() { await g.p; return state(target("C:\\before")); },
    async pick() { return state(target("C:\\added")); },
  });
  const load = c.refresh();
  await c.add();
  g.go();
  await load;
  assert.deepEqual(view().targets.map((x) => x.name), ["added"]);
});

test("loads requested during an operation run once, after it", async () => {
  const g = gate();
  const order = [];
  const { c, view } = controller({
    async load() { order.push("load"); return state(target("C:\\fresh")); },
    async sendAll() { order.push("send:start"); await g.p; order.push("send:end"); return state(target("C:\\sent")); },
  });
  const send = c.sendAll();
  await c.refresh();
  await c.refresh();
  assert.deepEqual(order, ["send:start"]);
  assert.equal(view().message.text, t("보내는 중…"));
  g.go();
  await send;
  assert.deepEqual(order, ["send:start", "send:end", "load"]);
  assert.deepEqual(view().targets.map((x) => x.name), ["fresh"]);
});

test("while one operation runs the others are off, and a second click does nothing", async () => {
  const g = gate();
  const { c, calls, view } = controller({ async sendAll() { calls.sendAll++; await g.p; return state(target("C:\\M")); } });
  await c.refresh();
  const first = c.sendAll();
  await c.sendAll();
  await c.add();
  await c.remove("C:\\M");
  assert.deepEqual([calls.sendAll, calls.pick, calls.remove], [1, 0, []]);
  assert.deepEqual([view().canAdd, view().canSend], [false, false]);
  g.go();
  await first;
  assert.deepEqual([view().canAdd, view().canSend], [true, true]);
});

test("cancelling the picker keeps the prior send result", async () => {
  const mirror = state(target("C:\\M"));
  const { c, view } = controller({ async load() { return mirror; }, async pick() { return null; }, async sendAll() { return mirror; } });
  await c.refresh();
  await c.sendAll();
  const message = view().message;
  assert(message);
  await c.add();
  assert.deepEqual(view().message, message);
  assert.deepEqual(view().targets.map((x) => x.name), ["M"]);
  assert.equal(view().canAdd, true);
});

test("focus refreshes around an open picker never show an older state: the picker's answer, then one fresh load", async () => {
  const picker = gate(); const early = gate();
  let loads = 0;
  const { c, view } = controller({
    async load() { const n = ++loads; if (n === 1) { await early.p; return state(target("C:\\stale")); } return state(target("C:\\added"), target("C:\\later")); },
    async pick() { await picker.p; return state(target("C:\\added")); },
  });
  const beforePicker = c.refresh(); // focus returned just before the click
  const picking = c.add();
  await c.refresh(); // the Settings window regains focus while the picker closes
  early.go();
  await beforePicker;
  assert.deepEqual([view().targets, loads], [[], 1]);
  picker.go();
  await picking;
  assert.equal(loads, 2);
  assert.deepEqual(view().targets.map((x) => x.name), ["added", "later"]);
});

test("a cancelled picker still lets the focus refresh show the latest state", async () => {
  const picker = gate();
  const { c, view } = controller({ async load() { return state(target("C:\\latest")); }, async pick() { await picker.p; return null; } });
  const picking = c.add();
  await c.refresh();
  picker.go();
  await picking;
  assert.deepEqual([view().message, view().targets.map((x) => x.name)], [null, ["latest"]]);
});

test("a picker that fails says why; an unknown failure says what could not be done", async () => {
  let code = "overlap";
  const { c, view } = controller({ async pick() { throw { code }; } });
  await c.refresh();
  await c.add();
  assert.deepEqual(view().message, { text: t("미러 폴더가 Folder와 겹칩니다."), error: true });
  assert.equal(view().canAdd, true);
  code = "alreadyAdded";
  await c.add();
  assert.equal(view().message.text, reasonText("alreadyAdded"));
  code = "somethingNew";
  await c.add();
  assert.equal(view().message.text, t("폴더를 추가하지 못했습니다."));
});

test("a successful operation clears the earlier message", async () => {
  let fail = true;
  const { c, view } = controller({ async pick() { if (fail) throw { code: "unsafePath" }; return state(target("C:\\M")); } });
  await c.refresh();
  await c.add();
  assert.equal(view().message.error, true);
  fail = false;
  await c.add();
  assert.equal(view().message, null);
});

test("removing sends the path and adopts the answer; a failed removal is reported and the list stays", async () => {
  let fail = false;
  const { c, calls, view } = controller({
    async load() { return state(target("C:\\A"), target("C:\\B")); },
    async remove(path) { calls.remove.push(path); if (fail) throw { code: "storageFailed" }; return state(target("C:\\B")); },
  });
  await c.refresh();
  fail = true;
  await c.remove("C:\\A");
  assert.equal(view().message.text, reasonText("storageFailed"));
  assert.deepEqual(view().targets.map((x) => x.name), ["A", "B"]);
  fail = false;
  await c.remove("C:\\A");
  assert.deepEqual(calls.remove, ["C:\\A", "C:\\A"]);
  assert.deepEqual(view().targets.map((x) => x.name), ["B"]);
  assert.equal(view().message, null);
});

test("send all: a clean answer says sent; failing targets are named; the line follows the state on screen", async () => {
  const bad = result({ failures: [{ path: "a.md", code: "writeFailed" }] });
  let next = state(target("C:\\A", result()), target("C:\\B", result({ skipped: 3 })));
  const { c, view } = controller({ async sendAll() { return next; }, async load() { return next; } });
  await c.sendAll();
  assert.deepEqual(view().message, { text: t("모든 미러 폴더에 보냈습니다."), error: false });
  assert.equal(view().targets[1].result.counts, t("보냄 %@, 내려받지 않아 건너뜀 %@, 실패 %@", "2", "3", "0"));
  next = state(target("C:\\A", result()), target("C:\\B", bad));
  await c.refresh();
  assert.deepEqual(view().message, { text: t("일부 미러 폴더에 쓰지 못했습니다: %@", "B"), error: true });
  await c.sendAll();
  assert.equal(view().message.error, true);
});

test("send all without a Folder says so", async () => {
  const { c, view } = controller({ async load() { return state(target("C:\\M")); }, async sendAll() { throw { code: "noFolder" }; } });
  await c.refresh();
  await c.sendAll();
  assert.deepEqual(view().message, { text: t("먼저 Folder를 여세요."), error: true });
});

/* ---- DocumentSession hooks ---- */
const v = (n) => ({ mtimeMs: n, size: n, createdMs: null });
const file = (text = "a") => ({ path: "C:\\d\\T.md", relative: "T.md", text, bom: false, version: v(1) });
const PATH = "C:\\d\\T.md";

function hooks({ withMirror = true } = {}) {
  mock.timers.enable({ apis: ["setTimeout"] });
  const log = [];
  const mirror = { fails: false, gate: null };
  let n = 1;
  const queue = createMirrorQueue(async (path) => { log.push(`mirror ${path}`); await mirror.gate; if (mirror.fails) throw new Error("mirror down"); });
  const ipc = {
    failWith: null,
    async writeDocument() { log.push("write"); if (this.failWith) throw { code: this.failWith }; return v(++n); },
    async createDocument(dir, title, text) {
      log.push("create");
      if (this.failWith) throw { code: this.failWith };
      return { path: `${dir}\\${title}.md`, relative: null, text, bom: false, version: v(++n) };
    },
    async saveDraftRecovery() {},
    async deleteDraftRecovery() {},
  };
  if (withMirror) ipc.mirrorDocument = queue.enqueue;
  const editorMode = { async toRead() {}, async toEdit() {} };
  return {
    ipc, log, mirror, queue,
    open: (doc = file()) => DocumentSession.open(doc, { ipc, editorMode }),
    draft: () => DocumentSession.draft({ ipc, editorMode, dir: "C:\\d", title: "T" }),
  };
}

test("hook: an explicit save of changes writes, then mirrors the path once", async () => {
  const { open, log, queue } = hooks();
  const s = open(); s.edit(); s.setText("b");
  assert.equal(await s.save(), true);
  await queue.idle();
  assert.deepEqual(log, ["write", `mirror ${PATH}`]);
});

test("hook: an autosave and a change made in Read Mode mirror after their write", async () => {
  const { open, log } = hooks();
  const s = open(); s.edit(); s.setText("b");
  mock.timers.tick(400); await tick();
  assert.deepEqual(log, ["write", `mirror ${PATH}`]);
  const r = open(); r.setText("c");
  await tick();
  assert.deepEqual(log.slice(2), ["write", `mirror ${PATH}`]);
});

test("hook: a failed write mirrors nothing, and the retry mirrors once it succeeds", async () => {
  const { open, ipc, log, queue } = hooks();
  const s = open(); s.edit(); s.setText("b");
  ipc.failWith = "writeFailed";
  assert.equal(await s.save(), false);
  ipc.failWith = "changedExternally";
  assert.equal(await s.save(), false);
  await queue.idle();
  assert.deepEqual(log, ["write", "write"], "failed saves enqueue nothing");
  ipc.failWith = null;
  assert.equal(await s.save(), true);
  await queue.idle();
  assert.deepEqual(log, ["write", "write", "write", `mirror ${PATH}`]);
});

test("hook: a failed autosave mirrors nothing", async () => {
  const { open, ipc, log, queue } = hooks();
  const s = open(); s.edit(); ipc.failWith = "writeFailed"; s.setText("b");
  mock.timers.tick(400); await tick();
  await queue.idle();
  assert.deepEqual(log, ["write"]);
});

test("hook: closing or switching away from an unchanged Document still mirrors it, without a write", async () => {
  const { open, log, queue } = hooks();
  const s = open();
  assert.equal(await s.commit(), true);
  await queue.idle();
  assert.deepEqual(log, [`mirror ${PATH}`]);
  assert.equal(await s.requestClose(), "close");
  await queue.idle();
  assert.deepEqual(log, [`mirror ${PATH}`, `mirror ${PATH}`]);
});

test("hook: a dirty autosave followed by a switch mirrors on the write and on the commit", async () => {
  const { open, log, queue } = hooks();
  const s = open(); s.edit(); s.setText("b");
  mock.timers.tick(400); await tick();
  await s.commit();
  await queue.idle();
  assert.deepEqual(log, ["write", `mirror ${PATH}`, `mirror ${PATH}`]);
});

test("hook: the window close waits for the mirror before the window goes; a failed write keeps it open and mirrors nothing", async () => {
  const { open, ipc, log, mirror, queue } = hooks();
  const flowFor = (s, answer) => createLeave({
    session: () => s, folder: () => ({}), dialog: { ask: answer, cancel() {} },
    ipc: { async deleteDraftRecovery() {} }, notice() {}, refresh() {}, updateEditor() {}, failReasons: {},
    openRecovered: async () => {}, settle: async () => {}, serial: (fn) => fn,
    destroy: async () => { await queue.idle(); log.push("destroy"); }, // main.js
  });
  const g = gate(); mirror.gate = g.p;
  let closed = false;
  const closing = flowFor(open(), async () => "cancel").closeWindow().then(() => { closed = true; });
  await tick();
  assert.deepEqual(log, [`mirror ${PATH}`]);
  assert.equal(closed, false, "the app exit waits for the pending mirror");
  g.go(); await closing;
  assert.deepEqual(log, [`mirror ${PATH}`, "destroy"]);

  mirror.gate = null; log.length = 0;
  const s = open(); s.edit(); s.setText("b"); ipc.failWith = "writeFailed";
  await flowFor(s, async () => "cancel").closeWindow();
  assert.deepEqual(log, ["write"]);

  await flowFor(s, async () => { ipc.failWith = null; return "retry"; }).closeWindow();
  assert.deepEqual(log, ["write", "write", "write", `mirror ${PATH}`, "destroy"]);
});

test("hook: the first save of a Draft mirrors the new file; a failed or missing save and a discard mirror nothing", async () => {
  const { draft, ipc, log, queue } = hooks();
  const d = draft(); d.setText("x");
  assert.equal(await d.save(), true);
  await queue.idle();
  assert.deepEqual(log, ["create", `mirror ${PATH}`]);

  log.length = 0;
  const failing = draft(); failing.setText("x"); ipc.failWith = "writeFailed";
  assert.equal(await failing.save(), false);
  ipc.failWith = null;
  const unsaved = draft(); unsaved.setText("x");
  assert.equal(await unsaved.commit(), false);
  const dropped = draft(); dropped.setText("x");
  await dropped.discard();
  assert.equal(await dropped.commit(), true);
  const empty = draft();
  assert.equal(await empty.commit(), true);
  await queue.idle();
  assert.deepEqual(log, ["create"]);
});

test("hook: a failing mirror call is not a save failure", async () => {
  const { open, draft, mirror, log, queue } = hooks();
  mirror.fails = true;
  const s = open(); s.edit(); s.setText("b");
  assert.equal(await s.save(), true);
  assert.deepEqual([s.saveError, s.mode, s.isDirty], [null, "read", false]);
  assert.equal(await s.commit(), true);
  assert.equal(await s.requestClose(), "close");
  const d = draft(); d.setText("x");
  assert.equal(await d.save(), true);
  assert.deepEqual([d.saveError, d.path, d.mode, d.isDirty], [null, PATH, "read", false]);
  await queue.idle();
  assert.equal(log.filter((l) => l.startsWith("mirror")).length, 4);
});

test("hook: save, commit and a Document switch do not wait for a slow mirror; only idle() does", async () => {
  const { open, mirror, log, queue } = hooks();
  const g = gate(); mirror.gate = g.p;
  const s = open(); s.edit(); s.setText("b");
  assert.equal(await s.save(), true);
  const other = open({ ...file("z"), path: "C:\\d\\U.md" });
  assert.equal(await s.commit(), true, "a second commit of the same Document does not wait either");
  assert.equal(await other.commit(), true, "the next Document is not held up");
  await tick();
  assert.deepEqual(log, ["write", `mirror ${PATH}`, "mirror C:\\d\\U.md"], "another path's mirror starts while the first is still running");
  let idle = false;
  const waiting = queue.idle().then(() => { idle = true; });
  await tick();
  assert.equal(idle, false, "pending mirrors of already switched Documents are awaited");
  g.go(); await waiting;
  assert.equal(log.filter((l) => l === `mirror ${PATH}`).length, 2);
});

test("queue: sends for one path stay in order whatever its spelling, other paths do not wait, idle covers what is queued meanwhile", async () => {
  const log = []; const gates = [];
  const q = createMirrorQueue(async (p) => { const g = gate(); gates.push(g); log.push(`start ${p}`); await g.p; log.push(`end ${p}`); });
  q.enqueue("C:\\d\\A.md"); q.enqueue("c:/d/a.md"); q.enqueue("C:\\d\\B.md");
  await tick();
  assert.deepEqual(log, ["start C:\\d\\A.md", "start C:\\d\\B.md"]);
  gates[0].go(); await tick();
  assert.deepEqual(log.slice(2), ["end C:\\d\\A.md", "start c:/d/a.md"]);
  let idle = false;
  const waiting = q.idle().then(() => { idle = true; });
  q.enqueue("C:\\D\\a.md");
  gates[1].go(); gates[2].go(); await tick();
  assert.equal(idle, false);
  assert.equal(gates.length, 4, "a reopened Document's send starts after the earlier ones for its path");
  gates[3].go(); await waiting;
  assert.deepEqual(log.slice(-2), ["start C:\\D\\a.md", "end C:\\D\\a.md"]);
});

test("queue: closing a Document waits only for that path", async () => {
  const first = gate(); const second = gate();
  const a = "C:\\d\\a.md"; const b = "C:\\d\\b.md";
  const q = createMirrorQueue((path) => path === a ? first.p : second.p);
  q.enqueue(a); q.enqueue(b);
  let closed = false;
  const close = q.idle("c:/d/A.md").then(() => { closed = true; });
  await tick();
  assert.equal(closed, false);
  first.go(); await close;
  assert.equal(closed, true);
  second.go(); await q.idle();
});

test("hook: without a mirror call on the ipc object saving works as before", async () => {
  const { open, draft, log } = hooks({ withMirror: false });
  const s = open(); s.edit(); s.setText("b");
  assert.equal(await s.save(), true);
  assert.equal(await open().commit(), true);
  const d = draft(); d.setText("x");
  assert.equal(await d.save(), true);
  assert.deepEqual(log, ["write", "create"]);
});
