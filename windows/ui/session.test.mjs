import { test, mock, afterEach } from "node:test";
import assert from "node:assert/strict";
import { DocumentSession } from "./session.js";

const v = (n) => ({ mtimeMs: n, size: n, createdMs: null });
const file = (text = "a") => ({ path: "C:\\d\\T.md", relative: "T.md", text, bom: false, version: v(1) });

function setup({ doc = file(), pendingFinal } = {}) {
  const log = [];
  let n = 1;
  const ipc = {
    failWith: null,
    writes: [],
    async writeDocument(path, text, bom, expected) {
      this.writes.push({ path, text, bom, expected });
      if (this.failWith) throw { code: this.failWith };
      return v(++n);
    },
    recovery: new Map(),
    async saveDraftRecovery(id, text, originalPath) { this.recovery.set(id, { text, originalPath }); },
    async deleteDraftRecovery(id) { this.recovery.delete(id); },
    async createDocument(dir, title, text) {
      log.push(["create", dir, title, text]);
      if (this.failWith) throw { code: this.failWith };
      return { path: `${dir}\\${title}.md`, relative: null, text, bom: false, version: v(++n) };
    },
  };
  let s;
  const editorMode = {
    async toRead() { log.push("toRead"); if (pendingFinal !== undefined) s.setText(pendingFinal, { final: true }); },
    async toEdit() { log.push("toEdit"); },
  };
  s = DocumentSession.open(doc, { ipc, editorMode });
  return { s, ipc, log, editorMode };
}
const tick = () => new Promise((r) => setImmediate(r));
const fresh = () => mock.timers.enable({ apis: ["setTimeout"] });
afterEach(() => mock.timers.reset());

test("autosave: three edits inside 400 ms cause one write", async () => {
  fresh();
  const { s, ipc } = setup(); s.edit();
  s.setText("b", {}); mock.timers.tick(200); s.setText("bc", {}); mock.timers.tick(200); s.setText("bcd", {});
  mock.timers.tick(399); await tick(); assert.equal(ipc.writes.length, 0);
  mock.timers.tick(1); await tick();
  assert.equal(ipc.writes.length, 1); assert.equal(ipc.writes[0].text, "bcd");
  assert.deepEqual(ipc.writes[0].expected, v(1)); assert.equal(s.isDirty, false);
  mock.timers.reset();
});

test("draft never autosaves", async () => {
  fresh();
  const { ipc } = setup(); const d = DocumentSession.draft({ ipc, editorMode: {}, dir: "C:\\d", title: "T" });
  d.setText("x", {}); mock.timers.tick(5000); await tick();
  assert.equal(ipc.writes.length, 0); assert.equal(d.path, null); mock.timers.reset();
});

test("draft save creates T.md, adopts it, goes to Read Mode", async () => {
  const { ipc, log, editorMode } = setup(); const d = DocumentSession.draft({ ipc, editorMode, dir: "C:\\d", title: "T" });
  d.setText("x", {});
  assert.equal(await d.save(), true);
  assert.deepEqual(log.at(-1), ["create", "C:\\d", "T", "x"]);
  assert.equal(d.path, "C:\\d\\T.md"); assert.equal(d.mode, "read"); assert.equal(d.isDirty, false); assert.ok(d.version);
});

test("changedExternally: saveError, toEdit, stays edit and dirty, autosave stopped", async () => {
  fresh();
  const { s, ipc, log } = setup(); s.edit(); s.setText("b", {}); ipc.failWith = "changedExternally";
  assert.equal(await s.save(), false);
  assert.equal(s.saveError, "changedExternally"); assert.equal(s.mode, "edit");
  assert.equal(s.text, "b"); assert.equal(s.isDirty, true); assert.equal(log.at(-1), "toEdit");
  const n = ipc.writes.length; s.setText("bc", {}); mock.timers.tick(1000); await tick();
  assert.equal(ipc.writes.length, n); mock.timers.reset();
});

test("writeFailed: next setText schedules a write again; later save clears error", async () => {
  fresh();
  const { s, ipc } = setup(); s.edit(); s.setText("b", {}); ipc.failWith = "writeFailed";
  assert.equal(await s.save(), false); assert.equal(s.saveError, "writeFailed");
  const n = ipc.writes.length; s.setText("bc", {}); mock.timers.tick(400); await tick();
  assert.equal(ipc.writes.length, n + 1);
  ipc.failWith = null; assert.equal(await s.save(), true);
  assert.equal(s.saveError, null); assert.equal(s.isDirty, false); mock.timers.reset();
});

test("changedExternally retry fails again with the old version; only discard clears it", async () => {
  const { s, ipc } = setup(); s.edit(); s.setText("b", {}); ipc.failWith = "changedExternally";
  await s.save(); await s.save();
  assert.deepEqual(ipc.writes.map((w) => w.expected), [v(1), v(1)]);
  assert.equal(s.saveError, "changedExternally");
  s.discard(); assert.equal(s.saveError, null); assert.equal(s.text, "a"); assert.equal(s.isDirty, false);
});

test("save with no change makes no write call", async () => {
  const { s, ipc } = setup();
  s.edit(); assert.equal(await s.save(), true);
  assert.equal(ipc.writes.length, 0); assert.equal(s.mode, "read");
});

test("setText final in Read Mode flushes at once", async () => {
  const { s, ipc } = setup(); s.setText("z", { final: true }); await tick();
  assert.equal(ipc.writes.length, 1); assert.equal(ipc.writes[0].text, "z");
});

for (const via of ["save", "commit (switch)", "window close"]) {
  test(`pending final text arriving inside toRead() is written by ${via}`, async () => {
    const { s, ipc, log } = setup({ pendingFinal: "last" }); s.edit(); s.setText("mid", {});
    if (via === "save") assert.equal(await s.save(), true);
    else assert.equal(await s.commit(), true);
    assert.equal(log[0], "toRead");
    assert.equal(ipc.writes.at(-1).text, "last"); assert.equal(s.isDirty, false); assert.equal(s.mode, "read");
  });
}

test("last write failing returns to Edit Mode with text intact", async () => {
  const { s, ipc, log } = setup({ pendingFinal: "last" }); s.edit(); ipc.failWith = "writeFailed";
  assert.equal(await s.commit(), false);
  assert.equal(s.mode, "edit"); assert.equal(s.text, "last"); assert.equal(log.at(-1), "toEdit"); assert.equal(s.saveError, "writeFailed");
});

test("discard restores the loaded text; after a save, the saved text", async () => {
  const { s } = setup(); s.edit(); s.setText("b", {}); s.discard(); assert.equal(s.text, "a");
  s.setText("c", {}); await s.save(); s.edit(); s.setText("d", {}); s.discard(); assert.equal(s.text, "c");
});

test("a Draft title Windows rejects reports invalidName", async () => {
  const { ipc, editorMode } = setup(); ipc.failWith = "invalidName";
  const d = DocumentSession.draft({ ipc, editorMode, dir: "C:\\d", title: "CON" }); d.setText("x");
  assert.equal(await d.save(), false); assert.equal(d.saveError, "invalidName"); assert.equal(d.mode, "edit");
});

// A fake disk that enforces the stale check, with writes held until released.
function gatedDisk() {
  const disk = { text: "a", ver: 1, gates: [], expected: [] };
  disk.ipc = {
    writeDocument(path, text, bom, expected) {
      disk.expected.push(expected.mtimeMs);
      return new Promise((resolve, reject) => disk.gates.push(() => {
        if (expected.mtimeMs !== disk.ver) return reject({ code: "changedExternally" });
        disk.text = text; disk.ver += 1; resolve(v(disk.ver));
      }));
    },
  };
  return disk;
}

test("a commit behind an in-flight autosave writes with the version that write returned", async () => {
  fresh();
  const disk = gatedDisk(); let s;
  const editorMode = { async toRead() { s.setText("abxy"); }, async toEdit() {} };
  s = DocumentSession.open(file(), { ipc: disk.ipc, editorMode }); s.edit();
  s.setText("ab"); mock.timers.tick(400); await tick();
  assert.equal(disk.gates.length, 1);
  s.setText("abx"); const committed = s.commit();
  disk.gates[0](); await tick();
  disk.gates[1](); assert.equal(await committed, true);
  assert.deepEqual(disk.expected, [1, 2]); assert.equal(disk.text, "abxy"); assert.equal(s.saveError, null);
  mock.timers.tick(1000); await tick(); assert.equal(disk.gates.length, 2);
});

test("discard during an in-flight write leaves the restored text on disk", async () => {
  fresh();
  const disk = gatedDisk();
  const s = DocumentSession.open(file(), { ipc: disk.ipc, editorMode: {} }); s.edit();
  s.setText("b"); mock.timers.tick(400); await tick();
  const discarded = s.discard(); assert.equal(s.text, "a");
  disk.gates[0](); await tick();
  disk.gates[1](); await discarded;
  assert.equal(disk.text, "a"); assert.equal(s.isDirty, false); assert.equal(s.saveError, null);
});

// ---- recovery mirror ----
const ID = "0f3c9a52-7b1e-4d6a-9c2e-5a8b7d1e3f40";
const newDraft = (ipc, extra = {}) => DocumentSession.draft({ ipc, editorMode: { async toRead() {}, async toEdit() {} }, dir: "C:\\d", title: "T", id: ID, ...extra });

test("a Draft's text is on disk within 400 ms of typing, and never later than that while typing goes on", async () => {
  fresh();
  const { ipc } = setup(); const d = newDraft(ipc);
  d.setText("x"); mock.timers.tick(399); await tick(); assert.equal(ipc.recovery.size, 0);
  mock.timers.tick(1); await tick();
  assert.deepEqual(ipc.recovery.get(ID), { text: "x", originalPath: null });
  for (const t of ["xa", "xab", "xabc", "xabcd"]) { d.setText(t); mock.timers.tick(100); }
  await tick(); // a debounce would still wait for the last edit at t=700; the throttle wrote at t=800
  assert.equal(ipc.recovery.get(ID).text, "xabcd");
});

test("an empty leftover is removed when its recovered Draft is discarded", async () => {
  fresh();
  const { ipc } = setup();
  ipc.recovery.set(ID, { text: "", originalPath: "C:\\d\\a.md" });
  const d = newDraft(ipc, { text: "", originalPath: "C:\\d\\a.md", recovered: true });
  await d.discard();
  assert.equal(ipc.recovery.has(ID), false);
});

test("clearing a Draft's text removes its recovery file", async () => {
  fresh();
  const { ipc } = setup(); const d = newDraft(ipc);
  d.setText("x"); mock.timers.tick(400); await tick(); assert.equal(ipc.recovery.size, 1);
  d.setText(""); mock.timers.tick(400); await tick(); assert.equal(ipc.recovery.size, 0);
});

test("saving a Draft deletes its recovery file; a failed first save keeps the text on disk at once", async () => {
  fresh();
  const { ipc } = setup(); const d = newDraft(ipc);
  d.setText("x"); ipc.failWith = "invalidName";
  assert.equal(await d.save(), false); assert.equal(d.saveError, "invalidName");
  assert.equal(ipc.recovery.get(ID).text, "x", "mirrored without waiting for the timer");
  ipc.failWith = null;
  assert.equal(await d.save(), true); assert.equal(ipc.recovery.size, 0);
});

test("discarding a Draft deletes its recovery file, also when the first write has not happened yet", async () => {
  fresh();
  const { ipc } = setup(); const d = newDraft(ipc);
  d.setText("x"); mock.timers.tick(400); await tick(); assert.equal(ipc.recovery.size, 1);
  d.setText("xy"); await d.discard(); mock.timers.tick(5000); await tick();
  assert.equal(ipc.recovery.size, 0); assert.equal(d.text, "");
  d.setText("z"); await d.discard(); mock.timers.tick(5000); await tick();
  assert.equal(ipc.recovery.size, 0, "a pending mirror does not bring the file back");
});

test("a Document is mirrored with its path only while saveError is set, and the file goes when a write succeeds", async () => {
  fresh();
  const { s, ipc } = setup({ doc: file("a") }); s.edit();
  s.setText("b"); mock.timers.tick(400); await tick();
  assert.equal(ipc.recovery.size, 0, "a healthy Document is not mirrored");
  ipc.failWith = "writeFailed"; s.setText("bc"); mock.timers.tick(400); await tick();
  assert.equal(s.saveError, "writeFailed");
  assert.deepEqual(ipc.recovery.get(s.id), { text: "bc", originalPath: "C:\\d\\T.md" });
  s.setText("bcd"); mock.timers.tick(400); await tick();
  assert.equal(ipc.recovery.get(s.id).text, "bcd");
  ipc.failWith = null; assert.equal(await s.save(), true);
  assert.equal(ipc.recovery.size, 0);
});

test("discarding a failed Document deletes its recovery file", async () => {
  fresh();
  const { s, ipc } = setup(); s.edit(); s.setText("b"); ipc.failWith = "changedExternally";
  assert.equal(await s.save(), false); assert.equal(ipc.recovery.size, 1);
  await s.discard();
  assert.equal(ipc.recovery.size, 0); assert.equal(s.text, "a"); assert.equal(s.saveError, null);
});

test("a recovered Draft keeps its file until saved or discarded, never writes to the original path, and names it again", async () => {
  fresh();
  const { ipc } = setup();
  const d = newDraft(ipc, { text: "back", originalPath: "C:\\d\\old.md", title: "old" });
  ipc.recovery.set(ID, { text: "back", originalPath: "C:\\d\\old.md" });
  assert.equal(d.isDirty, true); assert.equal(d.path, null);
  mock.timers.tick(5000); await tick();
  assert.equal(ipc.writes.length, 0);
  d.setText("back!"); mock.timers.tick(400); await tick();
  assert.deepEqual(ipc.recovery.get(ID), { text: "back!", originalPath: "C:\\d\\old.md" });
  await d.discard(); assert.equal(ipc.recovery.size, 0);
  const e = newDraft(ipc, { text: "again", originalPath: "C:\\d\\old.md" });
  ipc.recovery.set(ID, { text: "again", originalPath: null });
  assert.equal(await e.save(), true);
  assert.equal(ipc.recovery.size, 0); assert.equal(e.path, "C:\\d\\T.md");
});

test("a failing recovery write never fails the save or throws", async () => {
  fresh();
  const { s, ipc } = setup(); s.edit(); s.setText("b"); ipc.failWith = "writeFailed";
  ipc.saveDraftRecovery = async () => { throw { code: "writeFailed" }; };
  assert.equal(await s.save(), false); assert.equal(s.saveError, "writeFailed");
  ipc.failWith = null; assert.equal(await s.save(), true);
});

test("recovery writes and deletes reach the disk in the order they were asked", async () => {
  fresh();
  const { ipc } = setup(); const d = newDraft(ipc); const seen = []; const gates = [];
  ipc.saveDraftRecovery = (id, text) => new Promise((r) => gates.push(() => { seen.push(["save", text]); r(); }));
  ipc.deleteDraftRecovery = async () => { seen.push(["delete"]); };
  d.setText("x"); mock.timers.tick(400); await tick();
  const gone = d.discard(); await tick();
  assert.deepEqual(seen, [], "the delete waits for the save in flight");
  gates[0](); await gone;
  assert.deepEqual(seen, [["save", "x"], ["delete"]]);
});

test("변경 표시 baseline: text at open, then the text when 수정 last started; 저장 keeps it", async () => {
  fresh();
  const { s, editorMode } = setup({ doc: file("one") });
  assert.equal(s.changeBaseline, "one");
  s.edit();
  s.setText("two");
  assert.equal(s.changeBaseline, "one", "typing does not move it");
  await s.save();
  assert.equal(s.mode, "read");
  assert.equal(s.changeBaseline, "one", "저장 keeps the round for Read Mode");
  s.edit();
  assert.equal(s.changeBaseline, "two", "the next 수정 starts a new round");
  s.edit();
  s.setText("three");
  s.edit(); // already editing: not a new round
  assert.equal(s.changeBaseline, "two");
  assert.equal(DocumentSession.open(file("x"), { ipc: {}, editorMode, changeBaseline: "old" }).changeBaseline, "old", "a rename carries it");
});

test("변경 표시 baseline: the shell sets what the reader last saw, and the next 수정 still starts a new round", async () => {
  fresh();
  const { s } = setup({ doc: file("now") });
  s.setChangeBaseline("seen before");
  assert.equal(s.changeBaseline, "seen before");
  assert.equal(s.isDirty, false, "the baseline is not the Document's text");
  s.edit();
  assert.equal(s.changeBaseline, "now");
});

test("변경 표시 baseline: putting the user back in Edit Mode (rename, aborted leave) keeps the round; 수정 starts a new one", async () => {
  fresh();
  const { s, editorMode } = setup({ doc: file("one") });
  s.edit();
  s.setText("two");
  await s.commit(); // leave(): back to Read Mode, text "two" written
  assert.equal(s.mode, "read");
  s.edit({ resume: true }); // the folder pick was cancelled: the same round goes on
  assert.equal(s.mode, "edit");
  assert.equal(s.changeBaseline, "one");
  // a rename reopens the file in a new session that carries the baseline; the way back must not overwrite it
  const renamed = DocumentSession.open(file("two"), { ipc: {}, editorMode, changeBaseline: s.changeBaseline });
  renamed.edit({ resume: true });
  assert.equal(renamed.changeBaseline, "one");
  const again = DocumentSession.open(file("two"), { ipc: {}, editorMode, changeBaseline: "one" });
  again.edit(); // the user's own 수정
  assert.equal(again.changeBaseline, "two");
});

test("변경 표시 baseline of a Draft is empty, also after its first 저장", async () => {
  fresh();
  const { ipc, editorMode } = setup();
  const d = DocumentSession.draft({ ipc, editorMode, dir: "C:\\d", title: "N", text: "hello" });
  assert.equal(d.changeBaseline, "");
  assert.equal(await d.save(), true);
  assert.equal(d.path, "C:\\d\\N.md");
  assert.equal(d.changeBaseline, "");
});

test("title-only Draft: commit asks, save creates empty file, discard resets title; blank/default stays untouched", async () => {
  fresh();
  const { ipc, log, editorMode } = setup();
  const d = DocumentSession.draft({ ipc, editorMode, dir: "C:\\d" });
  assert.equal(d.isTitleDirty, false);
  assert.equal(await d.commit(), true, "untouched Draft commits cleanly");

  // Whitespace-only or default title stays untouched.
  d.setDraftTitle("   ");
  assert.equal(d.title, "제목 없음");
  assert.equal(d.isTitleDirty, false);
  d.setDraftTitle("제목 없음");
  assert.equal(d.isTitleDirty, false);
  assert.equal(await d.commit(), true);

  // Custom title makes commit() return false (asks before leaving) while keeping isDirty (body) false.
  d.setDraftTitle("  My Draft  ");
  assert.equal(d.title, "My Draft");
  assert.equal(d.isTitleDirty, true);
  assert.equal(d.isDirty, false);
  assert.equal(await d.commit(), false);
  assert.equal(d.mode, "edit");

  // Discard resets title back to default so staying on the Draft after an aborted leave is clean.
  await d.discard();
  assert.equal(d.title, "제목 없음");
  assert.equal(d.isTitleDirty, false);
  assert.equal(await d.commit(), true);

  // Save creates an empty file under the typed title and clears isTitleDirty.
  d.edit();
  d.setDraftTitle("Saved Title");
  assert.equal(await d.save(), true);
  assert.deepEqual(log.at(-1), ["create", "C:\\d", "Saved Title", ""]);
  assert.equal(d.path, "C:\\d\\Saved Title.md");
  assert.equal(d.isTitleDirty, false);
});

test("recovered Draft with originalPath title is not title-dirty until the user changes its title", async () => {
  fresh();
  const { ipc, editorMode } = setup();
  const d = DocumentSession.draft({ ipc, editorMode, dir: "C:\\d", title: "old", text: "", originalPath: "C:\\d\\old.md", recovered: true });
  assert.equal(d.isDirty, false);
  assert.equal(d.isTitleDirty, false);
  assert.equal(await d.commit(), true, "empty recovered Draft with untouched title does not ask");

  d.setDraftTitle("renamed-recovered");
  assert.equal(d.isTitleDirty, true);
  assert.equal(await d.commit(), false);
  await d.discard();
  assert.equal(d.title, "old");
  assert.equal(d.isTitleDirty, false);
});
