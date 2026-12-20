import test from "node:test";
import assert from "node:assert/strict";
import { ChangeView, normalizeSeen, sameSeen } from "./seen.js";

const session = (changeBaseline) => ({ changeBaseline });

test("seen texts compare without BOM, CR and trailing white space, and nothing else", () => {
  assert.equal(normalizeSeen("\uFEFFa\r\nb\rc \n\n"), "a\nb\nc");
  assert.equal(sameSeen("\uFEFFa\r\nb\n", "a\nb"), true);
  assert.equal(sameSeen("a\n b", "a\nb"), false, "inner white space counts");
  assert.equal(sameSeen(" a", "a"), false, "leading white space counts");
  assert.equal(sameSeen(null, "a"), false);
  assert.equal(sameSeen(undefined, undefined), false, "nothing stored is never the same");
});

test("a normal open: no stored text or the same text shows nothing; the first is recorded", () => {
  const view = new ChangeView();
  assert.deepEqual(view.opened({ seen: null, text: "now", reading: true }), { store: "now" });
  assert.deepEqual(view.opened({ seen: undefined, text: "now", reading: true }), { store: "now" });
  assert.deepEqual(view.opened({ seen: "now\r\n", text: "now", reading: true }), {}, "only written when absent or different");
  assert.deepEqual([view.shows, view.notice], [false, false]);
  assert.deepEqual(view.payload(session("now")), { enabled: false, baseline: "now", notice: false });
});

test("a normal open of a Document that changed since it was seen turns 변경 표시 on against the seen text", () => {
  const view = new ChangeView();
  assert.deepEqual(view.opened({ seen: "old", text: "new", reading: true }), { baseline: "old" });
  assert.deepEqual([view.shows, view.notice], [true, true]);
  assert.deepEqual(view.payload(session("old")), { enabled: true, baseline: "old", notice: true });
  assert.deepEqual(view.payload(null), { enabled: false, baseline: "", notice: false });
});

test("the answer arriving after 수정 started, or for a huge source-only file, shows no notice", () => {
  const editing = new ChangeView();
  assert.deepEqual(editing.opened({ seen: "old", text: "new", reading: false }), { store: "new" });
  assert.deepEqual([editing.shows, editing.notice], [false, false]);
  const huge = new ChangeView();
  assert.deepEqual(huge.opened({ seen: "old", text: "new", reading: true, huge: true }), {});
  assert.deepEqual(huge.opened({ seen: null, text: "new", reading: true, huge: true }), {}, "and stores nothing");
  assert.deepEqual([huge.shows, huge.notice], [false, false]);
});

test("an outside reload shows what it changed, and keeps the baseline of a notice that still waits", () => {
  const view = new ChangeView();
  assert.equal(view.reloadedOutside({ baseline: "at open", shown: "v1" }), "v1", "the text that was on screen");
  assert.deepEqual([view.shows, view.notice], [true, true]);
  assert.equal(view.reloadedOutside({ baseline: "v1", shown: "v2" }), "v1", "a second write: still against v1");

  const manual = new ChangeView();
  manual.toggle(); // 변경 표시 on by hand, no notice: the reload starts from the screen
  assert.equal(manual.reloadedOutside({ baseline: "edit start", shown: "v1" }), "v1");

  const unseen = new ChangeView();
  unseen.opened({ seen: "old", text: "v1", reading: true });
  assert.equal(unseen.reloadedOutside({ baseline: "old", shown: "v1" }), "old", "the reader never saw v1");
});

test("an outside reload of a huge source-only file moves the baseline and raises nothing", () => {
  const view = new ChangeView();
  assert.equal(view.reloadedOutside({ baseline: "at open", shown: "v1", huge: true }), "v1");
  assert.deepEqual([view.shows, view.notice], [false, false], "no forced diff, no notice");

  view.toggle(); // 변경 표시 on by hand stays on, still without the notice
  assert.equal(view.reloadedOutside({ baseline: "v1", shown: "v2", huge: true }), "v2");
  assert.deepEqual([view.shows, view.notice], [true, false]);

  // A notice raised while the file was still small keeps its baseline and is not touched.
  const pending = new ChangeView();
  pending.opened({ seen: "old", text: "v1", reading: true });
  assert.equal(pending.reloadedOutside({ baseline: "old", shown: "v1", huge: true }), "old");
  assert.deepEqual([pending.shows, pending.notice], [true, true]);
});

test("본 것으로 표시 turns both off; 검토 완료 and 수정 only drop the card; the manual toggle leaves the notice", () => {
  const view = new ChangeView();
  view.opened({ seen: "old", text: "new", reading: true });
  view.toggle();
  assert.deepEqual([view.shows, view.notice], [false, true]);
  assert.deepEqual(view.payload(session("old")), { enabled: false, baseline: "old", notice: false }, "the card follows enabled");
  view.toggle();
  assert.deepEqual(view.payload(session("old")), { enabled: true, baseline: "old", notice: true });

  view.completed();
  assert.deepEqual([view.shows, view.notice], [true, false]);
  view.notice = true;
  view.editing();
  assert.deepEqual([view.shows, view.notice], [true, false]);
  view.notice = true;
  view.acknowledged();
  assert.deepEqual([view.shows, view.notice], [false, false]);

  view.reloadedOutside({ baseline: "a", shown: "b" });
  view.reset(); // another Document
  assert.deepEqual([view.shows, view.notice], [false, false]);
});
