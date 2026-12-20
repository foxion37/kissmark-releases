import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { loadExport } from "./export-load.mjs";

const K = loadExport(["export-core.js", "export-docx.js"]);

const FIXTURE = `---
title: "분기 보고서"
author: 홍길동
tags: export, docx
---
# 분기 보고서

첫 문단입니다. **굵게**, *기울임*, ~~취소선~~, \`inline code()\` 그리고 [키스마크 링크](https://example.com/문서?q=1&r=2) 와 [상대 링크](./other.md).  
줄바꿈 다음 줄 with English text.

## 목록 Lists

- 첫째 항목
- 둘째 항목
  - 중첩 항목 A
    - 더 깊은 항목
  - 중첩 항목 B
- 셋째 항목

  항목 안의 두 번째 문단

  \`\`\`js
  const nested = "코드";
  \`\`\`

3. 세 번째부터 시작
4. 네 번째
   1. 하위 하나
   2. 하위 둘

목록 사이 문단

1. 다시 일부터
2. 둘

- [ ] 할 일 남음
- [x] 완료한 일

### 표 Table

| 이름 | 수량 | 비고 |
|:--|--:|:-:|
| 사과 | 10 | **신선** |
| 바나나 Banana | 2,500 | \`code\` |

\`\`\`python
def hello(name):
    if name:
\t    print("안녕, " + name)
    return 1 < 2 & 3
\`\`\`

> 인용문 첫 줄입니다.
>
> 둘째 인용 문단
>
> - 인용 속 목록

> [!warning] 주의하세요
> 콜아웃 본문 **강조**
>
> - 콜아웃 목록

> [!NOTE]
> 메모 내용

---

<details><summary>요약</summary></details>

![다이어그램](https://example.com/a.png) 과 ![로컬](img/b.png)

#### 넷째 수준

###### 여섯째

마지막 문단 The end.
`;

const PARTS = [
  "[Content_Types].xml",
  "_rels/.rels",
  "word/document.xml",
  "word/styles.xml",
  "word/numbering.xml",
  "word/settings.xml",
  "word/_rels/document.xml.rels",
  "docProps/core.xml",
  "docProps/app.xml",
];

const doc = K.parseMarkdown(FIXTURE, {});
const bytes = K.writers.docx(doc, {});
const dir = mkdtempSync(join(tmpdir(), "kmdocx-"));
const file = join(dir, "fixture.docx");
writeFileSync(file, bytes);

const has = (cmd, args) => {
  const r = spawnSync(cmd, args, { stdio: "ignore", timeout: 20000 });
  return !r.error && r.status === 0;
};
const PYTHON = has("python3", ["--version"]);
const SOFFICE = has("soffice", ["--version"]);

/** Reads stored ZIP entries straight from the bytes (the writer never compresses). */
function unzipStored(data) {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const out = {};
  let at = 0;
  while (at + 30 <= data.length && view.getUint32(at, true) === 0x04034b50) {
    const method = view.getUint16(at + 8, true);
    const size = view.getUint32(at + 18, true);
    const nameLen = view.getUint16(at + 26, true);
    const extraLen = view.getUint16(at + 28, true);
    const name = new TextDecoder().decode(data.subarray(at + 30, at + 30 + nameLen));
    const start = at + 30 + nameLen + extraLen;
    assert.equal(method, 0, name + " is stored");
    out[name] = new TextDecoder().decode(data.subarray(start, start + size));
    at = start + size;
  }
  return out;
}

const parts = unzipStored(bytes);
const documentXml = parts["word/document.xml"];
const count = (text, needle) => text.split(needle).length - 1;

test("package has every part, in a ZIP a standard reader accepts, all well-formed", { skip: !PYTHON && "python3 not available" }, () => {
  const script = [
    "import sys, json, zipfile, xml.etree.ElementTree as ET",
    "z = zipfile.ZipFile(sys.argv[1])",
    "assert z.testzip() is None",
    "names = z.namelist()",
    "for n in names: ET.fromstring(z.read(n))",
    "print(json.dumps(names))",
  ].join("\n");
  const names = JSON.parse(execFileSync("python3", ["-c", script, file]).toString());
  assert.deepEqual(names, PARTS);
});

test("parts and document metadata", () => {
  assert.deepEqual(Object.keys(parts), PARTS);
  assert.match(parts["docProps/core.xml"], /<dc:title>분기 보고서<\/dc:title>/);
  assert.match(documentXml, /<w:pgSz w:w="11906" w:h="16838"\/>/);
  for (const id of ["Title", "Heading1", "Heading6", "Quote", "CodeBlock", "Hyperlink", "InlineCode", "KissmarkTable", "ListParagraph"]) {
    assert.ok(parts["word/styles.xml"].includes('w:styleId="' + id + '"'), id);
  }
  assert.match(parts["word/styles.xml"], /w:styleId="Heading3".*?<w:outlineLvl w:val="2"\/>/);
  assert.match(parts["word/styles.xml"], /w:eastAsia="Malgun Gothic"/);
  assert.match(parts["word/styles.xml"], /<w:lang [^>]*w:eastAsia="ko-KR"/);
});

test("headings, text styles and the title", () => {
  // The H1 equals the title, so no separate Title paragraph.
  assert.equal(count(documentXml, '<w:pStyle w:val="Title"/>'), 0);
  assert.equal(count(documentXml, "분기 보고서</w:t>"), 1);
  assert.match(documentXml, /<w:pStyle w:val="Heading1"\/><\/w:pPr><w:r><w:t xml:space="preserve">분기 보고서<\/w:t>/);
  assert.match(documentXml, /<w:pStyle w:val="Heading2"\/><\/w:pPr><w:r><w:t xml:space="preserve">목록 Lists</);
  assert.match(documentXml, /<w:pStyle w:val="Heading6"\/>/);
  assert.match(documentXml, /<w:rPr><w:b\/><w:bCs\/><\/w:rPr><w:t xml:space="preserve">굵게</);
  assert.match(documentXml, /<w:rPr><w:i\/><w:iCs\/><\/w:rPr><w:t xml:space="preserve">기울임</);
  assert.match(documentXml, /<w:rPr><w:strike\/><\/w:rPr><w:t xml:space="preserve">취소선</);
  assert.match(documentXml, /<w:rStyle w:val="InlineCode"\/><\/w:rPr><w:t xml:space="preserve">inline code\(\)</);
  assert.match(documentXml, /<w:r><w:br\/><\/w:r><w:r><w:t xml:space="preserve">줄바꿈 다음 줄 with English text\.</);
  assert.match(documentXml, /마지막 문단 The end\./);

  const other = K.writers.docx(K.parseMarkdown("본문만\n", { title: "파일 이름" }), {});
  assert.match(unzipStored(other)["word/document.xml"], /<w:pStyle w:val="Title"\/><\/w:pPr><w:r><w:t xml:space="preserve">파일 이름</);
});

test("frontmatter becomes a key/value table under the title", () => {
  const at = (s) => documentXml.indexOf(s);
  assert.ok(at("분기 보고서</w:t>") < at(">author</w:t>"));
  assert.ok(at(">author</w:t>") < at(">홍길동</w:t>"));
  assert.ok(at(">홍길동</w:t>") < at("첫 문단입니다"));
});

test("hyperlinks are external relationships; relative links stay text", () => {
  const rels = parts["word/_rels/document.xml.rels"];
  const m = /<Relationship Id="(rId\d+)" Type="[^"]*\/hyperlink" Target="https:\/\/example\.com\/%EB%AC%B8%EC%84%9C\?q=1&amp;r=2" TargetMode="External"\/>/.exec(rels);
  assert.ok(m, rels);
  assert.ok(documentXml.includes('<w:hyperlink r:id="' + m[1] + '" w:history="1"><w:r><w:rPr><w:rStyle w:val="Hyperlink"/></w:rPr><w:t xml:space="preserve">키스마크 링크</w:t>'));
  assert.ok(!rels.includes("other.md"));
  assert.match(documentXml, /<w:r><w:t xml:space="preserve">상대 링크<\/w:t><\/w:r>/);
  // Images are not embedded: text, plus a link when the source is on the web.
  assert.match(documentXml, /\[image: 다이어그램\]/);
  assert.match(documentXml, /\[image: 로컬\]/);
  assert.match(rels, /Target="https:\/\/example\.com\/a\.png" TargetMode="External"/);
  assert.ok(!rels.includes("img/b.png"));
  assert.equal(count(documentXml, "<w:hyperlink "), count(rels, "/hyperlink"));
  assert.equal(K.docx.externalHref("javascript:alert(1)"), null);
  assert.equal(K.docx.externalHref("#anchor"), null);
  assert.equal(K.docx.externalHref("http://a b"), null);
  assert.equal(K.docx.externalHref("mailto:a@b.co"), "mailto:a@b.co");
});

test("lists use real numbering, nest by level and restart per list", () => {
  const numbering = parts["word/numbering.xml"];
  assert.equal(count(numbering, "<w:abstractNum "), 2);
  assert.equal(count(numbering, '<w:lvl w:ilvl="8">'), 2);
  const numOf = (text) => {
    const m = new RegExp('<w:numPr><w:ilvl w:val="(\\d)"/><w:numId w:val="(\\d+)"/></w:numPr>(?:(?!</w:p>).)*' + text).exec(documentXml);
    assert.ok(m, text);
    return { lvl: Number(m[1]), id: Number(m[2]) };
  };
  assert.deepEqual(numOf("첫째 항목"), { lvl: 0, id: 1 });
  assert.deepEqual(numOf("중첩 항목 A"), { lvl: 1, id: 1 });
  assert.deepEqual(numOf("더 깊은 항목"), { lvl: 2, id: 1 });
  const third = numOf("세 번째부터 시작");
  const sub = numOf("하위 하나");
  const again = numOf("다시 일부터");
  assert.equal(third.lvl, 0);
  assert.equal(sub.lvl, 1);
  assert.equal(numOf("네 번째").id, third.id);
  assert.equal(numOf("하위 둘").id, sub.id);
  assert.equal(new Set([1, third.id, sub.id, again.id]).size, 4);
  const start = (n) => new RegExp('<w:num w:numId="' + n.id + '"><w:abstractNumId w:val="1"/><w:lvlOverride w:ilvl="' + n.lvl + '"><w:startOverride w:val="(\\d+)"/>').exec(numbering)[1];
  assert.equal(start(third), "3");
  assert.equal(start(sub), "1");
  assert.equal(start(again), "1");
  // Every numId used is defined.
  for (const m of documentXml.matchAll(/<w:numId w:val="(\d+)"\/>/g)) assert.ok(numbering.includes('<w:num w:numId="' + m[1] + '">'));
  // Later blocks of an item keep the indent without a number.
  assert.match(documentXml, /<w:p><w:pPr><w:pStyle w:val="ListParagraph"\/><w:ind w:left="720"\/><w:contextualSpacing\/><\/w:pPr><w:r><w:t xml:space="preserve">항목 안의 두 번째 문단</);
  assert.match(documentXml, /<w:pStyle w:val="CodeBlock"\/>(?:(?!<\/w:p>).)*<w:ind w:left="840"\/><\/w:pPr><w:r><w:t xml:space="preserve">const nested = &quot;코드&quot;;</);
  assert.match(documentXml, /☐ <\/w:t><\/w:r><w:r><w:t xml:space="preserve">할 일 남음/);
  assert.match(documentXml, /☑ <\/w:t><\/w:r><w:r><w:t xml:space="preserve">완료한 일/);
});

test("tables: header row, alignment, grid and borders", () => {
  const start = documentXml.indexOf("<w:tbl>", documentXml.indexOf("표 Table"));
  const table = documentXml.slice(start, documentXml.indexOf("</w:tbl>", start));
  assert.match(table, /<w:tblStyle w:val="KissmarkTable"\/><w:tblW w:w="5000" w:type="pct"\/>/);
  assert.match(table, /<w:insideV w:val="single"/);
  assert.equal(count(table, "<w:tr>"), 3);
  assert.equal(count(table, "<w:tblHeader/>"), 1);
  const cols = [...table.matchAll(/<w:gridCol w:w="(\d+)"\/>/g)].map((m) => Number(m[1]));
  assert.equal(cols.length, 3);
  assert.equal(cols.reduce((a, b) => a + b, 0), 11906 - 2880);
  assert.ok(Math.abs(cols[0] - cols[2]) < 3);
  assert.match(table, /<w:jc w:val="left"\/><\/w:pPr><w:r><w:rPr><w:b\/><w:bCs\/><\/w:rPr><w:t xml:space="preserve">이름</);
  assert.match(table, /<w:jc w:val="right"\/><\/w:pPr><w:r><w:t xml:space="preserve">2,500</);
  assert.match(table, /<w:jc w:val="center"\/><\/w:pPr><w:r><w:rPr><w:b\/><w:bCs\/><\/w:rPr><w:t xml:space="preserve">신선</);
  assert.match(table, /바나나 Banana/);
});

test("code, quote, callout, hr and html blocks", () => {
  assert.match(documentXml, /<w:pStyle w:val="CodeBlock"\/>(?:(?!<\/w:p>).)*<w:t xml:space="preserve">    if name:<\/w:t>/);
  assert.match(documentXml, /<w:tab\/><w:t xml:space="preserve">    print\(&quot;안녕, &quot; \+ name\)<\/w:t>/);
  assert.match(documentXml, /<w:t xml:space="preserve">    return 1 &lt; 2 &amp; 3<\/w:t>/);
  assert.match(documentXml, /<w:pStyle w:val="Quote"\/>(?:(?!<\/w:p>).)*인용문 첫 줄입니다\./);
  assert.match(documentXml, /<w:ind w:left="1080" w:hanging="360"\/>(?:(?!<\/w:p>).)*인용 속 목록/);
  // Callout: a one-cell table, bold label first, then its blocks.
  const at = documentXml.indexOf("주의하세요");
  const cell = documentXml.slice(documentXml.lastIndexOf("<w:tbl>", at), documentXml.indexOf("</w:tbl>", at));
  assert.equal(count(cell, "<w:tc>"), 1);
  assert.match(cell, /<w:b\/><w:bCs\/><w:color w:val="[0-9A-F]{6}"\/><\/w:rPr><w:t xml:space="preserve">주의하세요</);
  assert.match(cell, /콜아웃 본문 /);
  assert.match(cell, /<w:numPr>(?:(?!<\/w:p>).)*콜아웃 목록/);
  assert.match(documentXml, />Note<\/w:t>(?:(?!<\/w:tbl>).)*메모 내용/);
  assert.match(documentXml, /<w:pBdr><w:bottom w:val="single"/);
  assert.match(documentXml, /<w:pStyle w:val="CodeBlock"\/>(?:(?!<\/w:p>).)*&lt;details&gt;&lt;summary&gt;요약&lt;\/summary&gt;&lt;\/details&gt;/);
});

test("empty and hostile input still gives a valid, deterministic file", () => {
  const empty = unzipStored(K.writers.docx({ title: "", frontmatter: [], blocks: [] }, {}));
  assert.match(empty["word/document.xml"], /<w:body><w:p\/?>.*<w:sectPr>/s);
  assert.match(empty["word/document.xml"], /<w:pgSz w:w="11906" w:h="16838"\/>/);
  assert.deepEqual(Buffer.from(K.writers.docx(doc, {})), Buffer.from(bytes));
  const odd = unzipStored(K.writers.docx(K.parseMarkdown('# 1 < 2 & "q" \u0001\n\n[x](https://a.com/"><x>)\n\n- \n\n1.\n\n|a|\n|-|\n'), {}));
  assert.ok(!/[\u0000-\u0008]/.test(odd["word/document.xml"]));
  assert.match(odd["word/document.xml"], /1 &lt; 2 &amp; &quot;q&quot;/);
  if (PYTHON) {
    const f = join(dir, "odd.docx");
    writeFileSync(f, K.writers.docx(K.parseMarkdown('# 1 < 2 & "q" \u0001\n\n[x](https://a.com/"><x>)\n\n- \n\n1.\n\n|a|\n|-|\n'), {}));
    execFileSync("python3", ["-c", "import sys,zipfile,xml.etree.ElementTree as ET\nz=zipfile.ZipFile(sys.argv[1])\n[ET.fromstring(z.read(n)) for n in z.namelist()]", f]);
  }
});

test("LibreOffice opens the file and keeps the text", { skip: !SOFFICE && "soffice not available" }, () => {
  const profile = "file://" + join(dir, "profile").replace(/\\/g, "/");
  execFileSync("soffice", ["-env:UserInstallation=" + profile, "--headless", "--convert-to", "txt:Text (encoded):UTF8", "--outdir", dir, file], { stdio: "ignore", timeout: 120000 });
  const text = readFileSync(join(dir, "fixture.txt"), "utf8");
  for (const s of ["분기 보고서", "홍길동", "첫 문단입니다.", "키스마크 링크", "둘째 항목", "더 깊은 항목", "항목 안의 두 번째 문단", "하위 둘", "할 일 남음",
    "이름", "바나나 Banana", "2,500", "신선", 'print("안녕, " + name)', "인용문 첫 줄입니다.", "주의하세요", "콜아웃 목록", "메모 내용", "[image: 다이어그램]", "마지막 문단 The end."]) {
    assert.ok(text.includes(s), s);
  }
});
