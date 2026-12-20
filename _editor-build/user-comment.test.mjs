import assert from "node:assert/strict";
import test from "node:test";

import { Schema } from "@milkdown/kit/prose/model";

import { COMMENT_LIMIT, QUOTE_LIMIT, clampText, floatingPosition, selectionQuote } from "./user-comment.mjs";

const schema = new Schema({
  nodes: {
    doc: { content: "block+" },
    paragraph: { group: "block", content: "inline*" },
    heading: { group: "block", content: "inline*" },
    blockquote: { group: "block", content: "block+" },
    code_block: { group: "block", content: "text*", code: true },
    text: { group: "inline" },
    hardbreak: { group: "inline", inline: true },
  },
});
const n = (type, ...children) =>
  schema.node(type, null, children.map((c) => (typeof c === "string" ? schema.text(c) : c)));

// Positions: h(0..7) "Intro" at 1..6; p1 (7..20) text at 8..19; code (20..26); h2 (26..32); quote > p2.
const doc = n(
  "doc",
  n("heading", "Intro"),
  n("paragraph", "hello world"),
  n("code_block", "code"),
  n("heading", "Next"),
  n("blockquote", n("paragraph", "inner  text", n("hardbreak"), "more"))
);
const posOf = (text) => {
  let found = -1;
  doc.descendants((node, pos) => {
    if (found < 0 && node.isText && node.text.includes(text)) found = pos + node.text.indexOf(text);
  });
  return found;
};

test("a selection inside one paragraph gives its text and the heading above", () => {
  const from = posOf("world");
  assert.deepEqual(selectionQuote(doc, from, from + 5), { quote: "world", heading: "Intro" });
  // Backwards selections read the same.
  assert.deepEqual(selectionQuote(doc, from + 5, from), { quote: "world", heading: "Intro" });
});

test("an empty or whitespace-only selection gives nothing", () => {
  const from = posOf("hello");
  assert.equal(selectionQuote(doc, from, from), null);
  assert.equal(selectionQuote(doc, from + 5, from + 6), null);
  assert.equal(selectionQuote(null, 1, 2), null);
  assert.equal(selectionQuote(doc, NaN, 4), null);
});

test("a selection across blocks is cut at the end of the block it starts in", () => {
  const from = posOf("world");
  assert.deepEqual(selectionQuote(doc, from, doc.content.size), { quote: "world", heading: "Intro" });
});

test("selections that start in code give nothing", () => {
  const from = posOf("code");
  assert.equal(selectionQuote(doc, from, from + 4), null);
  assert.equal(selectionQuote(doc, from, doc.content.size), null);
});

test("a selection inside a heading names that heading; nested blocks use the nearest one above", () => {
  const head = posOf("Next");
  assert.deepEqual(selectionQuote(doc, head, head + 4), { quote: "Next", heading: "Next" });
  const inner = posOf("inner");
  assert.deepEqual(selectionQuote(doc, inner, doc.content.size), { quote: "inner text more", heading: "Next" });
});

test("no heading above gives null", () => {
  const plain = n("doc", n("paragraph", "only text"), n("heading", "Later"));
  assert.deepEqual(selectionQuote(plain, 1, 5), { quote: "only", heading: null });
});

test("a selection that starts on a block boundary begins in the next textblock", () => {
  const plain = n("doc", n("paragraph", "first"), n("paragraph", "second"));
  // Position 7 is between the two paragraphs.
  assert.deepEqual(selectionQuote(plain, 7, plain.content.size), { quote: "second", heading: null });
});

test("quotes and comments are trimmed and clamped without splitting a surrogate pair", () => {
  assert.equal(clampText("  hi  ", 10), "hi");
  assert.equal(clampText(null, 10), "");
  assert.equal(clampText("abcdef", 3), "abc");
  assert.equal(clampText("ab😀", 3), "ab");
  assert.equal(clampText("ab cd", 3), "ab");
  const long = n("doc", n("paragraph", "가".repeat(QUOTE_LIMIT + 40)));
  assert.equal(selectionQuote(long, 1, long.content.size).quote.length, QUOTE_LIMIT);
  assert.equal(clampText("x".repeat(COMMENT_LIMIT + 5), COMMENT_LIMIT).length, COMMENT_LIMIT);
});

test("the floating control sits above the selection, below it near the top, and inside the viewport", () => {
  const viewport = { width: 400, height: 300 };
  const size = { width: 100, height: 30 };
  assert.deepEqual(floatingPosition({ top: 100, bottom: 120, left: 50 }, size, viewport), { top: 64, left: 50 });
  assert.deepEqual(floatingPosition({ top: 10, bottom: 30, left: 50 }, size, viewport), { top: 36, left: 50 });
  assert.equal(floatingPosition({ top: 100, bottom: 120, left: 380 }, size, viewport).left, 292);
  assert.equal(floatingPosition({ top: 100, bottom: 120, left: -20 }, size, viewport).left, 8);
  // A selection taller than the viewport keeps the control on screen.
  assert.equal(floatingPosition({ top: -500, bottom: 900, left: 50 }, size, viewport).top, 262);
});
