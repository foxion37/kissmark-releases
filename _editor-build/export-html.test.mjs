import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { exportDir, loadExport } from "./export-load.mjs";

const K = loadExport(["export-core.js", "export-html.js"]);
const html = (md, o) => K.writers.html(K.parseMarkdown(md, o), o || {});
const has = (cmd) => spawnSync(cmd, ["--version"], { stdio: "ignore" }).error === undefined;

const FIXTURE = `---
title: 분기 보고서
author: 김하늘
tags: 보고, 2026 <b>
---
# 분기 보고서

본문은 **굵게**, *기울임*, ~~취소선~~, \`인라인 코드\` 그리고 [링크](https://example.com/a?b=1&c=2)를 담습니다.
줄바꿈은\\
이렇게 하고 <script>alert("x")</script> 는 글자로 남습니다. 5 < 6 & 7 > 3

## 목록

- 첫째
- 둘째
  1. 하나
  2. 둘
     - 깊은 항목
- 셋째

3. 세 번째부터
4. 네 번째

- [ ] 할 일
- [x] 끝낸 일

### 코드

\`\`\`swift
let greeting = "안녕하세요" // <b>not bold</b>
print(greeting, "아주 긴 줄 아주 긴 줄 아주 긴 줄 아주 긴 줄 아주 긴 줄 아주 긴 줄 아주 긴 줄 아주 긴 줄 아주 긴 줄 아주 긴 줄 아주 긴 줄 아주 긴 줄")
\`\`\`

#### 인용과 콜아웃

> 인용문입니다.
> 둘째 줄.

> [!warning] 주의하세요
> 되돌릴 수 없는 작업입니다.

> [!note]
> 메모 내용

> [!tip] 팁
> 초록

> [!danger]
> 빨강

> [!example]
> 회색

##### 표

| 이름 | 수량 | 비고 |
|:--|--:|:-:|
| 사과 | 3 | **신선** |
| 배 | 12 | <https://example.org> |

###### 그림과 HTML

![도표](https://example.com/chart.png) ![로컬](images/local.png)

---

<div onclick="evil()">
<script>alert("block")</script>
</div>

[위험](javascript:alert(1)) 과 [상대](other.md) 그리고 <mail@example.com>
`;

test("a complete, script-free HTML5 document", () => {
  const out = html(FIXTURE);
  assert.ok(out.startsWith("<!DOCTYPE html>\n<html lang=\"ko\">"));
  assert.match(out, /<meta charset="utf-8">/);
  assert.match(out, /<title>분기 보고서<\/title>/);
  assert.match(out, /<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; font-src 'self' data:; img-src data: file:">/);
  assert.doesNotMatch(out, /<script/i);
  assert.doesNotMatch(out, /<[a-z][^<>]*\son[a-z]+\s*=/i, "no event handler attributes");
  assert.doesNotMatch(out, /href="javascript:/i);
  assert.equal(out, html(FIXTURE), "deterministic");
});

test("print rules and fonts", () => {
  const out = html(FIXTURE);
  assert.match(out, /@page \{ size: A4; margin: 18mm 16mm; \}/);
  assert.match(out, /url\("PretendardVariable\.woff2"\)/);
  assert.match(out, /url\("Jetendard-Regular\.woff2"\)/);
  assert.match(out, /url\("Jetendard-Bold\.woff2"\)/);
  assert.match(out, /"Apple SD Gothic Neo", "Malgun Gothic"/);
  assert.match(out, /"SF Mono"[^;]*Consolas, monospace/);
  assert.match(out, /color-scheme: light only/);
  assert.match(out, /thead \{ display: table-header-group; \}/);
  assert.match(out, /white-space: pre-wrap/);
  assert.match(out, /break-after: avoid/);
  assert.match(out, /img \{ max-width: 100%/);
  for (const font of ["PretendardVariable.woff2", "Jetendard-Regular.woff2", "Jetendard-Bold.woff2"]) {
    assert.ok(existsSync(join(exportDir, "..", "Fonts", font)), font + " ships with the app");
  }
});

test("escaping: Markdown text and HTML blocks never become live tags", () => {
  const out = html(FIXTURE);
  assert.ok(out.includes("5 &lt; 6 &amp; 7 &gt; 3"));
  assert.ok(out.includes("&lt;script&gt;alert(&quot;block&quot;)&lt;/script&gt;"));
  assert.ok(out.includes("&lt;div onclick=&quot;evil()&quot;&gt;"));
  assert.ok(out.includes("&lt;b&gt;not bold&lt;/b&gt;"));
  assert.ok(out.includes("<td>보고, 2026 &lt;b&gt;</td>"));
  assert.ok(out.includes('<pre class="raw-html"><code class="language-html">'));
  const evil = html('# <img src=x onerror=1>\n\n`</code><script>1</script>`\n\n![a"b](x"y<z.png)\n\n```"><script>\nx\n```', { title: '</title><script>alert(1)</script>' });
  assert.doesNotMatch(evil, /<script/i);
  assert.doesNotMatch(evil, /<img src=x/);
  assert.ok(evil.includes("<title>&lt;/title&gt;&lt;script&gt;alert(1)&lt;/script&gt;</title>"));
  assert.ok(evil.includes('alt="a&quot;b"'));
  assert.ok(evil.includes('src="x&quot;y&lt;z.png"'));
});

test("every block type is rendered", () => {
  const out = html(FIXTURE);
  assert.equal((out.match(/<h1[ >]/g) || []).length, 1, "the matching first h1 is not repeated");
  assert.ok(out.includes('<h1 class="doc-title">분기 보고서</h1>'));
  for (const level of [2, 3, 4, 5, 6]) assert.match(out, new RegExp("<h" + level + ">"));
  assert.ok(out.includes("<strong>굵게</strong>"));
  assert.ok(out.includes("<em>기울임</em>"));
  assert.ok(out.includes("<del>취소선</del>"));
  assert.ok(out.includes("<code>인라인 코드</code>"));
  assert.ok(out.includes("줄바꿈은<br>"));
  assert.ok(out.includes('<a href="https://example.com/a?b=1&amp;c=2">링크</a> <span class="url">(https://example.com/a?b=1&amp;c=2)</span>'));
  assert.ok(out.includes('<a href="https://example.org">https://example.org</a></td>'), "an autolink does not repeat its address");
  assert.ok(out.includes('<a href="other.md">상대</a> '));
  assert.ok(out.includes('<a href="mailto:mail@example.com">'));
  assert.ok(out.includes("위험 과"), "an unsafe link keeps only its text");
  assert.ok(out.includes('<ol start="3">'));
  assert.match(out, /<li>둘째\n<ol>\n<li>하나<\/li>\n<li>둘\n<ul>\n<li>깊은 항목<\/li>/);
  assert.ok(out.includes('<ul class="tasks">'));
  assert.ok(out.includes('<li class="task"><span class="box">☐</span><div class="body">할 일</div></li>'));
  assert.ok(out.includes('<li class="task done"><span class="box">☑</span><div class="body">끝낸 일</div></li>'));
  assert.ok(out.includes('<pre><code class="language-swift">let greeting = &quot;안녕하세요&quot;'));
  assert.match(out, /<blockquote>\n<p>인용문입니다\. 둘째 줄\.<\/p>\n<\/blockquote>/);
  assert.ok(out.includes('<div class="callout orange callout-warning">\n<p class="callout-title"><strong>주의하세요</strong></p>\n<p>되돌릴 수 없는 작업입니다.</p>'));
  assert.ok(out.includes('<div class="callout blue callout-note">\n<p class="callout-title"><strong>Note</strong></p>'));
  assert.ok(out.includes('<div class="callout green callout-tip">'));
  assert.ok(out.includes('<div class="callout red callout-danger">'));
  assert.ok(out.includes('<div class="callout callout-example">'));
  assert.ok(out.includes('<thead>\n<tr><th class="al-left">이름</th><th class="al-right">수량</th><th class="al-center">비고</th></tr>\n</thead>'));
  assert.ok(out.includes('<tr><td class="al-left">사과</td><td class="al-right">3</td><td class="al-center"><strong>신선</strong></td></tr>'));
  assert.ok(out.includes("<hr>"));
  assert.ok(out.includes('<img src="https://example.com/chart.png" alt="도표">'));
  assert.ok(out.includes('<table class="frontmatter">'));
  assert.ok(out.includes('<tr><th scope="row">author</th><td>김하늘</td></tr>'));
  assert.ok(out.indexOf('class="frontmatter"') > out.indexOf('class="doc-title"'));
  assert.ok(out.indexOf('class="frontmatter"') < out.indexOf("<h2>"));
});

test("web images load only when the caller asks for them", () => {
  const E = loadExport();
  const pdf = (md, o) => E.convert("pdf", md, o);
  const imgSrc = (out) => /img-src ([^;"]*)/.exec(out.html)[1];
  const md = "![도표](https://example.com/chart.png)";
  for (const options of [undefined, {}, { remoteImages: false }, { remoteImages: "true" }]) {
    assert.equal(imgSrc(pdf(md, options)), "data: file:", JSON.stringify(options));
  }
  assert.equal(imgSrc(pdf(md, { remoteImages: true })), "data: https: file:");
  // The excluded image stays in the page with its alt text; only the CSP keeps it from loading.
  assert.ok(pdf(md).html.includes('<img src="https://example.com/chart.png" alt="도표">'));

  for (const found of [md, "![](HTTPS://example.com/a.png)", "- > | ![a](<https://example.com/a b.png>) |"]) {
    assert.equal(pdf(found).remoteImages, true, found);
  }
  for (const none of [
    "![a](http://example.com/a.png)",
    "![a](images/a.png) ![b](data:image/png;base64,AA==)",
    "[링크](https://example.com/a.png)",
    "`![a](https://example.com/a.png)`",
    "```\n![a](https://example.com/a.png)\n<img src=\"https://example.com/a.png\">\n```",
    '<img src="https://example.com/a.png">',
  ]) {
    assert.equal(pdf(none).remoteImages, false, none);
  }
});

test("the title heading is added when the document does not open with it", () => {
  const out = html("본문\n\n# 다른 제목", { title: "파일 이름" });
  assert.ok(out.includes('<h1 class="doc-title">파일 이름</h1>\n<p>본문</p>\n<h1>다른 제목</h1>'));
  assert.ok(html("plain english text").startsWith('<!DOCTYPE html>\n<html lang="en">'));
  assert.match(html(""), /<body>\n<h1 class="doc-title">Untitled<\/h1>\n<\/body>/);
  assert.match(html("a", { lang: "ja" }), /<html lang="ja">/);
  assert.match(html("a", { lang: '"><script>' }), /<html lang="en">/);
});

test("well-formed HTML (python html.parser)", (t) => {
  if (!has("python3")) return t.skip("python3 not installed");
  const dir = mkdtempSync(join(tmpdir(), "kmhtml-"));
  const file = join(dir, "a.html");
  writeFileSync(file, html(FIXTURE));
  const script = `
import sys, json
from html.parser import HTMLParser
VOID = {"meta", "br", "hr", "img", "link", "input"}
class P(HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.stack = []; self.tags = {}; self.errors = []; self.text = []
    def handle_starttag(self, tag, attrs):
        self.tags[tag] = self.tags.get(tag, 0) + 1
        for k, v in attrs:
            if k.startswith("on"): self.errors.append("handler " + k)
        if tag not in VOID: self.stack.append(tag)
    def handle_endtag(self, tag):
        if not self.stack or self.stack[-1] != tag: self.errors.append("unbalanced " + tag)
        else: self.stack.pop()
    def handle_data(self, data):
        if self.stack and self.stack[-1] not in ("style", "title"): self.text.append(data)
p = P(); p.feed(open(sys.argv[1], encoding="utf-8").read()); p.close()
print(json.dumps({"tags": p.tags, "errors": p.errors, "open": p.stack, "text": "".join(p.text)}))
`;
  const result = JSON.parse(execFileSync("python3", ["-I", "-c", script, file]).toString());
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.open, []);
  assert.equal(result.tags.script, undefined);
  assert.equal(result.tags.table, 2);
  assert.equal(result.tags.pre, 2);
  assert.equal(result.tags.img, 2);
  assert.equal(result.tags.blockquote, 1);
  assert.ok(result.text.includes('<script>alert("block")</script>'), "the HTML block survives as text");
  assert.ok(result.text.includes("되돌릴 수 없는 작업입니다."));
});

test("prints to a non-empty PDF (LibreOffice)", (t) => {
  if (!has("soffice")) return t.skip("soffice not installed");
  const dir = mkdtempSync(join(tmpdir(), "kmpdf-"));
  for (const font of ["PretendardVariable.woff2", "Jetendard-Regular.woff2", "Jetendard-Bold.woff2"]) {
    const from = join(exportDir, "..", "Fonts", font);
    if (existsSync(from)) copyFileSync(from, join(dir, font));
  }
  writeFileSync(join(dir, "report.html"), html(FIXTURE));
  const run = spawnSync("soffice", ["-env:UserInstallation=file://" + join(dir, "profile"), "--headless", "--convert-to", "pdf", "--outdir", dir, join(dir, "report.html")], { timeout: 110000 });
  if (run.error || !existsSync(join(dir, "report.pdf"))) return t.skip("soffice could not convert here");
  const pdf = readFileSync(join(dir, "report.pdf"));
  assert.ok(statSync(join(dir, "report.pdf")).size > 2000);
  assert.equal(pdf.subarray(0, 5).toString("latin1"), "%PDF-");
  if (process.env.KISSMARK_EXPORT_OUT) copyFileSync(join(dir, "report.pdf"), join(process.env.KISSMARK_EXPORT_OUT, "report.pdf"));
});
