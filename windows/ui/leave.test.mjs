import { test } from "node:test";
import assert from "node:assert/strict";
import { createLeave } from "./leave.js";

// A session that answers commit() / save() from scripted results.
const fakeSession = ({ path = "/f/a.md", commits = [true], saves = [true], saveError = null, isDirty = false, text = "x" } = {}) => ({
  path, saveError, isDirty, text, discards: 0,
  async commit() { return commits.length > 1 ? commits.shift() : commits[0]; },
  async save() { return saves.length > 1 ? saves.shift() : saves[0]; },
  async discard() { this.discards++; },
});

// Dialog answering from a script; "hang" stays open until cancel(value).
function fakeDialog(script) {
  const asked = [];
  let finish = null;
  return {
    asked,
    async ask(o) {
      asked.push(o);
      const next = script.shift();
      if (next !== "hang") return next;
      return new Promise((r) => { finish = r; });
    },
    cancel(v) { finish?.(v); finish = null; },
  };
}

function setup({ session = null, folder = {}, script = [], failReasons = {}, flushTitle, captureTitle, syncTitle, finishDraftSave } = {}) {
  const t = {
    session, folder, calls: [], dialog: fakeDialog(script), deleted: [], notices: [], opened: [], destroyed: 0, settled: 0,
    deleteFails: false,
  };
  let q = Promise.resolve();
  t.flow = createLeave({
    session: () => t.session, folder: () => t.folder, dialog: t.dialog,
    ipc: { async deleteDraftRecovery(id) { if (t.deleteFails) throw new Error("no"); t.deleted.push(id); } },
    notice: (s) => t.notices.push(s),
    refresh: () => t.calls.push("refresh"),
    updateEditor: () => t.calls.push(`editor:${t.session.discards}`),
    flushTitle: () => { t.calls.push("flushTitle"); flushTitle?.(); },
    captureTitle: () => { t.calls.push("captureTitle"); return captureTitle ? captureTitle() : "snap"; },
    syncTitle: (snap) => { t.calls.push(["syncTitle", snap]); syncTitle?.(snap); },
    finishDraftSave: finishDraftSave ? async (snap) => { t.calls.push(["finishDraftSave", snap]); return finishDraftSave(snap); } : undefined,
    failReasons,
    openRecovered: async (r) => { t.opened.push(r.id); t.session = fakeSession({ path: null, text: r.text }); },
    settle: async () => { t.settled++; },
    destroy: async () => { t.destroyed++; },
    serial: (fn) => () => (q = q.then(fn)),
  });
  return t;
}
const labels = (t, i = 0) => t.dialog.asked[i].buttons.map((b) => b.label);

test("leave: no Document, or a clean write, leaves at once without a dialog", async () => {
  assert.equal(await setup().flow.leave(), true);
  const t = setup({ session: fakeSession() });
  assert.equal(await t.flow.leave(), true);
  assert.equal(t.dialog.asked.length, 0);
  assert.equal(t.session.discards, 0);
});

test("leave: an empty Draft leaves and its recovery file goes", async () => {
  const t = setup({ session: fakeSession({ path: null }) });
  assert.equal(await t.flow.leave(), true);
  assert.equal(t.session.discards, 1);
  assert.equal(t.dialog.asked.length, 0);
});

test("Draft with text: 저장 / 저장 안 함 / 취소", async () => {
  const draft = (script, saves) => setup({ session: fakeSession({ path: null, commits: [false], saves }), script });

  let t = draft(["save"], [true]);
  assert.equal(await t.flow.leave(), true);
  assert.deepEqual(labels(t), ["저장", "저장 안 함", "취소"]);
  assert.equal(t.dialog.asked[0].title, "새 문서를 저장할까요?");
  assert.equal(t.dialog.asked[0].escape, "cancel");
  assert.equal(t.session.discards, 0);

  t = draft(["discard"], [true]);
  assert.equal(await t.flow.leave(), true);
  assert.equal(t.session.discards, 1);

  t = draft(["cancel"], [true]);
  assert.equal(await t.flow.leave(), false);
  assert.equal(t.session.discards, 0);
});

test("a discard puts the session's text back in the editor before the action goes on", async () => {
  const t = setup({ session: fakeSession({ path: null, commits: [false] }), script: ["discard"] });
  await t.flow.leave();
  assert.ok(t.calls.indexOf("editor:1") >= 0, "the editor was updated after the discard");
  assert.ok(t.calls.lastIndexOf("refresh") > t.calls.indexOf("editor:1"));
});

test("Draft 저장 that fails asks the failed-write dialog; 취소 keeps it open", async () => {
  const t = setup({
    session: fakeSession({ path: null, commits: [false], saves: [false], saveError: "invalidName" }),
    script: ["save", "cancel"], failReasons: { invalidName: "이름 오류" },
  });
  assert.equal(await t.flow.leave(), false);
  assert.equal(t.dialog.asked[1].title, "문서를 저장하지 못했습니다");
  assert.equal(t.dialog.asked[1].body, "이름 오류");
  assert.deepEqual(labels(t, 1), ["다시 시도", "변경 내용 버리고 닫기", "취소"]);
  assert.equal(t.session.discards, 0);
});

test("failed write: 다시 시도 loops until it works, 취소 keeps, 버리고 닫기 discards", async () => {
  const failed = (script, commits) => setup({ session: fakeSession({ commits, saveError: "writeFailed" }), script });

  let t = failed(["retry", "retry"], [false, false, true]);
  assert.equal(await t.flow.leave(), true);
  assert.equal(t.dialog.asked.length, 2);
  assert.equal(t.dialog.asked[0].body, "파일이 읽기 전용이거나 다른 프로그램이 사용 중일 수 있습니다.");

  t = failed(["retry", "cancel"], [false]);
  assert.equal(await t.flow.leave(), false);
  assert.equal(t.dialog.asked.length, 2);
  assert.equal(t.session.discards, 0);

  t = failed(["discard"], [false]);
  assert.equal(await t.flow.leave(), true);
  assert.equal(t.session.discards, 1);
  assert.ok(t.calls.includes("editor:1"));
});

test("offerRecovery: 열기 leaves the open Document, opens the leftover and takes it off the queue", async () => {
  const t = setup({ script: ["open"] });
  t.flow.leftovers = [{ id: "a", originalPath: "C:\\d\\n.md", text: "t" }];
  await t.flow.offerRecovery();
  assert.deepEqual(t.opened, ["a"]);
  assert.deepEqual(t.flow.leftovers, []);
  assert.equal(t.dialog.asked[0].title, "복구할 문서가 있습니다");
  assert.match(t.dialog.asked[0].body, /원래 문서: C:\\d\\n\.md/);
  assert.deepEqual(labels(t), ["열기", "버리기"]);
  assert.equal(t.dialog.asked[0].escape, undefined);
});

test("offerRecovery: 버리기 deletes the file; a failed delete says so and still moves on", async () => {
  let t = setup({ script: ["discard", "discard"] });
  t.flow.leftovers = [{ id: "a" }, { id: "b" }];
  await t.flow.offerRecovery();
  assert.deepEqual(t.deleted, ["a", "b"]);
  assert.deepEqual(t.flow.leftovers, []);

  t = setup({ script: ["discard"] });
  t.deleteFails = true;
  t.flow.leftovers = [{ id: "a" }];
  await t.flow.offerRecovery();
  assert.deepEqual(t.notices, ["복구 파일을 지우지 못했습니다."]);
  assert.deepEqual(t.flow.leftovers, []);
});

test("offerRecovery: a cancelled 열기 keeps the leftover for the next offer", async () => {
  // The open Document cannot be left (write failing, user answers 취소), so 열기 does nothing.
  const t = setup({ session: fakeSession({ commits: [false] }), script: ["open", "cancel"] });
  t.flow.leftovers = [{ id: "a" }, { id: "b" }];
  await t.flow.offerRecovery();
  assert.equal(t.dialog.asked.length, 2);
  assert.deepEqual(t.flow.leftovers.map((r) => r.id), ["a", "b"]);
  assert.deepEqual(t.opened, []);
  assert.deepEqual(t.deleted, []);
});

test("offerRecovery: an opened leftover leaves the queue even when opening it throws", async () => {
  const t = setup({ script: ["open"] });
  const flow = createLeave({
    session: () => null, folder: () => ({}), dialog: t.dialog, ipc: {}, notice() {}, refresh() {}, updateEditor() {},
    failReasons: {}, openRecovered: async () => { throw new Error("tree"); },
    settle: async () => {}, destroy: async () => {}, serial: (fn) => fn,
  });
  flow.leftovers = [{ id: "a" }, { id: "b" }];
  await assert.rejects(flow.offerRecovery(), /tree/);
  assert.deepEqual(flow.leftovers.map((r) => r.id), ["b"]);
});

test("offerRecovery: waits while a Draft, a dirty or a failing Document is open, or with no Folder", async () => {
  for (const [session, folder] of [
    [fakeSession({ path: null }), {}],
    [fakeSession({ isDirty: true }), {}],
    [fakeSession({ saveError: "writeFailed" }), {}],
    [null, null],
  ]) {
    const t = setup({ session, folder, script: ["open"] });
    t.flow.leftovers = [{ id: "a" }];
    await t.flow.offerRecovery();
    assert.equal(t.dialog.asked.length, 0);
    assert.equal(t.flow.leftovers.length, 1);
  }
});

test("close with nothing pending settles the settings and destroys the window", async () => {
  const t = setup({ session: fakeSession() });
  let prevented = 0;
  t.flow.requestClose({ preventDefault: () => prevented++ });
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(prevented, 1);
  assert.equal(t.settled, 1);
  assert.equal(t.destroyed, 1);
  assert.equal(t.dialog.asked.length, 0);
});

test("close: 취소 keeps the window; an unexpected error closes it", async () => {
  let t = setup({ session: fakeSession({ commits: [false], saveError: "writeFailed" }), script: ["cancel"] });
  await t.flow.closeWindow();
  assert.equal(t.destroyed, 0);

  t = setup({ session: fakeSession() });
  t.session.commit = async () => { throw new Error("boom"); };
  const err = console.error; console.error = () => {};
  try { await t.flow.closeWindow(); } finally { console.error = err; }
  assert.equal(t.destroyed, 1);
});

test("a repeated close request does not raise the dialog again", async () => {
  const t = setup({ session: fakeSession({ commits: [false], saveError: "writeFailed" }), script: ["hang", "cancel"] });
  const e = { preventDefault() {} };
  const tick = () => new Promise((r) => setTimeout(r, 0));
  t.flow.requestClose(e);
  await tick();
  t.flow.requestClose(e);
  t.flow.requestClose(e);
  await tick();
  assert.equal(t.dialog.asked.length, 1);
  t.dialog.cancel("cancel");
  await tick();
  assert.equal(t.destroyed, 0);
  t.flow.requestClose(e); // the first request is over: a new one asks again
  await tick();
  assert.equal(t.dialog.asked.length, 2);
});

test("close during the recovery offer answers it 'later': files stay, the window closes", async () => {
  const t = setup({ script: ["hang"] });
  t.flow.leftovers = [{ id: "a" }, { id: "b" }];
  const offer = t.flow.offerRecovery();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(t.dialog.asked.length, 1);
  t.flow.requestClose({ preventDefault() {} });
  await offer;
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(t.deleted, []);
  assert.deepEqual(t.flow.leftovers, []);
  assert.equal(t.opened.length, 0);
  assert.equal(t.destroyed, 1);
  assert.equal(t.dialog.asked.length, 1, "no second offer");
});

test("once closing, the offer does not start", async () => {
  const t = setup({ script: ["open"] });
  await t.flow.closeWindow();
  t.flow.leftovers = [{ id: "a" }];
  await t.flow.offerRecovery();
  assert.equal(t.dialog.asked.length, 0);
});

test("leave flushes a pending title before commit, and syncs the title after Draft discard, save, or retry — never on a saved Document", async () => {
  let titleDirty = false;
  const makeDraft = (saves = [true]) => ({
    path: null, saveError: null, isDirty: false, text: "", discards: 0,
    async commit() { return !titleDirty; },
    async save() { return saves.length > 1 ? saves.shift() : saves[0]; },
    async discard() { this.discards++; titleDirty = false; },
  });

  // Draft discard captures title before discard and passes snapshot to syncTitle.
  let t = setup({ session: makeDraft(), script: ["discard"], flushTitle: () => { titleDirty = true; }, captureTitle: () => "draft-snap" });
  assert.equal(await t.flow.leave(), true);
  assert.equal(t.calls[0], "flushTitle");
  assert.ok(t.calls.includes("captureTitle"));
  assert.deepEqual(t.calls.find((c) => Array.isArray(c)), ["syncTitle", "draft-snap"]);

  // Draft save captures title before save and passes snapshot to syncTitle.
  t = setup({ session: makeDraft([true]), script: ["save"], flushTitle: () => { titleDirty = true; }, captureTitle: () => "save-snap" });
  assert.equal(await t.flow.leave(), true);
  assert.deepEqual(t.calls.find((c) => Array.isArray(c)), ["syncTitle", "save-snap"]);

  // Draft retry in escapeFailure captures title before retry and syncs on success.
  let n = 0;
  t = setup({ session: makeDraft([false, true]), script: ["save", "retry"], flushTitle: () => { titleDirty = true; }, captureTitle: () => `retry-${++n}` });
  assert.equal(await t.flow.leave(), true);
  assert.deepEqual(t.calls.filter((c) => Array.isArray(c)), [["syncTitle", "retry-2"]]);

  // Saved Document discard and retry NEVER call captureTitle or syncTitle.
  t = setup({ session: fakeSession({ commits: [false], saveError: "writeFailed" }), script: ["discard"] });
  assert.equal(await t.flow.leave(), true);
  assert.equal(t.calls.includes("captureTitle"), false);
  assert.equal(t.calls.some((c) => Array.isArray(c)), false);

  t = setup({ session: fakeSession({ commits: [false, true], saveError: "writeFailed" }), script: ["retry"] });
  assert.equal(await t.flow.leave(), true);
  assert.equal(t.calls.includes("captureTitle"), false);
  assert.equal(t.calls.some((c) => Array.isArray(c)), false);
});

test("leave & closeWindow: finishDraftSave returning false stays on the saved Document without raising escapeFailure, and next leave succeeds", async () => {
  let saved = false;
  const session = {
    get path() { return saved ? "C:\\d\\한.md" : null; },
    saveError: null, isDirty: false, text: "", discards: 0,
    async commit() { return saved; },
    async save() { saved = true; return true; },
    async discard() { this.discards++; },
  };
  const t = setup({
    session, script: ["save"],
    captureTitle: () => "snap-stay",
    finishDraftSave: async () => false, // rename after save failed
  });
  assert.equal(await t.flow.leave(), false, "stays on the saved Document when post-save rename fails");
  assert.equal(t.dialog.asked.length, 1, "does not raise the failed-write dialog after save already succeeded");
  assert.deepEqual(t.calls.filter((c) => Array.isArray(c)), [["finishDraftSave", "snap-stay"]]);
  // Next leave (e.g. closeWindow) succeeds because the Document is already saved and clean.
  await t.flow.closeWindow();
  assert.equal(t.destroyed, 1);
});

test("closeWindow: Draft save with finishDraftSave commits in-flight title before destroying the window", async () => {
  const events = [];
  const session = {
    path: null, saveError: null, isDirty: false, text: "", discards: 0,
    async commit() { return false; },
    async save() { events.push("save"); return true; },
    async discard() {},
  };
  const t = setup({
    session, script: ["save"],
    captureTitle: () => "한",
    finishDraftSave: async (snap) => { events.push(`finish:${snap}`); return true; },
  });
  await t.flow.closeWindow();
  assert.deepEqual(events, ["save", "finish:한"]);
  assert.equal(t.destroyed, 1);
});
