import { test } from "node:test";
import assert from "node:assert/strict";
import { decideDiskChange, sameVersion, startDiskWatch } from "./disk-watch.js";
import { DocumentSession } from "./session.js";

const v = (mtimeMs, size = 10) => ({ mtimeMs, size, createdMs: null });

test("only a changed version in clean Read Mode reloads", () => {
  assert.equal(decideDiskChange({ known: v(1), disk: v(1), editing: false, dirty: false }), "unchanged");
  assert.equal(decideDiskChange({ known: v(1), disk: v(2), editing: false, dirty: false }), "reload");
  assert.equal(decideDiskChange({ known: v(1), disk: v(1, 11), editing: false, dirty: false }), "reload");
  assert.equal(decideDiskChange({ known: v(1), disk: v(2), editing: true, dirty: false }), "keepEdits");
  assert.equal(decideDiskChange({ known: v(1), disk: v(2), editing: false, dirty: true }), "keepEdits");
  assert.equal(decideDiskChange({ known: null, disk: v(2), editing: false, dirty: false }), "unchanged", "a Draft has no file");
  assert.ok(sameVersion(v(3), { ...v(3), createdMs: 99 }), "creation time is not compared, as in write_document");
});

function harness({ doc, disk }) {
  const calls = { reload: 0, notify: 0, version: 0 };
  const timers = { setTimeout: () => 1, clearTimeout() {} }; // checks run by hand
  const state = { doc, disk };
  const watch = startDiskWatch({
    current: () => state.doc,
    version: async () => { calls.version++; if (state.disk instanceof Error) throw state.disk; return state.disk; },
    reload: async () => { calls.reload++; state.doc = { ...state.doc, version: state.disk }; },
    notify: () => { calls.notify++; },
    timers,
  });
  return { watch, calls, state };
}

test("an outside write reloads a clean Read-Mode Document once", async () => {
  const { watch, calls, state } = harness({ doc: { path: "C:\\d\\a.md", version: v(1), editing: false, dirty: false }, disk: v(1) });
  await watch.check();
  assert.equal(calls.reload, 0);
  state.disk = v(2);
  await watch.check();
  await watch.check();
  assert.equal(calls.reload, 1, "the reload adopted the new version");
});

test("while editing, edits are kept and one notice is shown per outside write", async () => {
  const { watch, calls, state } = harness({ doc: { path: "C:\\d\\a.md", version: v(1), editing: true, dirty: true }, disk: v(2) });
  await watch.check();
  await watch.check();
  assert.deepEqual([calls.reload, calls.notify], [0, 1]);
  state.disk = v(3);
  await watch.check();
  assert.equal(calls.notify, 2, "a second outside write is news again");
});

test("the app's own save is never an outside write, whichever answer comes first", async () => {
  const deferred = () => { let resolve; const promise = new Promise((r) => { resolve = r; }); return { promise, resolve }; };
  for (const order of ["save began first", "check began first, save ends last", "check began first, save ends first"]) {
    const write = deferred(), read = deferred(), writing = deferred();
    const calls = { reload: 0, notify: 0 };
    let disk = read.promise;
    const session = DocumentSession.open({ path: "C:\\d\\a.md", text: "a", bom: false, version: v(1) }, {
      ipc: { writeDocument: () => { writing.resolve(); return write.promise; } }, editorMode: { toRead: async () => {}, toEdit: async () => {} },
    });
    const watch = startDiskWatch({
      current: () => ({ path: session.path, version: session.version, editing: session.mode === "edit", dirty: session.isDirty, saving: session.isSaving }),
      version: () => disk, reload: async () => { calls.reload++; }, notify: () => { calls.notify++; },
      timers: { setTimeout: () => 1, clearTimeout() {} },
    });
    session.edit();
    session.setText("a typed");
    const started = async () => { const saved = session.commit(); await writing.promise; return { saved }; };
    if (order === "save began first") {
      const { saved } = await started();
      read.resolve(v(2)); // the write landed, its answer has not
      await watch.check();
      write.resolve(v(2));
      await saved;
    } else {
      const checked = watch.check();
      const { saved } = await started();
      if (order.endsWith("last")) { read.resolve(v(2)); await checked; write.resolve(v(2)); await saved; }
      else { write.resolve(v(2)); await saved; session.edit(); read.resolve(v(1)); await checked; }
    }
    assert.deepEqual(calls, { reload: 0, notify: 0 }, order);

    session.edit();
    disk = Promise.resolve(v(3));
    await watch.check();
    assert.deepEqual(calls, { reload: 0, notify: 1 }, `${order}: an outside write after it is still reported`);
  }
});

test("no Document, a Draft, a missing file or a switched Document does nothing", async () => {
  const empty = harness({ doc: null, disk: v(2) });
  await empty.watch.check();
  assert.equal(empty.calls.version, 0);
  const draft = harness({ doc: { path: null, version: null, editing: true, dirty: true }, disk: v(2) });
  await draft.watch.check();
  assert.equal(draft.calls.version, 0);
  const gone = harness({ doc: { path: "C:\\d\\a.md", version: v(1), editing: false, dirty: false }, disk: new Error("notFound") });
  await gone.watch.check();
  assert.deepEqual([gone.calls.reload, gone.calls.notify], [0, 0]);

  let switched;
  const watch = startDiskWatch({
    current: () => switched ?? { path: "C:\\d\\a.md", version: v(1), editing: false, dirty: false },
    version: async () => { switched = { path: "C:\\d\\b.md", version: v(5), editing: false, dirty: false }; return v(2); },
    reload: async () => assert.fail("must not reload another Document"),
    notify: () => assert.fail("must not notify"),
    timers: { setTimeout: () => 1, clearTimeout() {} },
  });
  await watch.check();
});

test("the next check is scheduled only after the last one ended, and stop cancels it", async () => {
  const scheduled = [];
  const cleared = [];
  const watch = startDiskWatch({
    current: () => null, version: async () => v(1), reload: async () => {}, notify: () => {},
    interval: 1000,
    timers: { setTimeout: (fn, ms) => { scheduled.push([fn, ms]); return scheduled.length; }, clearTimeout: (id) => cleared.push(id) },
  });
  assert.equal(scheduled.length, 1);
  assert.equal(scheduled[0][1], 1000);
  await scheduled[0][0]();
  assert.equal(scheduled.length, 2);
  watch.stop();
  assert.deepEqual(cleared, [2]);
  await scheduled[1][0]();
  assert.equal(scheduled.length, 2, "nothing scheduled after stop");
});
