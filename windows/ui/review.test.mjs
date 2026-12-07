import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { Review } from "./review.js";
import { Surface } from "./surface.js";
import { SurfaceBridge } from "./surface-bridge.js";

const ready = { type: "ready", markdown: "", mode: "read" };
const first = { path: "C:\\notes\\first.md", text: "## 결정\n원문" };
const second = { path: "C:\\notes\\second.md", text: "## 경고\n둘째" };
const point = { id: 1, source: "rule", kind: "decision", heading: "결정", quote: "원문", note: null, checkedAt: null, comment: null };
const status = (points = [point], completedAt = null) => ({ points, completedAt });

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
  assert.deepEqual(pushed, [{ points: [{ ...point, checked: false }], expanded: true, completedAt: null, completedLabel: null }]);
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
    points: [{ ...point, checked: true, checkedAt: 12 }], completedAt: 13, completedLabel: "date 13000", expanded: false,
  });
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
