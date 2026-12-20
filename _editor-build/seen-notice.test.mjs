import assert from "node:assert/strict";
import test from "node:test";

import { createSeenAutoAck, seenNoticeCount, seenNoticeTitle } from "./seen-notice.mjs";

test("the notice needs the highlight on, a pending notice and at least one change", () => {
  assert.equal(seenNoticeCount({ enabled: true, notice: true }, 3), 3);
  assert.equal(seenNoticeCount({ enabled: true, notice: true }, 0), 0);
  assert.equal(seenNoticeCount({ enabled: false, notice: true }, 3), 0);
  assert.equal(seenNoticeCount({ enabled: true, notice: false }, 3), 0);
  assert.equal(seenNoticeCount({ enabled: true }, 3), 0);
  assert.equal(seenNoticeCount(undefined, 3), 0);
  assert.equal(seenNoticeCount({ enabled: true, notice: true }, NaN), 0);
});

test("the title carries the count and no format specifier", () => {
  const title = seenNoticeTitle(4);
  assert.equal(title.includes("4"), true);
  assert.equal(title.includes("%"), false);
});

const pending = { enabled: true, notice: true, baseline: "---\na: 1\n---\nbody\n" };
const shown = "---\na: 2\n---\nbody\n";

test("a pending notice whose diff shows nothing is acknowledged once", () => {
  let posts = 0;
  const ack = createSeenAutoAck(() => posts++);
  ack.update(pending);
  assert.equal(ack.ran(pending, 0, shown), true);
  assert.equal(ack.ran(pending, 0, shown), false);
  ack.update(pending); // the same notice pushed again
  assert.equal(ack.ran(pending, 0, shown), false);
  assert.equal(posts, 1);
});

test("a later notice is acknowledged again after the host cleared the first", () => {
  let posts = 0;
  const ack = createSeenAutoAck(() => posts++);
  ack.ran(pending, 0, shown);
  ack.update({ enabled: false, notice: false, baseline: shown });
  ack.update(pending);
  assert.equal(ack.ran(pending, 0, shown), true);
  assert.equal(posts, 2);
});

test("nothing is acknowledged with changes to show, without a notice, or before the new text is on screen", () => {
  let posts = 0;
  const ack = createSeenAutoAck(() => posts++);
  assert.equal(ack.ran(pending, 2, shown), false);
  assert.equal(ack.ran({ ...pending, notice: false }, 0, shown), false);
  assert.equal(ack.ran({ ...pending, enabled: false }, 0, shown), false);
  assert.equal(ack.ran(pending, 0, null), false); // still loading
  assert.equal(ack.ran(pending, 0, "\uFEFF" + pending.baseline.replace(/\n/g, "\r\n") + "\n"), false); // still the baseline
  assert.equal(posts, 0);
  assert.equal(ack.ran(pending, 0, shown), true); // none of those used the one acknowledgement up
});
