/*
 * Kissmark HWPX writer: document model → Hangul (한글) .hwpx, the OWPML package
 * (KS X 6101) that 한컴오피스 한글 2014 and later open natively.
 *
 * Package layout, in the order real files use (`mimetype` first and stored):
 *   mimetype, version.xml, META-INF/{container.xml, manifest.xml, container.rdf},
 *   Contents/{content.hpf, header.xml, section0.xml}, settings.xml,
 *   Preview/PrvText.txt
 *
 * header.xml holds the shared tables (fonts, border fills, character and
 * paragraph shapes, styles). Shapes are registered on demand and deduplicated,
 * so every `itemCnt` is the real child count and every IDRef in section0.xml
 * resolves.
 *
 * Choices made for robustness rather than fidelity:
 *   - list markers are literal text ("•", "1.", "☐") with a hanging indent, not
 *     numbering/bullet references;
 *   - links are link-styled text followed by " (url)", not HYPERLINK fields;
 *   - images are the text "[image: alt]";
 *   - no <hp:linesegarray> layout cache: 한글 lays the text out when it opens.
 *
 * Units: HWPUNIT = 1/7200 inch (100 per point). Character heights are also
 * 1/100 pt.
 */
(function (root) {
  "use strict";
  const K = root.KissmarkExport;
  if (!K || !K.zip) throw new Error("export-core.js must load before export-hwpx.js");
  const x = K.xml;

  // ------------------------------------------------------------ constants

  const NS =
    'xmlns:ha="http://www.hancom.co.kr/hwpml/2011/app" ' +
    'xmlns:hp="http://www.hancom.co.kr/hwpml/2011/paragraph" ' +
    'xmlns:hp10="http://www.hancom.co.kr/hwpml/2016/paragraph" ' +
    'xmlns:hs="http://www.hancom.co.kr/hwpml/2011/section" ' +
    'xmlns:hc="http://www.hancom.co.kr/hwpml/2011/core" ' +
    'xmlns:hh="http://www.hancom.co.kr/hwpml/2011/head" ' +
    'xmlns:hhs="http://www.hancom.co.kr/hwpml/2011/history" ' +
    'xmlns:hm="http://www.hancom.co.kr/hwpml/2011/master-page" ' +
    'xmlns:hpf="http://www.hancom.co.kr/schema/2011/hpf" ' +
    'xmlns:dc="http://purl.org/dc/elements/1.1/" ' +
    'xmlns:opf="http://www.idpf.org/2007/opf/" ' +
    'xmlns:ooxmlchart="http://www.hancom.co.kr/hwpml/2016/ooxmlchart" ' +
    'xmlns:hwpunitchar="http://www.hancom.co.kr/hwpml/2016/HwpUnitChar" ' +
    'xmlns:epub="http://www.idpf.org/2007/ops" ' +
    'xmlns:config="urn:oasis:names:tc:opendocument:xmlns:config:1.0"';
  const DECL = '<?xml version="1.0" encoding="UTF-8" standalone="yes" ?>';

  const PAGE = { width: 59528, height: 84188, left: 8504, right: 8504, top: 5668, bottom: 4252, header: 4252, footer: 4252 };
  const TEXT_WIDTH = PAGE.width - PAGE.left - PAGE.right;

  const BODY_FONT = "맑은 고딕";
  const CODE_FONT = "굴림체";
  const LANGS = ["HANGUL", "LATIN", "HANJA", "JAPANESE", "OTHER", "SYMBOL", "USER"];
  const LANG_ATTRS = ["hangul", "latin", "hanja", "japanese", "other", "symbol", "user"];

  const BODY_SIZE = 1000;
  const CODE_SIZE = 900;
  const TITLE_SIZE = 2400;
  const HEADING_SIZE = [0, 2000, 1700, 1500, 1300, 1200, 1100];
  const HEADING_BEFORE = [0, 1600, 1400, 1200, 1000, 800, 800];
  const LINK_COLOR = "#0563C1";
  const QUOTE_COLOR = "#595959";

  const QUOTE_INDENT = 1200;
  const LIST_HANG = 1600;
  const CELL_MARGIN = { left: 510, right: 510, top: 141, bottom: 141 };
  const TABLE_OUT = 283;

  const BULLETS = ["•", "◦", "▪"];
  const CALLOUT_COLORS = {
    note: "#2F6FDB", info: "#2F6FDB", abstract: "#2F6FDB", summary: "#2F6FDB", tldr: "#2F6FDB", todo: "#2F6FDB",
    tip: "#2E9E5B", hint: "#2E9E5B", success: "#2E9E5B", check: "#2E9E5B", done: "#2E9E5B",
    important: "#7A4FD0", example: "#7A4FD0", question: "#C28A00", help: "#C28A00", faq: "#C28A00",
    warning: "#D97A00", caution: "#D97A00", danger: "#D64545", error: "#D64545", bug: "#D64545", failure: "#D64545", fail: "#D64545",
  };

  const repeatAttrs = (value) => LANG_ATTRS.map((l) => l + '="' + value + '"').join(" ");

  // ----------------------------------------------------- shape registries

  /** Deduplicating table: the same spec always gets the same id. */
  function registry(firstId) {
    const ids = new Map();
    const items = [];
    return {
      items,
      id(spec) {
        const key = JSON.stringify(spec);
        let id = ids.get(key);
        if (id === undefined) {
          id = firstId + items.length;
          ids.set(key, id);
          items.push({ id, spec });
        }
        return id;
      },
    };
  }

  const NO_LINE = { type: "NONE", width: "0.1 mm", color: "#000000" };
  const borderSpec = (o) => ({ left: NO_LINE, right: NO_LINE, top: NO_LINE, bottom: NO_LINE, fill: null, ...o });
  const line = (width, color) => ({ type: "SOLID", width, color });

  const charSpec = (o) => ({ size: BODY_SIZE, bold: false, italic: false, strike: false, code: false, link: false, color: "#000000", ...o });
  const paraSpec = (o) => ({ align: "JUSTIFY", left: 0, right: 0, indent: 0, before: 0, after: 0, line: 160, border: 0, pad: 0, connect: false, keepNext: false, ...o });

  function borderFillXml(item) {
    const s = item.spec;
    const side = (name, l) => '<hh:' + name + ' type="' + l.type + '" width="' + l.width + '" color="' + l.color + '"/>';
    return (
      '<hh:borderFill id="' + item.id + '" threeD="0" shadow="0" centerLine="NONE" breakCellSeparateLine="0">' +
      '<hh:slash type="NONE" Crooked="0" isCounter="0"/>' +
      '<hh:backSlash type="NONE" Crooked="0" isCounter="0"/>' +
      side("leftBorder", s.left) +
      side("rightBorder", s.right) +
      side("topBorder", s.top) +
      side("bottomBorder", s.bottom) +
      '<hh:diagonal type="SOLID" width="0.1 mm" color="#000000"/>' +
      (s.fill ? '<hc:fillBrush><hc:winBrush faceColor="' + s.fill + '" hatchColor="#999999" alpha="0"/></hc:fillBrush>' : "") +
      "</hh:borderFill>"
    );
  }

  function charPrXml(item, plainFill) {
    const s = item.spec;
    return (
      '<hh:charPr id="' + item.id + '" height="' + s.size + '" textColor="' + s.color + '" shadeColor="' + (s.code ? "#EEEEEE" : "none") +
      '" useFontSpace="0" useKerning="0" symMark="NONE" borderFillIDRef="' + plainFill + '">' +
      "<hh:fontRef " + repeatAttrs(s.code ? 1 : 0) + "/>" +
      "<hh:ratio " + repeatAttrs(100) + "/>" +
      "<hh:spacing " + repeatAttrs(0) + "/>" +
      "<hh:relSz " + repeatAttrs(100) + "/>" +
      "<hh:offset " + repeatAttrs(0) + "/>" +
      (s.italic ? "<hh:italic/>" : "") +
      (s.bold ? "<hh:bold/>" : "") +
      '<hh:underline type="' + (s.link ? "BOTTOM" : "NONE") + '" shape="SOLID" color="' + (s.link ? s.color : "#000000") + '"/>' +
      '<hh:strikeout shape="' + (s.strike ? "SOLID" : "NONE") + '" color="#000000"/>' +
      '<hh:outline type="NONE"/>' +
      '<hh:shadow type="NONE" color="#B2B2B2" offsetX="10" offsetY="10"/>' +
      "</hh:charPr>"
    );
  }

  function paraPrXml(item, plainFill) {
    const s = item.spec;
    const unit = (name, value) => "<hc:" + name + ' value="' + value + '" unit="HWPUNIT"/>';
    return (
      '<hh:paraPr id="' + item.id + '" tabPrIDRef="0" condense="0" fontLineHeight="0" snapToGrid="1" suppressLineNumbers="0" checked="0">' +
      '<hh:align horizontal="' + s.align + '" vertical="BASELINE"/>' +
      '<hh:heading type="NONE" idRef="0" level="0"/>' +
      '<hh:breakSetting breakLatinWord="KEEP_WORD" breakNonLatinWord="BREAK_WORD" widowOrphan="0" keepWithNext="' + (s.keepNext ? 1 : 0) +
      '" keepLines="0" pageBreakBefore="0" lineWrap="BREAK"/>' +
      "<hh:margin>" + unit("intent", s.indent) + unit("left", s.left) + unit("right", s.right) + unit("prev", s.before) + unit("next", s.after) + "</hh:margin>" +
      '<hh:lineSpacing type="PERCENT" value="' + s.line + '" unit="HWPUNIT"/>' +
      '<hh:border borderFillIDRef="' + (s.border || plainFill) + '" offsetLeft="' + s.pad + '" offsetRight="' + s.pad + '" offsetTop="' + (s.pad ? 141 : 0) +
      '" offsetBottom="' + (s.pad ? 141 : 0) + '" connect="' + (s.connect ? 1 : 0) + '" ignoreMargin="0"/>' +
      '<hh:autoSpacing eAsianEng="0" eAsianNum="0"/>' +
      "</hh:paraPr>"
    );
  }

  function fontfacesXml() {
    const font = (id, face, family) =>
      '<hh:font id="' + id + '" face="' + x(face) + '" type="TTF" isEmbedded="0">' +
      '<hh:typeInfo familyType="' + family + '" weight="6" proportion="' + (id ? 9 : 4) + '" contrast="0" strokeVariation="1" armStyle="1" letterform="1" midline="1" xHeight="1"/>' +
      "</hh:font>";
    const fonts = font(0, BODY_FONT, "FCAT_GOTHIC") + font(1, CODE_FONT, "FCAT_GOTHIC");
    return '<hh:fontfaces itemCnt="' + LANGS.length + '">' + LANGS.map((lang) => '<hh:fontface lang="' + lang + '" fontCnt="2">' + fonts + "</hh:fontface>").join("") + "</hh:fontfaces>";
  }

  function numberingsXml() {
    // The outline numbering every section refers to (outlineShapeIDRef="1").
    const formats = ["DIGIT", "HANGUL_SYLLABLE", "DIGIT", "HANGUL_SYLLABLE", "DIGIT", "HANGUL_SYLLABLE", "CIRCLED_DIGIT"];
    const texts = ["^1.", "^2.", "^3)", "^4)", "(^5)", "(^6)", "^7"];
    const heads = formats
      .map(
        (format, i) =>
          '<hh:paraHead start="1" level="' + (i + 1) + '" align="LEFT" useInstWidth="1" autoIndent="1" widthAdjust="0" textOffsetType="PERCENT" textOffset="50" numFormat="' +
          format + '" charPrIDRef="4294967295" checkable="' + (i === 6 ? 1 : 0) + '">' + texts[i] + "</hh:paraHead>"
      )
      .join("");
    return '<hh:numberings itemCnt="1"><hh:numbering id="1" start="0">' + heads + "</hh:numbering></hh:numberings>";
  }

  // ------------------------------------------------------------- builder

  function build(doc, options) {
    const fills = registry(1);
    const chars = registry(0);
    const paras = registry(0);
    const styles = [];

    // Fixed ids real files rely on: border fill 1 = page border (nothing),
    // 2 = the plain fill every character and paragraph shape points at.
    fills.id(borderSpec({}));
    const plainFill = fills.id(borderSpec({ fill: "none" }));
    const CELL_LINE = line("0.12 mm", "#7F7F7F");
    const cellFill = fills.id(borderSpec({ left: CELL_LINE, right: CELL_LINE, top: CELL_LINE, bottom: CELL_LINE }));
    const headFill = fills.id(borderSpec({ left: CELL_LINE, right: CELL_LINE, top: CELL_LINE, bottom: CELL_LINE, fill: "#F2F2F2" }));
    const codeFill = fills.id(borderSpec({ fill: "#F5F5F5" }));
    const quoteFill = fills.id(borderSpec({ left: line("0.7 mm", "#BFBFBF") }));
    const ruleFill = fills.id(borderSpec({ bottom: line("0.12 mm", "#7F7F7F") }));

    // Character shape 0 and paragraph shape 0 are the document defaults.
    const bodyChar = chars.id(charSpec({}));
    paras.id(paraSpec({ after: 600 }));

    function style(name, engName, para, char) {
      const id = styles.length;
      styles.push({ id, name, engName, para: paras.id(para), char: chars.id(char) });
      return id;
    }
    const STYLE = {
      body: style("바탕글", "Normal", paraSpec({ after: 600 }), charSpec({})),
      heading: [0],
      code: 0,
      quote: 0,
    };
    for (let level = 1; level <= 6; level++) {
      STYLE.heading.push(style("제목 " + level, "Heading " + level, headingPara(level, 0, 0), charSpec({ size: HEADING_SIZE[level], bold: true })));
    }
    STYLE.code = style("코드", "Code", paraSpec({ align: "LEFT", line: 130, border: codeFill, pad: 283, connect: true }), charSpec({ size: CODE_SIZE, code: true }));
    STYLE.quote = style("인용", "Quote", paraSpec({ left: QUOTE_INDENT, after: 400, border: quoteFill, pad: 283, connect: true }), charSpec({ color: QUOTE_COLOR }));

    function headingPara(level, left, border) {
      return paraSpec({ align: "LEFT", left, before: HEADING_BEFORE[level], after: 600, line: 140, keepNext: true, border, pad: border ? 283 : 0, connect: !!border });
    }

    let paraCount = 0;
    let tableCount = 0;
    const previewLines = [];

    // ---------------------------------------------------------- inlines

    /** hp:t content: text with line breaks and tabs as their own elements. */
    function textXml(text) {
      let out = "";
      for (const part of String(text).split(/(\n|\t)/)) {
        if (part === "\n") out += "<hp:lineBreak/>";
        else if (part === "\t") out += '<hp:tab width="4000" leader="0" type="1"/>';
        else out += x(part);
      }
      return out;
    }

    function run(char, text) {
      const id = chars.id(charSpec(char));
      return text === "" ? '<hp:run charPrIDRef="' + id + '"/>' : '<hp:run charPrIDRef="' + id + '"><hp:t>' + textXml(text) + "</hp:t></hp:run>";
    }

    /**
     * Styled runs for inline nodes. `base` is the character spec of the
     * surrounding block (size, colour, bold for headings and header cells).
     */
    function inlineRuns(inlines, base) {
      const list = K.runs(inlines);
      let out = "";
      for (let i = 0; i < list.length; i++) {
        const r = list[i];
        if (r.break) {
          out += run(base, "\n");
        } else {
          const text = r.image ? "[image: " + (r.image.alt || r.image.src || "") + "]" : r.text;
          const char = { ...base, bold: !!(base.bold || r.bold), italic: !!r.italic, strike: !!r.strike };
          if (r.code) {
            char.code = true;
            char.size = Math.max(700, (base.size || BODY_SIZE) - 100);
          }
          if (r.href) {
            char.link = true;
            char.color = LINK_COLOR;
          }
          if (text !== "") out += run(char, text);
        }
        // After the last run of a link, print where it goes.
        if (r.href && (i + 1 >= list.length || list[i + 1].href !== r.href)) {
          let j = i;
          let shown = "";
          while (j >= 0 && list[j].href === r.href) shown = list[j--].text + shown;
          const href = String(r.href);
          const bare = (s) => s.replace(/^mailto:/, "").replace(/\/$/, "");
          if (href && href.charAt(0) !== "#" && bare(shown.trim()) !== bare(href)) out += run(base, " (" + href + ")");
        }
      }
      return out;
    }

    // ------------------------------------------------------- paragraphs

    function paragraph(para, styleId, runsXml, charForEmpty) {
      const paraId = paras.id(paraSpec(para));
      const body = runsXml || '<hp:run charPrIDRef="' + chars.id(charSpec(charForEmpty || {})) + '"/>';
      return '<hp:p id="' + paraCount++ + '" paraPrIDRef="' + paraId + '" styleIDRef="' + styleId + '" pageBreak="0" columnBreak="0" merged="0">' + body + "</hp:p>";
    }

    /** Border and padding the context (quote, callout) adds to a paragraph. */
    function framed(ctx, para) {
      return ctx.border ? { ...para, border: ctx.border, pad: 283, connect: true } : para;
    }

    function textParagraph(ctx, inlines, extra, base, prefix) {
      const char = { ...(ctx.color ? { color: ctx.color } : {}), ...(base || {}) };
      const para = framed(ctx, { left: ctx.left, after: ctx.tight ? 200 : 600, ...(extra || {}) });
      return paragraph(para, ctx.style, (prefix ? run(char, prefix) : "") + inlineRuns(inlines, char), char);
    }

    // ----------------------------------------------------------- tables

    function weight(text) {
      let n = 0;
      for (const ch of text) n += ch.charCodeAt(0) > 0x2e7f ? 2 : 1;
      return Math.min(40, Math.max(6, n));
    }

    /**
     * A real table, anchored as a character in its own paragraph.
     * @param cells rows of { inlines, head, align }
     */
    function table(ctx, cells) {
      const rowCnt = cells.length;
      const colCnt = cells[0].length;
      const total = Math.max(colCnt * 1500, ctx.width - ctx.left - TABLE_OUT * 2);
      const weights = [];
      for (let c = 0; c < colCnt; c++) weights.push(Math.max(...cells.map((row) => weight(K.plainText(row[c].inlines)))));
      const sum = weights.reduce((a, b) => a + b, 0);
      const widths = weights.map((w) => Math.floor((total * w) / sum));
      widths[colCnt - 1] += total - widths.reduce((a, b) => a + b, 0);
      const rowHeight = 1582;

      let rows = "";
      for (let r = 0; r < rowCnt; r++) {
        rows += "<hp:tr>";
        for (let c = 0; c < colCnt; c++) {
          const cell = cells[r][c];
          const cellPara = { align: cell.align || "LEFT", line: 130 };
          const base = cell.head ? { bold: true } : {};
          const content = paragraph(cellPara, STYLE.body, inlineRuns(cell.inlines, base), base);
          rows +=
            '<hp:tc name="" header="' + (cell.head ? 1 : 0) + '" hasMargin="0" protect="0" editable="0" dirty="0" borderFillIDRef="' + (cell.head ? headFill : cellFill) + '">' +
            '<hp:subList id="" textDirection="HORIZONTAL" lineWrap="BREAK" vertAlign="CENTER" linkListIDRef="0" linkListNextIDRef="0" textWidth="0" textHeight="0" hasTextRef="0" hasNumRef="0">' +
            content +
            "</hp:subList>" +
            '<hp:cellAddr colAddr="' + c + '" rowAddr="' + r + '"/>' +
            '<hp:cellSpan colSpan="1" rowSpan="1"/>' +
            '<hp:cellSz width="' + widths[c] + '" height="' + rowHeight + '"/>' +
            '<hp:cellMargin left="' + CELL_MARGIN.left + '" right="' + CELL_MARGIN.right + '" top="' + CELL_MARGIN.top + '" bottom="' + CELL_MARGIN.bottom + '"/>' +
            "</hp:tc>";
        }
        rows += "</hp:tr>";
      }

      const tableIndex = tableCount++;
      const tbl =
        '<hp:tbl id="' + (1000000001 + tableIndex) + '" zOrder="' + tableIndex + '" numberingType="TABLE" textWrap="TOP_AND_BOTTOM" textFlow="BOTH_SIDES" lock="0" dropcapstyle="None" pageBreak="CELL" repeatHeader="1" rowCnt="' +
        rowCnt + '" colCnt="' + colCnt + '" cellSpacing="0" borderFillIDRef="' + cellFill + '" noAdjust="0">' +
        '<hp:sz width="' + total + '" widthRelTo="ABSOLUTE" height="' + rowHeight * rowCnt + '" heightRelTo="ABSOLUTE" protect="0"/>' +
        '<hp:pos treatAsChar="1" affectLSpacing="0" flowWithText="1" allowOverlap="0" holdAnchorAndSO="0" vertRelTo="PARA" horzRelTo="COLUMN" vertAlign="TOP" horzAlign="LEFT" vertOffset="0" horzOffset="0"/>' +
        '<hp:outMargin left="' + TABLE_OUT + '" right="' + TABLE_OUT + '" top="' + TABLE_OUT + '" bottom="' + TABLE_OUT + '"/>' +
        '<hp:inMargin left="' + CELL_MARGIN.left + '" right="' + CELL_MARGIN.right + '" top="' + CELL_MARGIN.top + '" bottom="' + CELL_MARGIN.bottom + '"/>' +
        rows +
        "</hp:tbl>";
      const holder = '<hp:run charPrIDRef="' + bodyChar + '">' + tbl + "<hp:t/></hp:run>";
      return paragraph({ align: "LEFT", left: ctx.left, after: 600, line: 100 }, STYLE.body, holder);
    }

    // ----------------------------------------------------------- blocks

    function codeBlock(ctx, text) {
      const lines = String(text).split("\n");
      const char = { size: CODE_SIZE, code: true };
      return lines
        .map((codeLine, i) =>
          paragraph(
            { align: "LEFT", left: ctx.left, line: 130, border: codeFill, pad: 283, connect: true, before: i === 0 ? 200 : 0, after: i === lines.length - 1 ? 600 : 0 },
            STYLE.code,
            run(char, codeLine),
            char
          )
        )
        .join("");
    }

    function list(ctx, block, depth) {
      let out = "";
      const last = block.start + block.items.length - 1;
      const hang = block.ordered ? Math.max(LIST_HANG, 700 + 600 * String(last).length) : LIST_HANG;
      block.items.forEach((item, index) => {
        let marker = block.ordered ? block.start + index + ". " : BULLETS[Math.min(depth, BULLETS.length - 1)] + " ";
        if (item.checked === true) marker = "☑ ";
        else if (item.checked === false) marker = "☐ ";
        // First line starts at `left`; the hanging indent moves the rest in.
        const first = { left: ctx.left, indent: -hang, after: 200, align: "LEFT" };
        const inner = { ...ctx, left: ctx.left + hang, tight: true };
        const blocks = item.blocks || [];
        let rest = blocks;
        if (blocks.length && blocks[0].type === "paragraph") {
          out += textParagraph(ctx, blocks[0].inlines, first, null, marker);
          rest = blocks.slice(1);
        } else {
          out += textParagraph(ctx, [], first, null, marker.trimEnd());
        }
        for (const child of rest) out += child.type === "list" ? list(inner, child, depth + 1) : renderBlock(inner, child, depth + 1);
      });
      return out;
    }

    function renderBlock(ctx, block, depth) {
      switch (block.type) {
        case "heading": {
          const level = Math.min(6, Math.max(1, block.level | 0));
          const base = { size: HEADING_SIZE[level], bold: true };
          return paragraph(headingPara(level, ctx.left, ctx.border), STYLE.heading[level], inlineRuns(block.inlines, base), base);
        }
        case "paragraph":
          return textParagraph(ctx, block.inlines);
        case "code":
          return codeBlock(ctx, block.text);
        case "html":
          return codeBlock(ctx, block.text);
        case "list":
          return list(ctx, block, depth || 0);
        case "quote":
          return renderBlocks({ ...ctx, left: ctx.left + QUOTE_INDENT, border: quoteFill, color: QUOTE_COLOR, style: STYLE.quote }, block.blocks);
        case "callout": {
          const color = CALLOUT_COLORS[block.kind] || "#7F7F7F";
          const fill = fills.id(borderSpec({ left: line("1.0 mm", color), fill: "#F7F7F7" }));
          const inner = { ...ctx, left: ctx.left + QUOTE_INDENT, border: fill, color: null, style: STYLE.body };
          const label = textParagraph(inner, [{ type: "text", text: K.calloutLabel(block) }], { after: 200, keepNext: true, align: "LEFT" }, { bold: true, color });
          return label + renderBlocks(inner, block.blocks);
        }
        case "table": {
          const cols = Math.max(block.header.length, ...block.rows.map((r) => r.length), 1);
          const align = (c) => ({ left: "LEFT", center: "CENTER", right: "RIGHT" })[(block.align || [])[c]] || "LEFT";
          const row = (cellsIn, head) => {
            const out = [];
            for (let c = 0; c < cols; c++) out.push({ inlines: cellsIn[c] || [], head, align: head && !(block.align || [])[c] ? "CENTER" : align(c) });
            return out;
          };
          return table(ctx, [row(block.header, true), ...block.rows.map((r) => row(r, false))]);
        }
        case "hr":
          return paragraph({ left: ctx.left, line: 100, before: 200, after: 800, border: ruleFill }, STYLE.body, "", { size: 400 });
        default:
          return block.inlines ? textParagraph(ctx, block.inlines) : block.text ? codeBlock(ctx, block.text) : "";
      }
    }

    function renderBlocks(ctx, blocks) {
      let out = "";
      for (const block of blocks || []) out += renderBlock(ctx, block, 0);
      return out;
    }

    // -------------------------------------------------------- document

    const rootCtx = { left: 0, width: TEXT_WIDTH, border: 0, color: null, style: STYLE.body, tight: false };
    const title = String(doc.title || "Untitled");
    const blocks = doc.blocks || [];
    const first = blocks[0];
    const titled = first && first.type === "heading" && first.level === 1 && K.plainText(first.inlines).trim() === title.trim();

    let body = "";
    if (!titled) {
      const base = { size: TITLE_SIZE, bold: true };
      body += paragraph({ align: "LEFT", after: 1000, line: 130, keepNext: true }, STYLE.body, run(base, title), base);
    }
    const front = (doc.frontmatter || []).filter((row) => row && row.key);
    if (front.length) {
      body += table(
        rootCtx,
        front.map((row) => [
          { inlines: [{ type: "text", text: String(row.key) }], head: true, align: "LEFT" },
          { inlines: [{ type: "text", text: String(row.value == null ? "" : row.value) }], head: false, align: "LEFT" },
        ])
      );
    }
    body += renderBlocks(rootCtx, blocks);
    if (!body) body = paragraph({}, STYLE.body, "");

    // The section definition lives in the first run of the first paragraph.
    const pageBorder = (type) =>
      '<hp:pageBorderFill type="' + type + '" borderFillIDRef="1" textBorder="PAPER" headerInside="0" footerInside="0" fillArea="PAPER">' +
      '<hp:offset left="1417" right="1417" top="1417" bottom="1417"/></hp:pageBorderFill>';
    const note = (lineLength, between, place) =>
      '<hp:autoNumFormat type="DIGIT" userChar="" prefixChar="" suffixChar=")" supscript="0"/>' +
      '<hp:noteLine length="' + lineLength + '" type="SOLID" width="0.12 mm" color="#000000"/>' +
      '<hp:noteSpacing betweenNotes="' + between + '" belowLine="567" aboveLine="850"/>' +
      '<hp:numbering type="CONTINUOUS" newNum="1"/>' +
      '<hp:placement place="' + place + '" beneathText="0"/>';
    const secRun =
      '<hp:run charPrIDRef="' + bodyChar + '">' +
      '<hp:secPr id="" textDirection="HORIZONTAL" spaceColumns="1134" tabStop="8000" tabStopVal="4000" tabStopUnit="HWPUNIT" outlineShapeIDRef="1" memoShapeIDRef="0" textVerticalWidthHead="0" masterPageCnt="0">' +
      '<hp:grid lineGrid="0" charGrid="0" wonggojiFormat="0"/>' +
      '<hp:startNum pageStartsOn="BOTH" page="0" pic="0" tbl="0" equation="0"/>' +
      '<hp:visibility hideFirstHeader="0" hideFirstFooter="0" hideFirstMasterPage="0" border="SHOW_ALL" fill="SHOW_ALL" hideFirstPageNum="0" hideFirstEmptyLine="0" showLineNumber="0"/>' +
      '<hp:lineNumberShape restartType="0" countBy="0" distance="0" startNumber="0"/>' +
      '<hp:pagePr landscape="WIDELY" width="' + PAGE.width + '" height="' + PAGE.height + '" gutterType="LEFT_ONLY">' +
      '<hp:margin header="' + PAGE.header + '" footer="' + PAGE.footer + '" gutter="0" left="' + PAGE.left + '" right="' + PAGE.right + '" top="' + PAGE.top + '" bottom="' + PAGE.bottom + '"/>' +
      "</hp:pagePr>" +
      "<hp:footNotePr>" + note(-1, 283, "EACH_COLUMN") + "</hp:footNotePr>" +
      "<hp:endNotePr>" + note(14692344, 0, "END_OF_DOCUMENT") + "</hp:endNotePr>" +
      pageBorder("BOTH") + pageBorder("EVEN") + pageBorder("ODD") +
      "</hp:secPr>" +
      '<hp:ctrl><hp:colPr id="" type="NEWSPAPER" layout="LEFT" colCount="1" sameSz="1" sameGap="0"/></hp:ctrl>' +
      "</hp:run>";
    const firstParaEnd = body.indexOf(">") + 1;
    const section = DECL + "<hs:sec " + NS + ">" + body.slice(0, firstParaEnd) + secRun + body.slice(firstParaEnd) + "</hs:sec>";

    const header =
      DECL +
      "<hh:head " + NS + ' version="1.31" secCnt="1">' +
      '<hh:beginNum page="1" footnote="1" endnote="1" pic="1" tbl="1" equation="1"/>' +
      "<hh:refList>" +
      fontfacesXml() +
      '<hh:borderFills itemCnt="' + fills.items.length + '">' + fills.items.map(borderFillXml).join("") + "</hh:borderFills>" +
      '<hh:charProperties itemCnt="' + chars.items.length + '">' + chars.items.map((item) => charPrXml(item, plainFill)).join("") + "</hh:charProperties>" +
      '<hh:tabProperties itemCnt="3">' +
      '<hh:tabPr id="0" autoTabLeft="0" autoTabRight="0"/><hh:tabPr id="1" autoTabLeft="1" autoTabRight="0"/><hh:tabPr id="2" autoTabLeft="0" autoTabRight="1"/>' +
      "</hh:tabProperties>" +
      numberingsXml() +
      '<hh:paraProperties itemCnt="' + paras.items.length + '">' + paras.items.map((item) => paraPrXml(item, plainFill)).join("") + "</hh:paraProperties>" +
      '<hh:styles itemCnt="' + styles.length + '">' +
      styles
        .map(
          (s) =>
            '<hh:style id="' + s.id + '" type="PARA" name="' + x(s.name) + '" engName="' + x(s.engName) + '" paraPrIDRef="' + s.para + '" charPrIDRef="' + s.char +
            '" nextStyleIDRef="' + (s.id >= 1 && s.id <= 6 ? 0 : s.id) + '" langID="1042" lockForm="0"/>'
        )
        .join("") +
      "</hh:styles>" +
      "</hh:refList>" +
      '<hh:compatibleDocument targetProgram="HWP201X"><hh:layoutCompatibility/></hh:compatibleDocument>' +
      '<hh:docOption><hh:linkinfo path="" pageInherit="0" footnoteInherit="0"/></hh:docOption>' +
      '<hh:trackchageConfig flags="56"/>' +
      "</hh:head>";

    // Plain-text preview (what file managers and search indexers read).
    collectPreview(previewLines, titled ? [] : [title], blocks);
    return { header, section, title, preview: previewLines.join("\r\n").slice(0, 1024) };
  }

  function collectPreview(out, lead, blocks) {
    for (const text of lead) out.push(text);
    const walk = (list) => {
      for (const block of list || []) {
        if (out.length > 60) return;
        if (block.inlines) out.push(K.plainText(block.inlines));
        else if (block.type === "code" || block.type === "html") out.push(block.text);
        else if (block.type === "list") block.items.forEach((item) => walk(item.blocks));
        else if (block.type === "table") {
          out.push("<" + block.header.map((c) => K.plainText(c)).join("><") + ">");
          for (const row of block.rows) out.push("<" + row.map((c) => K.plainText(c)).join("><") + ">");
        } else if (block.type === "callout") {
          out.push(K.calloutLabel(block));
          walk(block.blocks);
        } else if (block.blocks) walk(block.blocks);
      }
    };
    walk(blocks);
  }

  // ------------------------------------------------------------ package

  function isoDate(date) {
    return date instanceof Date && !isNaN(date) ? date.toISOString().replace(/\.\d+Z$/, "Z") : "";
  }

  /**
   * @param doc the document model from K.parseMarkdown
   * @param {{ author?: string, date?: Date }} [options] `date` stamps the
   *   metadata and ZIP entries; without it the output is fully deterministic.
   * @returns {Uint8Array} the .hwpx file
   */
  function writeHwpx(doc, options) {
    const opts = options || {};
    const built = build(doc || { title: "Untitled", blocks: [] }, opts);
    const when = isoDate(opts.date);
    const author = String(opts.author || "");
    const meta = (name, value) => '<opf:meta name="' + name + '" content="text">' + x(value) + "</opf:meta>";

    const version =
      DECL +
      '<hv:HCFVersion xmlns:hv="http://www.hancom.co.kr/hwpml/2011/version" tagetApplication="WORDPROCESSOR" major="5" minor="1" micro="0" buildNumber="1" os="1" xmlVersion="1.31" application="Hancom Office Hangul" appVersion="11, 0, 0, 0 WIN32LEWindows_10"/>';

    const container =
      DECL +
      '<ocf:container xmlns:ocf="urn:oasis:names:tc:opendocument:xmlns:container" xmlns:hpf="http://www.hancom.co.kr/schema/2011/hpf"><ocf:rootfiles>' +
      '<ocf:rootfile full-path="Contents/content.hpf" media-type="application/hwpml-package+xml"/>' +
      '<ocf:rootfile full-path="Preview/PrvText.txt" media-type="text/plain"/>' +
      '<ocf:rootfile full-path="META-INF/container.rdf" media-type="application/rdf+xml"/>' +
      "</ocf:rootfiles></ocf:container>";

    const manifest = DECL + '<odf:manifest xmlns:odf="urn:oasis:names:tc:opendocument:xmlns:manifest:1.0"/>';

    const PKG = "http://www.hancom.co.kr/hwpml/2016/meta/pkg#";
    const rdf =
      DECL +
      '<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">' +
      '<rdf:Description rdf:about=""><ns0:hasPart xmlns:ns0="' + PKG + '" rdf:resource="Contents/header.xml"/></rdf:Description>' +
      '<rdf:Description rdf:about="Contents/header.xml"><rdf:type rdf:resource="' + PKG + 'HeaderFile"/></rdf:Description>' +
      '<rdf:Description rdf:about=""><ns0:hasPart xmlns:ns0="' + PKG + '" rdf:resource="Contents/section0.xml"/></rdf:Description>' +
      '<rdf:Description rdf:about="Contents/section0.xml"><rdf:type rdf:resource="' + PKG + 'SectionFile"/></rdf:Description>' +
      '<rdf:Description rdf:about=""><rdf:type rdf:resource="' + PKG + 'Document"/></rdf:Description>' +
      "</rdf:RDF>";

    const hpf =
      DECL +
      "<opf:package " + NS + ' version="" unique-identifier="" id="">' +
      "<opf:metadata>" +
      "<opf:title>" + x(built.title) + "</opf:title>" +
      "<opf:language>ko</opf:language>" +
      meta("creator", author) +
      meta("subject", "") +
      meta("description", "") +
      meta("lastsaveby", author) +
      meta("CreatedDate", when) +
      meta("ModifiedDate", when) +
      meta("date", "") +
      meta("keyword", "") +
      "</opf:metadata>" +
      "<opf:manifest>" +
      '<opf:item id="header" href="Contents/header.xml" media-type="application/xml"/>' +
      '<opf:item id="section0" href="Contents/section0.xml" media-type="application/xml"/>' +
      '<opf:item id="settings" href="settings.xml" media-type="application/xml"/>' +
      "</opf:manifest>" +
      '<opf:spine><opf:itemref idref="header" linear="yes"/><opf:itemref idref="section0" linear="yes"/></opf:spine>' +
      "</opf:package>";

    const settings =
      DECL +
      '<ha:HWPApplicationSetting xmlns:ha="http://www.hancom.co.kr/hwpml/2011/app" xmlns:config="urn:oasis:names:tc:opendocument:xmlns:config:1.0">' +
      '<ha:CaretPosition listIDRef="0" paraIDRef="0" pos="0"/></ha:HWPApplicationSetting>';

    return K.zip(
      [
        { name: "mimetype", data: "application/hwp+zip" },
        { name: "version.xml", data: version },
        { name: "META-INF/container.xml", data: container },
        { name: "META-INF/manifest.xml", data: manifest },
        { name: "META-INF/container.rdf", data: rdf },
        { name: "Contents/content.hpf", data: hpf },
        { name: "Contents/header.xml", data: built.header },
        { name: "Contents/section0.xml", data: built.section },
        { name: "settings.xml", data: settings },
        { name: "Preview/PrvText.txt", data: built.preview },
      ],
      opts.date instanceof Date && !isNaN(opts.date) ? opts.date : undefined
    );
  }

  K.writers = K.writers || {};
  K.writers.hwpx = writeHwpx;
})(typeof globalThis !== "undefined" ? globalThis : this);
