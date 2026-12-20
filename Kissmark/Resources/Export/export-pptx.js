/*
 * Kissmark PPTX writer: document model → PowerPoint (.pptx, PresentationML).
 *
 * A Markdown document is not a slide deck, so the mapping is deliberately plain:
 *   - slide 1 is a title slide (document title; frontmatter author/date below it);
 *   - every level 1 or 2 heading starts a section slide whose title is the heading;
 *   - a section too tall for one slide continues on "<title> (2)", "(3)", ...;
 *   - paragraphs, lists and h3–h6 share text boxes; code, quotes/callouts and
 *     tables are shapes of their own, stacked top to bottom.
 *
 * There is no text measurement here, only an estimate (characters per line at a
 * font size), so heights are approximate. Shapes are placed from the estimates;
 * a single block taller than a slide gets PowerPoint's shrink-on-overflow.
 *
 * Plain script: loads after export-core.js and adds `KissmarkExport.writers.pptx`.
 */
(function (root) {
  "use strict";
  const K = root.KissmarkExport;
  if (!K || !K.zip) throw new Error("export-core.js must load before export-pptx.js");

  // ------------------------------------------------------------ geometry
  // Layout is done in points (the slide is 960 × 540 pt), written as EMU.

  const EMU = 12700;
  const SLIDE_W = 960;
  const SLIDE_H = 540;
  const MARGIN_X = 48;
  const BODY_W = SLIDE_W - 2 * MARGIN_X;
  const TITLE_Y = 26;
  const TITLE_H = 62;
  const RULE_Y = 94;
  const BODY_Y = 108;
  const BODY_H = 410; // about 14 lines of 18 pt body text
  const GAP = 10; // between stacked shapes
  const INDENT = 27; // one list level

  const BODY_SIZE = 18;
  const CODE_SIZE = 12;
  const LINE = 1.3; // line height as a multiple of the font size (Korean fonts run tall)
  const PARA_GAP = 6;
  const BOX_PAD = 8; // inside code and quote boxes

  const LATIN = "Calibri";
  const EAST_ASIAN = "Malgun Gothic";
  const MONO = "Consolas";

  const COLOR = {
    text: "1F2328", muted: "57606A", accent: "2F6FEB", rule: "D0D7DE",
    codeFill: "F6F8FA", codeText: "24292F", inlineCode: "9A3412",
    headFill: "EAEEF2", rowFill: "FFFFFF", bandFill: "F9FAFB",
  };

  const CALLOUT_COLORS = {
    blue: { accent: "2F6FEB", fill: "EAF2FF" },
    green: { accent: "1A7F37", fill: "E6F6EA" },
    amber: { accent: "9A6700", fill: "FFF4DB" },
    purple: { accent: "8250DF", fill: "F3EEFF" },
    red: { accent: "CF222E", fill: "FDECEC" },
    grey: { accent: "8C959F", fill: "F6F8FA" },
  };
  const CALLOUT_KIND = {
    note: "blue", info: "blue", abstract: "blue", summary: "blue", tldr: "blue", todo: "blue",
    tip: "green", hint: "green", success: "green", check: "green", done: "green",
    warning: "amber", caution: "amber", question: "amber", help: "amber", faq: "amber",
    important: "purple", example: "purple",
    danger: "red", error: "red", bug: "red", failure: "red", fail: "red",
  };

  const emu = (pt) => String(Math.round(pt * EMU));
  const x = (text) => K.xml(text);

  // ---------------------------------------------------------- measuring

  function isWide(c) {
    return (
      (c >= 0x1100 && c <= 0x115f) || (c >= 0x2e80 && c <= 0xa4cf) || (c >= 0xac00 && c <= 0xd7a3) ||
      (c >= 0xf900 && c <= 0xfaff) || (c >= 0xfe30 && c <= 0xfe4f) || (c >= 0xff00 && c <= 0xff60) ||
      (c >= 0xffe0 && c <= 0xffe6) || (c >= 0x1f300 && c <= 0x1faff) || (c >= 0x20000 && c <= 0x3fffd)
    );
  }

  /** Half-em units that fit in `width` points at `size`. */
  function capacity(width, size, mono) {
    return Math.max(8, Math.floor((width * 0.97) / (size * (mono ? 0.6 : 0.52))));
  }

  /**
   * Lines one unbroken stretch of text takes when wrapped greedily at `cap`
   * half-em units. East Asian wide characters count two and may break anywhere;
   * other text breaks at spaces, and a word longer than a line is cut.
   */
  function wrappedLines(text, cap) {
    let lines = 1;
    let line = 0;
    let word = 0;
    const place = () => {
      if (!word) return;
      if (line + word <= cap) line += word;
      else if (word <= cap) {
        lines++;
        line = word;
      } else {
        if (line) lines++;
        lines += Math.ceil(word / cap) - 1;
        line = word % cap || cap;
      }
      word = 0;
    };
    for (const ch of text) {
      if (ch === " ") {
        place();
        line++;
      } else if (isWide(ch.codePointAt(0))) {
        place();
        word = 2;
        place();
      } else word++;
    }
    place();
    return lines;
  }

  /** Estimated wrapped line count of a paragraph's runs. */
  function lineCount(runs, width, size, mono) {
    const cap = capacity(width, size, mono);
    let lines = 0;
    let text = "";
    for (const run of runs) {
      if (run.break) {
        lines += wrappedLines(text, cap);
        text = "";
      } else text += run.text;
    }
    return lines + wrappedLines(text, cap);
  }

  // ------------------------------------------------------------- paragraphs
  // Para = { runs, depth, hang, bullet, size, bold, italic, color, mono, before }
  //   depth  left margin in list levels; hang: the first line starts one level left
  //   bullet null | { char } | { list, index, start }   (numbered: which list, which item)

  function para(runs, extra) {
    return Object.assign({ runs, depth: 0, hang: false, bullet: null, size: BODY_SIZE, bold: false, italic: false, color: null, mono: false, before: PARA_GAP }, extra);
  }

  const textRun = (text, extra) => Object.assign({ text, bold: false, italic: false, strike: false, code: false, href: null }, extra);

  /** Model runs with images turned into "[image: alt]" text. */
  function inlineRuns(inlines) {
    return K.runs(inlines).map((run) => {
      if (!run.image) return run;
      const label = run.image.alt || run.image.src || "";
      return Object.assign({}, run, { text: "[image: " + label + "]", italic: true, image: null, muted: true });
    });
  }

  const HEADING_SIZE = { 1: 24, 2: 22, 3: 20, 4: 18, 5: 18, 6: 18 };

  function codeLines(text) {
    return String(text).replace(/\t/g, "    ").split("\n");
  }

  /**
   * Flattens blocks into paragraphs for one text body. Used for running text,
   * list items and the inside of quotes, where code and tables have no shape of
   * their own and become monospace lines and "a | b" rows.
   */
  function flatten(blocks, depth, state, style) {
    const out = [];
    const base = style || {};
    for (const block of blocks || []) {
      switch (block.type) {
        case "heading":
          out.push(para(inlineRuns(block.inlines), Object.assign({}, base, { depth, bold: true, size: HEADING_SIZE[block.level] || BODY_SIZE, before: 10, heading: true })));
          break;
        case "paragraph":
          out.push(para(inlineRuns(block.inlines), Object.assign({}, base, { depth })));
          break;
        case "code":
        case "html":
          codeLines(block.text).forEach((line, i) => {
            out.push(para([textRun(line)], { depth, mono: true, size: 14, color: COLOR.codeText, before: i === 0 ? PARA_GAP : 0 }));
          });
          break;
        case "list": {
          const list = ++state.lists;
          block.items.forEach((item, index) => {
            const inner = flatten(item.blocks, depth + 1, state, base);
            if (!inner.length || inner[0].depth !== depth + 1 || inner[0].hang || inner[0].mono) {
              inner.unshift(para([], Object.assign({}, base, { depth: depth + 1 })));
            }
            const first = inner[0];
            first.hang = true;
            if (item.checked !== null && item.checked !== undefined) {
              first.runs = [textRun(item.checked ? "☑ " : "☐ ")].concat(first.runs);
            } else if (block.ordered) {
              first.bullet = { list, index, start: block.start || 1 };
            } else first.bullet = { char: "•" };
            out.push(...inner);
          });
          break;
        }
        case "quote":
          out.push(...flatten(block.blocks, depth, state, Object.assign({}, base, { italic: true, color: COLOR.muted })));
          break;
        case "callout":
          out.push(para([textRun(K.calloutLabel(block))], Object.assign({}, base, { depth, bold: true })));
          out.push(...flatten(block.blocks, depth, state, base));
          break;
        case "table": {
          const row = (cells, bold) => {
            const runs = [];
            cells.forEach((cell, i) => {
              if (i) runs.push(textRun(" | ", { muted: true }));
              runs.push(...inlineRuns(cell));
            });
            return para(runs, Object.assign({}, base, { depth, bold, size: 14, before: 2 }));
          };
          out.push(row(block.header, true));
          for (const cells of block.rows) out.push(row(cells, false));
          break;
        }
        default:
          break; // hr: nothing to say inside running text
      }
    }
    return out;
  }

  function paraHeight(p, width) {
    const inner = width - p.depth * INDENT;
    return p.before + lineCount(p.runs, inner, p.size, p.mono) * p.size * LINE;
  }

  // ----------------------------------------------------------------- units
  // A unit is one thing that is placed whole: a paragraph, or (a slice of) a
  // code block, quote or table. Units stack down the slide body.

  function textUnit(p) {
    return { kind: "text", paras: [p], height: paraHeight(p, BODY_W), heading: !!p.heading };
  }

  function codeUnit(lines) {
    const width = BODY_W - 2 * BOX_PAD;
    const rows = lines.map((line) => lineCount([textRun(line)], width, CODE_SIZE, true));
    const unit = { kind: "code", lines, rows };
    unit.height = 2 * BOX_PAD + rows.reduce((n, r) => n + r, 0) * CODE_SIZE * LINE;
    unit.split = (avail) => {
      let used = 2 * BOX_PAD;
      let take = 0;
      while (take < lines.length && used + rows[take] * CODE_SIZE * LINE <= avail) used += rows[take++] * CODE_SIZE * LINE;
      if (take < 2 || take >= lines.length) return null;
      return [codeUnit(lines.slice(0, take)), codeUnit(lines.slice(take))];
    };
    return unit;
  }

  function quoteUnit(paras, colors) {
    const width = BODY_W - 14 - BOX_PAD;
    const heights = paras.map((p) => paraHeight(p, width));
    const unit = { kind: "quote", paras, colors };
    unit.height = 2 * BOX_PAD + heights.reduce((n, h) => n + h, 0);
    unit.split = (avail) => {
      let used = 2 * BOX_PAD;
      let take = 0;
      while (take < paras.length && used + heights[take] <= avail) used += heights[take++];
      if (take < 1 || take >= paras.length) return null;
      return [quoteUnit(paras.slice(0, take), colors), quoteUnit(paras.slice(take), colors)];
    };
    return unit;
  }

  function tableUnit(table, rows, columns, size) {
    const colWidth = BODY_W / columns;
    const cellRuns = (cells) => {
      const out = [];
      for (let i = 0; i < columns; i++) out.push(inlineRuns(cells[i] || []));
      return out;
    };
    const rowHeight = (cells) => {
      let lines = 1;
      for (const runs of cells) lines = Math.max(lines, lineCount(runs, colWidth - 14, size, false));
      return lines * size * LINE + 8;
    };
    const header = cellRuns(table.header);
    const body = rows.map((r) => (r.runs ? r : { runs: cellRuns(r), index: 0 }));
    body.forEach((r, i) => {
      if (!rows[i].runs) r.index = i;
      if (r.height === undefined) r.height = rowHeight(r.runs);
    });
    const headHeight = rowHeight(header);
    const unit = { kind: "table", header, headHeight, body, columns, size, align: table.align || [] };
    unit.height = headHeight + body.reduce((n, r) => n + r.height, 0);
    unit.split = (avail) => {
      let used = headHeight;
      let take = 0;
      while (take < body.length && used + body[take].height <= avail) used += body[take++].height;
      if (take < 1 || take >= body.length) return null;
      return [tableUnit(table, body.slice(0, take), columns, size), tableUnit(table, body.slice(take), columns, size)];
    };
    return unit;
  }

  function calloutColors(block) {
    if (block.type !== "callout") return CALLOUT_COLORS.grey;
    return CALLOUT_COLORS[CALLOUT_KIND[String(block.kind || "").toLowerCase()] || "blue"];
  }

  function unitsOf(blocks, state) {
    const units = [];
    for (const block of blocks) {
      switch (block.type) {
        case "code":
        case "html":
          units.push(codeUnit(codeLines(block.text)));
          break;
        case "quote":
        case "callout": {
          const colors = calloutColors(block);
          const paras = flatten(block.blocks, 0, state, block.type === "quote" ? { color: COLOR.muted } : null);
          if (block.type === "callout") {
            paras.unshift(para([textRun(K.calloutLabel(block))], { bold: true, color: colors.accent }));
          }
          if (paras.length) {
            paras[0].before = 0;
            units.push(quoteUnit(paras, colors));
          }
          break;
        }
        case "table": {
          const columns = Math.max(1, block.header.length, ...block.rows.map((r) => r.length));
          const size = columns > 8 ? 10 : columns > 5 ? 12 : 14;
          units.push(tableUnit(block, block.rows, columns, size));
          break;
        }
        case "hr":
          units.push({ kind: "rule", height: 6 });
          break;
        default:
          for (const p of flatten([block], 0, state, null)) units.push(textUnit(p));
      }
    }
    return units;
  }

  /** Space above `unit` when it follows `previous` on a slide. */
  function gapBetween(previous, unit) {
    if (!previous) return 0;
    return previous.kind === "text" && unit.kind === "text" ? 0 : GAP;
  }

  /** Distributes units over slides; each page is a list of units. */
  function paginate(units) {
    const pages = [];
    let page = [];
    let used = 0;
    const breakPage = () => {
      // A heading stays with what it introduces.
      const carried = [];
      while (page.length > 1 && page[page.length - 1].heading) carried.unshift(page.pop());
      pages.push(page);
      page = carried;
      used = 0;
      page.forEach((u, i) => (used += gapBetween(page[i - 1], u) + u.height));
    };
    const queue = units.slice();
    while (queue.length) {
      const unit = queue.shift();
      const gap = gapBetween(page[page.length - 1], unit);
      if (used + gap + unit.height <= BODY_H) {
        page.push(unit);
        used += gap + unit.height;
        continue;
      }
      const avail = BODY_H - used - gap;
      const parts = unit.split && avail >= 90 ? unit.split(avail) : null;
      if (parts) {
        page.push(parts[0]);
        used += gap + parts[0].height;
        queue.unshift(parts[1]);
        breakPage();
      } else if (page.some((u) => !u.heading)) {
        breakPage();
        queue.unshift(unit);
      } else {
        // Alone on its slide and still too tall: split it, or let it overflow.
        const whole = unit.split ? unit.split(BODY_H - used - gap) : null;
        if (whole) {
          page.push(whole[0]);
          queue.unshift(whole[1]);
          used = BODY_H;
          breakPage();
        } else {
          page.push(unit);
          used += gap + unit.height;
        }
      }
    }
    if (page.length) pages.push(page);
    return pages;
  }

  // -------------------------------------------------------------- sections

  function sectionsOf(doc) {
    const blocks = doc.blocks.slice();
    const first = blocks[0];
    if (first && first.type === "heading" && first.level === 1 && K.plainText(first.inlines).trim() === String(doc.title).trim()) blocks.shift();
    const sections = [];
    let current = { title: doc.title, blocks: [], lead: true };
    for (const block of blocks) {
      if (block.type === "heading" && block.level <= 2) {
        if (!current.lead || current.blocks.length) sections.push(current);
        current = { title: K.plainText(block.inlines).replace(/\s+/g, " ").trim(), blocks: [], lead: false };
      } else current.blocks.push(block);
    }
    if (!current.lead || current.blocks.length) sections.push(current);
    return sections;
  }

  function frontValue(doc, key) {
    const row = (doc.frontmatter || []).find((r) => String(r.key).toLowerCase() === key);
    if (!row) return "";
    return String(row.value).trim().replace(/^(["'])(.*)\1$/, "$2").replace(/^\[(.*)\]$/, "$1").trim();
  }

  // ------------------------------------------------------------- DrawingML

  const NS = 'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"';
  const XML_HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
  const REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";

  const fill = (hex) => '<a:solidFill><a:srgbClr val="' + hex + '"/></a:solidFill>';
  const xfrm = (px, py, w, h) => '<a:xfrm><a:off x="' + emu(px) + '" y="' + emu(py) + '"/><a:ext cx="' + emu(w) + '" cy="' + emu(Math.max(h, 0)) + '"/></a:xfrm>';

  /** Links PowerPoint accepts as external targets; anything else stays plain text. */
  function linkTarget(href) {
    const url = String(href || "").trim();
    if (!/^(https?|ftp|mailto|tel):/i.test(url)) return null;
    let out = "";
    for (const byte of K.utf8(url)) {
      const ch = String.fromCharCode(byte);
      out += /[A-Za-z0-9\-._~:/?#\[\]@!$&'()*+,;=%]/.test(ch) ? ch : "%" + (byte < 16 ? "0" : "") + byte.toString(16).toUpperCase();
    }
    return out;
  }

  /** Per-slide state: shape ids and hyperlink relationships. */
  function slideContext() {
    const ctx = { nextId: 2, links: [], linkIds: {} };
    ctx.id = () => ctx.nextId++;
    ctx.link = (href) => {
      const target = linkTarget(href);
      if (!target) return null;
      if (!ctx.linkIds[target]) {
        ctx.links.push(target);
        ctx.linkIds[target] = "rId" + (ctx.links.length + 1); // rId1 is the layout
      }
      return ctx.linkIds[target];
    };
    return ctx;
  }

  function runProps(tag, run, p, ctx) {
    const mono = p.mono || run.code;
    let attrs = ' lang="ko-KR" altLang="en-US" sz="' + Math.round(p.size * 100) + '"';
    if (p.bold || run.bold) attrs += ' b="1"';
    if (p.italic || run.italic) attrs += ' i="1"';
    if (run.strike) attrs += ' strike="sngStrike"';
    const rel = run.href ? ctx.link(run.href) : null;
    if (rel) attrs += ' u="sng"';
    attrs += ' dirty="0"';
    let inner = "";
    const color = rel ? null : run.muted ? COLOR.muted : run.code && !p.mono ? COLOR.inlineCode : p.color || COLOR.text;
    if (color) inner += fill(color);
    if (mono) inner += '<a:latin typeface="' + MONO + '"/><a:ea typeface="' + EAST_ASIAN + '"/><a:cs typeface="' + MONO + '"/>';
    else inner += '<a:latin typeface="+mn-lt"/><a:ea typeface="+mn-ea"/>';
    if (rel) inner += '<a:hlinkClick r:id="' + rel + '"/>';
    return "<" + tag + attrs + ">" + inner + "</" + tag + ">";
  }

  /**
   * `<a:p>` elements for paragraphs sharing one text body. Numbered items carry
   * `startAt` for the first item of their run in this body, so a list that
   * continues on the next slide keeps counting.
   */
  function parasXml(paras, ctx, options) {
    const opts = options || {};
    const numbering = [];
    let out = "";
    paras.forEach((p, i) => {
      const level = Math.min(Math.max(p.depth - (p.hang ? 1 : 0), 0), 8);
      let startAt = 0;
      if (p.bullet && p.bullet.list) {
        const key = p.depth;
        if (!numbering[key] || numbering[key].list !== p.bullet.list) {
          numbering[key] = { list: p.bullet.list, startAt: Math.min(Math.max(p.bullet.start + p.bullet.index, 1), 32767) };
        }
        startAt = numbering[key].startAt;
        numbering.length = key + 1;
      } else {
        // Anything that is not a deeper level ends the numbered run at this depth.
        const key = p.hang ? p.depth : p.depth + 1;
        if (numbering.length > key) numbering.length = key;
      }
      let attrs = ' marL="' + emu(p.depth * INDENT) + '" indent="' + (p.hang ? emu(-INDENT) : "0") + '"';
      if (level) attrs += ' lvl="' + level + '"';
      const align = opts.align || p.align;
      if (align) attrs += ' algn="' + align + '"';
      let pPr = '<a:lnSpc><a:spcPct val="100000"/></a:lnSpc>';
      pPr += '<a:spcBef><a:spcPts val="' + Math.round((i === 0 && opts.flush ? 0 : p.before) * 100) + '"/></a:spcBef><a:spcAft><a:spcPts val="0"/></a:spcAft>';
      if (p.bullet && p.bullet.char) pPr += '<a:buFont typeface="Arial"/><a:buChar char="' + x(p.bullet.char) + '"/>';
      else if (p.bullet) pPr += '<a:buFont typeface="+mj-lt"/><a:buAutoNum type="arabicPeriod" startAt="' + startAt + '"/>';
      else pPr += "<a:buNone/>";
      out += "<a:p><a:pPr" + attrs + ">" + pPr + "</a:pPr>";
      let wrote = false;
      for (const run of p.runs) {
        if (run.break) {
          out += "<a:br>" + runProps("a:rPr", run, p, ctx) + "</a:br>";
          wrote = true;
        } else {
          const text = String(run.text).replace(/[\n\t]/g, " ");
          if (!text) continue;
          out += "<a:r>" + runProps("a:rPr", run, p, ctx) + "<a:t>" + x(text) + "</a:t></a:r>";
          wrote = true;
        }
      }
      if (!wrote) out += runProps("a:endParaRPr", textRun(""), p, { link: () => null });
      out += "</a:p>";
    });
    return out;
  }

  function bodyPr(insets, extra) {
    const [l, t, r, b] = insets;
    return '<a:bodyPr wrap="square" lIns="' + emu(l) + '" tIns="' + emu(t) + '" rIns="' + emu(r) + '" bIns="' + emu(b) + '" rtlCol="0" anchor="t">' + (extra || "<a:noAutofit/>") + "</a:bodyPr>";
  }

  /** A rectangle with optional fill/outline and text. */
  function boxShape(ctx, name, rect, style, body) {
    const id = ctx.id();
    let sp = '<p:sp><p:nvSpPr><p:cNvPr id="' + id + '" name="' + x(name + " " + id) + '"/><p:cNvSpPr' + (style.textBox ? ' txBox="1"' : "") + "/><p:nvPr/></p:nvSpPr>";
    sp += "<p:spPr>" + xfrm(rect.x, rect.y, rect.w, rect.h) + '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>';
    sp += style.fill ? fill(style.fill) : "<a:noFill/>";
    sp += style.line ? '<a:ln w="9525">' + fill(style.line) + "</a:ln>" : "<a:ln><a:noFill/></a:ln>";
    sp += "</p:spPr>";
    sp += "<p:txBody>" + (body || bodyPr([0, 0, 0, 0]) + "<a:lstStyle/><a:p><a:endParaRPr lang=\"ko-KR\" altLang=\"en-US\" dirty=\"0\"/></a:p>") + "</p:txBody></p:sp>";
    return sp;
  }

  /** Shrink-on-overflow for a text body estimated taller than its box. */
  function autofit(height, avail) {
    if (height <= avail + 1) return "<a:noAutofit/>";
    const scale = Math.max(25000, Math.min(100000, Math.floor(((avail / height) * 100000) / 2500) * 2500));
    return '<a:normAutofit fontScale="' + scale + '" lnSpcReduction="10000"/>';
  }

  function textShape(ctx, paras, rect, avail) {
    const height = paras.reduce((n, p) => n + paraHeight(p, BODY_W), 0);
    const body = bodyPr([0, 0, 0, 0], autofit(height, avail)) + "<a:lstStyle/>" + parasXml(paras, ctx, { flush: true });
    return boxShape(ctx, "Text", rect, { textBox: true }, body);
  }

  function codeShape(ctx, unit, rect) {
    const paras = unit.lines.map((line) => para([textRun(line)], { mono: true, size: CODE_SIZE, color: COLOR.codeText, before: 0 }));
    const body = bodyPr([BOX_PAD, BOX_PAD, BOX_PAD, BOX_PAD]) + "<a:lstStyle/>" + parasXml(paras, ctx);
    return boxShape(ctx, "Code", rect, { fill: COLOR.codeFill, line: COLOR.rule }, body);
  }

  function quoteShape(ctx, unit, rect) {
    const body = bodyPr([14, BOX_PAD, BOX_PAD, BOX_PAD]) + "<a:lstStyle/>" + parasXml(unit.paras, ctx, { flush: true });
    return (
      boxShape(ctx, "Quote", rect, { fill: unit.colors.fill }, body) +
      boxShape(ctx, "Quote accent", { x: rect.x, y: rect.y, w: 4, h: rect.h }, { fill: unit.colors.accent }, null)
    );
  }

  function ruleShape(ctx, rect) {
    const id = ctx.id();
    return (
      '<p:cxnSp><p:nvCxnSpPr><p:cNvPr id="' + id + '" name="' + x("Rule " + id) + '"/><p:cNvCxnSpPr/><p:nvPr/></p:nvCxnSpPr><p:spPr>' +
      xfrm(rect.x, rect.y + rect.h / 2, rect.w, 0) +
      '<a:prstGeom prst="line"><a:avLst/></a:prstGeom><a:ln w="9525">' + fill(COLOR.rule) + "</a:ln></p:spPr></p:cxnSp>"
    );
  }

  const ALIGN = { left: "l", center: "ctr", right: "r" };

  function tableShape(ctx, unit, rect) {
    const id = ctx.id();
    const colWidth = Math.round((rect.w * EMU) / unit.columns);
    const border = (tag) => "<" + tag + ' w="9525" cap="flat" cmpd="sng" algn="ctr">' + fill(COLOR.rule) + '<a:prstDash val="solid"/></' + tag + ">";
    const cell = (runs, column, head, band) => {
      const p = para(runs, { size: unit.size, bold: head, before: 0 });
      const text = "<a:txBody><a:bodyPr/><a:lstStyle/>" + parasXml([p], ctx, { align: ALIGN[unit.align[column]] || "l" }) + "</a:txBody>";
      const props = '<a:tcPr marL="' + emu(7) + '" marR="' + emu(7) + '" marT="' + emu(4) + '" marB="' + emu(4) + '" anchor="ctr">' +
        border("a:lnL") + border("a:lnR") + border("a:lnT") + border("a:lnB") + fill(head ? COLOR.headFill : band ? COLOR.bandFill : COLOR.rowFill) + "</a:tcPr>";
      return "<a:tc>" + text + props + "</a:tc>";
    };
    const row = (cells, height, head, band) => '<a:tr h="' + emu(height) + '">' + cells.map((runs, i) => cell(runs, i, head, band)).join("") + "</a:tr>";
    let grid = "";
    for (let i = 0; i < unit.columns; i++) grid += '<a:gridCol w="' + colWidth + '"/>';
    let rows = row(unit.header, unit.headHeight, true, false);
    for (const r of unit.body) rows += row(r.runs, r.height, false, r.index % 2 === 1);
    return (
      '<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="' + id + '" name="' + x("Table " + id) + '"/><p:cNvGraphicFramePr><a:graphicFrameLocks noGrp="1"/></p:cNvGraphicFramePr><p:nvPr/></p:nvGraphicFramePr>' +
      '<p:xfrm><a:off x="' + emu(rect.x) + '" y="' + emu(rect.y) + '"/><a:ext cx="' + colWidth * unit.columns + '" cy="' + emu(rect.h) + '"/></p:xfrm>' +
      '<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/table"><a:tbl><a:tblPr firstRow="1" bandRow="1"/><a:tblGrid>' + grid + "</a:tblGrid>" + rows + "</a:tbl></a:graphicData></a:graphic></p:graphicFrame>"
    );
  }

  // ---------------------------------------------------------------- slides

  const GROUP = '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>';

  function placeholder(ctx, name, type, idx, text, size, color) {
    const id = ctx.id();
    const ph = '<p:ph type="' + type + '"' + (idx ? ' idx="' + idx + '"' : "") + "/>";
    const lines = String(text).split("\n");
    let paras = "";
    for (const line of lines) {
      const props = ' lang="ko-KR" altLang="en-US"' + (size ? ' sz="' + size * 100 + '"' : "") + ' dirty="0"';
      const inner = color ? fill(color) : "";
      paras += line
        ? "<a:p><a:r><a:rPr" + props + ">" + inner + "</a:rPr><a:t>" + x(line) + "</a:t></a:r></a:p>"
        : "<a:p><a:endParaRPr" + props + "/></a:p>";
    }
    return (
      '<p:sp><p:nvSpPr><p:cNvPr id="' + id + '" name="' + x(name + " " + id) + '"/><p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr><p:nvPr>' + ph + "</p:nvPr></p:nvSpPr><p:spPr/>" +
      "<p:txBody><a:bodyPr><a:normAutofit/></a:bodyPr><a:lstStyle/>" + paras + "</p:txBody></p:sp>"
    );
  }

  function slideXml(shapes) {
    return XML_HEAD + "<p:sld " + NS + "><p:cSld><p:spTree>" + GROUP + shapes + "</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sld>";
  }

  function slideRels(layout, ctx) {
    let out = XML_HEAD + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">';
    out += '<Relationship Id="rId1" Type="' + REL + '/slideLayout" Target="../slideLayouts/slideLayout' + layout + '.xml"/>';
    ctx.links.forEach((target, i) => {
      out += '<Relationship Id="rId' + (i + 2) + '" Type="' + REL + '/hyperlink" Target="' + x(target) + '" TargetMode="External"/>';
    });
    return out + "</Relationships>";
  }

  function titleSlide(doc) {
    const ctx = slideContext();
    const subtitle = [frontValue(doc, "author"), frontValue(doc, "date")].filter(Boolean).join("\n");
    let shapes = placeholder(ctx, "Title", "ctrTitle", 0, doc.title);
    if (subtitle) shapes += placeholder(ctx, "Subtitle", "subTitle", 1, subtitle);
    return { title: doc.title, xml: slideXml(shapes), rels: slideRels(1, ctx) };
  }

  function contentSlide(title, page) {
    const ctx = slideContext();
    let shapes = placeholder(ctx, "Title", "title", 0, title);
    let y = BODY_Y;
    let i = 0;
    while (i < page.length) {
      const unit = page[i];
      if (i) y += gapBetween(page[i - 1], unit);
      if (unit.kind === "text") {
        const paras = [];
        let height = 0;
        while (i < page.length && page[i].kind === "text") {
          paras.push(page[i].paras[0]);
          height += page[i].height;
          i++;
        }
        height -= paras[0].before; // the first paragraph sits flush with the box top
        const avail = Math.max(BODY_Y + BODY_H - y, 40);
        shapes += textShape(ctx, paras, { x: MARGIN_X, y, w: BODY_W, h: Math.min(height, avail) }, avail);
        y += height;
        continue;
      }
      const rect = { x: MARGIN_X, y, w: BODY_W, h: unit.height };
      if (unit.kind === "code") shapes += codeShape(ctx, unit, rect);
      else if (unit.kind === "quote") shapes += quoteShape(ctx, unit, rect);
      else if (unit.kind === "table") shapes += tableShape(ctx, unit, rect);
      else shapes += ruleShape(ctx, rect);
      y += unit.height;
      i++;
    }
    return { title, xml: slideXml(shapes), rels: slideRels(2, ctx) };
  }

  /** The deck as data: one entry per slide, in order. Exposed for tests. */
  function slidesOf(doc) {
    const slides = [titleSlide(doc)];
    const state = { lists: 0 };
    for (const section of sectionsOf(doc)) {
      const pages = paginate(unitsOf(section.blocks, state));
      if (!pages.length) pages.push([]);
      pages.forEach((page, i) => slides.push(contentSlide(i ? section.title + " (" + (i + 1) + ")" : section.title, page)));
    }
    return slides;
  }

  // ----------------------------------------------------- master and layouts

  function levelStyles(sizes, bullets) {
    let out = "";
    sizes.forEach((size, i) => {
      const n = i + 1;
      out += "<a:lvl" + n + 'pPr marL="' + emu(bullets ? (i + 1) * INDENT : 0) + '" indent="' + (bullets ? emu(-INDENT) : "0") + '" algn="l" defTabSz="914400" rtl="0" eaLnBrk="1" latinLnBrk="0" hangingPunct="1">';
      if (bullets) out += '<a:spcBef><a:spcPts val="600"/></a:spcBef><a:buFont typeface="Arial"/><a:buChar char="•"/>';
      out += '<a:defRPr sz="' + size * 100 + '" kern="1200"><a:solidFill><a:schemeClr val="tx1"/></a:solidFill><a:latin typeface="+mn-lt"/><a:ea typeface="+mn-ea"/><a:cs typeface="+mn-cs"/></a:defRPr></a:lvl' + n + "pPr>";
    });
    return out;
  }

  function layoutPlaceholder(id, name, type, idx, rect, bodyAttrs, lstStyle, prompt) {
    return (
      '<p:sp><p:nvSpPr><p:cNvPr id="' + id + '" name="' + name + '"/><p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr><p:nvPr><p:ph type="' + type + '"' + (idx ? ' idx="' + idx + '"' : "") + "/></p:nvPr></p:nvSpPr>" +
      "<p:spPr>" + (rect ? xfrm(rect.x, rect.y, rect.w, rect.h) + '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>' : "") + "</p:spPr>" +
      "<p:txBody><a:bodyPr" + (bodyAttrs || "") + "><a:normAutofit/></a:bodyPr><a:lstStyle>" + (lstStyle || "") + '</a:lstStyle><a:p><a:r><a:rPr lang="en-US" dirty="0"/><a:t>' + prompt + "</a:t></a:r></a:p></p:txBody></p:sp>"
    );
  }

  const TITLE_RECT = { x: MARGIN_X, y: TITLE_Y, w: BODY_W, h: TITLE_H };
  const BODY_RECT = { x: MARGIN_X, y: BODY_Y, w: BODY_W, h: BODY_H };
  const ZERO_INSETS = ' lIns="0" tIns="0" rIns="0" bIns="0"';

  function accentBar(id, rect, color) {
    return (
      '<p:sp><p:nvSpPr><p:cNvPr id="' + id + '" name="Accent ' + id + '"/><p:cNvSpPr/><p:nvPr userDrawn="1"/></p:nvSpPr><p:spPr>' + xfrm(rect.x, rect.y, rect.w, rect.h) +
      '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>' + fill(color) + '<a:ln><a:noFill/></a:ln></p:spPr><p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:endParaRPr lang="en-US" dirty="0"/></a:p></p:txBody></p:sp>'
    );
  }

  function masterXml() {
    const titleStyle = '<a:lvl1pPr algn="l" defTabSz="914400" rtl="0" eaLnBrk="1" latinLnBrk="0" hangingPunct="1"><a:lnSpc><a:spcPct val="90000"/></a:lnSpc><a:spcBef><a:spcPct val="0"/></a:spcBef><a:buNone/>' +
      '<a:defRPr sz="2800" b="1" kern="1200"><a:solidFill><a:schemeClr val="tx1"/></a:solidFill><a:latin typeface="+mj-lt"/><a:ea typeface="+mj-ea"/><a:cs typeface="+mj-cs"/></a:defRPr></a:lvl1pPr>';
    return (
      XML_HEAD + "<p:sldMaster " + NS + '><p:cSld><p:bg><p:bgRef idx="1001"><a:schemeClr val="bg1"/></p:bgRef></p:bg><p:spTree>' + GROUP +
      layoutPlaceholder(2, "Title Placeholder 1", "title", 0, TITLE_RECT, ZERO_INSETS + ' anchor="ctr"', "", "Click to edit Master title style") +
      layoutPlaceholder(3, "Text Placeholder 2", "body", 1, BODY_RECT, ZERO_INSETS, "", "Click to edit Master text styles") +
      '</p:spTree></p:cSld><p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/>' +
      '<p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/><p:sldLayoutId id="2147483650" r:id="rId2"/></p:sldLayoutIdLst>' +
      "<p:txStyles><p:titleStyle>" + titleStyle + "</p:titleStyle><p:bodyStyle>" + levelStyles([18, 18, 16, 16, 16, 16, 16, 16, 16], true) + "</p:bodyStyle><p:otherStyle>" + levelStyles([18, 18, 18, 18, 18, 18, 18, 18, 18], false) + "</p:otherStyle></p:txStyles></p:sldMaster>"
    );
  }

  function layoutXml(kind) {
    let shapes;
    if (kind === "title") {
      shapes =
        accentBar(2, { x: MARGIN_X, y: 196, w: 56, h: 5 }, COLOR.accent) +
        layoutPlaceholder(3, "Title 1", "ctrTitle", 0, { x: MARGIN_X, y: 214, w: BODY_W, h: 130 }, ZERO_INSETS + ' anchor="t"', '<a:lvl1pPr algn="l"><a:defRPr sz="4000" b="1"/></a:lvl1pPr>', "Click to edit Master title style") +
        layoutPlaceholder(4, "Subtitle 2", "subTitle", 1, { x: MARGIN_X, y: 356, w: BODY_W, h: 90 }, ZERO_INSETS,
          '<a:lvl1pPr marL="0" indent="0" algn="l"><a:buNone/><a:defRPr sz="2000"><a:solidFill><a:srgbClr val="' + COLOR.muted + '"/></a:solidFill></a:defRPr></a:lvl1pPr>', "Click to edit Master subtitle style");
    } else {
      shapes =
        layoutPlaceholder(2, "Title 1", "title", 0, null, "", "", "Click to edit Master title style") +
        layoutPlaceholder(3, "Content Placeholder 2", "body", 1, null, "", "", "Click to edit Master text styles") +
        accentBar(4, { x: MARGIN_X, y: RULE_Y, w: BODY_W, h: 1.5 }, COLOR.rule);
    }
    return (
      XML_HEAD + "<p:sldLayout " + NS + ' type="' + (kind === "title" ? "title" : "obj") + '" preserve="1"><p:cSld name="' + (kind === "title" ? "Title Slide" : "Title and Content") + '"><p:spTree>' + GROUP + shapes +
      "</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sldLayout>"
    );
  }

  function themeXml() {
    const font = (tag) => "<" + tag + '><a:latin typeface="' + LATIN + '" panose="020F0502020204030204"/><a:ea typeface="' + EAST_ASIAN + '"/><a:cs typeface=""/></' + tag + ">";
    const color = (name, hex) => "<a:" + name + '><a:srgbClr val="' + hex + '"/></a:' + name + ">";
    const line = (w) => '<a:ln w="' + w + '" cap="flat" cmpd="sng" algn="ctr"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:prstDash val="solid"/><a:miter lim="800000"/></a:ln>';
    const gradient = (a, b) =>
      '<a:gradFill rotWithShape="1"><a:gsLst><a:gs pos="0"><a:schemeClr val="phClr">' + a + '</a:schemeClr></a:gs><a:gs pos="100000"><a:schemeClr val="phClr">' + b + '</a:schemeClr></a:gs></a:gsLst><a:lin ang="5400000" scaled="0"/></a:gradFill>';
    const solid = '<a:solidFill><a:schemeClr val="phClr"/></a:solidFill>';
    const effect = "<a:effectStyle><a:effectLst/></a:effectStyle>";
    return (
      XML_HEAD + '<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" name="Kissmark"><a:themeElements><a:clrScheme name="Kissmark">' +
      '<a:dk1><a:sysClr val="windowText" lastClr="000000"/></a:dk1><a:lt1><a:sysClr val="window" lastClr="FFFFFF"/></a:lt1>' +
      color("dk2", "1F2328") + color("lt2", "F6F8FA") + color("accent1", "2F6FEB") + color("accent2", "1A7F37") + color("accent3", "9A6700") + color("accent4", "8250DF") +
      color("accent5", "CF222E") + color("accent6", "57606A") + color("hlink", "0969DA") + color("folHlink", "8250DF") +
      '</a:clrScheme><a:fontScheme name="Kissmark">' + font("a:majorFont") + font("a:minorFont") + '</a:fontScheme><a:fmtScheme name="Kissmark">' +
      "<a:fillStyleLst>" + solid + gradient('<a:lumMod val="110000"/><a:satMod val="105000"/><a:tint val="67000"/>', '<a:lumMod val="105000"/><a:satMod val="109000"/><a:tint val="81000"/>') +
      gradient('<a:satMod val="103000"/><a:lumMod val="102000"/><a:tint val="94000"/>', '<a:lumMod val="99000"/><a:satMod val="120000"/><a:shade val="78000"/>') + "</a:fillStyleLst>" +
      "<a:lnStyleLst>" + line(6350) + line(12700) + line(19050) + "</a:lnStyleLst>" +
      "<a:effectStyleLst>" + effect + effect + effect + "</a:effectStyleLst>" +
      "<a:bgFillStyleLst>" + solid + '<a:solidFill><a:schemeClr val="phClr"><a:tint val="95000"/><a:satMod val="170000"/></a:schemeClr></a:solidFill>' +
      gradient('<a:tint val="93000"/><a:satMod val="150000"/><a:shade val="98000"/><a:lumMod val="102000"/>', '<a:shade val="63000"/><a:satMod val="120000"/>') + "</a:bgFillStyleLst>" +
      "</a:fmtScheme></a:themeElements><a:objectDefaults/><a:extraClrSchemeLst/></a:theme>"
    );
  }

  // ---------------------------------------------------------------- package

  const PKG_REL = "http://schemas.openxmlformats.org/package/2006/relationships";
  const CT = "application/vnd.openxmlformats-officedocument.presentationml.";

  function relationships(items) {
    return XML_HEAD + '<Relationships xmlns="' + PKG_REL + '">' + items.map((r, i) => '<Relationship Id="rId' + (i + 1) + '" Type="' + r[0] + '" Target="' + r[1] + '"/>').join("") + "</Relationships>";
  }

  function isoDate(value) {
    if (!value) return "";
    const date = value instanceof Date ? value : new Date(value);
    return isNaN(date.getTime()) ? "" : date.toISOString().replace(/\.\d+Z$/, "Z");
  }

  /**
   * @param doc the document model from `KissmarkExport.parseMarkdown`
   * @param {{ date?: Date | string }} [options] `date` stamps the file; left out, the output is byte-for-byte reproducible
   * @returns {Uint8Array} the .pptx file
   */
  function writePptx(doc, options) {
    const opts = options || {};
    const slides = slidesOf(doc);
    const count = slides.length;
    const stamp = isoDate(opts.date);

    let types = XML_HEAD + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>';
    const override = (name, type) => (types += '<Override PartName="' + name + '" ContentType="' + type + '"/>');
    override("/ppt/presentation.xml", CT + "presentation.main+xml");
    override("/ppt/slideMasters/slideMaster1.xml", CT + "slideMaster+xml");
    override("/ppt/slideLayouts/slideLayout1.xml", CT + "slideLayout+xml");
    override("/ppt/slideLayouts/slideLayout2.xml", CT + "slideLayout+xml");
    for (let i = 1; i <= count; i++) override("/ppt/slides/slide" + i + ".xml", CT + "slide+xml");
    override("/ppt/presProps.xml", CT + "presProps+xml");
    override("/ppt/viewProps.xml", CT + "viewProps+xml");
    override("/ppt/theme/theme1.xml", "application/vnd.openxmlformats-officedocument.theme+xml");
    override("/ppt/tableStyles.xml", CT + "tableStyles+xml");
    override("/docProps/core.xml", "application/vnd.openxmlformats-package.core-properties+xml");
    override("/docProps/app.xml", "application/vnd.openxmlformats-officedocument.extended-properties+xml");
    types += "</Types>";

    const rootRels = relationships([
      [REL + "/officeDocument", "ppt/presentation.xml"],
      ["http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties", "docProps/core.xml"],
      [REL + "/extended-properties", "docProps/app.xml"],
    ]);

    const dates = stamp ? '<dcterms:created xsi:type="dcterms:W3CDTF">' + stamp + '</dcterms:created><dcterms:modified xsi:type="dcterms:W3CDTF">' + stamp + "</dcterms:modified>" : "";
    const core =
      XML_HEAD + '<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:dcmitype="http://purl.org/dc/dcmitype/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">' +
      "<dc:title>" + x(doc.title) + "</dc:title><dc:creator>" + x(frontValue(doc, "author") || "Kissmark") + "</dc:creator><cp:lastModifiedBy>Kissmark</cp:lastModifiedBy>" + dates + "</cp:coreProperties>";

    const titles = slides.map((s) => "<vt:lpstr>" + x(s.title) + "</vt:lpstr>").join("");
    const app =
      XML_HEAD + '<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties" xmlns:vt="http://schemas.openxmlformats.org/officeDocument/2006/docPropsVTypes">' +
      "<TotalTime>0</TotalTime><Words>0</Words><Application>Kissmark</Application><PresentationFormat>Widescreen</PresentationFormat><Paragraphs>0</Paragraphs><Slides>" + count + "</Slides><Notes>0</Notes><HiddenSlides>0</HiddenSlides><MMClips>0</MMClips><ScaleCrop>false</ScaleCrop>" +
      '<HeadingPairs><vt:vector size="2" baseType="variant"><vt:variant><vt:lpstr>Slide Titles</vt:lpstr></vt:variant><vt:variant><vt:i4>' + count + "</vt:i4></vt:variant></vt:vector></HeadingPairs>" +
      '<TitlesOfParts><vt:vector size="' + count + '" baseType="lpstr">' + titles + "</vt:vector></TitlesOfParts><LinksUpToDate>false</LinksUpToDate><SharedDoc>false</SharedDoc><HyperlinksChanged>false</HyperlinksChanged><AppVersion>16.0000</AppVersion></Properties>";

    let slideIds = "";
    const presRels = [[REL + "/slideMaster", "slideMasters/slideMaster1.xml"]];
    for (let i = 1; i <= count; i++) {
      slideIds += '<p:sldId id="' + (255 + i) + '" r:id="rId' + (i + 1) + '"/>';
      presRels.push([REL + "/slide", "slides/slide" + i + ".xml"]);
    }
    presRels.push([REL + "/presProps", "presProps.xml"], [REL + "/viewProps", "viewProps.xml"], [REL + "/theme", "theme/theme1.xml"], [REL + "/tableStyles", "tableStyles.xml"]);
    const presentation =
      XML_HEAD + "<p:presentation " + NS + ' saveSubsetFonts="1"><p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst><p:sldIdLst>' + slideIds + "</p:sldIdLst>" +
      '<p:sldSz cx="12192000" cy="6858000"/><p:notesSz cx="6858000" cy="9144000"/><p:defaultTextStyle><a:defPPr><a:defRPr lang="ko-KR"/></a:defPPr>' + levelStyles([18, 18, 18, 18, 18, 18, 18, 18, 18], false) + "</p:defaultTextStyle></p:presentation>";

    const layoutRels = relationships([[REL + "/slideMaster", "../slideMasters/slideMaster1.xml"]]);
    const entries = [
      { name: "[Content_Types].xml", data: types },
      { name: "_rels/.rels", data: rootRels },
      { name: "docProps/core.xml", data: core },
      { name: "docProps/app.xml", data: app },
      { name: "ppt/presentation.xml", data: presentation },
      { name: "ppt/_rels/presentation.xml.rels", data: relationships(presRels) },
      { name: "ppt/presProps.xml", data: XML_HEAD + "<p:presentationPr " + NS + "/>" },
      { name: "ppt/viewProps.xml", data: XML_HEAD + "<p:viewPr " + NS + '><p:normalViewPr><p:restoredLeft sz="15620"/><p:restoredTop sz="94660"/></p:normalViewPr><p:slideViewPr><p:cSldViewPr><p:cViewPr varScale="1"><p:scale><a:sx n="100" d="100"/><a:sy n="100" d="100"/></p:scale><p:origin x="0" y="0"/></p:cViewPr><p:guideLst/></p:cSldViewPr></p:slideViewPr><p:notesTextViewPr><p:cViewPr><p:scale><a:sx n="1" d="1"/><a:sy n="1" d="1"/></p:scale><p:origin x="0" y="0"/></p:cViewPr></p:notesTextViewPr><p:gridSpacing cx="76200" cy="76200"/></p:viewPr>' },
      { name: "ppt/tableStyles.xml", data: XML_HEAD + '<a:tblStyleLst xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" def="{5C22544A-7EE6-4342-B048-85BDC9FD1C3A}"/>' },
      { name: "ppt/theme/theme1.xml", data: themeXml() },
      { name: "ppt/slideMasters/slideMaster1.xml", data: masterXml() },
      { name: "ppt/slideMasters/_rels/slideMaster1.xml.rels", data: relationships([[REL + "/slideLayout", "../slideLayouts/slideLayout1.xml"], [REL + "/slideLayout", "../slideLayouts/slideLayout2.xml"], [REL + "/theme", "../theme/theme1.xml"]]) },
      { name: "ppt/slideLayouts/slideLayout1.xml", data: layoutXml("title") },
      { name: "ppt/slideLayouts/_rels/slideLayout1.xml.rels", data: layoutRels },
      { name: "ppt/slideLayouts/slideLayout2.xml", data: layoutXml("content") },
      { name: "ppt/slideLayouts/_rels/slideLayout2.xml.rels", data: layoutRels },
    ];
    slides.forEach((slide, i) => {
      entries.push({ name: "ppt/slides/slide" + (i + 1) + ".xml", data: slide.xml });
      entries.push({ name: "ppt/slides/_rels/slide" + (i + 1) + ".xml.rels", data: slide.rels });
    });
    const when = opts.date instanceof Date && !isNaN(opts.date.getTime()) ? opts.date : undefined;
    return K.zip(entries, when);
  }

  K.writers = K.writers || {};
  K.writers.pptx = writePptx;
  K.pptx = { slides: (doc) => slidesOf(doc).map((s) => s.title) };
})(typeof globalThis !== "undefined" ? globalThis : this);
