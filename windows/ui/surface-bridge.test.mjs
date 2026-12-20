import test from "node:test";
import assert from "node:assert/strict";
import { SurfaceBridge } from "./surface-bridge.js";

function make(hook) {
  const calls = [], texts = [], errors = [];
  let ready = 0;
  const commands = {
    setMode: (m) => { calls.push(["mode", m]); hook?.(m, bridge); },
    setViewMode: (m) => calls.push(["view", m]),
    setMarkdown: (t) => calls.push(["md", t]),
    setDocumentInfo: (i) => calls.push(["info", i]),
    setChanges: (c) => calls.push(["changes", c]),
  };
  const bridge = new SurfaceBridge({
    commands,
    onTextChange: (t) => texts.push(t),
    onError: (e) => errors.push(e),
    onReady: () => ready++,
  });
  return { bridge, calls, texts, errors, ready: () => ready };
}
const ready = (b, markdown, mode) => b.receive({ type: "ready", markdown, mode });

test("nothing is pushed before ready", () => {
  const { bridge, calls } = make();
  bridge.update({ text: "a", mode: "edit", viewMode: "source" });
  bridge.updateInfo({ n: 1 });
  assert.deepEqual(calls, []);
  assert.equal(bridge.isReady, false);
});

test("ready pushes pending state, then only differing values", () => {
  const { bridge, calls, errors, ready: r } = make();
  bridge.update({ text: "a", mode: "edit", viewMode: "source" });
  bridge.updateInfo({ n: 1 });
  ready(bridge, undefined, undefined);
  assert.equal(bridge.isReady, true);
  assert.equal(r(), 1);
  assert.deepEqual(errors, [null]);
  assert.deepEqual(calls, [["mode", "edit"], ["view", "source"], ["info", { n: 1 }], ["md", "a"]]);
  calls.length = 0;
  bridge.update({ text: "a", mode: "edit", viewMode: "source" });
  bridge.updateInfo({ n: 1 });
  assert.deepEqual(calls, []);
  bridge.update({ text: "b", mode: "edit", viewMode: "source" });
  assert.deepEqual(calls, [["md", "b"]]);
});

test("ready markdown and mode are taken as already pushed; render view is never pushed", () => {
  const { bridge, calls } = make();
  bridge.update({ text: "a", mode: "read", viewMode: "render" });
  ready(bridge, "a", "read");
  assert.deepEqual(calls, []);
});

test("change in read mode without final is ignored", () => {
  const { bridge, texts, calls } = make();
  bridge.update({ text: "a", mode: "read", viewMode: "render" });
  ready(bridge, "a", "read");
  bridge.receive({ type: "change", markdown: "x" });
  assert.deepEqual(texts, []);
  bridge.update({ text: "a", mode: "read", viewMode: "render" });
  assert.deepEqual(calls, []);
});

test("change equal to pushed text is not pushed back", () => {
  const { bridge, texts, calls } = make();
  bridge.update({ text: "a", mode: "edit", viewMode: "render" });
  ready(bridge, "a", "edit");
  bridge.receive({ type: "change", markdown: "ab" });
  assert.deepEqual(texts, ["ab"]);
  bridge.update({ text: "ab", mode: "edit", viewMode: "render" });
  assert.deepEqual(calls, []);
});

test("final change equal to current text does not swallow the next real push", () => {
  const { bridge, calls, texts } = make();
  bridge.update({ text: "a", mode: "read", viewMode: "render" });
  ready(bridge, "a", "read");
  bridge.receive({ type: "change", markdown: "a", final: true });
  assert.deepEqual(texts, ["a"]);
  bridge.update({ text: "b", mode: "read", viewMode: "render" });
  assert.deepEqual(calls, [["md", "b"]]);
});

test("didStartLoading forgets everything pushed", () => {
  const { bridge, calls } = make();
  bridge.update({ text: "a", mode: "edit", viewMode: "source" });
  bridge.updateInfo({ n: 1 });
  ready(bridge, undefined, undefined);
  bridge.didStartLoading();
  assert.equal(bridge.isReady, false);
  calls.length = 0;
  bridge.update({ text: "a", mode: "edit", viewMode: "source" });
  assert.deepEqual(calls, []);
  ready(bridge, undefined, undefined);
  assert.deepEqual(calls, [["mode", "edit"], ["view", "source"], ["info", { n: 1 }], ["md", "a"]]);
});

test("didStartLoading clears a pending echo suppression", () => {
  const { bridge, calls } = make();
  bridge.update({ text: "a", mode: "read", viewMode: "render" });
  ready(bridge, "a", "read");
  bridge.receive({ type: "change", markdown: "z", final: true });
  bridge.didStartLoading();
  ready(bridge, undefined, undefined);
  assert.deepEqual(calls.at(-1), ["md", "a"]);
});

test("readyTimedOut after ready does nothing", () => {
  const { bridge, errors } = make();
  ready(bridge, undefined, undefined);
  errors.length = 0;
  bridge.readyTimedOut();
  assert.deepEqual(errors, []);
});

test("readyTimedOut before ready reports the message", () => {
  const { bridge, errors } = make();
  bridge.readyTimedOut();
  assert.deepEqual(errors, ["편집기가 5초 안에 준비되지 않았습니다."]);
});

test("an editor error shows localized text and keeps the detail in the log", (ctx) => {
  const logged = ctx.mock.method(console, "error", () => {});
  const { bridge, errors } = make();
  bridge.receive({ type: "error", message: "boom" });
  assert.deepEqual(errors, ["편집기 오류"]);
  assert.ok(logged.mock.calls[0].arguments.includes("boom"));
});

test("reentrant final change from setMode (text differs) reaches onTextChange once, no setMarkdown", () => {
  const { bridge, calls, texts } = make((m, b) => {
    if (m === "read") b.receive({ type: "change", markdown: "final", final: true });
  });
  bridge.update({ text: "a", mode: "edit", viewMode: "render" });
  ready(bridge, "a", "edit");
  calls.length = 0;
  bridge.update({ text: "a", mode: "read", viewMode: "render" });
  assert.deepEqual(texts, ["final"]);
  assert.deepEqual(calls, [["mode", "read"]]);
  // The session then re-states the final text; it must not be pushed back.
  bridge.update({ text: "final", mode: "read", viewMode: "render" });
  assert.deepEqual(calls, [["mode", "read"]]);
});

test("reentrant final change from setMode (text equals pending) reaches onTextChange once, no setMarkdown", () => {
  const { bridge, calls, texts } = make((m, b) => {
    if (m === "read") b.receive({ type: "change", markdown: "a", final: true });
  });
  bridge.update({ text: "a", mode: "edit", viewMode: "render" });
  ready(bridge, "zzz", "edit");
  calls.length = 0;
  bridge.update({ text: "a", mode: "read", viewMode: "render" });
  assert.deepEqual(texts, ["a"]);
  assert.deepEqual(calls, [["mode", "read"]]);
});

test("a document info object mutated and sent again is pushed again", () => {
  const { bridge, calls } = make();
  ready(bridge, "", "read");
  const info = { saveState: "saved" };
  bridge.updateInfo(info);
  info.saveState = "failed";
  bridge.updateInfo(info);
  assert.deepEqual(calls.filter(([k]) => k === "info").length, 2);
});

test("a page booted in source pushes a render toggle pressed before ready", () => {
  const { bridge, calls } = make();
  bridge.didStartLoading("source");
  bridge.update({ text: "a", mode: "read", viewMode: "render" });
  ready(bridge, "a", "read");
  assert.deepEqual(calls, [["view", "render"]]);
});

test("변경 표시: nothing for a page that stays off, the pending value at ready, then only changes", () => {
  const { bridge, calls } = make();
  bridge.updateChanges({ enabled: false, baseline: "x" });
  ready(bridge, undefined, undefined);
  assert.deepEqual(calls.filter(([k]) => k === "changes"), [], "a fresh page is already off");
  bridge.updateChanges({ enabled: true, baseline: "one" });
  bridge.updateChanges({ enabled: true, baseline: "one" });
  assert.deepEqual(calls.filter(([k]) => k === "changes"), [["changes", { enabled: true, baseline: "one", notice: false }]]);
  bridge.updateChanges({ enabled: true, baseline: "two" }); // the next 수정 starts a new round
  bridge.updateChanges({ enabled: false, baseline: "two" });
  bridge.updateChanges({ enabled: false, baseline: "three" }); // off: the baseline is not sent
  assert.deepEqual(calls.filter(([k]) => k === "changes").map(([, c]) => c), [
    { enabled: true, baseline: "one", notice: false }, { enabled: true, baseline: "two", notice: false },
    { enabled: false, baseline: "two", notice: false },
  ]);
});

test("변경 표시: notice rides in the payload, is resent when it changes while on, and never counts while off", () => {
  const { bridge, calls } = make();
  const sent = () => calls.filter(([k]) => k === "changes").map(([, c]) => c);
  ready(bridge, undefined, undefined);
  bridge.updateChanges({ enabled: false, baseline: "old", notice: true });
  assert.deepEqual(sent(), [], "off: a notice alone sends nothing");
  bridge.updateChanges({ enabled: true, baseline: "old", notice: true });
  bridge.updateChanges({ enabled: true, baseline: "old", notice: true });
  assert.deepEqual(sent(), [{ enabled: true, baseline: "old", notice: true }]);
  bridge.updateChanges({ enabled: true, baseline: "old", notice: false }); // 검토 완료 or 수정: the card goes, the marks stay
  bridge.updateChanges({ enabled: true, baseline: "old" });
  assert.deepEqual(sent().at(-1), { enabled: true, baseline: "old", notice: false });
  assert.equal(sent().length, 2);
  bridge.updateChanges({ enabled: true, baseline: "old", notice: true });
  bridge.updateChanges({ enabled: false, baseline: "now", notice: true }); // off wins over a notice
  assert.deepEqual(sent().slice(2), [{ enabled: true, baseline: "old", notice: true }, { enabled: false, baseline: "now", notice: false }]);
  bridge.didStartLoading(); // an outside reload: the fresh page gets the pending notice again
  bridge.updateChanges({ enabled: true, baseline: "old", notice: true });
  ready(bridge, undefined, undefined);
  assert.deepEqual(sent().at(-1), { enabled: true, baseline: "old", notice: true });
});

test("changesSeen reaches the shell only from a ready page that shows the notice", () => {
  let seen = 0;
  const bridge = new SurfaceBridge({
    commands: { setMode() {}, setViewMode() {}, setMarkdown() {}, setDocumentInfo() {}, setChanges() {}, setStyle() {} },
    onTextChange() {}, onError() {}, onChangesSeen: () => seen++,
  });
  bridge.updateChanges({ enabled: true, baseline: "old", notice: true });
  bridge.receive({ type: "changesSeen" });
  assert.equal(seen, 0, "not ready");
  bridge.receive({ type: "ready" });
  bridge.receive({ type: "changesSeen" });
  assert.equal(seen, 1);
  bridge.updateChanges({ enabled: true, baseline: "old", notice: false });
  bridge.receive({ type: "changesSeen" });
  bridge.updateChanges({ enabled: false, baseline: "old", notice: true });
  bridge.receive({ type: "changesSeen" });
  assert.equal(seen, 1, "no card on screen: a stray message does nothing");
});

test("변경 표시: a pending on-state waits for ready and is sent again after every load", () => {
  const { bridge, calls } = make();
  bridge.updateChanges({ enabled: true, baseline: "b" });
  assert.deepEqual(calls, [], "not ready: nothing is pushed");
  ready(bridge, undefined, undefined);
  assert.deepEqual(calls.filter(([k]) => k === "changes").length, 1);
  bridge.didStartLoading(); // another Document, or the same one reloaded: a fresh page is off again
  bridge.updateChanges({ enabled: true, baseline: "b" });
  ready(bridge, undefined, undefined);
  assert.deepEqual(calls.filter(([k]) => k === "changes").length, 2);
});
