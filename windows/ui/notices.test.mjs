import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createNoticeTimer, NOTICE_HIDE_MS, renameErrorText } from "./notices.js";

test("rename errors: each known code has its own text, anything else gets the file hint", () => {
  assert.equal(renameErrorText("invalidName"), "문서 이름을 다시 확인하세요.");
  assert.equal(renameErrorText("destinationExists"), "같은 이름의 문서가 이미 있습니다.");
  assert.equal(renameErrorText("notFound"), "문서를 찾을 수 없습니다.");
  assert.equal(renameErrorText("changedExternally"), "문서가 Kissmark 밖에서 바뀌었습니다.");
  const fallback = "파일이 읽기 전용이거나 다른 프로그램이 사용 중일 수 있습니다.";
  for (const code of ["writeFailed", "", undefined, null, "toString"]) assert.equal(renameErrorText(code), fallback, String(code));
});

// One pending timer at a time, fired by hand.
function clock() {
  const pending = new Map();
  let next = 1;
  return {
    pending,
    setTimer: (fn, ms) => { pending.set(next, { fn, ms }); return next++; },
    clearTimer: (id) => { pending.delete(id); },
    fire() { const [[id, { fn }]] = pending; pending.delete(id); fn(); },
  };
}
function make(held = false) {
  const c = clock();
  const state = { held, hidden: 0 };
  const timer = createNoticeTimer({ hide: () => { state.hidden++; }, isHeld: () => state.held, setTimer: c.setTimer, clearTimer: c.clearTimer });
  return { c, state, timer };
}

test("notice timer: a success notice hides after its time", () => {
  const { c, state, timer } = make();
  timer.arm(NOTICE_HIDE_MS);
  assert.deepEqual([...c.pending.values()].map((p) => p.ms), [5000]);
  c.fire();
  assert.equal(state.hidden, 1);
  assert.equal(c.pending.size, 0);
});

test("notice timer: a hovered or focused notice stays and is checked again", () => {
  const { c, state, timer } = make(true);
  timer.arm(NOTICE_HIDE_MS);
  c.fire();
  assert.equal(state.hidden, 0);
  assert.equal(c.pending.size, 1, "armed again");
  state.held = false;
  c.fire();
  assert.equal(state.hidden, 1);
});

test("notice timer: a new notice replaces the old timer, and an error notice (0) leaves none", () => {
  const { c, state, timer } = make();
  timer.arm(NOTICE_HIDE_MS);
  timer.arm(10_000);
  assert.deepEqual([...c.pending.values()].map((p) => p.ms), [10_000]);
  timer.arm(0);
  assert.equal(c.pending.size, 0);
  timer.arm(NOTICE_HIDE_MS);
  timer.cancel();
  assert.equal(c.pending.size, 0);
  assert.equal(state.hidden, 0);
});

test("stacked notices: the text keeps its line breaks", () => {
  const css = readFileSync(new URL("./shell.css", import.meta.url), "utf8");
  assert.match(css, /#notice > span \{[^}]*white-space: pre-line;[^}]*\}/);
});
