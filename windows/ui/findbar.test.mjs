import { test } from "node:test";
import assert from "node:assert/strict";
import { FindModel, findStatus, stepIndex } from "./findbar.js";

const open = (query = "abc") => { const m = new FindModel(); m.query = query; m.present(); return m; };

test("request ids grow and carry the options and the step", () => {
  const m = open();
  m.caseSensitive = true;
  const a = m.request(0), b = m.request(1);
  assert.equal(b.id, a.id + 1);
  assert.deepEqual({ ...b, id: 0 }, { id: 0, query: "abc", caseSensitive: true, wholeWord: false, regex: false, step: 1 });
  assert.equal(m.last, b);
});

test("a stale id result is ignored, the newest is taken", () => {
  const m = open();
  const first = m.search(), second = m.search();
  assert.equal(m.receive({ id: first.id, total: 9, active: 3, error: null }), false);
  assert.deepEqual([m.total, m.active], [0, -1], "nothing from the stale answer");
  assert.equal(m.receive({ id: second.id, total: 4, active: 1, error: null }), true);
  assert.deepEqual([m.total, m.active], [4, 1]);
  assert.equal(findStatus(m), "2/4");
});

test("an answer after the bar closed is ignored", () => {
  const m = open();
  const r = m.search();
  m.close();
  assert.equal(m.receive({ id: r.id, total: 2, active: 0, error: null }), false);
  assert.equal(m.total, 0);
});

test("step wraps both ways", () => {
  assert.equal(stepIndex(2, 3, 1), 0);
  assert.equal(stepIndex(0, 3, -1), 2);
  assert.equal(stepIndex(-1, 3, 1), 0, "from no active match, next is the first");
  assert.equal(stepIndex(-1, 3, -1), 2, "and previous is the last, as in the editor");
  assert.equal(stepIndex(0, 0, 1), -1);
  const m = open();
  m.receive({ id: m.search().id, total: 3, active: 2, error: null });
  assert.equal(m.next().step, 1);
  assert.equal(m.active, 0, "shown at once, before the editor answers");
  assert.equal(m.previous().step, -1);
  assert.equal(m.active, 2);
});

test("invalid-regex is an error state, not 'no results'", () => {
  const m = open("(");
  m.regex = true;
  const r = m.search();
  assert.equal(m.receive({ id: r.id, total: 0, active: -1, error: "invalid-regex" }), true);
  assert.equal(m.invalidRegex, true);
  assert.equal(findStatus(m), "올바르지 않은 정규식");
  const again = m.search();
  assert.equal(m.invalidRegex, false, "a new search clears it");
  m.receive({ id: again.id, total: 0, active: -1, error: null });
  assert.equal(findStatus(m), "결과 없음");
});

test("close sends an empty query, keeps the text, and present() re-runs it", () => {
  const m = open("가나다");
  const c = m.close();
  assert.equal(c.query, "");
  assert.equal(m.isPresented, false);
  assert.equal(m.query, "가나다");
  const p = m.present();
  assert.equal(p.query, "가나다");
  assert.equal(p.step, 0);
});

test("present() with no query sends nothing; next() on a closed bar opens it", () => {
  const m = new FindModel();
  assert.equal(m.present(), null);
  m.query = "x";
  m.close();
  assert.equal(m.next().step, 0, "a closed bar opens on the remembered query instead of stepping");
  assert.equal(m.isPresented, true);
});

test("present() bumps focusToken so an open bar takes the focus again", () => {
  const m = new FindModel();
  const t = m.focusToken;
  m.present();
  m.present();
  assert.equal(m.focusToken, t + 2);
});

test("the last request survives for the resend after ready", () => {
  const m = open();
  const r = m.search();
  assert.deepEqual(m.last, r);
  // A re-sent request keeps its id, so the editor's answer to it is accepted.
  assert.equal(m.receive({ id: m.last.id, total: 1, active: 0, error: null }), true);
});
