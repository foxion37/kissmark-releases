/*
 * Kissmark export: document model → one standalone HTML page for printing to
 * PDF (A4). The app loads the page in a hidden web view whose base URL is the
 * folder holding the bundled fonts, then prints it (WKWebView on macOS,
 * WebView2 on Windows), so the PDF reads like the app's light theme.
 *
 * The page carries no script and a strict Content-Security-Policy. Every piece
 * of document text goes through K.xml; a Markdown HTML block is printed as
 * escaped code, never injected. Images from the web load only when the caller
 * asks for them (`remoteImages: true`), so a print fetches nothing by default.
 * Output depends only on the document and the options.
 */
(function (root) {
  "use strict";
  const K = root.KissmarkExport;
  if (!K || !K.parseMarkdown) throw new Error("export-core.js must load before export-html.js");

  // img-src has no 'self': WKWebView prints this page from a file: folder and then lets 'self' match https addresses.
  const csp = (remoteImages) =>
    "default-src 'none'; style-src 'unsafe-inline'; font-src 'self' data:; img-src data:" + (remoteImages ? " https:" : "") + " file:";

  // Reader light theme (Flexoki ink): see Kissmark/Resources/Reader/reader.css.
  const STYLE = `
@font-face { font-family: "Pretendard Variable"; src: url("PretendardVariable.woff2") format("woff2"); font-weight: 45 920; font-style: normal; }
@font-face { font-family: Jetendard; src: url("Jetendard-Regular.woff2") format("woff2"); font-weight: 400; font-style: normal; }
@font-face { font-family: Jetendard; src: url("Jetendard-Bold.woff2") format("woff2"); font-weight: 700; font-style: normal; }
@page { size: A4; margin: 18mm 16mm; }
:root { color-scheme: light only; }
* { box-sizing: border-box; }
html { background: #FFFFFF; -webkit-print-color-adjust: exact; print-color-adjust: exact; -webkit-text-size-adjust: 100%; }
body {
  margin: 0; padding: 0; background: #FFFFFF; color: #100F0F;
  font-family: "Pretendard Variable", Pretendard, -apple-system, BlinkMacSystemFont, "Apple SD Gothic Neo", "Malgun Gothic", "Noto Sans KR", sans-serif;
  font-size: 10.5pt; font-weight: 350; line-height: 1.7;
  word-break: keep-all; overflow-wrap: break-word;
  font-kerning: normal; text-rendering: optimizeLegibility;
}
h1, h2, h3, h4, h5, h6 { margin: 1.5em 0 0.5em; color: #100F0F; word-break: keep-all; break-after: avoid; page-break-after: avoid; break-inside: avoid; page-break-inside: avoid; }
h1 { font-size: 18pt; font-weight: 550; line-height: 1.4; }
h2 { font-size: 14pt; font-weight: 500; line-height: 1.36; }
h3 { font-size: 12.5pt; font-weight: 500; line-height: 1.44; }
h4 { font-size: 10.5pt; font-weight: 600; line-height: 1.5; }
h5 { font-size: 10.5pt; font-weight: 500; line-height: 1.5; }
h6 { font-size: 10.5pt; font-weight: 500; line-height: 1.5; color: #6F6E69; }
h1.doc-title { margin-top: 0; font-size: 20pt; }
body > :first-child { margin-top: 0; }
p { margin: 0 0 1.05em; orphans: 2; widows: 2; }
strong, b { font-weight: 600; }
em { font-style: italic; }
del { color: #6F6E69; }
a { color: #205EA6; text-decoration: underline; text-decoration-thickness: 0.06em; text-underline-offset: 0.18em; }
.url { color: #6F6E69; font-size: 0.8em; word-break: break-all; overflow-wrap: anywhere; }
code, pre { font-family: Jetendard, "SF Mono", SFMono-Regular, Menlo, Consolas, monospace; }
code { font-size: 0.9em; color: #184A82; background: #F2F0E5; padding: 0.08em 0.32em; border-radius: 3px; word-break: break-word; overflow-wrap: anywhere; }
pre {
  margin: 1.2em 0; padding: 0.8em 1em; background: #F2F0E5; border: 1px solid #DAD8CE; border-radius: 6px;
  font-size: 9pt; line-height: 1.55; white-space: pre-wrap; word-break: break-all; overflow-wrap: anywhere; tab-size: 4;
  break-inside: avoid; page-break-inside: avoid;
}
pre.long { break-inside: auto; page-break-inside: auto; }
pre code { font-size: inherit; color: #100F0F; background: none; padding: 0; border-radius: 0; word-break: inherit; white-space: inherit; }
ul, ol { margin: 0 0 1.05em; padding-left: 1.6em; }
li { margin: 0.2em 0; }
li > p { margin-bottom: 0.4em; }
li > :last-child { margin-bottom: 0; }
li > ul, li > ol { margin: 0.2em 0 0; }
ul.tasks { list-style: none; padding-left: 0.2em; }
li.task { display: flex; align-items: flex-start; gap: 0.5em; }
li.task > .box { flex: none; font-family: "Apple Symbols", "Segoe UI Symbol", "Noto Sans Symbols 2", sans-serif; font-weight: 400; line-height: 1.7; color: #6F6E69; }
li.task.done > .box { color: #205EA6; }
li.task > .body { flex: 1 1 auto; min-width: 0; }
li.task > .body > :last-child { margin-bottom: 0; }
blockquote { margin: 1.2em 0; padding: 0 0 0 1em; border-left: 3px solid #DAD8CE; color: #6F6E69; break-inside: avoid; page-break-inside: avoid; }
blockquote > :last-child { margin-bottom: 0; }
.callout { margin: 1.2em 0; padding: 0.7em 1em; border: 1px solid #DAD8CE; border-left: 4px solid #6F6E69; border-radius: 6px; background: #F6F5F0; break-inside: avoid; page-break-inside: avoid; }
.callout > .callout-title { margin: 0 0 0.3em; font-weight: 600; color: #6F6E69; }
.callout > :last-child { margin-bottom: 0; }
.callout.blue { border-color: #C6D5E7; border-left-color: #205EA6; background: #EFF4FA; }
.callout.blue > .callout-title { color: #205EA6; }
.callout.green { border-color: #D5DEBD; border-left-color: #66800B; background: #F3F6EA; }
.callout.green > .callout-title { color: #556B09; }
.callout.orange { border-color: #EBD3B8; border-left-color: #BC5215; background: #FCF3EA; }
.callout.orange > .callout-title { color: #BC5215; }
.callout.red { border-color: #EBC8C5; border-left-color: #AF3029; background: #FBEFEE; }
.callout.red > .callout-title { color: #AF3029; }
table { margin: 1.2em 0; border-collapse: collapse; max-width: 100%; font-variant-numeric: tabular-nums; break-inside: auto; page-break-inside: auto; }
thead { display: table-header-group; }
tr { break-inside: avoid; page-break-inside: avoid; }
th, td { border: 1px solid #DAD8CE; padding: 0.4em 0.7em; text-align: left; vertical-align: middle; line-height: 1.45; overflow-wrap: anywhere; }
th { background: #F2F0E5; font-weight: 500; }
.al-left { text-align: left; }
.al-center { text-align: center; }
.al-right { text-align: right; }
table.frontmatter { margin: 0 0 1.6em; font-size: 8.5pt; color: #6F6E69; break-inside: avoid; page-break-inside: avoid; }
table.frontmatter th, table.frontmatter td { border: none; border-bottom: 1px solid #DAD8CE; padding: 0.25em 0.9em 0.25em 0; background: none; vertical-align: top; }
table.frontmatter th { font-weight: 500; white-space: nowrap; color: #100F0F; }
hr { margin: 1.8em 0; border: 0; border-top: 1px solid #DAD8CE; height: 0; }
img { max-width: 100%; height: auto; vertical-align: middle; break-inside: avoid; page-break-inside: avoid; }
pre.raw-html { color: #6F6E69; }
figure.block-render { margin: 0 0 1em; text-align: center; break-inside: avoid; page-break-inside: avoid; }
figure.block-render svg { max-width: 100%; height: auto; }
.km-diagram text { fill: #100F0F; font-family: "Pretendard Variable", Pretendard, -apple-system, "Apple SD Gothic Neo", "Malgun Gothic", sans-serif; font-size: 14px; }
.km-diagram .km-diagram-title, .km-diagram .km-pie-title, .km-diagram .km-cluster-label, .km-diagram .km-frame-tab-label, .km-diagram .km-pie-label { font-weight: 600; }
.km-diagram .km-node-shape, .km-diagram .km-actor-box { fill: #E2E9F1; stroke: #83A5CD; stroke-width: 1.5; }
.km-diagram .km-edge, .km-diagram .km-message { fill: none; stroke: #6F6E69; stroke-width: 1.5; }
.km-diagram .km-edge-dotted, .km-diagram .km-message-dashed { stroke-dasharray: 5 4; }
.km-diagram .km-edge-thick { stroke-width: 3; }
.km-diagram .km-arrowhead { fill: #6F6E69; stroke: none; }
.km-diagram .km-arrowhead-open, .km-diagram .km-arrowhead-cross { fill: none; stroke: #6F6E69; stroke-width: 1.5; }
.km-diagram .km-edge-label-bg { fill: #FFFFFF; stroke: none; }
.km-diagram .km-cluster-box { fill: #F8F8F7; stroke: #DAD8CE; stroke-width: 1; }
.km-diagram .km-lifeline { fill: none; stroke: #DAD8CE; stroke-width: 1; stroke-dasharray: 3 3; }
.km-diagram .km-note { fill: #F4EEDB; stroke: #DAC78D; stroke-width: 1; }
.km-diagram .km-frame { fill: none; stroke: #DAD8CE; stroke-width: 1; }
.km-diagram .km-frame-tab { fill: #F2F0E5; stroke: #DAD8CE; stroke-width: 1; }
.km-diagram .km-frame-tab-label { fill: #6F6E69; }
.km-diagram .km-frame-divider { fill: none; stroke: #DAD8CE; stroke-width: 1; stroke-dasharray: 4 3; }
.km-diagram .km-pie-slice { stroke: #FFFFFF; stroke-width: 1.5; }
.km-diagram .km-pie-label { fill: #FFFFFF; }
.km-diagram .km-pie-slice-0 { fill: #205EA6; }
.km-diagram .km-pie-slice-1 { fill: #66800B; }
.km-diagram .km-pie-slice-2 { fill: #AD8301; }
.km-diagram .km-pie-slice-3 { fill: #AF3029; }
.km-diagram .km-pie-slice-4 { fill: #84A7CE; }
.km-diagram .km-pie-slice-5 { fill: #ABB979; }
.km-diagram .km-pie-slice-6 { fill: #D2BB74; }
.km-diagram .km-pie-slice-7 { fill: #6F6E69; }
math.km-math { font-size: 1.1em; }
`;

  const CALLOUT_COLORS = {
    note: "blue", info: "blue", abstract: "blue", summary: "blue", tldr: "blue", todo: "blue", important: "blue",
    tip: "green", hint: "green", success: "green", check: "green", done: "green",
    warning: "orange", caution: "orange", attention: "orange", question: "orange", help: "orange", faq: "orange",
    danger: "red", error: "red", bug: "red", failure: "red", fail: "red", missing: "red",
  };

  const x = (text) => K.xml(text == null ? "" : text);

  /** An href the PDF may keep as a live link; anything else prints as text. */
  function safeHref(href) {
    const value = String(href == null ? "" : href).trim();
    if (!value) return "";
    const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(value);
    if (!scheme) return value; // relative path or #anchor
    return /^(https?|mailto|tel)$/i.test(scheme[1]) ? value : "";
  }

  function inlineHtml(inlines) {
    let out = "";
    for (const node of inlines || []) {
      switch (node.type) {
        case "text":
          out += x(node.text);
          break;
        case "break":
          out += "<br>";
          break;
        case "strong":
          out += "<strong>" + inlineHtml(node.children) + "</strong>";
          break;
        case "em":
          out += "<em>" + inlineHtml(node.children) + "</em>";
          break;
        case "del":
          out += "<del>" + inlineHtml(node.children) + "</del>";
          break;
        case "code":
          out += "<code>" + x(node.text) + "</code>";
          break;
        case "link": {
          const href = safeHref(node.href);
          const label = inlineHtml(node.children) || x(node.href);
          if (!href) {
            out += label;
            break;
          }
          out += '<a href="' + x(href) + '">' + label + "</a>";
          // The address is printed after the link so it survives on paper and
          // can be selected; skipped when the link text already is the address.
          if (/^https?:/i.test(href)) {
            const text = K.plainText(node.children).trim();
            const bare = (s) => s.replace(/^https?:\/\//i, "").replace(/\/$/, "");
            if (bare(text) !== bare(href) && text !== href) out += ' <span class="url">(' + x(href) + ")</span>";
          }
          break;
        }
        case "image":
          out += '<img src="' + x(node.src) + '" alt="' + x(node.alt) + '">';
          break;
      }
    }
    return out;
  }

  function listHtml(block) {
    const tasks = block.items.length > 0 && block.items.every((item) => item.checked !== null);
    const tag = block.ordered ? "ol" : "ul";
    let open = "<" + tag;
    if (tasks && !block.ordered) open += ' class="tasks"';
    if (block.ordered && block.start !== 1 && Number.isFinite(block.start)) open += ' start="' + Math.trunc(block.start) + '"';
    let out = open + ">\n";
    for (const item of block.items) {
      const body = itemHtml(item.blocks);
      if (item.checked === null) out += "<li>" + body + "</li>\n";
      else {
        out += '<li class="task' + (item.checked ? " done" : "") + '"><span class="box">' + (item.checked ? "☑" : "☐") + '</span><div class="body">' + body + "</div></li>\n";
      }
    }
    return out + "</" + tag + ">";
  }

  /** Item content: a lone paragraph stays inline so tight lists print tight. */
  function itemHtml(blocks) {
    if (!blocks || !blocks.length) return "";
    const tight = blocks.every((b, i) => (i === 0 && b.type === "paragraph") || b.type === "list") && blocks[0].type === "paragraph";
    if (tight) {
      return inlineHtml(blocks[0].inlines) + blocks.slice(1).map((b) => "\n" + blockHtml(b)).join("");
    }
    return blocksHtml(blocks);
  }

  function codeHtml(text, lang, extraClass) {
    const name = String(lang || "").replace(/[^A-Za-z0-9_+#.-]/g, "");
    const lines = String(text).split("\n").length;
    const classes = [extraClass, lines > 45 ? "long" : ""].filter(Boolean).join(" ");
    return "<pre" + (classes ? ' class="' + classes + '"' : "") + "><code" + (name ? ' class="language-' + x(name) + '"' : "") + ">" + x(text) + "</code></pre>";
  }

  /** reader-math.js's table alignment rules, when it is loaded. */
  function mathStyle() {
    const R = root.KissmarkReaderBlocks;
    return R && typeof R.mathStyle === "string" ? R.mathStyle + "\n" : "";
  }

  /**
   * A ```mermaid diagram (SVG) or a ```math formula (MathML) drawn by the
   * reader's renderers (Kissmark/Resources/Editor/reader-*.js, loaded before
   * this file); "" keeps the code block. Their markup escapes every piece of
   * document text and carries no script, style attribute or link.
   */
  function renderedHtml(block) {
    const R = root.KissmarkReaderBlocks;
    if (!R || typeof R.renderBlock !== "function") return "";
    const drawn = R.renderBlock(block.lang, block.text, { annotation: true });
    return drawn ? '<figure class="block-render block-render-' + drawn.kind + '">' + drawn.html + "</figure>" : "";
  }

  function tableHtml(block) {
    const cls = (c) => (block.align && block.align[c] ? ' class="al-' + block.align[c] + '"' : "");
    let out = "<table>\n<thead>\n<tr>";
    block.header.forEach((cell, c) => {
      out += "<th" + cls(c) + ">" + inlineHtml(cell) + "</th>";
    });
    out += "</tr>\n</thead>\n<tbody>\n";
    for (const row of block.rows) {
      out += "<tr>";
      row.forEach((cell, c) => {
        out += "<td" + cls(c) + ">" + inlineHtml(cell) + "</td>";
      });
      out += "</tr>\n";
    }
    return out + "</tbody>\n</table>";
  }

  function blockHtml(block) {
    switch (block.type) {
      case "heading": {
        const level = Math.min(6, Math.max(1, block.level | 0));
        return "<h" + level + ">" + inlineHtml(block.inlines) + "</h" + level + ">";
      }
      case "paragraph":
        return "<p>" + inlineHtml(block.inlines) + "</p>";
      case "code":
        return renderedHtml(block) || codeHtml(block.text, block.lang, "");
      case "list":
        return listHtml(block);
      case "quote":
        return "<blockquote>\n" + blocksHtml(block.blocks) + "\n</blockquote>";
      case "callout": {
        const color = CALLOUT_COLORS[block.kind];
        const kind = String(block.kind || "").replace(/[^a-z0-9_-]/gi, "");
        const inner = blocksHtml(block.blocks);
        return '<div class="callout' + (color ? " " + color : "") + (kind ? " callout-" + x(kind) : "") + '">\n<p class="callout-title"><strong>' + x(K.calloutLabel(block)) + "</strong></p>" + (inner ? "\n" + inner : "") + "\n</div>";
      }
      case "table":
        return tableHtml(block);
      case "hr":
        return "<hr>";
      case "html":
        return codeHtml(block.text, "html", "raw-html");
      default:
        return "";
    }
  }

  function blocksHtml(blocks) {
    return (blocks || []).map(blockHtml).filter(Boolean).join("\n");
  }

  function frontmatterHtml(rows) {
    const shown = (rows || []).filter((row) => row.key !== "title");
    if (!shown.length) return "";
    let out = '<table class="frontmatter">\n<tbody>\n';
    for (const row of shown) out += '<tr><th scope="row">' + x(row.key) + "</th><td>" + x(row.value) + "</td></tr>\n";
    return out + "</tbody>\n</table>";
  }

  /**
   * @param doc the document model from K.parseMarkdown
   * @param {{ lang?: string, remoteImages?: boolean }} [options]
   * @returns {string} a complete HTML5 document
   */
  function html(doc, options) {
    const opts = options || {};
    const title = String(doc.title == null ? "" : doc.title);
    const blocks = doc.blocks || [];
    const first = blocks[0];
    const titled = first && first.type === "heading" && first.level === 1 && K.plainText(first.inlines).trim() === title.trim();
    const parts = [];
    if (!titled && title.trim()) parts.push('<h1 class="doc-title">' + x(title) + "</h1>");
    else if (titled) parts.push('<h1 class="doc-title">' + inlineHtml(first.inlines) + "</h1>");
    const front = frontmatterHtml(doc.frontmatter);
    if (front) parts.push(front);
    const body = blocksHtml(titled ? blocks.slice(1) : blocks);
    if (body) parts.push(body);
    const text = title + (doc.frontmatter || []).map((r) => r.value).join("") + JSON.stringify(blocks);
    const lang = /^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/.test(opts.lang || "") ? opts.lang : /[\u1100-\u11ff\u3130-\u318f\uac00-\ud7a3]/.test(text) ? "ko" : "en";
    return (
      "<!DOCTYPE html>\n" +
      '<html lang="' + x(lang) + '">\n<head>\n' +
      '<meta charset="utf-8">\n' +
      '<meta http-equiv="Content-Security-Policy" content="' + x(csp(opts.remoteImages === true)) + '">\n' +
      '<meta name="color-scheme" content="light only">\n' +
      '<meta name="viewport" content="width=device-width, initial-scale=1">\n' +
      '<meta name="generator" content="Kissmark">\n' +
      "<title>" + x(title) + "</title>\n" +
      "<style>" + STYLE + mathStyle() + "</style>\n" +
      "</head>\n<body>\n" +
      parts.join("\n") +
      "\n</body>\n</html>\n"
    );
  }

  K.writers = K.writers || {};
  K.writers.html = html;
})(typeof globalThis !== "undefined" ? globalThis : this);
