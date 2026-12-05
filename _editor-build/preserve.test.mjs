import assert from "node:assert/strict";
import test from "node:test";

import { unified } from "unified";
import remarkParse from "remark-parse";
import remarkGfm from "remark-gfm";
import remarkStringify from "remark-stringify";

import { mergePreservingOriginal, matchLineEndings, spliceSourceEdit } from "./preserve.mjs";

/** Re-serializes `markdown` the way the editor pipeline does. */
const roundTrip = (markdown) =>
  String(unified().use(remarkParse).use(remarkGfm).use(remarkStringify, { bullet: "-", rule: "-" }).processSync(markdown));

/** Simulates one edit: apply `edit` to the original, then re-serialize everything. */
const editThenRoundTrip = (original, edit) => roundTrip(edit(original));

const fixture = [
  "첫 줄\\",
  "",
  "다음 문단 **굵게:​** 뒤 텍스트",
  "\\- 대시 이스케이프",
  "\\~ 물결 이스케이프",
  "",
  "**제목**",
  "- 항목 하나",
  "- 항목 둘",
  "",
  "1. 첫 항목",
  "이어지는 줄",
  "2. 둘째 항목",
  "",
].join("\n");

test("an untouched document merges back to its exact bytes", () => {
  const serialized = roundTrip(fixture);
  assert.notEqual(serialized, fixture, "the round trip alone must mutate the fixture");
  assert.equal(mergePreservingOriginal(fixture, serialized), fixture);
});

test("editing one line leaves every other line byte-identical", () => {
  // User appends one character inside the plain paragraph.
  const edit = (text) => text.replace("뒤 텍스트", "뒤 텍스트!");
  const serialized = editThenRoundTrip(fixture, edit);
  const merged = mergePreservingOriginal(fixture, serialized);
  const originalLines = fixture.split("\n");
  const mergedLines = merged.split("\n");
  assert.equal(mergedLines.length, originalLines.length);
  originalLines.forEach((line, index) => {
    if (line.includes("뒤 텍스트")) {
      assert.equal(mergedLines[index], line + "!");
    } else {
      assert.equal(mergedLines[index], line, `line ${index} must survive byte-identical`);
    }
  });
});

test("the three reported mutations are each preserved", () => {
  const cases = {
    hardbreak: "텍스트\\\n\n다음 문단\n",
    hardbreakEof: "텍스트\\\n",
    hardbreakBeforeList: "텍스트\\\n- 항목\n",
    blankLineBeforeList: "**제목**\n- 항목 하나\n- 항목 둘\n",
    orderedContinuation: "1. 첫 항목\n이어지는 줄\n2. 둘째 항목\n",
  };
  for (const [name, input] of Object.entries(cases)) {
    assert.equal(mergePreservingOriginal(input, roundTrip(input)), input, name);
  }
});

test("a block inserted by the user appears in the output", () => {
  const edit = (text) => text.replace("다음 문단", "다음 문단\n\n새 문장");
  const serialized = editThenRoundTrip(fixture, edit);
  const merged = mergePreservingOriginal(fixture, serialized);
  assert.ok(merged.includes("새 문장"), "the inserted text must survive the merge");
  // Everything before and after the insertion keeps the original bytes.
  assert.ok(merged.startsWith(fixture.split("다음 문단")[0]));
  assert.ok(merged.includes("\\- 대시 이스케이프\n"));
});

test("deleting a block does not resurrect it", () => {
  const edit = (text) => text.replace("**제목**\n- 항목 하나\n- 항목 둘\n\n", "");
  const serialized = editThenRoundTrip(fixture, edit);
  const merged = mergePreservingOriginal(fixture, serialized);
  assert.ok(!merged.includes("항목 하나"));
  assert.ok(merged.includes("1. 첫 항목\n이어지는 줄\n2. 둘째 항목"));
});

test("editing inside a list item normalizes only that list", () => {
  const edit = (text) => text.replace("이어지는 줄", "이어지는 줄!");
  const serialized = editThenRoundTrip(fixture, edit);
  const merged = mergePreservingOriginal(fixture, serialized);
  assert.ok(merged.includes("이어지는 줄!"));
  // The bullet list above is a different block and stays byte-identical.
  assert.ok(merged.includes("**제목**\n- 항목 하나\n- 항목 둘\n"));
});

test("frontmatter bytes survive unchanged", () => {
  const input = "---\ntitle: 문서\n---\n\n텍스트\\\n\n다음\n";
  const merged = mergePreservingOriginal(input, roundTrip(input));
  assert.equal(merged, input);
});

test("CRLF line endings are kept in untouched blocks", () => {
  const input = "텍스트\\\r\n\r\n다음 문단\r\n";
  const merged = mergePreservingOriginal(input, roundTrip(input));
  assert.equal(merged, input);
});

test("edge inputs fall back to the serialized text when there is nothing to match", () => {
  assert.equal(mergePreservingOriginal("", "문장\n"), "문장\n");
  // A final newline the serializer appended is restored to the original's
  // absent newline: that byte was never edited.
  assert.equal(mergePreservingOriginal("문장", "문장\n"), "문장");
  // Whitespace-only input parses to no blocks, so the serializer wins.
  assert.equal(mergePreservingOriginal("\n\n\n", "\n"), "\n");
});

test("chained edits accumulate without normalizing untouched blocks", () => {
  // Mirrors the editor's incremental baseline: every posted text is the next
  // merge's original, so a normalizing serializer must never creep in.
  const first = mergePreservingOriginal(
    fixture,
    editThenRoundTrip(fixture, (text) => text.replace("뒤 텍스트", "뒤 텍스트!"))
  );
  const second = mergePreservingOriginal(
    first,
    editThenRoundTrip(first, (text) => text.replace("항목 둘", "항목 둘!"))
  );
  assert.ok(second.includes("뒤 텍스트!"), "the first edit survives");
  assert.ok(second.includes("항목 둘!"), "the second edit lands");
  assert.ok(second.startsWith("첫 줄\\\n"), "the hard break keeps its bytes");
  assert.ok(second.includes("**제목**\n- 항목 하나"), "no blank line before the list");
  assert.ok(second.includes("1. 첫 항목\n이어지는 줄\n"), "the continuation keeps no indent");
});

test("a CRLF document stays CRLF after an edit", () => {
  const original = "# T\r\n\r\none line\r\n\r\n- a\r\n- b\r\n";
  const merged = mergePreservingOriginal(original, "# T\n\none line edited\n\n- a\n- b\n");
  assert.equal(merged, "# T\r\n\r\none line edited\r\n\r\n- a\r\n- b\r\n");
});
test("an LF or mixed document is never rewritten to CRLF", () => {
  assert.equal(matchLineEndings("a\nb\n", "a\nc\n"), "a\nc\n");
  assert.equal(matchLineEndings("a\r\nb\n", "a\nc\n"), "a\nc\n");
});
test("matchLineEndings converts an all-LF source-view text back to CRLF", () => {
  assert.equal(matchLineEndings("a\r\nb\r\n", "a\nb\nc\n"), "a\r\nb\r\nc\r\n");
});
test("multi-line blocks of a CRLF document keep their original bytes", () => {
  // Same document, same heading edit: the LF original keeps `* x` and the CRLF original must too.
  const lf = "# T\n\n* x\n  cont\n* y\n\npara a\nline b\n\n```js\nlet a = 1;\nlet b = 2;\n```\n";
  const crlf = lf.replace(/\n/g, "\r\n");
  const serialized = "# T2\n\n- x\n  cont\n- y\n\npara a\nline b\n\n```js\nlet a = 1;\nlet b = 2;\n```\n";
  assert.equal(mergePreservingOriginal(lf, serialized), lf.replace("# T", "# T2"));
  assert.equal(mergePreservingOriginal(crlf, serialized), crlf.replace("# T", "# T2"));
});

/** What CodeMirror shows for `text`. */
const lf = (text) => text.replace(/\r\n?/g, "\n");

test("spliceSourceEdit returns the original bytes when nothing was edited", () => {
  for (const original of ["a\nb\n", "a\r\nb\r\n", "a\r\nb\nc\rd", "\uFEFF# t\r\n", "> \\[!note]\n", ""]) {
    assert.equal(spliceSourceEdit(original, lf(original)), original);
  }
});

test("spliceSourceEdit keeps LF files LF", () => {
  assert.equal(spliceSourceEdit("a\nb\nc\n", "a\nb2\nx\nc\n"), "a\nb2\nx\nc\n");
});

test("spliceSourceEdit writes new lines of an all-CRLF file as CRLF", () => {
  assert.equal(spliceSourceEdit("a\r\nb\r\nc\r\n", "a\nb\nnew\nc\n"), "a\r\nb\r\nnew\r\nc\r\n");
});

test("spliceSourceEdit keeps the untouched lines of a mixed file", () => {
  assert.equal(spliceSourceEdit("a\r\nb\nc\r\nd\n", "a\nb!\nc\nd\n"), "a\r\nb!\nc\r\nd\n");
});

test("spliceSourceEdit keeps lone CRs and never fuses one with a new LF", () => {
  assert.equal(spliceSourceEdit("a\rb\rc", "a\nB\nc"), "a\rB\rc");
  // A newline typed right after a lone CR stays a second line break.
  const out = spliceSourceEdit("a\rb", "a\n\nb");
  assert.equal(lf(out), "a\n\nb");
  assert.equal(spliceSourceEdit("\r\rX\n", "\n\n\n").replace(/\r\n?/g, "\n"), "\n\n\n");
});

test("spliceSourceEdit keeps a BOM", () => {
  assert.equal(spliceSourceEdit("\uFEFF# t\r\nx\r\n", "\uFEFF# t\nxy\n"), "\uFEFF# t\r\nxy\r\n");
});

test("spliceSourceEdit splices an edit at the start, the middle and the end", () => {
  const original = "one\r\ntwo\nthree\r\n";
  assert.equal(spliceSourceEdit(original, "ONE\ntwo\nthree\n"), "ONE\r\ntwo\nthree\r\n");
  assert.equal(spliceSourceEdit(original, "one\ntWo\nthree\n"), "one\r\ntWo\nthree\r\n");
  assert.equal(spliceSourceEdit(original, "one\ntwo\nthree\nfour"), "one\r\ntwo\nthree\r\nfour");
});

test("spliceSourceEdit deletes across a CRLF without splitting it", () => {
  assert.equal(spliceSourceEdit("ab\r\ncd\nef", "acd\nef"), "acd\nef");
  assert.equal(spliceSourceEdit("ab\r\ncd\r\nef\r\n", "ab\nef\n"), "ab\r\nef\r\n");
});

test("spliceSourceEdit leaves an escaped callout marker as the source view shows it", () => {
  assert.equal(spliceSourceEdit("> \\[!note]\n> x\n", "> \\[!note]\n> xy\n"), "> \\[!note]\n> xy\n");
});

test("spliceSourceEdit keeps the original bytes around a text entered from the rendered view", () => {
  // The rendered view edited `b` and serialized before the change was posted;
  // the source view starts from that text and the user edits `d`.
  const rawText = "---\r\nt: 1\r\n---\r\na\r\nb\nc\rd\n";
  const fromRendered = matchLineEndings(rawText, "---\nt: 1\n---\na\nB\nc\nd\n");
  const edited = lf(fromRendered).replace("d\n", "D\n");
  const out = spliceSourceEdit(rawText, edited);
  assert.equal(lf(out), edited);
  // One changed span (`B` .. `D`): the bytes outside it stay as loaded.
  assert.equal(out, "---\r\nt: 1\r\n---\r\na\r\nB\nc\nD\n");
});
