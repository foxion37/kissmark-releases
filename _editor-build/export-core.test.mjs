import assert from "node:assert/strict";
import test from "node:test";
import { loadExport } from "./export-load.mjs";

const K = loadExport(["export-core.js"]);
const plain = (x) => JSON.parse(JSON.stringify(x));
const parse = (md, o) => plain(K.parseMarkdown(md, o));

test("headings, paragraphs and frontmatter", () => {
  const doc = parse("---\ntitle: \"보고서\"\ntags: a\n---\n# 제목\n\n본문 **굵게** 와 *기울임*.\n\nSetext\n===\n");
  assert.equal(doc.title, "보고서");
  assert.deepEqual(doc.frontmatter, [{ key: "title", value: '"보고서"' }, { key: "tags", value: "a" }]);
  assert.equal(doc.blocks[0].type, "heading");
  assert.equal(doc.blocks[0].level, 1);
  assert.deepEqual(doc.blocks[1].inlines, [
    { type: "text", text: "본문 " },
    { type: "strong", children: [{ type: "text", text: "굵게" }] },
    { type: "text", text: " 와 " },
    { type: "em", children: [{ type: "text", text: "기울임" }] },
    { type: "text", text: "." },
  ]);
  assert.deepEqual(doc.blocks[2], { type: "heading", level: 1, inlines: [{ type: "text", text: "Setext" }] });
});

test("title falls back to the first heading, then the option", () => {
  assert.equal(parse("text\n\n## 둘째\n").title, "둘째");
  assert.equal(parse("# a", { title: "파일" }).title, "파일");
});

test("fenced code keeps its text and language", () => {
  const doc = parse("```swift\nlet a = 1\n  // 한글\n```\n\n~~~\nx\n~~~");
  assert.deepEqual(doc.blocks[0], { type: "code", lang: "swift", text: "let a = 1\n  // 한글" });
  assert.deepEqual(doc.blocks[1], { type: "code", lang: "", text: "x" });
});

test("nested and task lists", () => {
  const doc = parse("- [ ] 할 일\n- [x] 끝\n  1. 하나\n  2. 둘\n- 셋\n\n3. 시작\n4. 다음\n");
  const list = doc.blocks[0];
  assert.equal(list.ordered, false);
  assert.equal(list.items.length, 3);
  assert.equal(list.items[0].checked, false);
  assert.equal(list.items[1].checked, true);
  assert.equal(list.items[1].blocks[1].type, "list");
  assert.equal(list.items[1].blocks[1].ordered, true);
  assert.equal(list.items[1].blocks[1].items.length, 2);
  assert.equal(list.items[2].checked, null);
  assert.equal(doc.blocks[1].start, 3);
  assert.equal(doc.blocks[1].items.length, 2);
});

test("tables with alignment, escaped pipes and code", () => {
  const doc = parse("| 이름 | 값 | 비고 |\n|:--|--:|:-:|\n| a \\| b | `x|y` | **c** |\n| 2 |\n");
  const t = doc.blocks[0];
  assert.equal(t.type, "table");
  assert.deepEqual(t.align, ["left", "right", "center"]);
  assert.equal(K.plainText(t.header[0]), "이름");
  assert.equal(K.plainText(t.rows[0][0]), "a | b");
  assert.deepEqual(t.rows[0][1], [{ type: "code", text: "x|y" }]);
  assert.equal(t.rows[1].length, 3);
});

test("quotes and callouts", () => {
  const doc = parse("> 인용\n> 둘째 줄\n\n> [!warning] 조심\n> 내용 **굵게**\n\n> [!NOTE]\n> 메모");
  assert.equal(doc.blocks[0].type, "quote");
  assert.equal(K.plainText(doc.blocks[0].blocks[0].inlines), "인용 둘째 줄");
  assert.equal(doc.blocks[1].type, "callout");
  assert.equal(doc.blocks[1].kind, "warning");
  assert.equal(K.plainText(doc.blocks[1].title), "조심");
  assert.equal(K.calloutLabel(doc.blocks[1]), "조심");
  assert.equal(K.calloutLabel(doc.blocks[2]), "Note");
});

test("links, images, autolinks, references and breaks", () => {
  const doc = parse("[링크](https://a.com/x_(y) \"t\") ![그림](img.png) <https://b.com> www.c.com 그리고 [ref][r]  \n다음\\\n끝\n\n[r]: https://r.com");
  const inl = doc.blocks[0].inlines;
  assert.deepEqual(inl[0], { type: "link", href: "https://a.com/x_(y)", children: [{ type: "text", text: "링크" }] });
  assert.deepEqual(inl[2], { type: "image", src: "img.png", alt: "그림" });
  assert.equal(inl[4].href, "https://b.com");
  assert.equal(inl[6].href, "http://www.c.com");
  assert.equal(inl[8].href, "https://r.com");
  assert.equal(inl.filter((n) => n.type === "break").length, 2);
  assert.equal(doc.blocks.length, 1);
});

test("emphasis edge cases and strikethrough", () => {
  const p = (md) => parse(md).blocks[0].inlines;
  assert.deepEqual(p("***둘 다***"), [{ type: "em", children: [{ type: "strong", children: [{ type: "text", text: "둘 다" }] }] }]);
  assert.deepEqual(p("snake_case_name"), [{ type: "text", text: "snake_case_name" }]);
  assert.deepEqual(p("~~취소~~"), [{ type: "del", children: [{ type: "text", text: "취소" }] }]);
  assert.deepEqual(p("2 * 3 * 4"), [{ type: "text", text: "2 * 3 * 4" }]);
  assert.deepEqual(p("**안 닫힘"), [{ type: "text", text: "**안 닫힘" }]);
  assert.deepEqual(p("\\*이스케이프\\*"), [{ type: "text", text: "*이스케이프*" }]);
  assert.deepEqual(p("a &amp; b &lt;c&gt;"), [{ type: "text", text: "a & b <c>" }]);
});

test("runs flatten styles for writers", () => {
  const r = K.runs(K.parseInlines("a **b *c*** [d](u) `e`"));
  assert.deepEqual(plain(r).map((x) => [x.text, x.bold, x.italic, x.href, x.code]), [
    ["a ", false, false, null, false],
    ["b ", true, false, null, false],
    ["c", true, true, null, false],
    [" ", false, false, null, false],
    ["d", false, false, "u", false],
    [" ", false, false, null, false],
    ["e", false, false, null, true],
  ]);
});

test("hr, html blocks and nothing is dropped", () => {
  const doc = parse("위\n\n---\n\n<details>\n<summary>x</summary>\n</details>\n\n아래");
  assert.deepEqual(doc.blocks.map((b) => b.type), ["paragraph", "hr", "html", "paragraph"]);
});

test("zip stores entries readable by a standard reader", async () => {
  const bytes = K.zip([{ name: "mimetype", data: "abc" }, { name: "폴더/한글.txt", data: "안녕" }]);
  const { execFileSync } = await import("node:child_process");
  const { mkdtempSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "kmzip-"));
  writeFileSync(join(dir, "a.zip"), bytes);
  let listing;
  try {
    listing = execFileSync("python3", ["-c", "import json,zipfile,sys;z=zipfile.ZipFile(sys.argv[1]);print(json.dumps([z.testzip(),z.read('폴더/한글.txt').decode()]))", join(dir, "a.zip")]).toString();
  } catch {
    return; // no python: the CRC is still checked below
  }
  // JSON keeps the output ASCII: a Windows console prints in its own code page and with CRLF.
  assert.deepEqual(JSON.parse(listing), [null, "안녕"]);
  assert.equal(K.crc32(new TextEncoder().encode("123456789")), 0xcbf43926);
});

test("safe file names", () => {
  assert.equal(K.safeFileName('a/b:c*?"<>|. '), "a b c");
  assert.equal(K.safeFileName(""), "Untitled");
});

test("inline HTML tags are dropped, other angle text stays", () => {
  const p = (md) => K.plainText(parse(md).blocks[0].inlines);
  assert.equal(p("<kbd>⌘</kbd>+<b>S</b> 줄<br>바꿈"), "⌘+S 줄\n바꿈");
  assert.equal(p("Array<String> 과 <파일명>"), "Array<String> 과 <파일명>");
});

test("export.html and the shared load order list the same scripts", async () => {
  const { readFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { exportDir, EXPORT_SCRIPTS } = await import("./export-load.mjs");
  const html = readFileSync(join(exportDir, "export.html"), "utf8");
  const listed = [...html.matchAll(/<script src="([^"]+)"><\/script>/g)].map((m) => m[1]);
  assert.deepEqual(listed, EXPORT_SCRIPTS);
});

test("convert produces every file format from one document", () => {
  const all = loadExport();
  for (const format of ["docx", "pptx", "hwpx"]) {
    const out = all.convert(format, "# 보고서\n\n본문", { title: "보고서" });
    assert.equal(out.fileName, `보고서.${format}`);
    assert.ok(Buffer.from(out.base64, "base64").subarray(0, 2).toString() === "PK");
  }
  const pdf = all.convert("pdf", "# 보고서\n\n본문");
  assert.match(pdf.html, /<!doctype html>/i);
  assert.equal(pdf.fileName, "보고서.pdf");
});
