/*
 * Kissmark DOCX writer: document model → Word .docx (OOXML in a stored ZIP).
 *
 * Plain script, loaded after export-core.js. Adds `KissmarkExport.writers.docx`.
 *
 *   K.writers.docx(doc, options) → Uint8Array
 *
 * What comes out is a small, deterministic package: real heading styles (so
 * Word's navigation pane and Google Docs' outline work), real numbering for
 * lists, real tables and real hyperlinks. Images are not embedded; they are
 * printed as "[image: alt]" followed by a link to an http(s) source.
 *
 * Layout bookkeeping: every block is rendered with an `env`
 *   { ind: left indent in twips, width: usable width in twips, depth: list depth }
 * so blocks nested in list items and quotes keep their indent, and tables know
 * how wide they may be.
 */
(function (root) {
  "use strict";
  const K = root.KissmarkExport;
  if (!K || !K.zip) throw new Error("export-core.js must load before export-docx.js");

  // A4 with 1 inch margins, in twips (1/20 pt).
  const PAGE_W = 11906;
  const PAGE_H = 16838;
  const MARGIN = 1440;
  const CONTENT_W = PAGE_W - MARGIN * 2;

  const LIST_STEP = 720; // text indent added per list level
  const LIST_HANG = 360; // room for the bullet or number
  const QUOTE_STEP = 360;
  const MAX_IND = 5760; // deep nesting stops indenting here

  const FONT = "Calibri";
  const FONT_EA = "Malgun Gothic";
  const FONT_CODE = "Consolas";
  const CODE_FILL = "F3F4F6";
  const LINK_COLOR = "0563C1";

  const BULLET_NUM = 1; // w:numId shared by every bullet list
  const ABSTRACT_BULLET = 0;
  const ABSTRACT_DECIMAL = 1;

  const W_NS =
    'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" ' +
    'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';
  const XML_HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';

  const CALLOUT_COLORS = {
    note: ["2F6FED", "EEF4FF"], info: ["2F6FED", "EEF4FF"], abstract: ["2F6FED", "EEF4FF"], summary: ["2F6FED", "EEF4FF"],
    tldr: ["2F6FED", "EEF4FF"], todo: ["2F6FED", "EEF4FF"],
    tip: ["1F9D55", "ECF8F0"], hint: ["1F9D55", "ECF8F0"], success: ["1F9D55", "ECF8F0"], check: ["1F9D55", "ECF8F0"], done: ["1F9D55", "ECF8F0"],
    important: ["7C4DDB", "F4EFFD"], example: ["7C4DDB", "F4EFFD"],
    warning: ["D98200", "FFF6E5"], caution: ["D98200", "FFF6E5"], question: ["D98200", "FFF6E5"], help: ["D98200", "FFF6E5"], faq: ["D98200", "FFF6E5"],
    danger: ["D43C3C", "FDEEEE"], error: ["D43C3C", "FDEEEE"], bug: ["D43C3C", "FDEEEE"], failure: ["D43C3C", "FDEEEE"], fail: ["D43C3C", "FDEEEE"],
  };
  const CALLOUT_DEFAULT = ["6B7280", "F5F5F6"];

  const x = K.xml;

  // ---------------------------------------------------------------- links

  /**
   * An href Word can store as an external relationship, or null. Relative
   * paths, anchors and anything malformed are dropped: a bad Target makes Word
   * refuse the whole file.
   */
  function externalHref(href) {
    const raw = String(href == null ? "" : href).trim();
    if (!raw || raw.length > 2000) return null;
    if (/[\s<>"\\^`{|}\u0000-\u001f\u007f]/.test(raw)) return null;
    const web = /^https?:\/\/[^\s/?#]+/i.test(raw);
    const mail = /^mailto:[^\s@]+@[^\s@]+$/i.test(raw);
    if (!web && !mail) return null;
    let out = "";
    try {
      for (const ch of raw) out += ch.charCodeAt(0) > 0x7e ? encodeURIComponent(ch) : ch;
    } catch (_) {
      return null; // lone surrogate
    }
    return out;
  }

  const isHttp = (src) => /^https?:\/\//i.test(String(src || "").trim());

  // ----------------------------------------------------------------- runs

  /** Text → w:t / w:tab / w:br pieces inside one run. */
  function textPieces(text) {
    let out = "";
    const parts = String(text).replace(/\r\n?/g, "\n").split(/(\n|\t)/);
    for (const part of parts) {
      if (part === "") continue;
      if (part === "\n") out += "<w:br/>";
      else if (part === "\t") out += "<w:tab/>";
      else out += '<w:t xml:space="preserve">' + x(part) + "</w:t>";
    }
    return out;
  }

  /** Run properties in schema order. */
  function runProps(s) {
    let p = "";
    if (s.style) p += '<w:rStyle w:val="' + s.style + '"/>';
    if (s.codeFont) p += '<w:rFonts w:ascii="' + FONT_CODE + '" w:hAnsi="' + FONT_CODE + '" w:eastAsia="' + FONT_EA + '" w:cs="' + FONT_CODE + '"/>';
    if (s.bold) p += "<w:b/><w:bCs/>";
    if (s.italic) p += "<w:i/><w:iCs/>";
    if (s.strike) p += "<w:strike/>";
    if (s.color) p += '<w:color w:val="' + s.color + '"/>';
    if (s.size) p += '<w:sz w:val="' + s.size + '"/><w:szCs w:val="' + s.size + '"/>';
    if (s.codeFont) p += '<w:shd w:val="clear" w:color="auto" w:fill="' + CODE_FILL + '"/>';
    return p ? "<w:rPr>" + p + "</w:rPr>" : "";
  }

  function run(text, props) {
    if (text === "") return "";
    return "<w:r>" + runProps(props || {}) + textPieces(text) + "</w:r>";
  }

  /**
   * Inline nodes → run XML. Consecutive runs with the same valid href share
   * one w:hyperlink. `base` adds formatting to every run (bold table headers).
   */
  function inlineXml(ctx, inlines, base) {
    const more = base || {};
    const items = [];
    for (const r of K.runs(inlines)) {
      if (r.break) {
        items.push({ href: null, xml: "<w:r><w:br/></w:r>" });
        continue;
      }
      const href = externalHref(r.href);
      const props = {
        bold: r.bold || more.bold,
        italic: r.italic || more.italic,
        strike: r.strike,
        color: more.color,
        size: more.size,
      };
      if (r.image) {
        const label = r.image.alt ? "[image: " + r.image.alt + "]" : isHttp(r.image.src) || !r.image.src ? "[image]" : "[image: " + r.image.src + "]";
        items.push({ href, xml: run(label, { ...props, italic: true, style: href ? "Hyperlink" : null, color: href ? null : "6B7280" }) });
        const src = isHttp(r.image.src) ? externalHref(r.image.src) : null;
        if (src && !href) {
          items.push({ href: null, xml: run(" ", props) });
          items.push({ href: src, xml: run(String(r.image.src).trim(), { ...props, style: "Hyperlink" }) });
        }
        continue;
      }
      if (r.code) {
        props.style = href ? "Hyperlink" : "InlineCode";
        props.codeFont = !!href; // InlineCode carries the font itself
        if (!href) {
          props.color = null;
          props.size = null;
        }
      } else if (href) props.style = "Hyperlink";
      items.push({ href, xml: run(r.text, props) });
    }
    let out = "";
    for (let i = 0; i < items.length; ) {
      const href = items[i].href;
      let chunk = "";
      let j = i;
      while (j < items.length && items[j].href === href) chunk += items[j++].xml;
      i = j;
      if (!chunk) continue;
      out += href ? '<w:hyperlink r:id="' + ctx.link(href) + '" w:history="1">' + chunk + "</w:hyperlink>" : chunk;
    }
    return out;
  }

  // ----------------------------------------------------------- paragraphs

  /**
   * One w:p. `o`: { style, keepNext, num: { id, lvl }, border, shade, spacing:
   * { before, after, line, rule }, left, hanging, contextual, jc }.
   */
  function para(content, o) {
    const opt = o || {};
    let p = "";
    if (opt.style) p += '<w:pStyle w:val="' + opt.style + '"/>';
    if (opt.keepNext) p += "<w:keepNext/>";
    if (opt.num) p += '<w:numPr><w:ilvl w:val="' + opt.num.lvl + '"/><w:numId w:val="' + opt.num.id + '"/></w:numPr>';
    if (opt.border) p += "<w:pBdr>" + opt.border + "</w:pBdr>";
    if (opt.spacing) {
      const s = opt.spacing;
      p += "<w:spacing";
      if (s.before != null) p += ' w:before="' + s.before + '"';
      if (s.after != null) p += ' w:after="' + s.after + '"';
      if (s.line != null) p += ' w:line="' + s.line + '" w:lineRule="' + (s.rule || "auto") + '"';
      p += "/>";
    }
    if (opt.left != null || opt.hanging != null) {
      p += '<w:ind w:left="' + (opt.left || 0) + '"';
      if (opt.hanging) p += ' w:hanging="' + opt.hanging + '"';
      p += "/>";
    }
    if (opt.contextual) p += "<w:contextualSpacing/>";
    if (opt.jc) p += '<w:jc w:val="' + opt.jc + '"/>';
    return "<w:p>" + (p ? "<w:pPr>" + p + "</w:pPr>" : "") + (content || "") + "</w:p>";
  }

  /** A 6 pt paragraph: breathing room after a table, and keeps tables apart. */
  const SPACER = para("", { spacing: { before: 0, after: 0, line: 120, rule: "exact" } });

  const indentOpt = (env) => (env.ind > 0 ? { left: env.ind } : {});

  function nested(env, step) {
    const ind = Math.min(env.ind + step, MAX_IND);
    return { ind, width: Math.max(env.width - (ind - env.ind), 2000), depth: env.depth };
  }

  // --------------------------------------------------------------- blocks

  function blocksXml(ctx, blocks, env) {
    let out = "";
    for (const block of blocks || []) out += blockXml(ctx, block, env);
    return out;
  }

  function blockXml(ctx, block, env) {
    switch (block && block.type) {
      case "heading": {
        const level = Math.min(Math.max(block.level | 0, 1), 6);
        return para(inlineXml(ctx, block.inlines), { style: "Heading" + level, ...indentOpt(env) });
      }
      case "paragraph":
        return para(inlineXml(ctx, block.inlines), indentOpt(env));
      case "code":
        return codeXml(block.text, env);
      case "html":
        return codeXml(block.text, env);
      case "list":
        return listXml(ctx, block, env);
      case "quote":
        return quoteXml(ctx, block, env);
      case "callout":
        return calloutXml(ctx, block, env);
      case "table":
        return tableXml(ctx, block, env);
      case "hr":
        return para("", {
          border: '<w:bottom w:val="single" w:sz="6" w:space="1" w:color="BFBFBF"/>',
          spacing: { before: 120, after: 240 },
          ...indentOpt(env),
        });
      default:
        return "";
    }
  }

  /** One paragraph per line; identical borders make Word draw a single box. */
  function codeXml(text, env) {
    const lines = String(text == null ? "" : text).replace(/\r\n?/g, "\n").split("\n");
    let out = "";
    lines.forEach((line, i) => {
      const opt = { style: "CodeBlock", left: env.ind + 120 };
      const first = i === 0;
      const last = i === lines.length - 1;
      if (first || last) opt.spacing = { before: first ? 80 : 0, after: last ? 200 : 0 };
      out += para(run(line, {}), opt);
    });
    return out;
  }

  function listXml(ctx, list, env) {
    const lvl = Math.min(env.depth, 8);
    const start = Number.isFinite(list.start) ? Math.max(0, list.start | 0) : 1;
    const numId = list.ordered ? ctx.orderedNum(lvl, start) : BULLET_NUM;
    const inner = nested(env, LIST_STEP);
    const itemEnv = { ind: inner.ind, width: inner.width, depth: env.depth + 1 };
    const items = list.items || [];
    let out = "";
    items.forEach((item, index) => {
      const blocks = (item.blocks || []).slice();
      const task = item.checked === true ? "\u2611 " : item.checked === false ? "\u2610 " : "";
      // An unordered task item shows its checkbox where the bullet would be.
      const numbered = !(task && !list.ordered);
      const lead = blocks.length && blocks[0].type === "paragraph" ? blocks.shift() : null;
      const lastItem = index === items.length - 1;
      const opt = { style: "ListParagraph", left: inner.ind, hanging: LIST_HANG, contextual: true };
      if (numbered) opt.num = { id: numId, lvl };
      if (lastItem && !blocks.length && env.depth === 0) opt.spacing = { after: 160 };
      out += para(run(task, {}) + (lead ? inlineXml(ctx, lead.inlines) : ""), opt);
      blocks.forEach((child, i) => {
        if (child.type === "paragraph") {
          const more = { style: "ListParagraph", left: inner.ind, contextual: true };
          if (lastItem && i === blocks.length - 1 && env.depth === 0) more.spacing = { after: 160 };
          out += para(inlineXml(ctx, child.inlines), more);
        } else out += blockXml(ctx, child, itemEnv);
      });
    });
    return out;
  }

  function quoteXml(ctx, quote, env) {
    const inner = nested(env, QUOTE_STEP);
    const blocks = quote.blocks || [];
    let out = "";
    blocks.forEach((child, i) => {
      if (child.type === "paragraph") {
        // No gap between quoted paragraphs, so the left rule stays unbroken.
        const next = blocks[i + 1];
        out += para(inlineXml(ctx, child.inlines), {
          style: "Quote",
          left: inner.ind,
          spacing: { after: next && next.type === "paragraph" ? 0 : 160 },
        });
      } else out += blockXml(ctx, child, inner);
    });
    return out || para("", { style: "Quote", left: inner.ind });
  }

  function border(side, size, color) {
    return "<w:" + side + ' w:val="single" w:sz="' + size + '" w:space="0" w:color="' + color + '"/>';
  }

  /** Cell content must be non-empty and end with a paragraph. */
  function cellContent(xml) {
    if (!xml) return para("", { style: "TableText" });
    return xml.endsWith("</w:tbl>") ? xml + SPACER : xml;
  }

  function calloutXml(ctx, block, env) {
    const [accent, fill] = CALLOUT_COLORS[String(block.kind || "").toLowerCase()] || CALLOUT_DEFAULT;
    const width = Math.max(env.width, 2000);
    const pad = 160;
    const inner = { ind: 0, width: width - pad * 2, depth: 0 };
    const label = para(run(K.calloutLabel(block), { bold: true, color: accent }), { keepNext: true, spacing: { before: 0, after: 80 } });
    let body = blocksXml(ctx, block.blocks, inner);
    // The cell supplies the bottom padding; drop the trailing spacer of a table.
    if (body.endsWith(SPACER)) body = body.slice(0, -SPACER.length);
    return (
      "<w:tbl><w:tblPr>" +
      '<w:tblW w:w="' + width + '" w:type="dxa"/>' +
      (env.ind > 0 ? '<w:tblInd w:w="' + env.ind + '" w:type="dxa"/>' : "") +
      "<w:tblBorders>" + border("top", 4, fill) + border("left", 24, accent) + border("bottom", 4, fill) + border("right", 4, fill) + "</w:tblBorders>" +
      '<w:tblLayout w:type="fixed"/>' +
      '<w:tblCellMar><w:top w:w="100" w:type="dxa"/><w:left w:w="' + pad + '" w:type="dxa"/><w:bottom w:w="20" w:type="dxa"/><w:right w:w="' + pad + '" w:type="dxa"/></w:tblCellMar>' +
      '<w:tblLook w:val="0000" w:firstRow="0" w:lastRow="0" w:firstColumn="0" w:lastColumn="0" w:noHBand="1" w:noVBand="1"/>' +
      '</w:tblPr><w:tblGrid><w:gridCol w:w="' + width + '"/></w:tblGrid>' +
      '<w:tr><w:tc><w:tcPr><w:tcW w:w="' + width + '" w:type="dxa"/><w:shd w:val="clear" w:color="auto" w:fill="' + fill + '"/></w:tcPr>' +
      cellContent(label + body) +
      "</w:tc></w:tr></w:tbl>" +
      SPACER
    );
  }

  /**
   * A bordered grid. `rows`: [{ header, cells: [{ xml, jc, fill }] }];
   * `widths` are column widths in twips and add up to env.width.
   */
  function gridXml(rows, widths, env) {
    const total = widths.reduce((a, b) => a + b, 0);
    const top = env.ind === 0 && env.width === CONTENT_W;
    let out =
      '<w:tbl><w:tblPr><w:tblStyle w:val="KissmarkTable"/>' +
      (top ? '<w:tblW w:w="5000" w:type="pct"/>' : '<w:tblW w:w="' + total + '" w:type="dxa"/>') +
      (env.ind > 0 ? '<w:tblInd w:w="' + env.ind + '" w:type="dxa"/>' : "") +
      "<w:tblBorders>" + ["top", "left", "bottom", "right", "insideH", "insideV"].map((s) => border(s, 4, "BFBFBF")).join("") + "</w:tblBorders>" +
      '<w:tblLayout w:type="fixed"/>' +
      '<w:tblLook w:val="0020" w:firstRow="1" w:lastRow="0" w:firstColumn="0" w:lastColumn="0" w:noHBand="1" w:noVBand="1"/>' +
      "</w:tblPr><w:tblGrid>" +
      widths.map((w) => '<w:gridCol w:w="' + w + '"/>').join("") +
      "</w:tblGrid>";
    for (const row of rows) {
      out += "<w:tr>" + (row.header ? "<w:trPr><w:cantSplit/><w:tblHeader/></w:trPr>" : "<w:trPr><w:cantSplit/></w:trPr>");
      widths.forEach((w, c) => {
        const cell = row.cells[c] || { xml: "" };
        const fill = cell.fill || (row.header ? "F2F2F2" : null);
        out +=
          '<w:tc><w:tcPr><w:tcW w:w="' + w + '" w:type="dxa"/>' +
          (fill ? '<w:shd w:val="clear" w:color="auto" w:fill="' + fill + '"/>' : "") +
          "</w:tcPr>" +
          para(cell.xml, { style: "TableText", jc: cell.jc || null }) +
          "</w:tc>";
      });
      out += "</w:tr>";
    }
    return out + "</w:tbl>" + SPACER;
  }

  function evenWidths(total, count) {
    const each = Math.floor(total / count);
    const widths = new Array(count).fill(each);
    widths[count - 1] = total - each * (count - 1);
    return widths;
  }

  function tableXml(ctx, table, env) {
    const header = table.header || [];
    const body = table.rows || [];
    const align = table.align || [];
    const cols = Math.max(1, header.length, align.length, ...body.map((r) => (r || []).length));
    const jc = (c) => (align[c] === "center" ? "center" : align[c] === "right" ? "right" : align[c] === "left" ? "left" : null);
    const rows = [];
    if (header.length) {
      rows.push({ header: true, cells: header.map((cell, c) => ({ xml: inlineXml(ctx, cell, { bold: true }), jc: jc(c) })) });
    }
    for (const r of body) rows.push({ header: false, cells: (r || []).map((cell, c) => ({ xml: inlineXml(ctx, cell), jc: jc(c) })) });
    if (!rows.length) return "";
    return gridXml(rows, evenWidths(Math.max(env.width, cols * 300), cols), env);
  }

  function frontmatterXml(rows, env) {
    const keyW = Math.round(env.width * 0.26);
    return gridXml(
      rows.map((row) => ({
        header: false,
        cells: [
          { xml: run(String(row.key == null ? "" : row.key), { bold: true, size: 18, color: "4B5563" }), fill: "F7F7F8" },
          { xml: run(String(row.value == null ? "" : row.value), { size: 18 }) },
        ],
      })),
      [keyW, env.width - keyW],
      env
    );
  }

  // ---------------------------------------------------------------- parts

  function rFonts(ascii, extra) {
    return '<w:rFonts w:ascii="' + ascii + '" w:hAnsi="' + ascii + '" w:eastAsia="' + FONT_EA + '" w:cs="' + ascii + '"' + (extra || "") + "/>";
  }

  function stylesXml() {
    const heading = (n, size, before, after, color) =>
      '<w:style w:type="paragraph" w:styleId="Heading' + n + '"><w:name w:val="heading ' + n + '"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/>' +
      '<w:uiPriority w:val="9"/><w:qFormat/><w:pPr><w:keepNext/><w:keepLines/><w:spacing w:before="' + before + '" w:after="' + after + '" w:line="264" w:lineRule="auto"/>' +
      '<w:outlineLvl w:val="' + (n - 1) + '"/></w:pPr><w:rPr><w:b/><w:bCs/>' + (n === 6 ? "<w:i/><w:iCs/>" : "") +
      '<w:color w:val="' + color + '"/><w:sz w:val="' + size + '"/><w:szCs w:val="' + size + '"/></w:rPr></w:style>';
    const grid = ["top", "left", "bottom", "right", "insideH", "insideV"].map((s) => border(s, 4, "BFBFBF")).join("");
    return (
      XML_HEAD +
      "<w:styles " + W_NS + ">" +
      "<w:docDefaults><w:rPrDefault><w:rPr>" + rFonts(FONT) +
      '<w:sz w:val="22"/><w:szCs w:val="22"/><w:lang w:val="en-US" w:eastAsia="ko-KR" w:bidi="ar-SA"/></w:rPr></w:rPrDefault>' +
      '<w:pPrDefault><w:pPr><w:spacing w:after="160" w:line="288" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults>' +
      '<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/></w:style>' +
      '<w:style w:type="character" w:default="1" w:styleId="DefaultParagraphFont"><w:name w:val="Default Paragraph Font"/><w:uiPriority w:val="1"/><w:semiHidden/><w:unhideWhenUsed/></w:style>' +
      '<w:style w:type="table" w:default="1" w:styleId="TableNormal"><w:name w:val="Normal Table"/><w:uiPriority w:val="99"/><w:semiHidden/><w:unhideWhenUsed/>' +
      '<w:tblPr><w:tblInd w:w="0" w:type="dxa"/><w:tblCellMar><w:top w:w="0" w:type="dxa"/><w:left w:w="108" w:type="dxa"/><w:bottom w:w="0" w:type="dxa"/><w:right w:w="108" w:type="dxa"/></w:tblCellMar></w:tblPr></w:style>' +
      '<w:style w:type="numbering" w:default="1" w:styleId="NoList"><w:name w:val="No List"/><w:uiPriority w:val="99"/><w:semiHidden/><w:unhideWhenUsed/></w:style>' +
      '<w:style w:type="paragraph" w:styleId="Title"><w:name w:val="Title"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:uiPriority w:val="10"/><w:qFormat/>' +
      '<w:pPr><w:keepNext/><w:spacing w:before="0" w:after="240" w:line="240" w:lineRule="auto"/></w:pPr>' +
      '<w:rPr><w:b/><w:bCs/><w:color w:val="111827"/><w:sz w:val="52"/><w:szCs w:val="52"/></w:rPr></w:style>' +
      heading(1, 36, 360, 160, "111827") +
      heading(2, 30, 320, 140, "111827") +
      heading(3, 26, 280, 120, "1F2937") +
      heading(4, 24, 240, 100, "1F2937") +
      heading(5, 22, 200, 80, "374151") +
      heading(6, 22, 200, 80, "4B5563") +
      '<w:style w:type="paragraph" w:styleId="Quote"><w:name w:val="Quote"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:uiPriority w:val="29"/><w:qFormat/>' +
      '<w:pPr><w:pBdr><w:left w:val="single" w:sz="18" w:space="10" w:color="C9CDD4"/></w:pBdr><w:ind w:left="360"/></w:pPr>' +
      '<w:rPr><w:color w:val="4B5563"/></w:rPr></w:style>' +
      '<w:style w:type="paragraph" w:styleId="ListParagraph"><w:name w:val="List Paragraph"/><w:basedOn w:val="Normal"/><w:uiPriority w:val="34"/><w:qFormat/>' +
      '<w:pPr><w:spacing w:after="60"/><w:ind w:left="720"/><w:contextualSpacing/></w:pPr></w:style>' +
      '<w:style w:type="paragraph" w:customStyle="1" w:styleId="CodeBlock"><w:name w:val="Code Block"/><w:basedOn w:val="Normal"/><w:uiPriority w:val="40"/><w:qFormat/>' +
      "<w:pPr><w:pBdr>" + ["top", "left", "bottom", "right"].map((s) => '<w:' + s + ' w:val="single" w:sz="4" w:space="4" w:color="E5E7EB"/>').join("") + "</w:pBdr>" +
      '<w:shd w:val="clear" w:color="auto" w:fill="' + CODE_FILL + '"/><w:wordWrap w:val="0"/><w:spacing w:before="0" w:after="0" w:line="264" w:lineRule="auto"/>' +
      '<w:ind w:left="120" w:right="120"/><w:contextualSpacing/></w:pPr>' +
      "<w:rPr>" + rFonts(FONT_CODE) + '<w:noProof/><w:sz w:val="19"/><w:szCs w:val="19"/></w:rPr></w:style>' +
      '<w:style w:type="paragraph" w:customStyle="1" w:styleId="TableText"><w:name w:val="Table Text"/><w:basedOn w:val="Normal"/><w:uiPriority w:val="41"/><w:qFormat/>' +
      '<w:pPr><w:spacing w:before="50" w:after="50" w:line="252" w:lineRule="auto"/></w:pPr><w:rPr><w:sz w:val="20"/><w:szCs w:val="20"/></w:rPr></w:style>' +
      '<w:style w:type="character" w:styleId="Hyperlink"><w:name w:val="Hyperlink"/><w:basedOn w:val="DefaultParagraphFont"/><w:uiPriority w:val="99"/><w:unhideWhenUsed/>' +
      '<w:rPr><w:color w:val="' + LINK_COLOR + '"/><w:u w:val="single"/></w:rPr></w:style>' +
      '<w:style w:type="character" w:customStyle="1" w:styleId="InlineCode"><w:name w:val="Inline Code"/><w:basedOn w:val="DefaultParagraphFont"/><w:uiPriority w:val="42"/><w:qFormat/>' +
      "<w:rPr>" + rFonts(FONT_CODE) + '<w:noProof/><w:sz w:val="20"/><w:szCs w:val="20"/><w:shd w:val="clear" w:color="auto" w:fill="' + CODE_FILL + '"/></w:rPr></w:style>' +
      '<w:style w:type="table" w:customStyle="1" w:styleId="KissmarkTable"><w:name w:val="Kissmark Table"/><w:basedOn w:val="TableNormal"/><w:uiPriority w:val="39"/>' +
      '<w:tblPr><w:tblBorders>' + grid + '</w:tblBorders><w:tblCellMar><w:top w:w="40" w:type="dxa"/><w:left w:w="110" w:type="dxa"/><w:bottom w:w="40" w:type="dxa"/><w:right w:w="110" w:type="dxa"/></w:tblCellMar></w:tblPr></w:style>' +
      "</w:styles>"
    );
  }

  function numberingXml(orderedNums) {
    const bullets = ["\u2022", "\u25E6", "\u25AA"];
    let bulletLevels = "";
    let decimalLevels = "";
    for (let i = 0; i < 9; i++) {
      const ind = '<w:pPr><w:ind w:left="' + LIST_STEP * (i + 1) + '" w:hanging="' + LIST_HANG + '"/></w:pPr>';
      // Arial for every script: Korean fonts draw these bullets full width.
      bulletLevels +=
        '<w:lvl w:ilvl="' + i + '"><w:start w:val="1"/><w:numFmt w:val="bullet"/><w:lvlText w:val="' + bullets[i % 3] + '"/><w:lvlJc w:val="left"/>' + ind +
        '<w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial" w:eastAsia="Arial" w:cs="Arial" w:hint="default"/></w:rPr></w:lvl>';
      decimalLevels +=
        '<w:lvl w:ilvl="' + i + '"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%' + (i + 1) + '."/><w:lvlJc w:val="left"/>' + ind + "</w:lvl>";
    }
    let out =
      XML_HEAD + "<w:numbering " + W_NS + ">" +
      '<w:abstractNum w:abstractNumId="' + ABSTRACT_BULLET + '"><w:multiLevelType w:val="hybridMultilevel"/>' + bulletLevels + "</w:abstractNum>" +
      '<w:abstractNum w:abstractNumId="' + ABSTRACT_DECIMAL + '"><w:multiLevelType w:val="hybridMultilevel"/>' + decimalLevels + "</w:abstractNum>" +
      '<w:num w:numId="' + BULLET_NUM + '"><w:abstractNumId w:val="' + ABSTRACT_BULLET + '"/></w:num>';
    // One w:num per ordered list, so each list restarts at its own number.
    for (const n of orderedNums) {
      out +=
        '<w:num w:numId="' + n.id + '"><w:abstractNumId w:val="' + ABSTRACT_DECIMAL + '"/>' +
        '<w:lvlOverride w:ilvl="' + n.lvl + '"><w:startOverride w:val="' + n.start + '"/></w:lvlOverride></w:num>';
    }
    return out + "</w:numbering>";
  }

  function settingsXml() {
    return (
      XML_HEAD + "<w:settings " + W_NS + ">" +
      '<w:zoom w:percent="100"/><w:defaultTabStop w:val="720"/><w:characterSpacingControl w:val="doNotCompress"/>' +
      '<w:compat><w:compatSetting w:name="compatibilityMode" w:uri="http://schemas.microsoft.com/office/word" w:val="15"/></w:compat>' +
      '<w:themeFontLang w:val="en-US" w:eastAsia="ko-KR"/>' +
      "</w:settings>"
    );
  }

  const REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";

  function writeDocx(doc, options) {
    const model = doc || {};
    const blocks = Array.isArray(model.blocks) ? model.blocks : [];
    const title = String(model.title == null ? "" : model.title).trim();

    const links = [];
    const linkIds = new Map();
    const orderedNums = [];
    const ctx = {
      link(href) {
        if (!linkIds.has(href)) {
          linkIds.set(href, "rId" + (links.length + 4));
          links.push(href);
        }
        return linkIds.get(href);
      },
      orderedNum(lvl, start) {
        const id = BULLET_NUM + 1 + orderedNums.length;
        orderedNums.push({ id, lvl, start });
        return id;
      },
    };

    const env = { ind: 0, width: CONTENT_W, depth: 0 };
    let body = "";
    const first = blocks[0];
    const titled = first && first.type === "heading" && K.plainText(first.inlines).trim() === title;
    if (title && !titled) body += para(run(title, {}), { style: "Title" });
    const meta = (Array.isArray(model.frontmatter) ? model.frontmatter : []).filter((row) => row && (row.key || row.value));
    if (meta.length) {
      // Under the document's own H1 when that heading is the title.
      const table = frontmatterXml(meta, env);
      if (titled && first.level === 1) {
        body += blockXml(ctx, first, env) + table + blocksXml(ctx, blocks.slice(1), env);
      } else body += table + blocksXml(ctx, blocks, env);
    } else body += blocksXml(ctx, blocks, env);
    if (!body) body = para("", {});

    const documentXml =
      XML_HEAD + "<w:document " + W_NS + "><w:body>" + body +
      '<w:sectPr><w:pgSz w:w="' + PAGE_W + '" w:h="' + PAGE_H + '"/>' +
      '<w:pgMar w:top="' + MARGIN + '" w:right="' + MARGIN + '" w:bottom="' + MARGIN + '" w:left="' + MARGIN + '" w:header="708" w:footer="708" w:gutter="0"/>' +
      '<w:cols w:space="708"/></w:sectPr></w:body></w:document>';

    const contentTypes =
      XML_HEAD + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
      '<Default Extension="xml" ContentType="application/xml"/>' +
      '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
      '<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>' +
      '<Override PartName="/word/numbering.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml"/>' +
      '<Override PartName="/word/settings.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.settings+xml"/>' +
      '<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>' +
      '<Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/>' +
      "</Types>";

    const rootRels =
      XML_HEAD + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="' + REL + '/officeDocument" Target="word/document.xml"/>' +
      '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>' +
      '<Relationship Id="rId3" Type="' + REL + '/extended-properties" Target="docProps/app.xml"/>' +
      "</Relationships>";

    const documentRels =
      XML_HEAD + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="' + REL + '/styles" Target="styles.xml"/>' +
      '<Relationship Id="rId2" Type="' + REL + '/numbering" Target="numbering.xml"/>' +
      '<Relationship Id="rId3" Type="' + REL + '/settings" Target="settings.xml"/>' +
      links.map((href, i) => '<Relationship Id="rId' + (i + 4) + '" Type="' + REL + '/hyperlink" Target="' + x(href) + '" TargetMode="External"/>').join("") +
      "</Relationships>";

    // Fixed timestamps: the same Markdown always gives the same bytes.
    const stamp = "2026-01-01T00:00:00Z";
    const core =
      XML_HEAD +
      '<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" ' +
      'xmlns:dcterms="http://purl.org/dc/terms/" xmlns:dcmitype="http://purl.org/dc/dcmitype/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">' +
      "<dc:title>" + x(title) + "</dc:title><dc:creator>Kissmark</dc:creator><cp:lastModifiedBy>Kissmark</cp:lastModifiedBy>" +
      '<dcterms:created xsi:type="dcterms:W3CDTF">' + stamp + '</dcterms:created><dcterms:modified xsi:type="dcterms:W3CDTF">' + stamp + "</dcterms:modified>" +
      "</cp:coreProperties>";

    const app =
      XML_HEAD +
      '<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties" xmlns:vt="http://schemas.openxmlformats.org/officeDocument/2006/docPropsVTypes">' +
      "<Application>Kissmark</Application><DocSecurity>0</DocSecurity><ScaleCrop>false</ScaleCrop><SharedDoc>false</SharedDoc><HyperlinksChanged>false</HyperlinksChanged><AppVersion>16.0000</AppVersion>" +
      "</Properties>";

    return K.zip([
      { name: "[Content_Types].xml", data: contentTypes },
      { name: "_rels/.rels", data: rootRels },
      { name: "word/document.xml", data: documentXml },
      { name: "word/styles.xml", data: stylesXml() },
      { name: "word/numbering.xml", data: numberingXml(orderedNums) },
      { name: "word/settings.xml", data: settingsXml() },
      { name: "word/_rels/document.xml.rels", data: documentRels },
      { name: "docProps/core.xml", data: core },
      { name: "docProps/app.xml", data: app },
    ]);
  }

  K.writers = K.writers || {};
  K.writers.docx = writeDocx;
  K.docx = { externalHref };
})(typeof globalThis !== "undefined" ? globalThis : this);
