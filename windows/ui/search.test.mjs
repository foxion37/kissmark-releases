import { test } from "node:test";
import assert from "node:assert/strict";
import { describeSearch, SearchModel } from "./search.js";

const hit = (n) => ({ path: `C:\\f\\${n}.md`, title: String(n), snippet: `s${n}` });
function make() {
  const calls = { search: [], cancel: [] };
  const m = new SearchModel({
    searchFolder: async (q, id) => { calls.search.push([q, id]); },
    cancelSearch: async (id) => { calls.cancel.push(id); },
  });
  return { m, calls };
}
const run = (m, q) => { m.setQuery(q); m.start(); return m.id; };

test("blank query is idle and starts nothing", () => {
  const { m, calls } = make();
  m.setQuery("   ");
  m.start();
  assert.equal(m.phase, "idle");
  assert.deepEqual(calls.search, []);
  assert.equal(describeSearch(m).kind, "idle");
});

test("a result or done of an older search is ignored (no stale results after a new query)", () => {
  const { m, calls } = make();
  const old = run(m, "a");
  m.receiveResult({ searchId: old, results: [hit(1)] });
  const now = run(m, "ab");
  assert.notEqual(now, old);
  assert.deepEqual(calls.cancel, [old], "the running search was cancelled by id");
  assert.equal(m.receiveResult({ searchId: old, results: [hit(2)] }), false);
  assert.equal(m.receiveDone({ searchId: old, failures: ["x"], skippedOnline: 3 }), false);
  assert.deepEqual([m.results.length, m.failures.length, m.skippedOnline, m.phase], [0, 0, 0, "loading"]);
  m.receiveResult({ searchId: now, results: [hit(3)] });
  assert.deepEqual(m.results.map((r) => r.title), ["3"]);
});

test("a pending query that never started cancels nothing", () => {
  const { m, calls } = make();
  m.setQuery("a");
  m.setQuery("ab");
  assert.deepEqual(calls.cancel, []);
  assert.equal(m.phase, "pending");
});

test("batches append, the first result is selected, arrows clamp", () => {
  const { m } = make();
  const id = run(m, "q");
  m.receiveResult({ searchId: id, results: [hit(1), hit(2)] });
  m.receiveResult({ searchId: id, results: [hit(3)] });
  assert.equal(m.selection, hit(1).path);
  m.moveSelection(1); m.moveSelection(1); m.moveSelection(1);
  assert.equal(m.selection, hit(3).path);
  m.moveSelection(-1);
  assert.equal(m.selection, hit(2).path);
  m.moveSelection(-9);
  assert.equal(m.selection, hit(1).path);
});

test("Return opens the highlighted result only once the search finished; before that it does nothing", () => {
  const { m, calls } = make();
  const id = run(m, "q");
  m.receiveResult({ searchId: id, results: [hit(1)] });
  assert.equal(m.submit(), null, "still loading");
  assert.equal(calls.search.length, 1, "and it does not start a second search");
  m.receiveDone({ searchId: id, failures: [], skippedOnline: 0 });
  assert.equal(m.submit().path, hit(1).path);
});

test("Return on a pending query searches now", () => {
  const { m, calls } = make();
  m.setQuery("typed");
  assert.equal(m.submit(), null);
  assert.deepEqual(calls.search.map((c) => c[0]), ["typed"]);
});

test("the query is trimmed for Rust", () => {
  const { m, calls } = make();
  run(m, "  한글  ");
  assert.equal(calls.search[0][0], "한글");
});

test("states: loading, no match, results, failure, partial failure, skipped online stay distinct", () => {
  const { m } = make();
  let id = run(m, "q");
  assert.equal(describeSearch(m).kind, "loading");
  m.receiveDone({ searchId: id, failures: [], skippedOnline: 0 });
  assert.deepEqual(describeSearch(m), { kind: "none", lines: ["일치하는 문서가 없습니다."] });

  id = run(m, "q");
  m.receiveResult({ searchId: id, results: [hit(1), hit(2)] });
  m.receiveDone({ searchId: id, failures: [], skippedOnline: 0 });
  assert.deepEqual(describeSearch(m), { kind: "results", lines: ["2개 결과"] });

  id = run(m, "q");
  m.receiveDone({ searchId: id, failures: ["C:\\f\\a.md", "C:\\f\\sub"], skippedOnline: 0 });
  const failed = describeSearch(m);
  assert.equal(failed.kind, "failed");
  assert.equal(failed.lines[0], "검색하지 못했습니다.");
  assert.match(failed.lines[1], /읽지 못한 항목 2개: a\.md, sub/);

  id = run(m, "q");
  m.receiveResult({ searchId: id, results: [hit(1)] });
  m.receiveDone({ searchId: id, failures: ["C:\\f\\bad.md"], skippedOnline: 0 });
  const partial = describeSearch(m);
  assert.equal(partial.kind, "partial");
  assert.deepEqual(partial.lines.slice(0, 2), ["일부 항목을 읽지 못했습니다.", "1개 결과"]);
  assert.equal(m.submit().path, hit(1).path, "partial results stay openable");

  id = run(m, "q");
  m.receiveDone({ searchId: id, failures: [], skippedOnline: 4 });
  const online = describeSearch(m);
  assert.equal(online.kind, "none", "online-only files are not a failure");
  assert.match(online.lines[1], /4개/);
});

test("a search that cannot start is a failure, not an empty result", async () => {
  const m = new SearchModel({ searchFolder: async () => { throw new Error("no ipc"); }, cancelSearch: async () => {} });
  run(m, "q");
  await new Promise((r) => setImmediate(r));
  assert.equal(describeSearch(m).kind, "failed");
});

test("cancel (sheet closed) stops the run and drops its late events, keeps the query", () => {
  const { m, calls } = make();
  const id = run(m, "keep");
  m.cancel();
  assert.deepEqual(calls.cancel, [id]);
  assert.equal(m.receiveResult({ searchId: id, results: [hit(1)] }), false);
  assert.equal(m.query, "keep");
});

// The sheet appends rows for the new tail of the same array and starts over on a new one (5,000 streamed results).
test("batches grow one results array; a new query starts a new one", () => {
  const { m } = make();
  const id = run(m, "a");
  const first = m.results;
  m.receiveResult({ searchId: id, results: [hit(1)] });
  m.receiveResult({ searchId: id, results: [hit(2), hit(3)] });
  assert.equal(m.results, first);
  assert.deepEqual(m.results.map((r) => r.title), ["1", "2", "3"]);
  run(m, "b");
  assert.notEqual(m.results, first);
  assert.equal(m.results.length, 0);
  assert.equal(first.length, 3, "the old array is left alone");
});
