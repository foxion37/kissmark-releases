import assert from "node:assert/strict";
import test from "node:test";
import { loadExport } from "./export-load.mjs";

const K = loadExport(["export-core.js", "export-cloud.js"]);
const plain = (x) => JSON.parse(JSON.stringify(x));
const blocks = (md, o) => plain(K.notion.blocks(K.parseMarkdown(md, o)));
const text = (rich) => rich.map((r) => r.text.content).join("");
const body = (block) => block[block.type];
const marks = (r) => Object.keys(r.annotations).filter((k) => r.annotations[k] === true).join("+");

/** Every block, depth first, with its nesting depth. */
function walk(list, depth = 0, out = []) {
  for (const block of list) {
    out.push({ block, depth });
    walk(body(block).children || [], depth + 1, out);
  }
  return out;
}

/** The limits Notion enforces on one request's children. */
function assertValid(list) {
  for (const { block, depth } of walk(list)) {
    assert.equal(block.object, "block");
    assert.ok(body(block), block.type + " has its body");
    assert.ok(depth <= 2, "nested at most two levels: " + block.type);
    const children = body(block).children;
    if (children) assert.ok(children.length >= 1 && children.length <= 100);
    const rows = block.type === "table_row" ? body(block).cells : [body(block).rich_text || []];
    for (const rich of rows) {
      assert.ok(rich.length <= 100, "at most 100 rich text objects");
      for (const r of rich) {
        assert.equal(r.type, "text");
        assert.ok(r.text.content.length >= 1 && r.text.content.length <= 2000);
        if (r.text.link) assert.match(r.text.link.url, /^(https?:\/\/|mailto:)/);
      }
    }
  }
}

test("headings, paragraphs and rich text annotations", () => {
  const out = blocks("# 하나\n\n## 둘\n\n### 셋\n\n#### 넷\n\n###### 여섯\n\n본문 **굵게** *기울임* ~~취소~~ `코드` [링크](https://a.com/x) [상대](b.md) <me@a.com>  \n다음 줄");
  assert.deepEqual(out.map((b) => b.type), ["heading_1", "heading_2", "heading_3", "heading_3", "heading_3", "paragraph"]);
  assert.equal(text(out[0].heading_1.rich_text), "하나");
  assert.equal(text(out[4].heading_3.rich_text), "여섯");
  const rich = out[5].paragraph.rich_text;
  assert.equal(text(rich), "본문 굵게 기울임 취소 코드 링크 상대 me@a.com\n다음 줄");
  const by = (content) => rich.find((r) => r.text.content === content);
  assert.equal(marks(by("굵게")), "bold");
  assert.equal(marks(by("기울임")), "italic");
  assert.equal(marks(by("취소")), "strikethrough");
  assert.equal(marks(by("코드")), "code");
  assert.deepEqual(by("링크").text.link, { url: "https://a.com/x" });
  assert.deepEqual(by("me@a.com").text.link, { url: "mailto:me@a.com" });
  assert.ok(!rich.some((r) => r.text.link && r.text.link.url === "b.md"), "a relative link is plain text");
  assert.deepEqual(by("굵게").annotations, { bold: true, italic: false, strikethrough: false, underline: false, code: false, color: "default" });
  assertValid(out);
});

test("lists: bulleted, numbered, to-do and nested children", () => {
  const out = blocks("- 첫째\n- 둘째\n  1. 하나\n  2. 둘\n\n1. 일\n2. 이\n\n- [ ] 할 일\n- [x] 끝\n  - 메모");
  assert.deepEqual(out.map((b) => b.type), ["bulleted_list_item", "bulleted_list_item", "numbered_list_item", "numbered_list_item", "to_do", "to_do"]);
  assert.equal(out[0].bulleted_list_item.children, undefined);
  assert.deepEqual(out[1].bulleted_list_item.children.map((b) => [b.type, text(b.numbered_list_item.rich_text)]), [["numbered_list_item", "하나"], ["numbered_list_item", "둘"]]);
  assert.equal(out[4].to_do.checked, false);
  assert.equal(out[5].to_do.checked, true);
  assert.equal(text(out[5].to_do.rich_text), "끝");
  assert.equal(out[5].to_do.children[0].type, "bulleted_list_item");
  assertValid(out);
});

test("nesting deeper than two levels folds into the second level, indented", () => {
  const out = blocks("- L0\n  - L1\n    - L2\n      - L3 **굵게**\n        1. L4\n      - [x] L3b\n    - L2b\n\n      ```js\n      code()\n      ```");
  const l2 = out[0].bulleted_list_item.children[0].bulleted_list_item.children;
  assert.equal(l2.length, 2);
  assert.equal(l2[0].bulleted_list_item.children, undefined);
  assert.equal(text(l2[0].bulleted_list_item.rich_text), "L2\n  • L3 굵게\n    1. L4\n  ☑ L3b");
  assert.equal(marks(l2[0].bulleted_list_item.rich_text.find((r) => r.text.content === "굵게")), "bold");
  assert.equal(text(l2[1].bulleted_list_item.rich_text), "L2b\n  code()");
  assert.equal(marks(l2[1].bulleted_list_item.rich_text.at(-1)), "code");
  assert.equal(Math.max(...walk(out).map((w) => w.depth)), 2);
  assertValid(out);

  // A table needs a level for its rows, so at the second level it becomes text.
  const deep = blocks("- a\n  - b\n\n    | x | y |\n    |---|---|\n    | 1 | 2 |\n\n    > 인용\n    >\n    > > [!tip] 팁\n    > > 내용");
  const b = deep[0].bulleted_list_item.children[0].bulleted_list_item;
  assert.deepEqual(b.children.map((c) => c.type), ["paragraph", "quote"]);
  assert.equal(text(b.children[0].paragraph.rich_text), "x | y\n1 | 2");
  assert.equal(text(b.children[1].quote.rich_text), "인용\n  팁\n    내용");
  assertValid(deep);
});

test("code blocks and the language table", () => {
  const out = blocks("```js\nconst a = 1;\n```\n\n```\nplain\n```\n\n<div>\n<b>x</b>\n</div>");
  assert.deepEqual(out.map((b) => [b.type, b.code.language, text(b.code.rich_text)]), [
    ["code", "javascript", "const a = 1;"],
    ["code", "plain text", "plain"],
    ["code", "html", "<div>\n<b>x</b>\n</div>"],
  ]);
  const cases = {
    js: "javascript", ts: "typescript", sh: "shell", bash: "shell", zsh: "shell", swift: "swift", python: "python", py: "python",
    rust: "rust", rs: "rust", go: "go", java: "java", kotlin: "kotlin", c: "c", cpp: "c++", "c++": "c++", csharp: "c#", cs: "c#",
    html: "html", css: "css", json: "json", yaml: "yaml", yml: "yaml", markdown: "markdown", md: "markdown", sql: "sql", ruby: "ruby",
    php: "php", xml: "xml", diff: "diff", "": "plain text", klingon: "plain text", Swift: "swift", JSON: "json", constructor: "plain text",
  };
  for (const [from, to] of Object.entries(cases)) assert.equal(K.notion.language(from), to, from);
  assertValid(out);
});

test("quote, callout, table, divider and images", () => {
  const out = blocks("> 인용 첫 줄\n>\n> 둘째 문단\n\n> [!warning] 조심\n> 본문 **굵게**\n>\n> - 항목\n\n> [!tip]\n> 팁\n\n> [!custom]\n\n| 이름 | 값 |\n|:--|--:|\n| a | **b** |\n| c |\n\n---\n\n![도표](https://example.com/c.png)\n\n앞 ![로컬](img/a.png) 뒤 ![웹](https://example.com/d.png) 끝");
  assert.deepEqual(out.map((b) => b.type), ["quote", "callout", "callout", "callout", "table", "divider", "image", "paragraph", "image", "paragraph"]);
  assert.equal(text(out[0].quote.rich_text), "인용 첫 줄");
  assert.equal(text(out[0].quote.children[0].paragraph.rich_text), "둘째 문단");

  const warn = out[1].callout;
  assert.deepEqual(warn.icon, { type: "emoji", emoji: "⚠️" });
  assert.equal(warn.color, "orange_background");
  assert.equal(text(warn.rich_text), "조심\n본문 굵게");
  assert.equal(marks(warn.rich_text[0]), "bold");
  assert.deepEqual(warn.children.map((b) => b.type), ["bulleted_list_item"]);
  assert.equal(out[2].callout.icon.emoji, "💡");
  assert.equal(text(out[2].callout.rich_text), "Tip\n팁");
  assert.equal(out[3].callout.icon.emoji, "📝");
  assert.equal(text(out[3].callout.rich_text), "Custom");
  assert.equal(out[3].callout.children, undefined);
  for (const [kind, emoji] of [["important", "❗"], ["danger", "🚨"], ["error", "🚨"], ["caution", "⚠️"]]) {
    assert.equal(blocks("> [!" + kind + "]\n> x")[0].callout.icon.emoji, emoji);
  }

  const table = out[4].table;
  assert.equal(table.table_width, 2);
  assert.equal(table.has_column_header, true);
  assert.equal(table.has_row_header, false);
  assert.deepEqual(table.children.map((r) => [r.type, r.table_row.cells.map(text)]), [
    ["table_row", ["이름", "값"]],
    ["table_row", ["a", "b"]],
    ["table_row", ["c", ""]],
  ]);
  assert.equal(marks(table.children[1].table_row.cells[1][0]), "bold");
  assert.deepEqual(out[5], { object: "block", type: "divider", divider: {} });
  assert.deepEqual(out[6].image, { type: "external", external: { url: "https://example.com/c.png" }, caption: [{ type: "text", text: { content: "도표" }, annotations: { bold: false, italic: false, strikethrough: false, underline: false, code: false, color: "default" } }] });
  assert.equal(text(out[7].paragraph.rich_text), "앞 [image: 로컬] 뒤 ");
  assert.equal(out[8].image.external.url, "https://example.com/d.png");
  assert.equal(text(out[9].paragraph.rich_text), " 끝");
  assert.equal(text(blocks("![혼자](local.png)")[0].paragraph.rich_text), "[image: 혼자]");
  assertValid(out);
});

test("frontmatter becomes one paragraph per row, key in bold", () => {
  const out = blocks("---\ntitle: 제목\nauthor: 김하늘\ntags: a, b\n---\n본문");
  assert.deepEqual(out.map((b) => text(b.paragraph.rich_text)), ["author: 김하늘", "tags: a, b", "본문"]);
  assert.equal(marks(out[0].paragraph.rich_text[0]), "bold");
  assert.equal(out[0].paragraph.rich_text[0].text.content, "author");
});

test("text longer than 2000 characters is split, never inside a surrogate pair", () => {
  const long = "가".repeat(1999) + "😀" + "나".repeat(2500);
  const out = blocks(long + "\n\n```\n" + "x".repeat(4100) + "\n```");
  const rich = out[0].paragraph.rich_text;
  assert.deepEqual(rich.map((r) => r.text.content.length), [1999, 2000, 502]);
  assert.equal(text(rich), long);
  assert.ok(rich[1].text.content.startsWith("😀"));
  assert.deepEqual(out[1].code.rich_text.map((r) => r.text.content.length), [2000, 2000, 100]);
  const linked = blocks("[" + "a".repeat(2500) + "](https://a.com)")[0].paragraph.rich_text;
  assert.equal(linked.length, 2);
  assert.ok(linked.every((r) => r.text.link.url === "https://a.com"));
  assert.equal(blocks("[x](https://a.com/" + "p".repeat(2000) + ")")[0].paragraph.rich_text[0].text.link, undefined, "an over-long address is dropped, the text stays");
  assertValid(out);
});

test("more than 100 rich text objects in one block", () => {
  const md = Array.from({ length: 130 }, (_, i) => (i % 2 ? "**b" + i + "**" : "t" + i)).join(" ");
  const full = Array.from({ length: 130 }, (_, i) => (i % 2 ? "b" + i : "t" + i)).join(" ");
  const one = blocks(md);
  assert.equal(one.length, 1, "one paragraph while the text fits");
  assert.equal(one[0].paragraph.rich_text.length, 100);
  assert.equal(text(one[0].paragraph.rich_text), full);
  const giant = Array.from({ length: 240 }, (_, i) => (i % 2 ? "**" + "b".repeat(1990) + "**" : "t".repeat(1990))).join(" ");
  const paragraphs = blocks(giant);
  assert.ok(paragraphs.length > 1 && paragraphs.every((p) => p.type === "paragraph"), "an enormous paragraph continues in the next one");
  assert.equal(paragraphs.map((p) => text(p.paragraph.rich_text)).join(""), giant.replace(/\*\*/g, ""));
  const heading = blocks("# " + md)[0].heading_1.rich_text;
  assert.equal(heading.length, 100);
  assert.equal(text(heading), full, "a heading keeps all its text; the tail loses its styling");
  assert.equal(marks(heading[1]), "bold");
  assert.equal(marks(heading[99]), "");
  const item = blocks("- " + md)[0].bulleted_list_item.rich_text;
  assert.equal(text(item), full);
  const cell = blocks("| h |\n|---|\n| " + md + " |")[0].table.children[1].table_row.cells[0];
  assert.equal(text(cell), full);
  const huge = blocks("# " + Array.from({ length: 120 }, (_, i) => (i % 2 ? "**" + "b".repeat(1990) + "**" : "t".repeat(1990))).join(" "))[0].heading_1.rich_text;
  assert.equal(huge.length, 100);
  assert.ok(text(huge).endsWith("…"));
  assertValid(paragraphs.concat(blocks("# " + md), blocks("- " + md), blocks("| h |\n|---|\n| " + md + " |")));
  assertValid([{ object: "block", type: "heading_1", heading_1: { rich_text: huge } }]);
});

test("batches of at most 100 blocks, in order", () => {
  const out = blocks(Array.from({ length: 250 }, (_, i) => "문단 " + i).join("\n\n"));
  const batches = plain(K.notion.batches(out));
  assert.deepEqual(batches.map((b) => b.length), [100, 100, 50]);
  assert.deepEqual(batches.flat(), out);
  assert.deepEqual(plain(K.notion.batches([])), []);
  assert.deepEqual(plain(K.notion.batches(blocks("하나"))).map((b) => b.length), [1]);
});

test("batches keep nested children within 100 and a request within 1000 blocks", () => {
  const rows = Array.from({ length: 230 }, (_, i) => "| " + i + " | v |").join("\n");
  const tables = plain(K.notion.batches(blocks("| n | v |\n|---|---|\n" + rows))).flat();
  assert.deepEqual(tables.map((t) => t.table.children.length), [100, 100, 33]);
  assert.ok(tables.every((t) => text(t.table.children[0].table_row.cells[0]) === "n"), "each part repeats the header row");
  assert.deepEqual(tables.flatMap((t) => t.table.children.slice(1).map((r) => text(r.table_row.cells[0]))), Array.from({ length: 230 }, (_, i) => String(i)));

  const nested = "- 부모\n" + Array.from({ length: 130 }, (_, i) => "  - 자식 " + i).join("\n");
  const list = plain(K.notion.batches(blocks(nested))).flat();
  assert.equal(list[0].bulleted_list_item.children.length, 100);
  assert.equal(list.length, 31, "overflow follows the parent instead of being dropped");
  assert.equal(text(list[30].bulleted_list_item.rich_text), "자식 129");

  const many = blocks(Array.from({ length: 60 }, (_, i) => "- 항목 " + i + "\n" + Array.from({ length: 30 }, (_, j) => "  - 하위 " + j).join("\n")).join("\n"));
  const batches = plain(K.notion.batches(many));
  assert.ok(batches.length > 1);
  for (const batch of batches) {
    assert.ok(batch.length <= 100);
    assert.ok(walk(batch).length <= 1000);
    assertValid(batch);
  }
  assert.deepEqual(batches.flat(), many);
});

test("pageId reads links and ids", () => {
  const id = "0123456789abcdef0123456789abcdef";
  const want = "01234567-89ab-cdef-0123-456789abcdef";
  const view = "ffffffffffffffffffffffffffffffff";
  for (const input of [
    id,
    id.toUpperCase(),
    want,
    "  " + want + "\n",
    "https://www.notion.so/" + id,
    "https://www.notion.so/My-Page-Title-" + id,
    "https://www.notion.so/workspace/My-Page-" + id + "?pvs=4",
    "https://www.notion.so/workspace/" + encodeURIComponent("회의록") + "-" + id + "?v=" + view,
    "https://www.notion.so/workspace/" + view + "?v=" + view + "&p=" + id + "&pm=s",
    "https://team.notion.site/Roadmap-" + id + "#" + view,
    "https://www.notion.so/" + want,
    "notion.so/Page-" + id,
    "notion://www.notion.so/Page-" + id,
    "https://www.notion.so/deadbeef-cafe-" + id + "/",
    "<https://www.notion.so/Page-" + id + ">",
  ]) assert.equal(K.notion.pageId(input), want, input);
  for (const input of ["", null, undefined, "hello", "https://www.notion.so/", "https://www.notion.so/Page-" + id.slice(1), "https://www.notion.so/Page?v=" + view, id + "0", "see " + id + " please"]) {
    assert.equal(K.notion.pageId(input), "", String(input));
  }
});

test("Drive multipart body is framed exactly", () => {
  const bytes = new Uint8Array([0, 1, 2, 255, 13, 10, 45, 45]);
  const metadata = { name: "보고서", mimeType: "application/vnd.google-apps.document", parents: ["folder"] };
  const out = K.drive.multipart(metadata, bytes, "application/x-test", "BOUND");
  assert.ok(out instanceof Uint8Array);
  const head = "--BOUND\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n" + JSON.stringify(metadata) + "\r\n--BOUND\r\nContent-Type: application/x-test\r\n\r\n";
  const expected = Buffer.concat([Buffer.from(head, "utf8"), Buffer.from(bytes), Buffer.from("\r\n--BOUND--\r\n", "utf8")]);
  assert.deepEqual(Buffer.from(out), expected);
  // Decoding it back gives the same two parts.
  const raw = Buffer.from(out).toString("latin1");
  const parts = raw.split("--BOUND").slice(1, -1).map((p) => p.slice(2, -2));
  assert.equal(parts.length, 2);
  const [h1, b1] = [parts[0].slice(0, parts[0].indexOf("\r\n\r\n")), parts[0].slice(parts[0].indexOf("\r\n\r\n") + 4)];
  assert.equal(h1, "Content-Type: application/json; charset=UTF-8");
  assert.deepEqual(JSON.parse(Buffer.from(b1, "latin1").toString("utf8")), metadata);
  assert.deepEqual([...Buffer.from(parts[1].slice(parts[1].indexOf("\r\n\r\n") + 4), "latin1")], [...bytes]);
  assert.ok(raw.endsWith("\r\n--BOUND--\r\n"));
  assert.throws(() => K.drive.multipart({}, bytes, "a/b", ""));
  assert.ok(!Buffer.from(K.drive.multipart({}, bytes, "a/b\r\nX-Evil: 1", "B")).toString("latin1").includes("\r\nX-Evil"));
});

test("notionRequest and driveUpload work end to end", () => {
  const All = loadExport(["export-core.js", "export-html.js", "export-cloud.js", "export.js"]);
  All.writers.docx = () => new Uint8Array([1, 2, 3]);
  const md = "---\ntitle: 계획\n---\n# 계획\n\n" + Array.from({ length: 120 }, (_, i) => "- 항목 " + i).join("\n") + "\n\n```ts\nlet a: number\n```";
  const request = plain(All.notionRequest(md, { parentPageId: "https://www.notion.so/Home-0123456789abcdef0123456789abcdef?pvs=4" }));
  assert.equal(request.title, "계획");
  assert.deepEqual(request.create.parent, { page_id: "01234567-89ab-cdef-0123-456789abcdef" });
  assert.equal(request.create.properties.title.title[0].text.content, "계획");
  assert.equal(request.create.children.length, 100);
  assert.equal(request.create.children[0].type, "heading_1");
  assert.deepEqual(request.append.map((b) => b.length), [22]);
  assert.equal(request.append[0].at(-1).code.language, "typescript");
  assertValid(request.create.children.concat(request.append.flat()));
  assert.ok(JSON.stringify(request).length > 0);
  assert.throws(() => All.notionRequest(md, { parentPageId: "not a link" }), /Notion page/);

  const upload = plain(All.driveUpload(md, { folderId: "folder123" }));
  assert.equal(upload.name, "계획");
  assert.equal(upload.contentType, "multipart/related; boundary=" + upload.boundary);
  const raw = Buffer.from(upload.base64, "base64");
  const latin = raw.toString("latin1");
  assert.ok(latin.startsWith("--" + upload.boundary + "\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n"));
  assert.ok(latin.endsWith("\r\n\r\n\x01\x02\x03\r\n--" + upload.boundary + "--\r\n"));
  const json = raw.toString("utf8").split("\r\n\r\n")[1].split("\r\n--")[0];
  assert.deepEqual(JSON.parse(json), { name: "계획", mimeType: "application/vnd.google-apps.document", parents: ["folder123"] });
  assert.ok(latin.includes("Content-Type: application/vnd.openxmlformats-officedocument.wordprocessingml.document\r\n\r\n"));

  const pdf = All.convert("pdf", md, {});
  assert.equal(pdf.fileName, "계획.pdf");
  assert.ok(pdf.html.startsWith("<!DOCTYPE html>"));
});
