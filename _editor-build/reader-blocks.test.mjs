// reader-blocks.js: how diagrams and math reach the editor and the export.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { loadExport, readerDir } from "./export-load.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, "..");
const read = (...p) => readFileSync(join(repo, ...p), "utf8");
const READER_SCRIPTS = ["reader-mermaid.js", "reader-math.js", "reader-blocks.js"];

function load(globals = {}) {
  const context = vm.createContext({ console, Math, JSON, Map, ...globals });
  for (const file of READER_SCRIPTS) {
    vm.runInContext(readFileSync(join(readerDir, file), "utf8"), context, { filename: file });
  }
  return context;
}

const FLOW = "flowchart LR\n  A[요청] --> B{검토}\n  B -->|승인| C[배포]";
const SEQ = "sequenceDiagram\n  Agent->>Kissmark: open_document\n  Kissmark-->>Agent: ok";
const MATH = "\\frac{-b \\pm \\sqrt{b^2-4ac}}{2a}";

test("blockKind: mermaid and the math languages, case and spaces ignored", () => {
  const R = load().KissmarkReaderBlocks;
  assert.equal(R.blockKind("mermaid"), "mermaid");
  assert.equal(R.blockKind(" Mermaid "), "mermaid");
  for (const l of ["math", "latex", "LaTeX", "tex", "katex"]) assert.equal(R.blockKind(l), "math", l);
  for (const l of ["", null, undefined, "js", "markdown", "mermaidjs", "mathematica"]) assert.equal(R.blockKind(l), null, String(l));
});

test("renderPreview draws a diagram or a formula, wrapped for the reader's CSS", () => {
  const R = load().KissmarkReaderBlocks;
  const flow = R.renderPreview("mermaid", FLOW);
  assert.match(flow, /^<div class="km-block-render km-block-render-mermaid"><svg [^>]*class="km-diagram km-diagram-flowchart"/);
  assert.ok(flow.endsWith("</svg></div>"));
  assert.ok(flow.includes("요청") && flow.includes("승인"));
  assert.match(R.renderPreview("mermaid", SEQ), /km-diagram-sequence/);
  const math = R.renderPreview("latex", MATH);
  assert.match(math, /^<div class="km-block-render km-block-render-math"><math xmlns="http:\/\/www\.w3\.org\/1998\/Math\/MathML" display="block" class="km-math">/);
  assert.ok(math.includes("<mfrac>") && math.includes("<msqrt>"));
});

test("the reader's MathML has no semantics/annotation (Crepe's DOMPurify drops them and would show the TeX)", () => {
  const R = load().KissmarkReaderBlocks;
  const math = R.renderPreview("math", MATH);
  assert.ok(!/<semantics|<annotation/.test(math));
  assert.match(R.renderBlock("math", MATH, { annotation: true }).html, /<annotation encoding="application\/x-tex">/);
});

test("anything that cannot be drawn keeps the code block (null), never throws", () => {
  const R = load().KissmarkReaderBlocks;
  assert.equal(R.renderPreview("js", "console.log(1)"), null);
  assert.equal(R.renderPreview("mermaid", "classDiagram\n  A <|-- B"), null);
  assert.equal(R.renderPreview("mermaid", "   \n"), null);
  assert.equal(R.renderPreview("math", "\\frac{a}{b"), null);
  assert.equal(R.renderPreview("mermaid", "x".repeat(30000)), null);
  assert.equal(R.renderBlock("mermaid", 42), null);
});

test("without the renderers loaded, renderBlock gives null instead of failing", () => {
  const context = vm.createContext({});
  vm.runInContext(readFileSync(join(readerDir, "reader-blocks.js"), "utf8"), context);
  assert.equal(context.KissmarkReaderBlocks.renderPreview("mermaid", FLOW), null);
  assert.equal(context.KissmarkReaderBlocks.renderBlock("math", MATH), null);
});

test("repeated previews of the same text come from the cache, unchanged", () => {
  const R = load().KissmarkReaderBlocks;
  const first = R.renderPreview("mermaid", FLOW);
  for (let i = 0; i < 100; i += 1) R.renderPreview("mermaid", FLOW + "\n  C --> N" + i);
  assert.equal(R.renderPreview("mermaid", FLOW), first);
});

test("document text is escaped in what reaches innerHTML", () => {
  const R = load().KissmarkReaderBlocks;
  const flow = R.renderPreview("mermaid", 'graph TD\n  A["<img src=x onerror=alert(1)>"] --> B');
  assert.ok(!flow.includes("<img") && flow.includes("&lt;img"));
  const math = R.renderPreview("math", "\\text{<script>alert(1)</script>}");
  assert.ok(!math.includes("<script") && math.includes("&lt;script&gt;"));
});

test("KissmarkCodePreview: Crepe's CodeMirror config with labels from the app catalogue, read at mount", () => {
  const context = load();
  const config = context.KissmarkCodePreview;
  assert.equal(typeof config.renderPreview, "function");
  assert.equal(config.previewLabel, "미리보기", "no catalogue yet: the Korean key");
  context.__KISSMARK_UI__ = { language: "en", messages: { "미리보기": "Preview", "코드 펼치기": "Show Code", "코드 접기": "Hide Code" } };
  const spread = { onCopy() {}, ...config };
  assert.equal(spread.previewLabel, "Preview", "the getter runs when entry.js spreads the object");
  assert.equal(spread.previewToggleText(true), "Show Code");
  assert.equal(spread.previewToggleText(false), "Hide Code");
  assert.equal(spread.renderPreview("js", "x"), null);
});

test("the labels are in DocumentUILocalization (and so in bridge-shim and every language)", () => {
  const swift = read("Kissmark/Features/Document/DocumentUILocalization.swift");
  const keys = [...swift.match(/static let keys = \[([\s\S]*?)\]/)[1].matchAll(/"([^"]+)"/g)].map(([, k]) => k);
  const source = readFileSync(join(readerDir, "reader-blocks.js"), "utf8");
  const used = [...source.matchAll(/uiText\(([^)]*)\)/g)].flatMap(([, arg]) => [...arg.matchAll(/"([^"]+)"/g)].map(([, k]) => k));
  assert.deepEqual(used.sort(), ["미리보기", "코드 접기", "코드 펼치기"].sort());
  for (const key of used) assert.ok(keys.includes(key), key);
  const catalog = JSON.parse(read("Kissmark/Localizable.xcstrings")).strings;
  for (const key of used) {
    for (const language of ["ko", "en", "ja", "zh-Hans"]) {
      assert.ok(catalog[key]?.localizations?.[language]?.stringUnit?.value, `${key} ${language}`);
    }
  }
});

test("editor.html loads the three scripts in order, before editor.bundle.js", () => {
  const html = read("Kissmark/Resources/Editor/editor.html");
  const scripts = [...html.matchAll(/<script src="([^"]+)"><\/script>/g)].map((m) => m[1]);
  assert.deepEqual(scripts, [...READER_SCRIPTS, "editor.bundle.js"]);
});

test("entry.js and the committed bundle both spread window.KissmarkCodePreview into the CodeMirror config", () => {
  const entry = read("_editor-build/entry.js");
  const codeMirror = entry.slice(entry.indexOf("[CrepeFeature.CodeMirror]: {"), entry.indexOf("[CrepeFeature.BlockEdit]: {"));
  assert.match(codeMirror, /onCopy: markCopied,[\s\S]*\.\.\.window\.KissmarkCodePreview,\s*\},\s*$/);
  const bundle = read("Kissmark/Resources/Editor/editor.bundle.js");
  assert.equal(bundle.split("...window.KissmarkCodePreview}").length - 1, 1);
});

test("reader.css carries reader-math.js's mathStyle rules", () => {
  const css = read("Kissmark/Resources/Reader/reader.css");
  const R = load().KissmarkReaderBlocks;
  for (const rule of R.mathStyle.split("\n")) assert.ok(css.includes(rule), rule);
});

test("reader.css styles every class the diagrams use, with theme tokens and no literal colors", () => {
  const css = read("Kissmark/Resources/Reader/reader.css");
  const section = css.slice(css.indexOf("/* Diagrams and math in fenced code blocks"));
  const R = load().KissmarkReaderBlocks;
  const samples = [
    FLOW + "\n  subgraph G [묶음]\n  D((원)) -.-> E[(DB)]\n  E ==> F\n  end",
    SEQ + "\n  Note over Agent: 메모\n  loop 반복\n  Agent-xKissmark: x\n  Agent-)Kissmark: y\n  end",
    'pie title 비율\n  "가" : 1\n  "나" : 2\n  "다" : 3\n  "라" : 4\n  "마" : 5\n  "바" : 6\n  "사" : 7\n  "아" : 8',
  ];
  const classes = new Set();
  for (const s of samples) {
    for (const [, list] of R.renderPreview("mermaid", s).matchAll(/class="([^"]+)"/g)) list.split(/\s+/).forEach((c) => classes.add(c));
  }
  const unstyled = ["km-block-render-mermaid", "km-diagram-flowchart", "km-diagram-sequence", "km-diagram-pie", "km-node", "km-cluster", "km-actor", "km-actor-person", "km-pie-swatch", "km-node-label", "km-actor-label", "km-note-label"];
  for (const c of classes) {
    if (unstyled.includes(c) || c.startsWith("km-node-") && c !== "km-node-shape") continue;
    assert.ok(section.includes("." + c), `reader.css has no rule for .${c}`);
  }
  assert.ok(!/#[0-9A-Fa-f]{3,8}\b/.test(section), "a literal color in the diagram section");
});

test("export: HTML/PDF draws mermaid as SVG and math as MathML; the other writers keep the code", () => {
  const K = loadExport();
  const md = "# 문서\n\n```mermaid\n" + FLOW + "\n```\n\n```math\n" + MATH + "\n```\n\n```mermaid\nclassDiagram\n  A <|-- B\n```\n";
  const html = K.writers.html(K.parseMarkdown(md), { title: "문서" });
  assert.match(html, /<figure class="block-render block-render-mermaid"><svg [^>]*class="km-diagram km-diagram-flowchart"/);
  assert.match(html, /<figure class="block-render block-render-math"><math [^>]*display="block"[^>]*><semantics>/);
  assert.match(html, /<pre><code class="language-mermaid">classDiagram/);
  assert.ok(html.includes("mtd.km-math-left"), "mathStyle is in the page");
  assert.ok(!/<script/i.test(html));
  assert.match(K.convert("pdf", md, { title: "문서" }).html, /km-diagram-flowchart/);
  const docx = Buffer.from(K.convert("docx", md, { title: "문서" }).base64, "base64");
  assert.equal(docx.subarray(0, 2).toString(), "PK");
});

test("export without the reader scripts still prints code blocks as code", () => {
  const K = loadExport(["export-core.js", "export-html.js"]);
  const html = K.writers.html(K.parseMarkdown("```mermaid\n" + FLOW + "\n```"), {});
  assert.match(html, /<pre><code class="language-mermaid">flowchart LR/);
  assert.ok(!html.includes("<svg"));
});

test("```latex / ```tex are strict, ```math / ```katex lenient", () => {
  const R = load().KissmarkReaderBlocks;
  assert.match(R.renderPreview("math", "\\foo + x"), /km-math-unknown/);
  assert.equal(R.renderPreview("latex", "\\foo + x"), null);
  assert.equal(R.renderPreview("tex", "\\documentclass{article}\n\\usepackage{amsmath}"), null);
  assert.match(R.renderPreview("latex", MATH), /<mfrac>/);
});

test("Crepe's mount-time preview-only state is off; reader.css hides the code in Read Mode", () => {
  const context = load();
  assert.equal({ ...context.KissmarkCodePreview }.previewOnlyByDefault, false);
  const css = read("Kissmark/Resources/Reader/reader.css");
  assert.match(css, /body\.km-mode-read \.milkdown \.milkdown-code-block:has\(\.preview-panel\) \.codemirror-host/);
  assert.match(css, /body\.km-mode-read \.milkdown \.milkdown-code-block \.tools \.preview-toggle-button/);
});
