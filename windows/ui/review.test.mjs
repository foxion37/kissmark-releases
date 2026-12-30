import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { Review } from "./review.js";
import { Surface } from "./surface.js";
import { createActionQueue } from "./title.js";
import { SurfaceBridge } from "./surface-bridge.js";

const ready = { type: "ready", markdown: "", mode: "read" };
const first = { path: "C:\\notes\\first.md", text: "## 결정\n원문" };
const second = { path: "C:\\notes\\second.md", text: "## 경고\n둘째" };
const point = { id: 1, source: "rule", kind: "decision", heading: "결정", quote: "원문", note: null, checkedAt: null, comment: null };
const status = (points = [point], completedAt = null) => ({ points, completedAt });

const settled = () => new Promise((resolve) => setImmediate(resolve)); // a refresh answers after its queued job ends

function setup() {
  const pushed = [];
  const calls = [];
  const work = [];
  const errors = [];
  const data = new Map();
  let documentId = 0;
  const ipc = {
    async openReview(path, text) { calls.push(["open", path, text]); return { documentId: ++documentId, status: status() }; },
    async reviewAction(id, action) {
      calls.push([id, action]);
      return status([{ ...point, checkedAt: 12_000, comment: action.comment ?? null }], 13_000);
    },
  };
  const review = new Review({
    ipc,
    storage: { getItem: (k) => data.get(k), setItem: (k, v) => data.set(k, v) },
    push: (payload) => bridge.updateReview(payload),
    enqueue: (job) => work.push(job),
    onError: (kind) => errors.push(kind),
    formatDate: (ms) => `date ${ms}`,
  });
  const bridge = new SurfaceBridge({
    commands: { setReview: (payload) => pushed.push(payload) },
    onTextChange() {}, onError() {}, onReview: (msg) => review.receive(msg, () => "최신 본문"),
  });
  return { bridge, review, pushed, ipc, calls, work, errors, data };
}

test("ready and reopen send the review payload, while clearing removes points and marks", async () => {
  const { bridge, review, pushed, calls } = setup();
  await review.open(first);
  assert.deepEqual(pushed, []);
  bridge.receive(ready);
  assert.deepEqual(pushed, [{ points: [{ ...point, checked: false }], expanded: true, completedAt: null, completedLabel: null, waiting: false }]);
  await review.open(first);
  assert.equal(pushed.length, 2);
  assert.deepEqual(calls, [["open", first.path, first.text], ["open", first.path, first.text]]);
  review.clear();
  assert.equal(pushed.at(-1), null);
  bridge.didStartLoading();
  bridge.receive(ready);
  assert.equal(pushed.at(-1), null);
});

test("check, uncheck, comment and complete carry the current ID and only complete takes a snapshot", async () => {
  const { bridge, review, calls, work, pushed, data } = setup();
  await review.open(first);
  bridge.receive(ready);
  for (const msg of [
    { type: "reviewCheck", id: 1 }, { type: "reviewUncheck", id: 1 },
    { type: "reviewComment", id: 1, comment: "봤음" }, { type: "reviewComplete" },
  ]) bridge.receive(msg);
  bridge.receive({ type: "reviewCheck", id: 1.5 });
  bridge.receive({ type: "reviewComment", id: 1, comment: true });
  bridge.receive({ type: "reviewExpanded", expanded: "false" });
  bridge.receive({ type: "reviewExpanded", expanded: false });
  for (const job of work) await job();
  assert.equal(data.get("kissmark.review.expanded"), "false");
  assert.equal(pushed.at(-1).expanded, false);
  assert.deepEqual(calls.slice(1), [
    [1, { type: "check", id: 1 }], [1, { type: "uncheck", id: 1 }],
    [1, { type: "comment", id: 1, comment: "봤음" }], [1, { type: "complete", text: "최신 본문" }],
  ]);
  assert.deepEqual(pushed.at(-1), {
    points: [{ ...point, checked: true, checkedAt: 12 }], completedAt: 13, completedLabel: "date 13000", expanded: false, waiting: false,
  });
});

test("내 코멘트: reviewAddUser and reviewRemove reach Rust as addUser and remove, malformed ones do not", async () => {
  const { bridge, review, calls, work, errors, ipc, pushed } = setup();
  await review.open(first);
  bridge.receive(ready);
  bridge.receive({ type: "reviewAddUser", quote: "고른 문장", comment: "내 생각", heading: "결정" });
  bridge.receive({ type: "reviewAddUser", quote: "제목 없는 곳", comment: "", heading: null });
  bridge.receive({ type: "reviewAddUser", quote: "heading 없음", comment: "" });
  bridge.receive({ type: "reviewRemove", id: 4 });
  for (const bad of [
    { type: "reviewAddUser", quote: 1, comment: "" }, { type: "reviewAddUser", quote: "q" },
    { type: "reviewAddUser", quote: "q", comment: "c", heading: 3 }, { type: "reviewAddUser", comment: "c", id: 1 },
    { type: "reviewRemove" }, { type: "reviewRemove", id: 0 }, { type: "reviewRemove", id: "4" },
  ]) bridge.receive(bad);
  assert.equal(work.length, 4);
  for (const job of work) await job();
  assert.deepEqual(calls.slice(1), [
    [1, { type: "addUser", quote: "고른 문장", comment: "내 생각", heading: "결정" }],
    [1, { type: "addUser", quote: "제목 없는 곳", comment: "", heading: null }],
    [1, { type: "addUser", quote: "heading 없음", comment: "", heading: null }],
    [1, { type: "remove", id: 4 }],
  ]);
  assert.deepEqual(errors, []);

  // Rust refuses (a 51st point, an empty quote, a point that is not theirs): the card is restored and the error shown.
  const before = pushed.at(-1);
  ipc.reviewAction = async () => { throw { code: "writeFailed" }; };
  bridge.receive({ type: "reviewAddUser", quote: " ", comment: "", heading: null });
  await work[4]();
  assert.deepEqual(errors, ["save"]);
  assert.deepEqual(pushed.at(-1), before);
});

test("reviewResolve reaches Rust as resolve, malformed ones do not", async () => {
  const { bridge, review, calls, work } = setup();
  await review.open(first);
  bridge.receive(ready);
  bridge.receive({ type: "reviewResolve", id: 1, resolved: true });
  bridge.receive({ type: "reviewResolve", id: 1, resolved: false });
  for (const bad of [{}, { id: 1 }, { id: 1, resolved: "true" }, { id: 1, resolved: null }, { id: 0, resolved: true }, { resolved: true }]) {
    bridge.receive({ type: "reviewResolve", ...bad });
  }
  assert.equal(work.length, 2);
  for (const job of work) await job();
  assert.deepEqual(calls.slice(1), [[1, { type: "resolve", id: 1, resolved: true }], [1, { type: "resolve", id: 1, resolved: false }]]);
});

test("refresh publishes only a change, does not pile up, and fails silently", async () => {
  const { bridge, review, ipc, work, pushed, errors } = setup();
  review.refresh();
  assert.equal(work.length, 0, "no Document");
  await review.open(first);
  bridge.receive(ready);
  const published = pushed.length;
  const asked = [];
  let answer = async () => null;
  ipc.refreshReview = (id) => { asked.push(id); return answer(); };

  review.refresh();
  review.refresh();
  assert.equal(work.length, 1, "one waits in the queue at a time");
  await work[0]();
  assert.deepEqual(asked, [1]);
  assert.equal(pushed.length, published, "unchanged: the card is not redrawn");

  const replies = [{ author: "agent", agent: "a", body: "고침" }];
  answer = async () => status([{ ...point, replies, resolved: true }]);
  review.refresh();
  await work[1]();
  await settled();
  assert.deepEqual(pushed.at(-1).points, [{ ...point, replies, resolved: true, checked: false }]);

  answer = async () => { throw new Error("writeFailed"); };
  review.refresh();
  await work[2]();
  await settled();
  assert.deepEqual(errors, []);
  assert.equal(pushed.length, published + 1);

  // A failure does not stop the next one, and a reply for a Document left meanwhile is dropped.
  let finish;
  answer = () => new Promise((resolve) => { finish = resolve; });
  review.refresh();
  await work[3]();
  await review.open(second);
  finish(status([{ ...point, quote: "이전 문서" }]));
  await settled();
  assert.equal(pushed.at(-1).points[0].quote, "원문");
  review.refresh();
  await review.open(first);
  await work[4]();
  assert.deepEqual(asked, [1, 1, 1, 1], "queued before a switch: not asked");
});

test("waiting reaches the card when a wait begins and ends", async () => {
  const { bridge, review, ipc, work, pushed } = setup();
  await review.open(first);
  bridge.receive(ready);
  for (const waiting of [true, false]) {
    ipc.refreshReview = async () => ({ ...status(), waiting });
    review.refresh();
    await work.at(-1)();
    await settled();
    assert.equal(pushed.at(-1).waiting, waiting);
  }
});

test("a refresh waiting for its answer does not hold the shell's queue, and the card's actions still come after it (#130)", async () => {
  const pushed = [], calls = [];
  const queue = createActionQueue({ onError: (e) => { throw e; } });
  let answer;
  const review = new Review({
    ipc: {
      async openReview() { return { documentId: 1, status: status() }; },
      refreshReview() { calls.push("ask"); return new Promise((resolve) => { answer = resolve; }); },
      async reviewAction(id, { type }) { calls.push(type); return status([{ ...point, comment: "from the action" }]); },
    },
    storage: { getItem() {}, setItem() {} }, push: (payload) => pushed.push(payload),
    enqueue: (job) => queue.serial(job)(), onError: assert.fail, formatDate: String,
  });
  await review.open(first);
  for (const later of ["check", "incoming"]) {
    calls.length = 0;
    review.refresh();
    await settled();
    let drafted = false;
    queue.serial(async () => { drafted = true; })(); // Ctrl+N
    await settled();
    assert.equal(drafted, true, `${later}: Ctrl+N runs while the answer is still out`);

    if (later === "check") review.receive({ type: "reviewCheck", id: 1 }, () => "");
    else queue.serial(() => review.addIncoming(first.path, () => "", async () => { calls.push("incoming"); return status([{ ...point, comment: "from the action" }]); }))();
    review.refresh();
    await settled();
    assert.deepEqual(calls, ["ask"], `${later}: the action waits for the answer, and no second refresh starts`);
    answer(status([{ ...point, comment: "older" }]));
    await queue.queue;
    assert.deepEqual(calls, ["ask", later]);
    assert.equal(pushed.at(-1).points[0].comment, "from the action", `${later}: the older answer does not replace it`);
  }
});

test("a user point is published like any other, checked and with its comment", async () => {
  const { bridge, review, ipc, work, pushed } = setup();
  await review.open(first);
  bridge.receive(ready);
  const mine = { id: 2, source: "user", kind: "user", heading: null, quote: "고른 문장", note: null, checkedAt: 5_000, checkedBy: "user", comment: "내 생각" };
  ipc.reviewAction = async () => status([point, mine]);
  bridge.receive({ type: "reviewAddUser", quote: "고른 문장", comment: "내 생각", heading: null });
  await work[0]();
  assert.deepEqual(pushed.at(-1).points[1], { ...mine, checked: true, checkedAt: 5 });
});

test("seen: only an open that asks gets the stored text, once the attach is current", async () => {
  const { review, ipc } = setup();
  const opened = [];
  ipc.openReview = async (path) => ({ documentId: 1, status: status(), seen: path === first.path ? "지난 글" : null });
  await review.open(first, { onOpened: (o) => opened.push(o) });
  assert.deepEqual(opened, [{ path: first.path, text: first.text, seen: "지난 글" }]);
  await review.open(first); // re-selecting the open Document, an outside reload, a rename
  assert.equal(opened.length, 1);
  await review.open(second, { onOpened: (o) => opened.push(o) });
  assert.deepEqual(opened[1], { path: second.path, text: second.text, seen: null });

  // An earlier build's reply has no `seen`.
  ipc.openReview = async () => ({ documentId: 2, status: status() });
  await review.open(first, { onOpened: (o) => opened.push(o) });
  assert.equal(opened[2].seen, null);

  // Replaced before Rust answers: the old Document's callback never runs.
  let finish;
  ipc.openReview = () => new Promise((resolve) => { finish = resolve; });
  const slow = review.open(first, { onOpened: () => opened.push("stale") });
  ipc.openReview = async () => ({ documentId: 3, status: status(), seen: null });
  await review.open(second);
  finish({ documentId: 9, status: status(), seen: "x" });
  await slow;
  assert.equal(opened.length, 3);

  // A failed open reports the error and calls nothing.
  ipc.openReview = async () => { throw new Error("no"); };
  await review.open(first, { onOpened: () => opened.push("failed") });
  assert.equal(opened.length, 3);
});

test("markSeen stores a text once, compares it normalized, and follows 검토 완료", async () => {
  const { bridge, review, ipc, calls, work, errors, pushed } = setup();
  ipc.openReview = async (path, text) => { calls.push(["open", path, text]); return { documentId: 1, status: status(), seen: "본 글\n" }; };
  await review.open(first);
  bridge.receive(ready);
  const published = pushed.length;
  review.markSeen("\uFEFF본 글\r\n\r\n"); // the same text to the comparison: nothing is written
  review.markSeen("새 글");
  review.markSeen("새 글\n");
  for (const job of work) await job();
  assert.deepEqual(calls.slice(1), [[1, { type: "seen", text: "새 글" }]]);
  assert.equal(pushed.length, published, "bookkeeping: the card is not redrawn");

  bridge.receive({ type: "reviewComplete" }); // Rust stores the completed text as seen
  await work.at(-1)();
  review.markSeen("최신 본문");
  await work.at(-1)();
  assert.deepEqual(calls.slice(2), [[1, { type: "complete", text: "최신 본문" }]]);

  // A failure is silent and the next call tries again; a stale attach (null) stores nothing either.
  ipc.reviewAction = async (id, action) => { calls.push([id, action]); throw new Error("writeFailed"); };
  review.markSeen("또 다른 글");
  await work.at(-1)();
  ipc.reviewAction = async (id, action) => { calls.push([id, action]); return null; };
  review.markSeen("또 다른 글");
  await work.at(-1)();
  ipc.reviewAction = async (id, action) => { calls.push([id, action]); return status(); };
  review.markSeen("또 다른 글");
  await work.at(-1)();
  review.markSeen("또 다른 글");
  await work.at(-1)();
  assert.equal(calls.filter(([, a]) => a?.type === "seen" && a.text === "또 다른 글").length, 3);
  assert.deepEqual(errors, []);
});

test("markSeen waits for the review ID, and does nothing without a Document or after a switch", async () => {
  const { review, ipc, calls, work } = setup();
  review.markSeen("없음");
  assert.equal(work.length, 0);
  let finish;
  ipc.openReview = () => new Promise((resolve) => { finish = resolve; });
  const opening = review.open(first);
  review.markSeen(first.text);
  const storing = work[0]();
  assert.deepEqual(calls, []);
  finish({ documentId: 7, status: status(), seen: null });
  await opening;
  await storing;
  assert.deepEqual(calls, [[7, { type: "seen", text: first.text }]]);

  review.markSeen("늦은 글");
  ipc.openReview = async () => ({ documentId: 8, status: status(), seen: null });
  await review.open(second);
  await work[1]();
  assert.equal(calls.length, 1, "the earlier Document's text is not stored under the new one");
});

test("a save made while leaving a Document is recorded as seen for that Document, before the switch", async () => {
  const { review, ipc, calls, work } = setup();
  let documentId = 0;
  ipc.openReview = async (path, text) => { calls.push(["open", path, text]); return { documentId: ++documentId, status: status(), seen: text }; };
  await review.open(first);
  // What the shell's serial openDocument job does: flush the edit (the write records itself), then switch.
  const leaveAndOpen = async () => {
    await review.markSaved(first.path, "떠나며 저장한 글");
    await review.open(second);
  };
  await leaveAndOpen();
  assert.deepEqual(calls.slice(1), [[1, { type: "seen", text: "떠나며 저장한 글" }], ["open", second.path, second.text]]);
  assert.equal(work.length, 0, "nothing was left for the queue, which only runs after the switch");

  // The queued form of the same call is what used to be dropped.
  review.markSeen("대기열의 글");
  await review.open(first);
  await work[0]();
  assert.equal(calls.filter(([, a]) => a?.text === "대기열의 글").length, 0);
});

test("markSaved skips an unchanged text and another path, waits for the review ID, and fails silently", async () => {
  const { review, ipc, calls, errors } = setup();
  await review.markSaved(first.path, "없음"); // no Document
  let finish;
  ipc.openReview = () => new Promise((resolve) => { finish = resolve; });
  const opening = review.open(first);
  const saving = review.markSaved(first.path, "저장한 글");
  await Promise.resolve();
  assert.deepEqual(calls, []);
  finish({ documentId: 7, status: status(), seen: "본 글" });
  await opening;
  await saving;
  assert.deepEqual(calls, [[7, { type: "seen", text: "저장한 글" }]]);
  await review.markSaved(first.path, "저장한 글\r\n"); // the same text to the comparison
  await review.markSaved(second.path, "다른 문서");
  assert.equal(calls.length, 1);

  ipc.reviewAction = async (id, action) => { calls.push([id, action]); throw new Error("writeFailed"); };
  await review.markSaved(first.path, "실패한 글");
  ipc.reviewAction = async (id, action) => { calls.push([id, action]); return status(); };
  await review.markSaved(first.path, "실패한 글"); // not remembered as stored: tried again
  assert.equal(calls.filter(([, a]) => a?.text === "실패한 글").length, 2);
  assert.deepEqual(errors, []);
});

test("queued and in-flight messages cannot apply after replacement or reopen", async () => {
  const { bridge, review, ipc, calls, work, pushed } = setup();
  await review.open(first);
  bridge.receive(ready);
  bridge.receive({ type: "reviewCheck", id: 1 });
  bridge.receive({ type: "reviewComplete" });
  let resolve;
  ipc.reviewAction = (id, action) => {
    calls.push([id, action]);
    return new Promise((r) => { resolve = r; });
  };
  const inFlight = work[0]();
  await review.open(second);
  resolve(status([{ ...point, quote: "이전 문서" }]));
  await inFlight;
  await work[1]();
  assert.deepEqual(calls, [["open", first.path, first.text], [1, { type: "check", id: 1 }], ["open", second.path, second.text]]);
  assert.equal(pushed.at(-1).points[0].quote, "원문");
  bridge.receive({ type: "reviewCheck", id: 1 });
  await review.open(second);
  await work[2]();
  assert.deepEqual(calls.at(-1), ["open", second.path, second.text]);
});

test("incoming agent points immediately refresh the current surface and ignore a late reply", async () => {
  const { bridge, review, pushed } = setup();
  await review.open(first);
  bridge.receive(ready);
  const agentPoint = { ...point, id: 2, source: "agent", kind: "agent", quote: "새 인용" };
  await review.addIncoming(first.path, () => "현재 본문", async (id, text) => {
    assert.equal(id, 1);
    assert.equal(text, "현재 본문");
    return status([agentPoint]);
  });
  assert.equal(pushed.at(-1).points[0].quote, "새 인용");

  let complete;
  const pending = review.addIncoming(first.path, () => first.text, () => new Promise((resolve) => { complete = resolve; }));
  await review.open(second);
  complete(status([agentPoint]));
  await pending;
  assert.equal(pushed.at(-1).points[0].quote, "원문");
});

test("messages received before a same-file review ID arrives run in receipt order", async () => {
  const { bridge, review, ipc, calls, work, data } = setup();
  await review.open(first);
  bridge.receive(ready);
  let finish;
  ipc.openReview = () => new Promise((resolve) => { finish = resolve; });
  const reopen = review.open(first);
  bridge.receive({ type: "reviewCheck", id: 1 });
  bridge.receive({ type: "reviewExpanded", expanded: false });
  bridge.receive({ type: "reviewComplete" });
  assert.equal(work.length, 3);
  const checking = work[0]();
  assert.equal(calls.length, 1);
  assert.equal(data.has("kissmark.review.expanded"), false);
  finish({ documentId: 21, status: status() });
  await reopen;
  await checking;
  await work[1]();
  await work[2]();
  assert.deepEqual(calls.slice(1), [[21, { type: "check", id: 1 }], [21, { type: "complete", text: "최신 본문" }]]);
  assert.equal(data.get("kissmark.review.expanded"), "false");
});

test("closing a review discards messages waiting for its ID", async () => {
  const { bridge, review, ipc, calls, work, pushed } = setup();
  await review.open(first);
  bridge.receive(ready);
  let finish;
  ipc.openReview = () => new Promise((resolve) => { finish = resolve; });
  const reopen = review.open(first);
  bridge.receive({ type: "reviewUncheck", id: 1 });
  const unchecking = work[0]();
  review.clear();
  finish({ documentId: 21, status: status() });
  await reopen;
  await unchecking;
  assert.deepEqual(calls, [["open", first.path, first.text]]);
  assert.equal(pushed.at(-1), null);
});

test("stale action and failed storage both restore the card, but only failure shows an error", async () => {
  const { bridge, review, ipc, work, pushed, errors } = setup();
  await review.open(first);
  bridge.receive(ready);
  const original = pushed.at(-1);
  ipc.reviewAction = async () => null;
  bridge.receive({ type: "reviewCheck", id: 1 });
  await work[0]();
  assert.equal(pushed.length, 2);
  assert.deepEqual(pushed.at(-1), original);
  assert.deepEqual(errors, []);

  ipc.reviewAction = async () => { throw new Error("writeFailed"); };
  bridge.receive({ type: "reviewCheck", id: 1 });
  await work[1]();
  assert.equal(pushed.length, 3);
  assert.deepEqual(pushed.at(-1), original);
  assert.deepEqual(errors, ["save"]);
});

test("an old iframe cannot submit a completion or expand the new card", () => {
  const previousWindow = vm.runInNewContext("({ Object, message: (type) => ({ type }) })");
  const currentWindow = Object.assign(new EventTarget(), vm.runInNewContext("({ Object, message: (type) => ({ type }) })"));
  const previous = globalThis.window;
  const iframe = { contentWindow: previousWindow, contentDocument: {}, style: {}, addEventListener() {} };
  globalThis.window = {};
  try {
    const surface = new Surface(iframe);
    const messages = [];
    surface.onMessage = (msg) => messages.push(msg.type);
    surface.load(first);
    window.__kissmarkReceive(previousWindow.message("ready"));
    window.__kissmarkReceive(previousWindow.message("reviewComplete"));
    iframe.contentWindow = currentWindow;
    iframe.contentDocument = {};
    window.__kissmarkReceive(previousWindow.message("reviewExpanded"));
    window.__kissmarkReceive(currentWindow.message("ready"));
    window.__kissmarkReceive(currentWindow.message("reviewComplete"));
    assert.deepEqual(messages, ["ready", "reviewComplete"]);
  } finally {
    if (previous === undefined) delete globalThis.window;
    else globalThis.window = previous;
  }
});
