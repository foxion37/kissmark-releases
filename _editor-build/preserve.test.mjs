import assert from "node:assert/strict";
import test from "node:test";

import { unified } from "unified";
import remarkParse from "remark-parse";
import remarkGfm from "remark-gfm";
import remarkStringify from "remark-stringify";

import { mergePreservingOriginal } from "./preserve.mjs";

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
