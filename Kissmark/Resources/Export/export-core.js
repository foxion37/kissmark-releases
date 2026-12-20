/*
 * Kissmark export core: Markdown → document model, plus the small helpers every
 * writer shares (runs, XML escaping, UTF-8, CRC-32, ZIP, base64).
 *
 * Plain script, no imports and no dependencies: the Mac export page and the
 * Windows shell load these files with <script> tags in order (core first), and
 * Node tests run them with `vm`. Each file adds to `globalThis.KissmarkExport`.
 *
 * Document model (what the writers consume):
 *   Doc    = { title, frontmatter: [{ key, value }], blocks: Block[] }
 *   Block  = { type: "heading", level, inlines }
 *          | { type: "paragraph", inlines }
 *          | { type: "code", lang, text }
 *          | { type: "list", ordered, start, items: [{ checked: null|true|false, blocks }] }
 *          | { type: "quote", blocks }
 *          | { type: "callout", kind, title: Inline[], blocks }
 *          | { type: "table", align: (null|"left"|"center"|"right")[], header: Inline[][], rows: Inline[][][] }
 *          | { type: "hr" }
 *          | { type: "html", text }
 *   Inline = { type: "text", text } | { type: "break" }
 *          | { type: "strong"|"em"|"del", children }
 *          | { type: "code", text }
 *          | { type: "link", href, children }
 *          | { type: "image", src, alt }
 *
 * The parser covers the Markdown agents write (CommonMark blocks and inlines,
 * GFM tables, task lists, strikethrough and autolinks, Obsidian callouts). It is
 * not a full CommonMark implementation; anything it does not recognise stays
 * text, so no content is ever dropped.
 */
(function (root) {
  "use strict";
  const K = root.KissmarkExport || (root.KissmarkExport = {});

  // ---------------------------------------------------------------- blocks

  const FENCE = /^( {0,3})(`{3,}|~{3,})[ \t]*([^\s`]*)[^`]*$/;
  const ATX = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?(?:[ \t]+#+)?[ \t]*$/;
  const HR = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
  const QUOTE = /^ {0,3}> ?/;
  const BULLET = /^( {0,3})([-+*])([ \t]+|$)/;
  const ORDERED = /^( {0,3})(\d{1,9})([.)])([ \t]+|$)/;
  const SETEXT = /^ {0,3}(=+|-+)[ \t]*$/;
  const TABLE_DELIM = /^[ \t]*\|?[ \t]*:?-+:?[ \t]*(\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*$/;
  const HTML_BLOCK = /^ {0,3}<(?:!--|\/?(?:address|article|aside|blockquote|details|dialog|div|dl|fieldset|figcaption|figure|footer|form|h[1-6]|header|hr|iframe|main|nav|ol|p|pre|section|summary|table|tbody|td|tfoot|th|thead|tr|ul|script|style)\b)/i;
  const LINK_DEF = /^ {0,3}\[([^\]]+)\]:[ \t]*<?(\S+?)>?(?:[ \t]+(?:"[^"]*"|'[^']*'|\([^)]*\)))?[ \t]*$/;
  const CALLOUT = /^\[!([A-Za-z][A-Za-z0-9_-]*)\][+-]?[ \t]*/;
  const KEY_VALUE = /^([^\s:][^\s:]*):[ \t]?(.*)$/;

  /** Leading indentation width, tabs to the next multiple of 4. */
  function indentOf(line) {
    let width = 0;
    for (const ch of line) {
      if (ch === " ") width++;
      else if (ch === "\t") width += 4 - (width % 4);
      else break;
    }
    return width;
  }

  /** Removes up to `n` columns of indentation. */
  function dedent(line, n) {
    let width = 0;
    let i = 0;
    while (i < line.length && width < n) {
      const ch = line[i];
      if (ch === " ") width++;
      else if (ch === "\t") {
        const step = 4 - (width % 4);
        if (width + step > n) return " ".repeat(width + step - n) + line.slice(i + 1);
        width += step;
      } else break;
      i++;
    }
    return line.slice(i);
  }

  const isBlank = (line) => /^[ \t]*$/.test(line);

  function listMarker(line) {
    let m = BULLET.exec(line);
    if (m) {
      return { ordered: false, char: m[2], start: 1, indent: m[1].length, markerWidth: m[1].length + 1, spaces: m[3], empty: m[3] === "" };
    }
    m = ORDERED.exec(line);
    if (m) {
      return { ordered: true, char: m[3], start: parseInt(m[2], 10), indent: m[1].length, markerWidth: m[1].length + m[2].length + 1, spaces: m[4], empty: m[4] === "" };
    }
    return null;
  }

  /** Whether `line` starts a block that interrupts a paragraph. */
  function interruptsParagraph(line) {
    if (FENCE.test(line) || ATX.test(line) || HR.test(line) || QUOTE.test(line) || HTML_BLOCK.test(line)) return true;
    const marker = listMarker(line);
    if (marker && !marker.empty && (!marker.ordered || marker.start === 1)) return true;
    return false;
  }

  function splitCells(line) {
    let text = line.trim();
    if (text.startsWith("|")) text = text.slice(1);
    if (text.endsWith("|") && !text.endsWith("\\|")) text = text.slice(0, -1);
    const cells = [];
    let current = "";
    let inCode = 0;
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (ch === "\\" && text[i + 1] === "|") {
        current += "|";
        i++;
      } else if (ch === "`") {
        let run = 1;
        while (text[i + run] === "`") run++;
        inCode = inCode === run ? 0 : inCode || run;
        current += text.slice(i, i + run);
        i += run - 1;
      } else if (ch === "|" && !inCode) {
        cells.push(current.trim());
        current = "";
      } else current += ch;
    }
    cells.push(current.trim());
    return cells;
  }

  function parseBlocks(lines, ctx) {
    const blocks = [];
    let i = 0;
    while (i < lines.length) {
      const line = lines[i];
      if (isBlank(line)) {
        i++;
        continue;
      }

      // Fenced code.
      let m = FENCE.exec(line);
      if (m) {
        const indent = m[1].length;
        const fence = m[2];
        const lang = m[3] || "";
        const body = [];
        i++;
        while (i < lines.length) {
          const close = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(lines[i]);
          if (close && close[1][0] === fence[0] && close[1].length >= fence.length) {
            i++;
            break;
          }
          body.push(dedent(lines[i], indent));
          i++;
        }
        blocks.push({ type: "code", lang, text: body.join("\n") });
        continue;
      }

      // Indented code (never inside a paragraph: paragraphs consume their lines).
      if (indentOf(line) >= 4) {
        const body = [];
        while (i < lines.length && (indentOf(lines[i]) >= 4 || isBlank(lines[i]))) {
          body.push(dedent(lines[i], 4));
          i++;
        }
        while (body.length && isBlank(body[body.length - 1])) body.pop();
        blocks.push({ type: "code", lang: "", text: body.join("\n") });
        continue;
      }

      m = ATX.exec(line);
      if (m) {
        blocks.push({ type: "heading", level: m[1].length, inlines: parseInlines(m[2] || "", ctx) });
        i++;
        continue;
      }

      if (HR.test(line)) {
        blocks.push({ type: "hr" });
        i++;
        continue;
      }

      if (QUOTE.test(line)) {
        const inner = [];
        while (i < lines.length) {
          if (QUOTE.test(lines[i])) {
            inner.push(lines[i].replace(QUOTE, ""));
            i++;
          } else if (!isBlank(lines[i]) && inner.length && !isBlank(inner[inner.length - 1]) && !interruptsParagraph(lines[i])) {
            inner.push(lines[i]); // lazy continuation
            i++;
          } else break;
        }
        blocks.push(quoteBlock(inner, ctx));
        continue;
      }

      if (HTML_BLOCK.test(line)) {
        const body = [];
        while (i < lines.length && !isBlank(lines[i])) {
          body.push(lines[i]);
          i++;
        }
        blocks.push({ type: "html", text: body.join("\n") });
        continue;
      }

      const marker = listMarker(line);
      if (marker) {
        const result = parseList(lines, i, marker, ctx);
        blocks.push(result.block);
        i = result.next;
        continue;
      }

      // Table: a header row, then a delimiter row with the same cell count.
      if (line.includes("|") && i + 1 < lines.length && TABLE_DELIM.test(lines[i + 1]) && lines[i + 1].includes("-")) {
        const header = splitCells(line);
        const delims = splitCells(lines[i + 1]);
        if (delims.length === header.length && delims.every((d) => /^:?-+:?$/.test(d))) {
          const align = delims.map((d) => (d.startsWith(":") && d.endsWith(":") ? "center" : d.endsWith(":") ? "right" : d.startsWith(":") ? "left" : null));
          i += 2;
          const rows = [];
          while (i < lines.length && !isBlank(lines[i]) && lines[i].includes("|") && !interruptsParagraph(lines[i])) {
            const cells = splitCells(lines[i]);
            const row = header.map((_, c) => parseInlines(cells[c] ?? "", ctx));
            rows.push(row);
            i++;
          }
          blocks.push({ type: "table", align, header: header.map((h) => parseInlines(h, ctx)), rows });
          continue;
        }
      }

      // Paragraph (with setext heading and link definitions).
      const para = [];
      while (i < lines.length && !isBlank(lines[i])) {
        if (para.length) {
          const setext = SETEXT.exec(lines[i]);
          if (setext) {
            blocks.push({ type: "heading", level: setext[1][0] === "=" ? 1 : 2, inlines: parseInlines(para.join("\n").trim(), ctx) });
            para.length = 0;
            i++;
            break;
          }
          if (interruptsParagraph(lines[i])) break;
        }
        para.push(lines[i].replace(/^[ \t]+/, ""));
        i++;
      }
      // Link reference definitions are already collected; drop their lines.
      const kept = para.filter((l) => !LINK_DEF.test(l));
      if (kept.length) blocks.push({ type: "paragraph", inlines: parseInlines(kept.join("\n"), ctx) });
    }
    return blocks;
  }

  function quoteBlock(inner, ctx) {
    const first = inner.findIndex((l) => !isBlank(l));
    const callout = first >= 0 ? CALLOUT.exec(inner[first]) : null;
    if (!callout) return { type: "quote", blocks: parseBlocks(inner, ctx) };
    const title = inner[first].slice(callout[0].length);
    const rest = inner.slice(first + 1);
    return {
      type: "callout",
      kind: callout[1].toLowerCase(),
      title: parseInlines(title, ctx),
      blocks: parseBlocks(rest, ctx),
    };
  }

  function parseList(lines, start, first, ctx) {
    const ordered = first.ordered;
    const items = [];
    let i = start;
    let marker = first;
    while (i < lines.length && marker && marker.ordered === ordered && marker.char === first.char) {
      const spaces = marker.spaces.replace(/\t/g, "    ").length;
      const contentIndent = marker.empty || spaces > 4 ? marker.markerWidth + 1 : marker.markerWidth + spaces;
      const itemLines = [lines[i].slice(marker.markerWidth + marker.spaces.length)];
      if (spaces > 4 && !marker.empty) itemLines[0] = " ".repeat(spaces - 1) + itemLines[0];
      i++;
      while (i < lines.length) {
        const line = lines[i];
        if (isBlank(line)) {
          // A blank line continues the item only if indented content follows.
          let j = i;
          while (j < lines.length && isBlank(lines[j])) j++;
          if (j < lines.length && indentOf(lines[j]) >= contentIndent) {
            for (; i < j; i++) itemLines.push("");
            continue;
          }
          break;
        }
        if (indentOf(line) >= contentIndent) {
          itemLines.push(dedent(line, contentIndent));
          i++;
          continue;
        }
        // Lazy paragraph continuation.
        const last = itemLines[itemLines.length - 1];
        if (!isBlank(last) && !listMarker(line) && !interruptsParagraph(line) && !FENCE.test(last)) {
          itemLines.push(line.trim());
          i++;
          continue;
        }
        break;
      }
      let checked = null;
      const task = /^\[([ xX])\][ \t]+/.exec(itemLines[0]);
      if (task) {
        checked = task[1] !== " ";
        itemLines[0] = itemLines[0].slice(task[0].length);
      }
      items.push({ checked, blocks: parseBlocks(itemLines, ctx) });
      // Skip blank lines between items of the same list.
      let j = i;
      while (j < lines.length && isBlank(lines[j])) j++;
      const next = j < lines.length ? listMarker(lines[j]) : null;
      if (next && next.ordered === ordered && next.char === first.char && next.indent < contentIndent) {
        i = j;
        marker = next;
      } else marker = null;
    }
    return { block: { type: "list", ordered, start: first.start, items }, next: i };
  }

  // --------------------------------------------------------------- inlines

  const INLINE_TAGS = /^(?:a|abbr|b|bdi|bdo|br|cite|code|data|del|dfn|em|font|i|img|ins|kbd|mark|q|rp|rt|ruby|s|samp|small|span|strike|strong|sub|sup|time|tt|u|var|wbr)$/i;
  const PUNCT = /[!-/:-@[-`{-~\u2000-\u206F\u3000-\u303F]/;
  const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: "\u00a0", copy: "©", reg: "®", hellip: "…", mdash: "—", ndash: "–", middot: "·" };

  function decodeEntities(text) {
    return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (all, name) => {
      if (name[0] === "#") {
        const code = name[1] === "x" || name[1] === "X" ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
        return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : all;
      }
      return Object.prototype.hasOwnProperty.call(ENTITIES, name.toLowerCase()) ? ENTITIES[name.toLowerCase()] : all;
    });
  }

  /** Finds the `)` closing a link destination starting at `i` (just after `(`). */
  function linkTail(text, i) {
    let j = i;
    while (text[j] === " " || text[j] === "\n") j++;
    let href = "";
    if (text[j] === "<") {
      const end = text.indexOf(">", j);
      if (end < 0) return null;
      href = text.slice(j + 1, end);
      j = end + 1;
    } else {
      let depth = 0;
      const startHref = j;
      while (j < text.length) {
        const ch = text[j];
        if (ch === "\\" && j + 1 < text.length) {
          j += 2;
          continue;
        }
        if (ch === "(") depth++;
        else if (ch === ")") {
          if (depth === 0) break;
          depth--;
        } else if (ch === " " || ch === "\n") break;
        j++;
      }
      href = text.slice(startHref, j);
    }
    while (text[j] === " " || text[j] === "\n") j++;
    if (text[j] === '"' || text[j] === "'" || text[j] === "(") {
      const close = text[j] === "(" ? ")" : text[j];
      const end = text.indexOf(close, j + 1);
      if (end < 0) return null;
      j = end + 1;
      while (text[j] === " " || text[j] === "\n") j++;
    }
    if (text[j] !== ")") return null;
    return { href: href.replace(/\\([!-/:-@[-`{-~])/g, "$1"), end: j + 1 };
  }

  /** The `]` matching the `[` at `i`, honoring nesting, escapes and code spans. */
  function closingBracket(text, i) {
    let depth = 0;
    for (let j = i; j < text.length; j++) {
      const ch = text[j];
      if (ch === "\\") {
        j++;
        continue;
      }
      if (ch === "`") {
        let run = 1;
        while (text[j + run] === "`") run++;
        const close = text.indexOf("`".repeat(run), j + run);
        if (close > 0) {
          j = close + run - 1;
          continue;
        }
      }
      if (ch === "[") depth++;
      else if (ch === "]") {
        depth--;
        if (depth === 0) return j;
      }
    }
    return -1;
  }

  /**
   * Inline parse: first a token list of text, atoms (code, links, images,
   * breaks) and emphasis delimiter runs, then the delimiters are matched.
   */
  function parseInlines(text, ctx) {
    const tokens = [];
    let buffer = "";
    const flush = () => {
      if (buffer) tokens.push({ kind: "text", text: decodeEntities(buffer) });
      buffer = "";
    };
    let i = 0;
    while (i < text.length) {
      const ch = text[i];

      if (ch === "\\") {
        const next = text[i + 1];
        if (next === "\n") {
          flush();
          tokens.push({ kind: "atom", node: { type: "break" } });
          i += 2;
          continue;
        }
        if (next !== undefined && PUNCT.test(next)) {
          buffer += next;
          i += 2;
          continue;
        }
      }

      if (ch === "\n") {
        const hard = / {2,}$/.test(buffer);
        buffer = buffer.replace(/[ \t]+$/, "");
        if (hard) {
          flush();
          tokens.push({ kind: "atom", node: { type: "break" } });
        } else buffer += " ";
        i++;
        continue;
      }

      if (ch === "`") {
        let run = 1;
        while (text[i + run] === "`") run++;
        let search = i + run;
        let close = -1;
        while (search < text.length) {
          const at = text.indexOf("`".repeat(run), search);
          if (at < 0) break;
          if (text[at + run] !== "`" && text[at - 1] !== "`") {
            close = at;
            break;
          }
          search = at + 1;
        }
        if (close > 0) {
          flush();
          let code = text.slice(i + run, close).replace(/\n/g, " ");
          if (/^ .* $/.test(code) && code.trim()) code = code.slice(1, -1);
          tokens.push({ kind: "atom", node: { type: "code", text: code } });
          i = close + run;
          continue;
        }
        buffer += "`".repeat(run);
        i += run;
        continue;
      }

      if (ch === "!" && text[i + 1] === "[") {
        const close = closingBracket(text, i + 1);
        if (close > 0 && text[close + 1] === "(") {
          const tail = linkTail(text, close + 2);
          if (tail) {
            flush();
            tokens.push({ kind: "atom", node: { type: "image", src: tail.href, alt: plainText(parseInlines(text.slice(i + 2, close), ctx)) } });
            i = tail.end;
            continue;
          }
        }
      }

      if (ch === "[") {
        const close = closingBracket(text, i);
        if (close > 0) {
          const label = text.slice(i + 1, close);
          let href = null;
          let end = close + 1;
          if (text[close + 1] === "(") {
            const tail = linkTail(text, close + 2);
            if (tail) {
              href = tail.href;
              end = tail.end;
            }
          } else {
            const ref = /^\[([^\]]*)\]/.exec(text.slice(close + 1));
            const key = (ref && ref[1] ? ref[1] : label).trim().toLowerCase().replace(/\s+/g, " ");
            if (ctx.refs[key] !== undefined) {
              href = ctx.refs[key];
              end = ref ? close + 1 + ref[0].length : close + 1;
            }
          }
          if (href !== null && !/^\s*\[[ xX]\]\s*$/.test("[" + label + "]")) {
            flush();
            tokens.push({ kind: "atom", node: { type: "link", href, children: parseInlines(label, ctx) } });
            i = end;
            continue;
          }
        }
      }

      if (ch === "<") {
        const auto = /^<((?:https?|mailto|ftp):[^\s<>]+|[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+)>/i.exec(text.slice(i));
        if (auto) {
          flush();
          const href = /^[^:]+@/.test(auto[1]) && !/^mailto:/i.test(auto[1]) ? "mailto:" + auto[1] : auto[1];
          tokens.push({ kind: "atom", node: { type: "link", href, children: [{ type: "text", text: auto[1] }] } });
          i += auto[0].length;
          continue;
        }
        const tag = /^<\/?([a-z][a-z0-9-]*)(?:\s[^<>]*)?\/?>|^<!--[\s\S]*?-->/i.exec(text.slice(i));
        // Only real inline HTML is dropped; `Array<String>` or `<placeholder>` stays text.
        if (tag && (!tag[1] || INLINE_TAGS.test(tag[1]))) {
          if (tag[1] && tag[1].toLowerCase() === "br") {
            flush();
            tokens.push({ kind: "atom", node: { type: "break" } });
          }
          i += tag[0].length; // other inline HTML tags are dropped; their text stays
          continue;
        }
      }

      if ((ch === "h" || ch === "w") && (i === 0 || /[\s(*_~]/.test(text[i - 1]))) {
        const url = /^(?:https?:\/\/|www\.)[^\s<]*[^\s<?!.,:*_~'")\]]/.exec(text.slice(i));
        if (url) {
          let value = url[0];
          // Balance a trailing ) the GFM way.
          while (value.endsWith(")") && (value.match(/\(/g) || []).length < (value.match(/\)/g) || []).length) value = value.slice(0, -1);
          flush();
          const href = value.startsWith("www.") ? "http://" + value : value;
          tokens.push({ kind: "atom", node: { type: "link", href, children: [{ type: "text", text: value }] } });
          i += value.length;
          continue;
        }
      }

      if (ch === "*" || ch === "_" || ch === "~") {
        let run = 1;
        while (text[i + run] === ch) run++;
        const before = i === 0 ? " " : text[i - 1];
        const after = i + run >= text.length ? " " : text[i + run];
        const ws = (c) => /\s/.test(c);
        const pu = (c) => PUNCT.test(c);
        const left = !ws(after) && (!pu(after) || ws(before) || pu(before));
        const right = !ws(before) && (!pu(before) || ws(after) || pu(after));
        let canOpen = left;
        let canClose = right;
        if (ch === "_") {
          canOpen = left && (!right || pu(before));
          canClose = right && (!left || pu(after));
        }
        if (ch === "~" && run > 2) {
          buffer += text.slice(i, i + run);
          i += run;
          continue;
        }
        flush();
        tokens.push({ kind: "delim", char: ch, count: run, origCount: run, canOpen, canClose });
        i += run;
        continue;
      }

      buffer += ch;
      i++;
    }
    flush();
    return buildInlines(tokens);
  }

  /** Matches delimiter runs (CommonMark "process emphasis", simplified). */
  function buildInlines(tokens) {
    // Each token becomes a node slot; emphasis wraps a range of slots.
    const items = tokens.map((t) => (t.kind === "delim" ? { ...t } : { kind: "node", node: t.kind === "text" ? { type: "text", text: t.text } : t.node }));
    let c = 0;
    while (c < items.length) {
      const closer = items[c];
      if (closer.kind !== "delim" || !closer.canClose || closer.count === 0) {
        c++;
        continue;
      }
      let o = c - 1;
      let found = -1;
      while (o >= 0) {
        const opener = items[o];
        if (opener.kind === "delim" && opener.char === closer.char && opener.canOpen && opener.count > 0) {
          const oddMatch = (opener.canClose || closer.canOpen) && closer.char !== "~" && (opener.origCount + closer.origCount) % 3 === 0 && (opener.origCount % 3 !== 0 || closer.origCount % 3 !== 0);
          const tildeMismatch = closer.char === "~" && opener.count !== closer.count;
          if (!oddMatch && !tildeMismatch) {
            found = o;
            break;
          }
        }
        o--;
      }
      if (found < 0) {
        if (!closer.canOpen) closer.canClose = false;
        c++;
        continue;
      }
      const opener = items[found];
      const use = closer.char === "~" ? closer.count : opener.count >= 2 && closer.count >= 2 ? 2 : 1;
      const type = closer.char === "~" ? "del" : use === 2 ? "strong" : "em";
      const inner = items.slice(found + 1, c);
      const children = inner.map(toNode).flat();
      opener.count -= use;
      closer.count -= use;
      const wrapped = { kind: "node", node: { type, children: mergeText(children) } };
      items.splice(found + 1, c - found - 1, wrapped);
      c = found + 2;
      if (opener.count === 0) {
        items.splice(found, 1);
        c--;
      }
      if (closer.count === 0) {
        items.splice(c, 1);
      }
    }
    return mergeText(items.map(toNode).flat());
  }

  function toNode(item) {
    if (item.kind === "node") return [item.node];
    return item.count > 0 ? [{ type: "text", text: item.char.repeat(item.count) }] : [];
  }

  function mergeText(nodes) {
    const out = [];
    for (const node of nodes) {
      const last = out[out.length - 1];
      if (node.type === "text" && last && last.type === "text") last.text += node.text;
      else if (node.type !== "text" || node.text !== "") out.push(node.type === "text" ? { type: "text", text: node.text } : node);
    }
    return out;
  }

  /** Plain text of inline nodes (images by their alt text). */
  function plainText(inlines) {
    let out = "";
    for (const node of inlines || []) {
      if (node.type === "text" || node.type === "code") out += node.text;
      else if (node.type === "break") out += "\n";
      else if (node.type === "image") out += node.alt;
      else if (node.children) out += plainText(node.children);
    }
    return out;
  }

  /**
   * Flattens inlines into styled runs, the shape DOCX, PPTX, HWPX and Notion
   * all want: { text, bold, italic, strike, code, href, image, break }.
   * An image becomes a run with `image: { src, alt }` and its alt text.
   */
  function runs(inlines, style) {
    const base = style || { bold: false, italic: false, strike: false, code: false, href: null };
    const out = [];
    for (const node of inlines || []) {
      switch (node.type) {
        case "text":
          out.push({ ...base, text: node.text });
          break;
        case "break":
          out.push({ ...base, text: "", break: true });
          break;
        case "code":
          out.push({ ...base, code: true, text: node.text });
          break;
        case "strong":
          out.push(...runs(node.children, { ...base, bold: true }));
          break;
        case "em":
          out.push(...runs(node.children, { ...base, italic: true }));
          break;
        case "del":
          out.push(...runs(node.children, { ...base, strike: true }));
          break;
        case "link":
          out.push(...runs(node.children, { ...base, href: node.href }));
          break;
        case "image":
          out.push({ ...base, text: node.alt || node.src, image: { src: node.src, alt: node.alt } });
          break;
      }
    }
    return out;
  }

  // ------------------------------------------------------------ document

  function splitFrontmatter(text) {
    const m = /^---[ \t]*\n([\s\S]*?)\n(?:---|\.\.\.)[ \t]*(?:\n|$)/.exec(text);
    if (!m) return { rows: [], body: text };
    const lines = m[1].split("\n");
    if (!lines.some((l) => KEY_VALUE.test(l))) return { rows: [], body: text };
    const rows = [];
    for (const line of lines) {
      const kv = KEY_VALUE.exec(line);
      if (kv) rows.push({ key: kv[1], value: kv[2].trim() });
      else if (line.trim() && rows.length) rows[rows.length - 1].value += (rows[rows.length - 1].value ? " " : "") + line.trim();
    }
    return { rows, body: text.slice(m[0].length) };
  }

  /**
   * @param {string} markdown the Document's text, frontmatter included
   * @param {{ title?: string }} [options]
   * @returns the document model described at the top of this file
   */
  function parseMarkdown(markdown, options) {
    let text = String(markdown == null ? "" : markdown);
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    text = text.replace(/\r\n?/g, "\n");
    const front = splitFrontmatter(text);
    const lines = front.body.split("\n");
    const ctx = { refs: {} };
    for (const line of lines) {
      const def = LINK_DEF.exec(line);
      if (def) {
        const key = def[1].trim().toLowerCase().replace(/\s+/g, " ");
        if (ctx.refs[key] === undefined) ctx.refs[key] = def[2];
      }
    }
    const blocks = parseBlocks(lines, ctx);
    const titleRow = front.rows.find((r) => r.key === "title");
    const title = (options && options.title) || (titleRow && titleRow.value.replace(/^(["'])(.*)\1$/, "$2")) || firstHeading(blocks) || "Untitled";
    return { title, frontmatter: front.rows, blocks };
  }

  function firstHeading(blocks) {
    const h = blocks.find((b) => b.type === "heading");
    return h ? plainText(h.inlines).trim() : "";
  }

  // -------------------------------------------------------------- helpers

  function xml(text) {
    return String(text)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, "");
  }

  function utf8(text) {
    return new TextEncoder().encode(String(text));
  }

  const CRC_TABLE = (() => {
    const table = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      table[n] = c >>> 0;
    }
    return table;
  })();

  function crc32(bytes) {
    let crc = 0xffffffff;
    for (let i = 0; i < bytes.length; i++) crc = CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
    return (crc ^ 0xffffffff) >>> 0;
  }

  /**
   * A ZIP archive with every entry stored (no compression), in the order given.
   * OOXML and OWPML readers accept stored entries; HWPX requires its `mimetype`
   * entry first and stored. Names are UTF-8 (flag bit 11).
   * @param {{ name: string, data: string | Uint8Array }[]} entries
   * @param {Date} [date]
   * @returns {Uint8Array}
   */
  function zip(entries, date) {
    const when = date || new Date(2026, 0, 1, 0, 0, 0);
    const dosTime = (when.getHours() << 11) | (when.getMinutes() << 5) | (when.getSeconds() >> 1);
    const dosDate = ((when.getFullYear() - 1980) << 9) | ((when.getMonth() + 1) << 5) | when.getDate();
    const parts = [];
    const central = [];
    let offset = 0;
    for (const entry of entries) {
      const name = utf8(entry.name);
      const data = typeof entry.data === "string" ? utf8(entry.data) : entry.data;
      const crc = crc32(data);
      const local = new Uint8Array(30 + name.length);
      const lv = new DataView(local.buffer);
      lv.setUint32(0, 0x04034b50, true);
      lv.setUint16(4, 20, true);
      lv.setUint16(6, 0x0800, true);
      lv.setUint16(8, 0, true);
      lv.setUint16(10, dosTime, true);
      lv.setUint16(12, dosDate, true);
      lv.setUint32(14, crc, true);
      lv.setUint32(18, data.length, true);
      lv.setUint32(22, data.length, true);
      lv.setUint16(26, name.length, true);
      lv.setUint16(28, 0, true);
      local.set(name, 30);
      parts.push(local, data);

      const head = new Uint8Array(46 + name.length);
      const cv = new DataView(head.buffer);
      cv.setUint32(0, 0x02014b50, true);
      cv.setUint16(4, 20, true);
      cv.setUint16(6, 20, true);
      cv.setUint16(8, 0x0800, true);
      cv.setUint16(10, 0, true);
      cv.setUint16(12, dosTime, true);
      cv.setUint16(14, dosDate, true);
      cv.setUint32(16, crc, true);
      cv.setUint32(20, data.length, true);
      cv.setUint32(24, data.length, true);
      cv.setUint16(28, name.length, true);
      cv.setUint32(42, offset, true);
      head.set(name, 46);
      central.push(head);
      offset += local.length + data.length;
    }
    const centralSize = central.reduce((n, c) => n + c.length, 0);
    const end = new Uint8Array(22);
    const ev = new DataView(end.buffer);
    ev.setUint32(0, 0x06054b50, true);
    ev.setUint16(8, entries.length, true);
    ev.setUint16(10, entries.length, true);
    ev.setUint32(12, centralSize, true);
    ev.setUint32(16, offset, true);
    const all = [...parts, ...central, end];
    const out = new Uint8Array(all.reduce((n, p) => n + p.length, 0));
    let at = 0;
    for (const p of all) {
      out.set(p, at);
      at += p.length;
    }
    return out;
  }

  function base64(bytes) {
    let binary = "";
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
    return typeof btoa === "function" ? btoa(binary) : Buffer.from(binary, "binary").toString("base64");
  }

  /** A file name stem safe on macOS and Windows. */
  function safeFileName(title) {
    const cleaned = String(title || "")
      .replace(/[\\/:*?"<>|\u0000-\u001f]/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .replace(/[. ]+$/, "");
    return cleaned.slice(0, 120) || "Untitled";
  }

  /** Callout labels the writers print when the marker gives no title. */
  const CALLOUT_LABELS = {
    note: "Note", info: "Info", tip: "Tip", hint: "Tip", important: "Important", warning: "Warning",
    caution: "Caution", danger: "Danger", error: "Error", success: "Success", check: "Success", done: "Done",
    question: "Question", help: "Question", faq: "Question", todo: "To do", example: "Example",
    quote: "Quote", cite: "Quote", abstract: "Summary", summary: "Summary", tldr: "Summary", bug: "Bug", failure: "Failure", fail: "Failure",
  };

  function calloutLabel(block) {
    const title = plainText(block.title).trim();
    return title || CALLOUT_LABELS[block.kind] || block.kind.charAt(0).toUpperCase() + block.kind.slice(1);
  }

  Object.assign(K, {
    parseMarkdown,
    parseInlines: (text) => parseInlines(text, { refs: {} }),
    plainText,
    runs,
    xml,
    utf8,
    crc32,
    zip,
    base64,
    safeFileName,
    calloutLabel,
    writers: K.writers || {},
  });
})(typeof globalThis !== "undefined" ? globalThis : this);
