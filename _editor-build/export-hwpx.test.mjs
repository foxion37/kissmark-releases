import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { loadExport } from "./export-load.mjs";

const K = loadExport(["export-core.js", "export-hwpx.js"]);

const FIXTURE = `---
title: "분기 보고서"
author: 김철수
tags: [report, 한글]
---
# 2026년 3분기 보고서

본문 문단입니다. **굵게**, *기울임*, ***굵은 기울임***, ~~취소선~~, \`inline code\` 그리고
[링크](https://example.com/a?b=1&c=2) 와 <https://kissmark.app> 자동 링크.  
강제 줄바꿈 다음 줄. Tab\there. 특수문자 5 < 6 & "quote" 'apos'.

## 목록 Lists

- 첫째 항목
- 둘째 항목 with English
  - 중첩 항목
    - 더 깊은 항목
  - 이어지는 문단

    항목 안의 둘째 문단
- [ ] 할 일
- [x] 끝난 일

3. 셋부터 시작
4. 넷
   1. 하위 번호

### 코드 Code

\`\`\`swift
func greet(_ name: String) -> String {
    return "안녕, \\(name) & <world>"
}

\`\`\`

> 인용문입니다.
> 둘째 줄
>
> - 인용 안 목록

> [!warning] 주의하세요
> 콜아웃 본문 **강조**

> [!note]
> 제목 없는 콜아웃

| 이름 | 수량 | 비고 |
|:--|--:|:-:|
| 사과 | 10 | **신선** |
| 바나나 \\| 수입 | 2 | \`code\` |

---

<div class="raw">HTML 블록</div>

![다이어그램](img/diagram.png)

#### H4 제목
##### H5 제목
###### H6 제목
`;

const doc = K.parseMarkdown(FIXTURE);
const bytes = K.writers.hwpx(doc, {});

/** Minimal reader for the stored-only archives K.zip writes. */
function unzipStored(data) {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const entries = [];
  let at = 0;
  while (view.getUint32(at, true) === 0x04034b50) {
    const method = view.getUint16(at + 8, true);
    const size = view.getUint32(at + 18, true);
    const nameLength = view.getUint16(at + 26, true);
    const extraLength = view.getUint16(at + 28, true);
    const name = new TextDecoder().decode(data.subarray(at + 30, at + 30 + nameLength));
    const start = at + 30 + nameLength + extraLength;
    entries.push({ name, method, offset: at, extraLength, text: new TextDecoder().decode(data.subarray(start, start + size)) });
    at = start + size;
  }
  return entries;
}

const entries = unzipStored(bytes);
const part = (name) => entries.find((e) => e.name === name).text;
const header = part("Contents/header.xml");
const section = part("Contents/section0.xml");
const attrValues = (xml, attr) => [...xml.matchAll(new RegExp("\\b" + attr + '="([^"]*)"', "g"))].map((m) => m[1]);
const ids = (xml, tag) => new Set([...xml.matchAll(new RegExp("<hh:" + tag + ' id="(\\d+)"', "g"))].map((m) => m[1]));

test("mimetype is the first entry, stored, with the exact media type", () => {
  assert.equal(entries[0].name, "mimetype");
  assert.equal(entries[0].method, 0);
  assert.equal(entries[0].offset, 0);
  assert.equal(entries[0].extraLength, 0);
  assert.equal(entries[0].text, "application/hwp+zip");
  // The media type sits at a fixed offset, as OCF readers expect.
  assert.equal(new TextDecoder().decode(bytes.subarray(30, 38 + 19)), "mimetypeapplication/hwp+zip");
});

test("package has every part, in the order 한글 writes them", () => {
  assert.deepEqual(entries.map((e) => e.name), [
    "mimetype", "version.xml", "META-INF/container.xml", "META-INF/manifest.xml", "META-INF/container.rdf",
    "Contents/content.hpf", "Contents/header.xml", "Contents/section0.xml", "settings.xml", "Preview/PrvText.txt",
  ]);
  const hpf = part("Contents/content.hpf");
  assert.match(hpf, /<opf:title>분기 보고서<\/opf:title>/);
  for (const href of ["Contents/header.xml", "Contents/section0.xml", "settings.xml"]) {
    assert.ok(hpf.includes('href="' + href + '"'), href + " in the OPF manifest");
    assert.ok(entries.some((e) => e.name === href));
  }
  assert.match(hpf, /<opf:itemref idref="header"[^>]*\/><opf:itemref idref="section0"/);
  assert.match(part("META-INF/container.xml"), /full-path="Contents\/content\.hpf"/);
});

test("python zipfile reads the archive and every XML part is well-formed", (t) => {
  const python = ["python3", "python"].find((cmd) => {
    const probe = spawnSync(cmd, ["-c", "import zipfile, xml.dom.minidom"], { encoding: "utf8" });
    return !probe.error && probe.status === 0;
  });
  if (!python) return t.skip("python3 is not available");
  const dir = mkdtempSync(join(tmpdir(), "kissmark-hwpx-"));
  try {
    const file = join(dir, "fixture.hwpx");
    writeFileSync(file, bytes);
    const script = [
      "import sys, json, zipfile, xml.dom.minidom",
      "z = zipfile.ZipFile(sys.argv[1])",
      "assert z.testzip() is None",
      "names = z.namelist()",
      "parsed = []",
      "for n in names:",
      "    if n.endswith(('.xml', '.hpf', '.rdf')):",
      "        xml.dom.minidom.parseString(z.read(n))",
      "        parsed.append(n)",
      "first = z.infolist()[0]",
      "print(json.dumps({'names': names, 'parsed': parsed, 'first': first.filename, 'stored': first.compress_type == 0, 'mimetype': z.read('mimetype').decode()}))",
    ].join("\n");
    const result = spawnSync(python, ["-I", "-c", script, file], { encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    const info = JSON.parse(result.stdout);
    assert.equal(info.first, "mimetype");
    assert.equal(info.stored, true);
    assert.equal(info.mimetype, "application/hwp+zip");
    assert.equal(info.names.length, 10);
    assert.deepEqual(info.parsed, [
      "version.xml", "META-INF/container.xml", "META-INF/manifest.xml", "META-INF/container.rdf",
      "Contents/content.hpf", "Contents/header.xml", "Contents/section0.xml", "settings.xml",
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("every IDRef in the section and header resolves", () => {
  const tables = { charPrIDRef: ids(header, "charPr"), paraPrIDRef: ids(header, "paraPr"), styleIDRef: ids(header, "style"), borderFillIDRef: ids(header, "borderFill"), tabPrIDRef: ids(header, "tabPr") };
  for (const [attr, known] of Object.entries(tables)) {
    assert.ok(known.size > 0, attr + " table is not empty");
    for (const xml of [section, header]) {
      for (const value of attrValues(xml, attr)) {
        if (attr === "charPrIDRef" && value === "4294967295") continue; // "no shape" in numbering heads
        assert.ok(known.has(value), attr + "=" + value + " is defined in header.xml");
      }
    }
  }
  assert.ok(attrValues(section, "charPrIDRef").length > 30);
  // The section's outline numbering exists.
  assert.ok(ids(header, "numbering").has(attrValues(section, "outlineShapeIDRef")[0]));
  // Fonts referenced by character shapes exist in every language group.
  const fontIds = ids(header, "font");
  for (const value of attrValues(header, "hangul").concat(attrValues(header, "latin"))) {
    if (/^(0|1)$/.test(value)) assert.ok(fontIds.has(value));
  }
});

test("every itemCnt and fontCnt equals its child count", () => {
  const children = { fontfaces: "fontface", borderFills: "borderFill", charProperties: "charPr", tabProperties: "tabPr", numberings: "numbering", paraProperties: "paraPr", styles: "style" };
  let checked = 0;
  for (const [parent, child] of Object.entries(children)) {
    const m = new RegExp("<hh:" + parent + ' itemCnt="(\\d+)">([\\s\\S]*?)</hh:' + parent + ">").exec(header);
    assert.ok(m, parent + " present");
    const count = (m[2].match(new RegExp("<hh:" + child + "[ >]", "g")) || []).length;
    assert.equal(Number(m[1]), count, parent + " itemCnt");
    assert.ok(count > 0);
    checked++;
  }
  assert.equal(checked, (header.match(/itemCnt=/g) || []).length, "no unchecked itemCnt");
  const faces = [...header.matchAll(/<hh:fontface lang="(\w+)" fontCnt="(\d+)">([\s\S]*?)<\/hh:fontface>/g)];
  assert.deepEqual(faces.map((m) => m[1]), ["HANGUL", "LATIN", "HANJA", "JAPANESE", "OTHER", "SYMBOL", "USER"]);
  for (const m of faces) assert.equal(Number(m[2]), (m[3].match(/<hh:font /g) || []).length);
  // Ids are unique and dense, as 한글 indexes these tables by position.
  for (const [tag, firstId] of [["charPr", 0], ["paraPr", 0], ["style", 0], ["borderFill", 1]]) {
    const list = [...header.matchAll(new RegExp("<hh:" + tag + ' id="(\\d+)"', "g"))].map((m) => Number(m[1]));
    assert.deepEqual(list, list.map((_, i) => i + firstId), tag + " ids");
  }
});

test("section starts with the page definition and carries the content", () => {
  assert.match(section, /^<\?xml[^>]*\?><hs:sec [^>]*><hp:p [^>]*><hp:run charPrIDRef="0"><hp:secPr /);
  assert.match(section, /<hp:pagePr landscape="WIDELY" width="59528" height="84188"/);
  assert.match(section, /<hp:ctrl><hp:colPr [^>]*colCount="1"/);
  assert.equal((section.match(/<hp:secPr /g) || []).length, 1);
  for (const text of [
    "분기 보고서", "2026년 3분기 보고서", "본문 문단입니다. ", "굵게", "취소선", "inline code", "링크", " (https://example.com/a?b=1&amp;c=2)",
    "• ", "첫째 항목", "◦ ", "중첩 항목", "▪ ", "더 깊은 항목", "항목 안의 둘째 문단", "☐ ", "할 일", "☑ ", "끝난 일", "3. ", "4. ", "1. ", "하위 번호",
    "func greet(_ name: String) -&gt; String {", '    return &quot;안녕, \\(name) &amp; &lt;world&gt;&quot;', "인용문입니다.", "인용 안 목록",
    "주의하세요", "콜아웃 본문 ", "Note", "제목 없는 콜아웃", "이름", "수량", "사과", "신선", "바나나 | 수입",
    "&lt;div class=&quot;raw&quot;&gt;HTML 블록&lt;/div&gt;", "[image: 다이어그램]", "H6 제목", "특수문자 5 &lt; 6 &amp; &quot;quote&quot; 'apos'.",
  ]) {
    assert.ok(section.includes("<hp:t>" + text) || section.includes(text + "</hp:t>"), "section has " + text);
  }
  assert.ok(section.includes("<hp:lineBreak/>"));
  assert.ok(section.includes('Tab<hp:tab width="4000" leader="0" type="1"/>here'));
  // The autolink shows its address once, not "url (url)".
  assert.equal(section.split("kissmark.app").length - 1, 1);
  // The title is not repeated when the document opens with a different h1,
  // and is dropped when the h1 says the same thing.
  const same = unzipStored(K.writers.hwpx(K.parseMarkdown("# 같은 제목\n\n본문"), {})).find((e) => e.name === "Contents/section0.xml").text;
  assert.equal(same.split("같은 제목").length - 1, 1);
});

test("tables are real hp:tbl objects with consistent geometry", () => {
  const tables = [...section.matchAll(/<hp:tbl [^>]*rowCnt="(\d+)" colCnt="(\d+)"[^>]*>([\s\S]*?)<\/hp:tbl>/g)];
  assert.equal(tables.length, 2, "frontmatter table and the Markdown table");
  assert.deepEqual(tables.map((m) => [m[1], m[2]]), [["3", "2"], ["3", "3"]]);
  for (const m of tables) {
    const [rows, cols, inner] = [Number(m[1]), Number(m[2]), m[3]];
    assert.equal((inner.match(/<hp:tr>/g) || []).length, rows);
    assert.equal((inner.match(/<hp:tc /g) || []).length, rows * cols);
    const width = Number(/<hp:sz width="(\d+)"/.exec(inner)[1]);
    const cellWidths = [...inner.matchAll(/<hp:cellSz width="(\d+)"/g)].map((c) => Number(c[1]));
    for (let r = 0; r < rows; r++) assert.equal(cellWidths.slice(r * cols, (r + 1) * cols).reduce((a, b) => a + b, 0), width);
    assert.ok(width <= 59528 - 8504 * 2);
    const addrs = [...inner.matchAll(/<hp:cellAddr colAddr="(\d+)" rowAddr="(\d+)"\/>/g)].map((c) => c[2] + ":" + c[1]);
    assert.equal(new Set(addrs).size, rows * cols);
    assert.equal((inner.match(/<hp:subList /g) || []).length, rows * cols);
  }
  const md = tables[1][3];
  assert.match(md, /header="1"[\s\S]*?<hp:t>이름<\/hp:t>/);
  assert.match(md, /<hp:t>사과<\/hp:t>[\s\S]*<hp:t>10<\/hp:t>[\s\S]*<hp:t>신선<\/hp:t>/);
  assert.match(tables[0][3], /<hp:t>author<\/hp:t>[\s\S]*<hp:t>김철수<\/hp:t>/);
});

test("character and paragraph shapes carry the formatting", () => {
  const charOf = (text) => new RegExp('<hp:run charPrIDRef="(\\d+)"><hp:t>' + text + "</hp:t>").exec(section)[1];
  const charPr = (id) => new RegExp('<hh:charPr id="' + id + '"[\\s\\S]*?</hh:charPr>').exec(header)[0];
  assert.match(charPr(charOf("굵게")), /<hh:bold\/>/);
  assert.match(charPr(charOf("기울임")), /<hh:italic\/>/);
  assert.match(charPr(charOf("굵은 기울임")), /<hh:italic\/><hh:bold\/>/);
  assert.match(charPr(charOf("취소선")), /<hh:strikeout shape="SOLID"/);
  assert.match(charPr(charOf("inline code")), /<hh:fontRef hangul="1"/);
  assert.match(charPr(charOf("링크")), /textColor="#0563C1"[\s\S]*<hh:underline type="BOTTOM"/);
  assert.match(charPr(charOf("2026년 3분기 보고서")), /height="2000"[\s\S]*<hh:bold\/>/);
  assert.match(charPr(charOf("H6 제목")), /height="1100"[\s\S]*<hh:bold\/>/);
  assert.match(charPr("0"), /height="1000" textColor="#000000"/);
  // A list item hangs: negative first-line indent.
  const para = /<hp:p id="\d+" paraPrIDRef="(\d+)"[^>]*><hp:run charPrIDRef="\d+"><hp:t>• <\/hp:t>/.exec(section)[1];
  assert.match(new RegExp('<hh:paraPr id="' + para + '"[\\s\\S]*?</hh:paraPr>').exec(header)[0], /<hc:intent value="-1600"/);
  assert.ok(header.includes('face="맑은 고딕"'));
});

test("output is deterministic and survives odd input", () => {
  assert.deepEqual(Buffer.from(K.writers.hwpx(K.parseMarkdown(FIXTURE), {})), Buffer.from(bytes));
  for (const md of ["", "\u0001 제어 문자 \u000b", "| a |\n|--|\n", "- \n", "> [!custom]\n", "```\n```"]) {
    const out = unzipStored(K.writers.hwpx(K.parseMarkdown(md), {}));
    const sec = out.find((e) => e.name === "Contents/section0.xml").text;
    assert.match(sec, /<hp:secPr /);
    assert.ok(!/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(sec));
  }
  assert.ok(part("Preview/PrvText.txt").includes("본문 문단입니다."));
});
