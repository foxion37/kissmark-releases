import assert from "node:assert/strict";
import test from "node:test";

import { Schema } from "@milkdown/kit/prose/model";

import { docChanges, textChanges } from "./changes.mjs";

/** The words `changes` marks as inserted into `text`. */
const insertedWords = (text, changes) => changes.inserted.map(({ from, to }) => text.slice(from, to));

test("an unchanged text has no changes", () => {
  assert.deepEqual(textChanges("같은 문장", "같은 문장"), { inserted: [], deleted: [] });
});

test("a replaced Hangul word is marked as a whole 어절", () => {
  const after = "오늘은 날씨가 나쁘다.";
  const changes = textChanges("오늘은 날씨가 좋다.", after);
  assert.deepEqual(insertedWords(after, changes), ["나쁘다"]);
  assert.deepEqual(changes.deleted, [{ at: 8, text: "좋다" }]);
});

test("a one-letter typo stays one letter; a larger in-word edit widens to the word", () => {
  const typo = "The slow brown fox";
  const fixed = textChanges("The slaw brown fox", typo);
  assert.deepEqual(insertedWords(typo, fixed), ["o"]);
  assert.deepEqual(fixed.deleted.map((d) => d.text), ["a"]);

  const reworded = "The clown brown fox";
  const widened = textChanges("The slaw brown fox", reworded);
  assert.deepEqual(insertedWords(reworded, widened), ["clown"]);
  assert.deepEqual(widened.deleted.map((d) => d.text), ["slaw"]);
});

test("an added word shows only as inserted, a removed line only as deleted", () => {
  const added = "오늘은 날씨가 아주 좋다.";
  assert.deepEqual(textChanges("오늘은 날씨가 좋다.", added).deleted, []);
  assert.ok(insertedWords(added, textChanges("오늘은 날씨가 좋다.", added)).join("").includes("아주"));

  const removed = textChanges("첫 줄\n둘째 줄\n셋째 줄\n", "첫 줄\n셋째 줄\n");
  assert.deepEqual(removed.inserted, []);
  assert.deepEqual(removed.deleted, [{ at: 4, text: "둘째 줄\n" }]);
});

test("an empty baseline marks the whole new text", () => {
  const after = "새 문서";
  assert.deepEqual(insertedWords(after, textChanges("", after)), ["새 문서"]);
});

const schema = new Schema({
  nodes: {
    doc: { content: "block+" },
    paragraph: { group: "block", content: "text*" },
    heading: { group: "block", content: "text*", attrs: { id: { default: "" } } },
    text: {},
  },
});
const p = (text) => schema.node("paragraph", null, text ? [schema.text(text)] : []);
const h = (text, id) => schema.node("heading", { id }, [schema.text(text)]);
const doc = (...blocks) => schema.node("doc", null, blocks);

test("document changes stay inside the edited block", () => {
  const before = doc(p("첫 문단은 그대로"), p("둘째 문단을 고친다"));
  const after = doc(p("첫 문단은 그대로"), p("둘째 문단을 바꿨다"));
  const changes = docChanges(before, after);
  const text = (r) => after.textBetween(r.from, r.to);
  assert.deepEqual(changes.inserted.map(text), ["바꿨다"]);
  assert.deepEqual(changes.deleted.map((d) => d.text), ["고친다"]);
  const firstEnd = after.child(0).nodeSize;
  assert.ok(changes.inserted.every((r) => r.from >= firstEnd), "the untouched first block has no highlight");
});

test("a heading whose id follows its text is a word change, not a new block", () => {
  const before = doc(h("검토 결과", "검토-결과"));
  const after = doc(h("검토 요약", "검토-요약"));
  const changes = docChanges(before, after);
  assert.deepEqual(changes.inserted.map((r) => after.textBetween(r.from, r.to)), ["요약"]);
  assert.deepEqual(changes.deleted.map((d) => d.text), ["결과"]);
});
