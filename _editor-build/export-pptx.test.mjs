import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { loadExport } from "./export-load.mjs";

const K = loadExport(["export-core.js", "export-pptx.js"]);

const longRows = Array.from({ length: 30 }, (_, i) => `| 항목 ${i + 1} | row-${i + 1} | ${i * 7} |`).join("\n");
const longParas = Array.from({ length: 12 }, (_, i) => `문단 ${i + 1}: 이 문단은 슬라이드 한 장에 다 들어가지 않도록 충분히 길게 쓴 한국어 본문입니다. Kissmark exports Markdown to slides, and this sentence pads paragraph ${i + 1}.`).join("\n\n");

const FIXTURE = `---
title: 분기 보고서 Quarterly Report
author: 김하늘
date: 2026-12-19
tags: [a, b]
---
# 분기 보고서 Quarterly Report

머리말 문단입니다. **굵게**, *기울임*, ~~취소선~~, \`inline code\` 그리고 [키스마크 링크](https://example.com/문서?q=a%20b&x=1) 와 [상대 링크](./other.md).

## 목록 Lists

- 첫째 항목
- 둘째 항목 with **bold**
  - 중첩 항목
    1. 깊은 번호
    2. 깊은 번호 둘
- [ ] 할 일
- [x] 끝난 일

3. 셋부터 시작
4. 넷

   이어지는 문단

5. 다섯

### 소제목 Subheading

![다이어그램](img/diagram.png)

## 코드와 인용 Code & Quotes

\`\`\`swift
func greet(name: String) -> String {
    // 한글 주석 <tag> & "quotes"
    return "안녕, \\(name)"
}
\`\`\`

> 인용문입니다. Quoted text.
>
> 둘째 줄.

> [!WARNING] 주의하세요
> 경고 내용입니다.

> [!tip]
> 팁 내용 with \`code\`.

---

<div class="raw">HTML 블록</div>

## 표 Table

| 이름 | 값 | 비고 |
|:--|--:|:-:|
| 사과 | 1,000 | **신선** |
| 배 | 2,500 | [link](https://example.org) |

## 긴 구역 Long section

${longParas}

## 긴 표 Long table

| 이름 | 코드 | 값 |
|:--|:-:|--:|
${longRows}

# 맺음말

끝. <&> "특수문자" 'test'
`;

const doc = K.parseMarkdown(FIXTURE);
const bytes = K.writers.pptx(doc);

const has = (cmd, args = ["--version"]) => {
  const r = spawnSync(cmd, args, { encoding: "utf8" });
  return !r.error && r.status === 0;
};
const PYTHON = has("python3") ? "python3" : null;
const SOFFICE = has("soffice") ? "soffice" : null;

const INSPECT = `
import json, posixpath, sys, zipfile
import xml.etree.ElementTree as ET
z = zipfile.ZipFile(sys.argv[1])
names = z.namelist()
out = {"names": names, "bad": z.testzip(), "errors": [], "parts": {}}
for n in names:
    data = z.read(n)
    try:
        ET.fromstring(data)
    except Exception as e:
        out["errors"].append("%s: %s" % (n, e))
    out["parts"][n] = data.decode("utf-8")
types = ET.fromstring(z.read("[Content_Types].xml"))
ns = "{http://schemas.openxmlformats.org/package/2006/content-types}"
defaults = {e.get("Extension") for e in types.findall(ns + "Default")}
overrides = {e.get("PartName") for e in types.findall(ns + "Override")}
for n in overrides:
    if n[1:] not in names:
        out["errors"].append("override for missing part " + n)
for n in names:
    if n == "[Content_Types].xml":
        continue
    if "/" + n not in overrides and n.rsplit(".", 1)[-1] not in defaults:
        out["errors"].append("no content type: " + n)
    if not n.endswith(".rels") and "/" + n not in overrides:
        out["errors"].append("no override: " + n)
rns = "{http://schemas.openxmlformats.org/package/2006/relationships}"
out["rels"] = {}
for n in names:
    if not n.endswith(".rels"):
        continue
    folder = posixpath.dirname(posixpath.dirname(n))
    ids = set()
    for rel in ET.fromstring(z.read(n)).findall(rns + "Relationship"):
        if rel.get("Id") in ids:
            out["errors"].append("duplicate id in " + n)
        ids.add(rel.get("Id"))
        if rel.get("TargetMode") == "External":
            continue
        target = posixpath.normpath(posixpath.join(folder, rel.get("Target")))
        if target not in names:
            out["errors"].append("%s -> missing %s" % (n, target))
    out["rels"][n] = sorted(ids)
    source = posixpath.join(folder, posixpath.basename(n)[:-5])
    if source in names:
        import re
        used = set(re.findall(r'r:(?:id|embed|link)="([^"]+)"', z.read(source).decode("utf-8")))
        for rid in used - ids:
            out["errors"].append("%s uses undefined %s" % (source, rid))
print(json.dumps(out))
`;

function withFile(run) {
  const dir = mkdtempSync(join(tmpdir(), "kissmark-pptx-"));
  try {
    const file = join(dir, "deck.pptx");
    writeFileSync(file, bytes);
    return run(file, dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

let inspected = null;
function inspect() {
  if (inspected) return inspected;
  inspected = withFile((file, dir) => {
    const script = join(dir, "inspect.py");
    writeFileSync(script, INSPECT);
    const r = spawnSync(PYTHON, [script, file], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout);
  });
  return inspected;
}

const slideParts = (pkg) =>
  pkg.names
    .filter((n) => /^ppt\/slides\/slide\d+\.xml$/.test(n))
    .sort((a, b) => parseInt(a.match(/\d+/)[0], 10) - parseInt(b.match(/\d+/)[0], 10))
    .map((n) => pkg.parts[n]);
const unescape = (s) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&amp;/g, "&");
const textOf = (xml) => [...xml.matchAll(/<a:t>([^<]*)<\/a:t>/g)].map((m) => unescape(m[1])).join("");
const titleOf = (xml) => {
  const sp = xml.match(/<p:sp>(?:(?!<\/p:sp>).)*<p:ph type="(?:title|ctrTitle)"\/>.*?<\/p:sp>/s);
  return sp ? textOf(sp[0]) : "";
};

test("output is a deterministic ZIP with the PK signature", () => {
  assert.ok(bytes instanceof Uint8Array || ArrayBuffer.isView(bytes));
  assert.deepEqual([...bytes.subarray(0, 4)], [0x50, 0x4b, 0x03, 0x04]);
  const again = K.writers.pptx(K.parseMarkdown(FIXTURE));
  assert.equal(Buffer.compare(Buffer.from(bytes), Buffer.from(again)), 0);
});

test("slide titles: title slide, sections, continuations", () => {
  const titles = [...K.pptx.slides(doc)];
  assert.equal(titles[0], "분기 보고서 Quarterly Report");
  assert.equal(titles[1], "분기 보고서 Quarterly Report"); // content before the first h2
  assert.equal(titles[2], "목록 Lists");
  assert.ok(titles.includes("코드와 인용 Code & Quotes"));
  assert.ok(titles.includes("표 Table"));
  assert.ok(titles.includes("긴 구역 Long section"));
  assert.ok(titles.includes("긴 구역 Long section (2)"));
  assert.ok(titles.includes("긴 표 Long table (2)"));
  assert.equal(titles[titles.length - 1], "맺음말");
  // The h1 that repeats the title is consumed by the title slide.
  assert.equal(titles.filter((t) => t === "분기 보고서 Quarterly Report").length, 2);
});

test("empty and heading-only documents still make a valid deck", () => {
  for (const md of ["", "# 제목만", "본문만 있는 문서", "## a\n## b\n"]) {
    const d = K.parseMarkdown(md);
    const out = K.writers.pptx(d);
    assert.ok(out.length > 1000);
    assert.ok(K.pptx.slides(d).length >= 1);
  }
  assert.deepEqual([...K.pptx.slides(K.parseMarkdown("## a\n## b\n"))], ["a", "a", "b"]);
});

test("package: well-formed XML, content types and relationship targets", { skip: !PYTHON && "python3 not found" }, () => {
  const pkg = inspect();
  assert.equal(pkg.bad, null);
  assert.deepEqual(pkg.errors, []);
  for (const part of [
    "[Content_Types].xml", "_rels/.rels", "docProps/core.xml", "docProps/app.xml", "ppt/presentation.xml",
    "ppt/_rels/presentation.xml.rels", "ppt/presProps.xml", "ppt/viewProps.xml", "ppt/tableStyles.xml", "ppt/theme/theme1.xml",
    "ppt/slideMasters/slideMaster1.xml", "ppt/slideMasters/_rels/slideMaster1.xml.rels",
    "ppt/slideLayouts/slideLayout1.xml", "ppt/slideLayouts/slideLayout2.xml", "ppt/slides/slide1.xml", "ppt/slides/_rels/slide1.xml.rels",
  ]) {
    assert.ok(pkg.names.includes(part), part);
  }
  assert.equal(pkg.names[0], "[Content_Types].xml");
  assert.match(pkg.parts["ppt/presentation.xml"], /<p:sldSz cx="12192000" cy="6858000"\/>/);
  const theme = pkg.parts["ppt/theme/theme1.xml"];
  assert.match(theme, /<a:ea typeface="Malgun Gothic"\/>/);
  for (const list of ["fillStyleLst", "lnStyleLst", "effectStyleLst", "bgFillStyleLst"]) {
    const inner = theme.match(new RegExp(`<a:${list}>(.*?)</a:${list}>`, "s"))[1];
    const count = (inner.match(/<a:(solidFill|gradFill)[ >]/g) || []).length;
    if (list === "lnStyleLst") assert.equal((inner.match(/<a:ln /g) || []).length, 3);
    else if (list === "effectStyleLst") assert.equal((inner.match(/<a:effectStyle>/g) || []).length, 3);
    else assert.equal(count, 3, list);
  }
});

test("slides: count, titles, Korean text, table, hyperlink, lists, code", { skip: !PYTHON && "python3 not found" }, () => {
  const pkg = inspect();
  const slides = slideParts(pkg);
  const titles = [...K.pptx.slides(doc)];
  assert.equal(slides.length, titles.length);
  assert.deepEqual(slides.map(titleOf), titles);
  const ids = [...pkg.parts["ppt/presentation.xml"].matchAll(/<p:sldId id="(\d+)"/g)].map((m) => Number(m[1]));
  assert.equal(ids.length, slides.length);
  assert.ok(ids.every((id) => id >= 256));

  for (const xml of slides) {
    assert.match(xml, /<p:clrMapOvr>/);
    const shapeIds = [...xml.matchAll(/<p:cNvPr id="(\d+)"/g)].map((m) => m[1]);
    assert.equal(new Set(shapeIds).size, shapeIds.length, "unique shape ids");
    // Every text body has bodyPr, lstStyle and at least one paragraph.
    for (const body of xml.matchAll(/<(?:p|a):txBody>(.*?)<\/(?:p|a):txBody>/gs)) assert.match(body[1], /^<a:bodyPr.*?<a:lstStyle\/><a:p>/s);
  }

  const all = slides.map(textOf).join("\n");
  for (const text of ["머리말 문단입니다.", "첫째 항목", "중첩 항목", "☐ 할 일", "☑ 끝난 일", "이어지는 문단", "소제목 Subheading", "[image: 다이어그램]",
    "    // 한글 주석 <tag> & \"quotes\"", "인용문입니다. Quoted text.", "주의하세요", "경고 내용입니다.", "Tip", "HTML 블록", "사과", "항목 30", "문단 12:", "끝. <&> \"특수문자\" 'test'"]) {
    assert.ok(all.includes(text), text);
  }
  assert.match(slides[0], /김하늘/);
  assert.match(slides[0], /2026-12-19/);
  assert.match(slides[1], /lang="ko-KR"/);
  assert.match(slides[1], /<a:latin typeface="Consolas"\/><a:ea typeface="Malgun Gothic"\/>/);
  assert.match(slides[1], /b="1"/);
  assert.match(slides[1], /i="1"/);
  assert.match(slides[1], /strike="sngStrike"/);

  // Hyperlink: external relationship, percent-encoded; the relative link stays text.
  assert.match(slides[1], /<a:hlinkClick r:id="rId2"\/>/);
  const rels = pkg.parts["ppt/slides/_rels/slide2.xml.rels"];
  assert.match(rels, /hyperlink" Target="https:\/\/example\.com\/%EB%AC%B8%EC%84%9C\?q=a%20b&amp;x=1" TargetMode="External"/);
  assert.doesNotMatch(rels, /other\.md/);
  assert.ok(textOf(slides[1]).includes("상대 링크"));

  // Lists: bullets, numbering that starts at 3 and restarts after nothing.
  const lists = slides[2];
  assert.match(lists, /<a:buChar char="•"\/>/);
  assert.match(lists, /<a:buAutoNum type="arabicPeriod" startAt="3"\/>/);
  assert.match(lists, /<a:buAutoNum type="arabicPeriod" startAt="1"\/>/);
  assert.match(lists, /lvl="2"/);

  // Tables: a real a:tbl, header row repeated on the continuation slides.
  const tableSlide = slides[titles.indexOf("표 Table")];
  assert.match(tableSlide, /<p:graphicFrame>.*<a:tbl>.*<\/a:tbl>.*<\/p:graphicFrame>/s);
  assert.equal((tableSlide.match(/<a:gridCol /g) || []).length, 3);
  assert.equal((tableSlide.match(/<a:tr /g) || []).length, 3);
  assert.match(tableSlide, /algn="r"/);
  assert.match(tableSlide, /algn="ctr"/);
  const longTables = slides.filter((_, i) => titles[i].startsWith("긴 표"));
  assert.ok(longTables.length >= 2);
  let rows = 0;
  for (const xml of longTables) {
    assert.ok(textOf(xml).includes("이름코드값"), "header repeated");
    rows += (xml.match(/<a:tr /g) || []).length - 1;
  }
  assert.equal(rows, 30);

  // The long section's paragraphs are spread over its slides, none lost.
  const longText = slides.filter((_, i) => titles[i].startsWith("긴 구역")).map(textOf).join("");
  for (let i = 1; i <= 12; i++) assert.ok(longText.includes(`문단 ${i}:`));
});

test("LibreOffice renders one page per slide with the text intact", { skip: (!SOFFICE || !PYTHON) && "soffice or python3 not found", timeout: 240000 }, () => {
  withFile((file, dir) => {
    const profile = "-env:UserInstallation=file://" + join(dir, "profile").replace(/\\/g, "/");
    const r = spawnSync(SOFFICE, [profile, "--headless", "--convert-to", "pdf", "--outdir", dir, file], { encoding: "utf8", timeout: 200000 });
    assert.equal(r.status, 0, r.stderr);
    const pdf = join(dir, "deck.pdf");
    let pages;
    let text = null;
    if (has("pdfinfo", ["-v"])) {
      const info = spawnSync("pdfinfo", [pdf], { encoding: "utf8" });
      pages = Number(/Pages:\s+(\d+)/.exec(info.stdout)[1]);
    } else {
      pages = (readFileSync(pdf).toString("latin1").match(/\/Type\s*\/Page[^s]/g) || []).length;
    }
    assert.equal(pages, K.pptx.slides(doc).length);
    if (has("pdftotext", ["-v"])) {
      text = spawnSync("pdftotext", ["-enc", "UTF-8", pdf, "-"], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }).stdout;
      const flat = text.replace(/\s+/g, "");
      for (const key of ["분기보고서QuarterlyReport", "김하늘", "첫째항목", "funcgreet", "경고내용입니다", "사과", "항목30", "맺음말"]) {
        assert.ok(flat.includes(key), key);
      }
    }
  });
});
