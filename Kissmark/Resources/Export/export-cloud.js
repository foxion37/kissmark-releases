/*
 * Kissmark export: the two cloud targets. Nothing here touches the network;
 * these functions only build request bodies, and the apps send them.
 *
 *   K.notion.blocks(doc)     document model → Notion block objects
 *                            (API version 2022-06-28)
 *   K.notion.batches(blocks) → arrays that each fit one Notion request
 *   K.notion.pageId(input)   page link or id → dashed lowercase UUID, or ""
 *   K.drive.multipart(metadata, bytes, mime, boundary)
 *                            → multipart/related body for a Drive upload
 *
 * Notion limits this file works within:
 *   - 2000 characters per rich text object, 100 rich text objects per block
 *   - 100 blocks per children array, 1000 blocks per request
 *   - children nested at most two levels deep in one request; anything deeper
 *     is folded into the text of its second-level ancestor, indented
 */
(function (root) {
  "use strict";
  const K = root.KissmarkExport;
  if (!K || !K.parseMarkdown) throw new Error("export-core.js must load before export-cloud.js");

  const TEXT_LIMIT = 2000;
  const RICH_LIMIT = 100;
  const CHILD_LIMIT = 100;
  const REQUEST_BLOCK_LIMIT = 1000;
  const MAX_DEPTH = 2; // a top-level block is depth 0; its grandchildren are depth 2
  const URL_LIMIT = 2000;
  const INDENT = "  ";

  // Markdown fence names → Notion's code language enum.
  const LANGUAGES = {
    js: "javascript", javascript: "javascript", jsx: "javascript", mjs: "javascript", cjs: "javascript", node: "javascript",
    ts: "typescript", typescript: "typescript", tsx: "typescript",
    sh: "shell", bash: "shell", zsh: "shell", shell: "shell", fish: "shell", console: "shell", terminal: "shell",
    powershell: "powershell", ps1: "powershell", pwsh: "powershell",
    swift: "swift", python: "python", py: "python", python3: "python",
    rust: "rust", rs: "rust", go: "go", golang: "go", java: "java", kotlin: "kotlin", kt: "kotlin",
    c: "c", h: "c", cpp: "c++", "c++": "c++", cc: "c++", cxx: "c++", hpp: "c++",
    csharp: "c#", cs: "c#", "c#": "c#", fsharp: "f#", "f#": "f#",
    objc: "objective-c", "objective-c": "objective-c", objectivec: "objective-c",
    html: "html", htm: "html", css: "css", scss: "scss", sass: "sass", less: "less",
    json: "json", jsonc: "json", json5: "json", yaml: "yaml", yml: "yaml",
    markdown: "markdown", md: "markdown", mdx: "markdown",
    sql: "sql", ruby: "ruby", rb: "ruby", php: "php", xml: "xml", svg: "xml", plist: "xml", diff: "diff", patch: "diff",
    dart: "dart", scala: "scala", lua: "lua", perl: "perl", pl: "perl", r: "r", julia: "julia", haskell: "haskell", hs: "haskell",
    elixir: "elixir", ex: "elixir", erlang: "erlang", clojure: "clojure", clj: "clojure", groovy: "groovy",
    docker: "docker", dockerfile: "docker", makefile: "makefile", make: "makefile", graphql: "graphql", gql: "graphql",
    latex: "latex", tex: "latex", mermaid: "mermaid", matlab: "matlab", protobuf: "protobuf", proto: "protobuf",
    nix: "nix", ocaml: "ocaml", pascal: "pascal", lisp: "lisp", scheme: "scheme", wasm: "webassembly", webassembly: "webassembly",
    vb: "visual basic", "vb.net": "vb.net", glsl: "glsl", verilog: "verilog", vhdl: "vhdl", arduino: "arduino",
    text: "plain text", txt: "plain text", plain: "plain text", plaintext: "plain text", "plain text": "plain text",
  };

  function language(lang) {
    const key = String(lang || "").trim().toLowerCase();
    return Object.prototype.hasOwnProperty.call(LANGUAGES, key) ? LANGUAGES[key] : "plain text";
  }

  const CALLOUT_ICONS = {
    note: "📝", info: "ℹ️", tip: "💡", hint: "💡", important: "❗", warning: "⚠️", caution: "⚠️", attention: "⚠️",
    danger: "🚨", error: "🚨", failure: "🚨", fail: "🚨", missing: "🚨", bug: "🐛",
    success: "✅", check: "✅", done: "✅", question: "❓", help: "❓", faq: "❓",
    todo: "☑️", example: "📋", quote: "💬", cite: "💬", abstract: "📄", summary: "📄", tldr: "📄",
  };

  const CALLOUT_COLORS = {
    note: "blue_background", info: "blue_background", abstract: "blue_background", summary: "blue_background", tldr: "blue_background",
    tip: "green_background", hint: "green_background", success: "green_background", check: "green_background", done: "green_background",
    warning: "orange_background", caution: "orange_background", attention: "orange_background", important: "purple_background",
    danger: "red_background", error: "red_background", failure: "red_background", fail: "red_background", missing: "red_background", bug: "red_background",
  };

  // ------------------------------------------------------------ rich text

  /** A link Notion accepts; it rejects relative paths and other schemes. */
  function linkUrl(href) {
    const value = String(href == null ? "" : href).trim();
    if (!/^(https?:\/\/|mailto:)\S+$/i.test(value) || value.length > URL_LIMIT) return null;
    return value;
  }

  const webUrl = (src) => {
    const url = linkUrl(src);
    return url && /^https?:/i.test(url) ? url : null;
  };

  /** Splits text into pieces of at most `limit` UTF-16 units, never inside a surrogate pair. */
  function chunks(text, limit) {
    const out = [];
    let at = 0;
    while (at < text.length) {
      let end = Math.min(text.length, at + limit);
      if (end < text.length) {
        const code = text.charCodeAt(end - 1);
        if (code >= 0xd800 && code <= 0xdbff) end--;
      }
      out.push(text.slice(at, end));
      at = end;
    }
    return out;
  }

  function textObject(content, style, url) {
    const s = style || {};
    const obj = {
      type: "text",
      text: { content },
      annotations: { bold: !!s.bold, italic: !!s.italic, strikethrough: !!s.strike, underline: false, code: !!s.code, color: "default" },
    };
    if (url) obj.text.link = { url };
    return obj;
  }

  const sameStyle = (a, b) => {
    const x = a.annotations;
    const y = b.annotations;
    const la = a.text.link ? a.text.link.url : "";
    const lb = b.text.link ? b.text.link.url : "";
    return la === lb && x.bold === y.bold && x.italic === y.italic && x.strikethrough === y.strikethrough && x.code === y.code;
  };

  /** Joins neighbours with the same style, then enforces the 2000-character limit. */
  function normalize(items) {
    const merged = [];
    for (const item of items) {
      if (item.text.content === "") continue;
      const last = merged[merged.length - 1];
      if (last && sameStyle(last, item)) last.text.content += item.text.content;
      else merged.push({ ...item, text: { ...item.text }, annotations: { ...item.annotations } });
    }
    const out = [];
    for (const item of merged) {
      for (const piece of chunks(item.text.content, TEXT_LIMIT)) out.push({ ...item, text: { ...item.text, content: piece }, annotations: { ...item.annotations } });
    }
    return out;
  }

  /**
   * Fits rich text into one block. Past 100 objects the tail loses its styling
   * (it is merged into plain text) before anything is cut; text is only cut,
   * with an ellipsis, past 100 × 2000 characters.
   */
  function fit(items) {
    const list = normalize(items);
    if (list.length <= RICH_LIMIT) return list;
    // Keep as many styled objects as leave room for the rest as plain text.
    let keep = RICH_LIMIT - 1;
    let tailLength = 0;
    for (let i = keep; i < list.length; i++) tailLength += list[i].text.content.length;
    while (keep > 0 && keep + Math.ceil(tailLength / TEXT_LIMIT) > RICH_LIMIT) {
      keep--;
      tailLength += list[keep].text.content.length;
    }
    const head = list.slice(0, keep);
    let pieces = chunks(list.slice(keep).map((i) => i.text.content).join(""), TEXT_LIMIT);
    const room = RICH_LIMIT - head.length;
    if (pieces.length > room) {
      pieces = pieces.slice(0, room);
      pieces[room - 1] = chunks(pieces[room - 1], TEXT_LIMIT - 1)[0] + "…";
    }
    return head.concat(pieces.map((p) => textObject(p)));
  }

  /** Rich text groups of at most 100 objects each, for blocks that can simply repeat. */
  function groups(items) {
    const list = normalize(items);
    const out = [];
    for (let i = 0; i < list.length; i += RICH_LIMIT) out.push(list.slice(i, i + RICH_LIMIT));
    return out.length ? out : [[]];
  }

  /** Rich text for K.runs output; images become a "[image: alt]" mention. */
  function richRuns(runs) {
    const out = [];
    for (const run of runs) {
      if (run.break) {
        out.push(textObject("\n", run));
        continue;
      }
      if (run.image) {
        const label = "[image: " + (run.image.alt || run.image.src || "") + "]";
        out.push(textObject(label, { ...run, code: false }, linkUrl(run.href) || webUrl(run.image.src)));
        continue;
      }
      out.push(textObject(run.text, run, linkUrl(run.href)));
    }
    return out;
  }

  const rich = (inlines) => richRuns(K.runs(inlines));
  const plain = (text, style) => (text ? [textObject(text, style)] : []);

  // --------------------------------------------------------------- blocks

  function make(type, body, children) {
    const block = { object: "block", type, [type]: body };
    if (children && children.length) block[type].children = children;
    return block;
  }

  const paragraph = (richText) => make("paragraph", { rich_text: richText });

  function imageBlock(url, alt) {
    return make("image", { type: "external", external: { url }, caption: fit(plain(alt || "")) });
  }

  /**
   * A paragraph's inlines as blocks: text becomes paragraphs, an image with a
   * web address becomes an image block between them.
   */
  function paragraphBlocks(inlines) {
    const out = [];
    let pending = [];
    const flush = () => {
      const items = richRuns(pending);
      pending = [];
      if (!items.some((i) => i.text.content.trim() !== "")) return;
      // One paragraph while its text fits; only an enormous one continues in the next.
      const whole = fit(items);
      const length = (list) => list.reduce((n, i) => n + i.text.content.length, 0);
      if (length(whole) === length(items)) out.push(paragraph(whole));
      else for (const group of groups(items)) out.push(paragraph(group));
    };
    for (const run of K.runs(inlines)) {
      const url = run.image ? webUrl(run.image.src) : null;
      if (url) {
        flush();
        out.push(imageBlock(url, run.image.alt));
      } else pending.push(run);
    }
    flush();
    if (!out.length) out.push(paragraph([]));
    return out;
  }

  function codeBlocks(text, lang) {
    const all = chunks(String(text), TEXT_LIMIT).map((piece) => textObject(piece));
    const out = [];
    for (let i = 0; i < Math.max(all.length, 1); i += RICH_LIMIT) {
      out.push(make("code", { rich_text: all.slice(i, i + RICH_LIMIT), language: language(lang) }));
    }
    return out;
  }

  function listItemType(list, item) {
    if (item.checked !== null && item.checked !== undefined) return "to_do";
    return list.ordered ? "numbered_list_item" : "bulleted_list_item";
  }

  /**
   * Text lines for content too deep to nest: one rich text array per line,
   * each starting with `indent`. Lists keep a marker, tables a " | " row.
   */
  function lines(blocks, indent) {
    const out = [];
    const line = (items) => out.push(indent ? plain(indent).concat(items) : items);
    for (const block of blocks || []) {
      switch (block.type) {
        case "heading":
          line(rich(block.inlines).map((i) => ({ ...i, annotations: { ...i.annotations, bold: true } })));
          break;
        case "paragraph":
          line(rich(block.inlines));
          break;
        case "code":
        case "html":
          for (const row of String(block.text).split("\n")) line(plain(row, { code: true }));
          break;
        case "list":
          block.items.forEach((item, n) => {
            const type = listItemType(block, item);
            const marker = type === "to_do" ? (item.checked ? "☑ " : "☐ ") : block.ordered ? (block.start || 1) + n + ". " : "• ";
            const inner = item.blocks || [];
            const lead = inner.length > 0 && inner[0].type === "paragraph";
            line(plain(marker).concat(lead ? rich(inner[0].inlines) : []));
            out.push(...lines(lead ? inner.slice(1) : inner, indent + INDENT));
          });
          break;
        case "quote":
          out.push(...lines(block.blocks, indent + "> "));
          break;
        case "callout":
          line(plain(K.calloutLabel(block), { bold: true }));
          out.push(...lines(block.blocks, indent + INDENT));
          break;
        case "table":
          for (const row of [block.header].concat(block.rows)) {
            const cells = [];
            row.forEach((cell, c) => {
              if (c) cells.push(textObject(" | "));
              cells.push(...rich(cell));
            });
            line(cells);
          }
          break;
        case "hr":
          line(plain("───"));
          break;
      }
    }
    return out;
  }

  /** Lines joined into one rich text array, each on its own line. */
  function joinLines(list) {
    const out = [];
    list.forEach((items, n) => {
      if (n) out.push(textObject("\n"));
      out.push(...items);
    });
    return out;
  }

  /**
   * A container block (list item, quote, callout): `lead` rich text, then the
   * first paragraph, then the rest as children; folded into the text instead
   * when children would nest deeper than Notion takes in one request.
   */
  function container(type, extra, lead, inner, depth) {
    const blocks = inner || [];
    let text = lead.slice();
    let rest = blocks;
    const children = [];
    if (blocks.length && blocks[0].type === "paragraph") {
      rest = blocks.slice(1);
      if (depth < MAX_DEPTH) {
        // Web images in the first paragraph become image blocks under the item.
        const pieces = paragraphBlocks(blocks[0].inlines);
        let used = false;
        for (const piece of pieces) {
          if (!used && piece.type === "paragraph") {
            if (text.length && piece.paragraph.rich_text.length) text.push(textObject("\n"));
            text = text.concat(piece.paragraph.rich_text);
            used = true;
          } else children.push(piece);
        }
      } else {
        if (text.length) text.push(textObject("\n"));
        text = text.concat(rich(blocks[0].inlines));
      }
    }
    if (depth < MAX_DEPTH) children.push(...convert(rest, depth + 1));
    else {
      const deeper = lines(rest, INDENT);
      if (deeper.length) {
        if (text.length) text.push(textObject("\n"));
        text = text.concat(joinLines(deeper));
      }
    }
    return make(type, { rich_text: fit(text), ...extra }, children);
  }

  function tableBlock(block) {
    const width = block.header.length;
    const row = (cells) => {
      const filled = [];
      for (let c = 0; c < width; c++) filled.push(fit(rich(cells[c] || [])));
      return make("table_row", { cells: filled });
    };
    return make("table", { table_width: width, has_column_header: true, has_row_header: false }, [row(block.header)].concat(block.rows.map(row)));
  }

  /** @returns Notion blocks for `blocks`, which sit `depth` levels below the page. */
  function convert(blocks, depth) {
    const out = [];
    for (const block of blocks || []) {
      switch (block.type) {
        case "heading": {
          const type = "heading_" + Math.min(3, Math.max(1, block.level | 0));
          out.push(make(type, { rich_text: fit(rich(block.inlines)) }));
          break;
        }
        case "paragraph":
          out.push(...paragraphBlocks(block.inlines));
          break;
        case "code":
          out.push(...codeBlocks(block.text, block.lang));
          break;
        case "html":
          out.push(...codeBlocks(block.text, "html"));
          break;
        case "list":
          for (const item of block.items) {
            const type = listItemType(block, item);
            out.push(container(type, type === "to_do" ? { checked: !!item.checked } : {}, [], item.blocks, depth));
          }
          break;
        case "quote":
          out.push(container("quote", {}, [], block.blocks, depth));
          break;
        case "callout": {
          const icon = { type: "emoji", emoji: CALLOUT_ICONS[block.kind] || "📝" };
          const lead = plain(K.calloutLabel(block), { bold: true });
          out.push(container("callout", { icon, color: CALLOUT_COLORS[block.kind] || "gray_background" }, lead, block.blocks, depth));
          break;
        }
        case "table":
          // A table's rows are its children, so it needs one level to spare.
          if (depth < MAX_DEPTH && block.header.length) out.push(tableBlock(block));
          else for (const group of groups(joinLines(lines([block], "")))) out.push(paragraph(group));
          break;
        case "hr":
          out.push(make("divider", {}));
          break;
      }
    }
    return out;
  }

  function blocks(doc) {
    const out = [];
    for (const row of (doc && doc.frontmatter) || []) {
      if (row.key === "title") continue; // already the page title
      out.push(paragraph(fit(plain(row.key, { bold: true }).concat(plain(": " + row.value)))));
    }
    return out.concat(convert((doc && doc.blocks) || [], 0));
  }

  // -------------------------------------------------------------- batches

  const childrenOf = (block) => (block && block[block.type] && block[block.type].children) || null;

  function countBlocks(block) {
    let n = 1;
    for (const child of childrenOf(block) || []) n += countBlocks(child);
    return n;
  }

  /**
   * Makes every children array fit Notion's 100 limit. A long table becomes
   * several tables, each repeating the header row; other overflow moves out to
   * follow its parent, so nothing is dropped.
   */
  function limitChildren(list) {
    const out = [];
    for (const block of list) {
      const children = childrenOf(block);
      if (!children) {
        out.push(block);
        continue;
      }
      const body = block[block.type];
      if (block.type === "table") {
        if (children.length <= CHILD_LIMIT) {
          out.push(block);
          continue;
        }
        const header = children[0];
        const rows = children.slice(1);
        for (let i = 0; i < rows.length; i += CHILD_LIMIT - 1) {
          out.push({ ...block, table: { ...body, children: [header].concat(rows.slice(i, i + CHILD_LIMIT - 1)) } });
        }
        continue;
      }
      const fixed = limitChildren(children);
      out.push({ ...block, [block.type]: { ...body, children: fixed.slice(0, CHILD_LIMIT) } });
      out.push(...fixed.slice(CHILD_LIMIT));
    }
    return out;
  }

  /**
   * @param blocks top-level Notion blocks
   * @returns arrays of at most 100 blocks (and about 1000 counting children):
   *   the first goes in the page-create request, the rest are appended in order
   */
  function batches(blocks) {
    const out = [];
    let current = [];
    let size = 0;
    for (const block of limitChildren(blocks || [])) {
      const n = countBlocks(block);
      if (current.length && (current.length >= CHILD_LIMIT || size + n > REQUEST_BLOCK_LIMIT)) {
        out.push(current);
        current = [];
        size = 0;
      }
      current.push(block);
      size += n;
    }
    if (current.length) out.push(current);
    return out;
  }

  // -------------------------------------------------------------- page id

  const HEX32 = /^[0-9a-f]{32}$/i;
  const DASHED = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

  function dashed(hex) {
    const h = hex.replace(/-/g, "").toLowerCase();
    return h.slice(0, 8) + "-" + h.slice(8, 12) + "-" + h.slice(12, 16) + "-" + h.slice(16, 20) + "-" + h.slice(20);
  }

  /** The id ending `segment` ("Title-<32 hex>", a bare id or a dashed UUID). */
  function idAtEnd(segment) {
    let m = /(?:^|[^0-9a-f])([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.exec(segment);
    if (m) return dashed(m[1]);
    m = /(?:^|[^0-9a-f])([0-9a-f]{32})$/i.exec(segment);
    return m ? dashed(m[1]) : "";
  }

  /**
   * @param {string} input a Notion page link (notion.so, notion.site, with or
   *   without ?v= / ?pvs= / ?p=), a 32-character id or a dashed UUID
   * @returns {string} the dashed lowercase UUID, or "" when there is none
   */
  function pageId(input) {
    const text = String(input == null ? "" : input).trim().replace(/^<|>$/g, "");
    if (!text) return "";
    if (HEX32.test(text) || DASHED.test(text)) return dashed(text);
    const url = /^(?:[a-z][a-z0-9+.-]*:\/\/)?([^/?#\s]+)([^?#\s]*)(?:\?([^#\s]*))?/i.exec(text);
    if (!url || /\s/.test(text)) return "";
    // In a link the page is the last path segment; ?v= names a database view
    // and ?pvs= a share setting. ?p= is the page opened over a database.
    const params = (url[3] || "").split("&");
    for (const param of params) {
      const eq = param.indexOf("=");
      if (eq > 0 && param.slice(0, eq) === "p") {
        const id = idAtEnd(param.slice(eq + 1));
        if (id) return id;
      }
    }
    const segments = (url[1] + url[2]).split("/").filter(Boolean);
    for (let i = segments.length - 1; i >= 0; i--) {
      let segment = segments[i];
      try {
        segment = decodeURIComponent(segment);
      } catch (e) {
        /* keep the raw segment */
      }
      const id = idAtEnd(segment);
      if (id) return id;
    }
    return "";
  }

  // ---------------------------------------------------------------- drive

  /**
   * Body for `POST https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart`
   * (send it as `multipart/related; boundary=<boundary>`).
   * @param {object} metadata the file resource (name, mimeType, parents)
   * @param {Uint8Array} bytes the file content
   * @param {string} mime the content's media type
   * @param {string} boundary
   * @returns {Uint8Array}
   */
  function multipart(metadata, bytes, mime, boundary) {
    const clean = (value) => String(value == null ? "" : value).replace(/[\r\n]/g, "");
    const mark = clean(boundary);
    if (!mark) throw new Error("A multipart boundary is required");
    const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || []);
    const head = K.utf8(
      "--" + mark + "\r\n" +
      "Content-Type: application/json; charset=UTF-8\r\n\r\n" +
      JSON.stringify(metadata || {}) + "\r\n" +
      "--" + mark + "\r\n" +
      "Content-Type: " + (clean(mime) || "application/octet-stream") + "\r\n\r\n"
    );
    const tail = K.utf8("\r\n--" + mark + "--\r\n");
    const out = new Uint8Array(head.length + data.length + tail.length);
    out.set(head, 0);
    out.set(data, head.length);
    out.set(tail, head.length + data.length);
    return out;
  }

  K.notion = { blocks, batches, pageId, language };
  K.drive = { multipart };
})(typeof globalThis !== "undefined" ? globalThis : this);
