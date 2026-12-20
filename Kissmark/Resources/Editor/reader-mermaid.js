/*
 * Kissmark reader: a small, dependency-free renderer for a subset of Mermaid.
 * Turns the text of a ```mermaid fenced block into one SVG markup string; the
 * reader keeps showing the code block whenever this returns null.
 *
 * Supported subset
 *   - graph / flowchart (TD, TB, BT, LR, RL): node shapes [] () ([]) [[]] [()]
 *     (()) >] {} {{}} [/ /] [\ \], quoted labels, edges --> --- -.-> -.- ==> ===
 *     --x --o <--> (also ~~~, invisible) with |label|, |"quoted | label"|,
 *     inline text or inline "quoted -- text", chains, `&` groups, `;`
 *     separators, subgraph ... end. Mermaid 11 node metadata
 *     `A@{ shape: diam, label: "Text" }` (also spread over lines): rect, rounded,
 *     stadium, subproc, cyl, circle, diam, hex, lean-r, lean-l and their aliases;
 *     trap-t / trap-b draw as a parallelogram, dbl-circ as a circle, doc and
 *     every unknown shape as a rectangle. Edge ids (`A e1@--> B`, `e1@{ … }`),
 *     classDef, class, style, linkStyle, click, direction, accTitle, accDescr
 *     and :::class are accepted and ignored.
 *   - sequenceDiagram: participant / actor (with `as`), messages ->> -->> -> -->
 *     -x --x -) --), self messages, notes (left of, right of, over), loop, alt /
 *     else, opt, par / and, critical / option, break, rect, autonumber, title,
 *     two-way <<->> and <<-->>.
 *     activate / deactivate, create / destroy, box, link(s), properties,
 *     accTitle and accDescr are accepted and ignored.
 *   - pie: title, showData, "Label" : value.
 *   - A leading `---` front matter block (its title names the diagram), `%%{…}%%`
 *     directives and `%%` comments (whole lines, or trailing outside a quoted
 *     label) are skipped.
 *   - Labels: <br> breaks lines; a line wider than about 40 Latin characters
 *     wraps at spaces (Han and kana text anywhere). "`**Markdown** strings`" render as
 *     plain text. &amp; &lt; &gt; &quot; &#39; &#NNN; &#xHH; and Mermaid's
 *     #quot; / #NNN; forms are decoded, then escaped again on output.
 *   Strict: a statement that is neither understood nor on the ignored list
 *   gives null for the whole diagram, because the reader hides the code and a
 *   diagram with a node, edge or message missing would mislead.
 *   Every other diagram type gives null, and so does input over the limits:
 *   20000 characters, 300 nodes, 600 edges, 100 subgraphs, 400 messages,
 *   60 participants, 60 pie slices.
 *
 * Security: the output has no colours, no style attribute or <style> element,
 * no script, no event handler, no foreignObject and no link; the only url()
 * values point at this diagram's own <marker> ids. All document text goes
 * through xml(). The app styles the classes below with its CSS variables.
 * Text is measured without a DOM, assuming 14px text with 1.4 line height:
 * 1em for CJK, Hangul and emoji, 0.7em for capitals and m / w, 0.6em otherwise.
 *
 * Classes
 *   root        km-diagram km-diagram-flowchart | -sequence | -pie, km-diagram-title
 *   flowchart   km-node (+ km-node-<shape>), km-node-shape, km-node-label,
 *               km-edge (+ km-edge-dotted, km-edge-thick), km-edge-label-bg,
 *               km-edge-label, km-cluster, km-cluster-label
 *   markers     km-arrowhead (filled), km-arrowhead-open, km-arrowhead-cross
 *   sequence    km-actor (+ km-actor-person), km-actor-label, km-lifeline,
 *               km-message (+ km-message-dashed), km-message-label, km-note,
 *               km-note-label, km-frame, km-frame-tab, km-frame-tab-label,
 *               km-frame-label, km-frame-divider
 *   pie         km-pie-slice, km-pie-swatch (both + km-pie-slice-0 … -7),
 *               km-pie-label, km-pie-legend-label, km-pie-title
 */
(function (root) {
  "use strict";
  const NS = root.KissmarkReaderBlocks || (root.KissmarkReaderBlocks = {});

  const MAX_SOURCE = 20000, MAX_NODES = 300, MAX_EDGES = 600, MAX_MESSAGES = 400, MAX_SLICES = 60;
  const MAX_SVG = 2000000, MAX_DUMMIES = 1500, MAX_CLUSTERS = 100, MAX_PARTICIPANTS = 60;
  const FS = 14, LH = FS * 1.4, MARGIN = 16, TITLE_H = 30;

  // ---------------------------------------------------------------- helpers

  function xml(text) {
    return String(text)
      .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, "")
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  }

  /** A number with at most two decimals; a non-finite value aborts the render. */
  function n(value) {
    if (!isFinite(value)) throw new Error("non-finite geometry");
    const r = Math.round(value * 100) / 100;
    return String(r === 0 ? 0 : r);
  }

  /** FNV-1a, 32 bit, as eight hex digits. */
  function hash(text) {
    let h = 0x811c9dc5;
    for (let i = 0; i < text.length; i++) {
      h ^= text.charCodeAt(i);
      h = Math.imul(h, 0x01000193);
    }
    return (h >>> 0).toString(16).padStart(8, "0");
  }

  function charWidth(cp) {
    if (cp === 0x200d || (cp >= 0xfe00 && cp <= 0xfe0f) || (cp >= 0x300 && cp <= 0x36f)) return 0;
    if ((cp >= 0x1100 && cp <= 0x11ff) || (cp >= 0x2e80 && cp <= 0xa4cf) || (cp >= 0xac00 && cp <= 0xd7af) ||
        (cp >= 0xf900 && cp <= 0xfaff) || (cp >= 0xfe30 && cp <= 0xfe4f) || (cp >= 0xff00 && cp <= 0xff60) ||
        (cp >= 0xffe0 && cp <= 0xffe6) || (cp >= 0x2600 && cp <= 0x27bf) || cp >= 0x1f000) return 1;
    if ((cp >= 0x41 && cp <= 0x5a) || cp === 0x6d || cp === 0x77) return 0.7; // A–Z, m, w
    return 0.6;
  }

  function lineWidth(line) {
    let em = 0;
    for (const ch of line) em += charWidth(ch.codePointAt(0));
    return em * FS;
  }

  /** @returns {{w: number, h: number}} size of a block of lines */
  function measure(lines) {
    let w = 0;
    for (const line of lines) w = Math.max(w, lineWidth(line));
    return { w, h: lines.length * LH };
  }

  const ENTITIES = { quot: '"', amp: "&", lt: "<", gt: ">", nbsp: "\u00a0", apos: "'" };
  const RE_ENTITY = /&amp;(#\w{1,8};)|&#(\d{1,7});|&#[xX]([0-9a-fA-F]{1,6});|&(quot|amp|lt|gt|nbsp|apos);|#(\d{1,7});|#(quot|amp|lt|gt|nbsp|apos);/g;

  /** HTML (&amp; &#38; &#x26;) and Mermaid (#amp; #38;) entities → characters, in one pass so nothing decodes twice. */
  function decode(s) {
    return String(s).replace(RE_ENTITY, (m, kept, dec, hex, name, mdec, mname) => {
      if (kept) return "&" + kept; // &amp;#60; is the text "&#60;"
      if (name || mname) return ENTITIES[name || mname];
      const cp = hex ? parseInt(hex, 16) : +(dec || mdec);
      return cp > 0 && cp <= 0x10ffff && !(cp >= 0xd800 && cp <= 0xdfff) ? String.fromCodePoint(cp) : m;
    });
  }

  /** The text of a Markdown string, without its ** * _ emphasis markers. */
  function plainMarkdown(s) {
    return s.replace(/\*\*(.+?)\*\*/g, "$1").replace(/__(.+?)__/g, "$1")
      .replace(/\*(.+?)\*/g, "$1").replace(/(^|[^A-Za-z0-9_])_(.+?)_(?![A-Za-z0-9_])/g, "$1$2");
  }

  const WRAP_EM = 24; // about 40 Latin characters, 24 CJK ones
  const NO_LINE_START = new Set([0x3001, 0x3002, 0xff0c, 0xff0e, 0xff01, 0xff1f, 0xff1a, 0xff1b, 0xff09, 0x300d, 0x300f, 0x3011, 0x3009, 0x300b]);

  /**
   * One line → lines no wider than WRAP_EM: breaks at spaces and between Han / kana characters
   * (Hangul keeps its words), and inside a word only when it alone is too wide.
   */
  function wrapLine(line) {
    if (lineWidth(line) <= WRAP_EM * FS + 1e-6) return [line];
    // Atoms: runs of spaces, words, single wide characters (with what must stay attached).
    const atoms = [];
    for (const ch of line) {
      const cp = ch.codePointAt(0), w = charWidth(cp), last = atoms[atoms.length - 1];
      const wide = w === 1 && !((cp >= 0xac00 && cp <= 0xd7af) || (cp >= 0x1100 && cp <= 0x11ff));
      if (ch === " " || ch === "\t") { if (last && last.space) last.w += 0.6; else atoms.push({ s: " ", w: 0.6, space: true }); }
      else if (last && !last.space && (w === 0 || NO_LINE_START.has(cp) || last.s.endsWith("\u200d") || (!wide && !last.wide))) { last.s += ch; last.w += w; }
      else atoms.push({ s: ch, w, wide });
    }
    const out = [];
    let cur = "", em = 0;
    const flush = () => { if (cur.trim()) out.push(cur.trim()); cur = ""; em = 0; };
    for (const atom of atoms) {
      if (atom.space) { if (cur) { cur += " "; em += 0.6; } continue; }
      if (cur && em + atom.w > WRAP_EM + 1e-9) flush();
      if (atom.w <= WRAP_EM + 1e-9) { cur += atom.s; em += atom.w; continue; }
      for (const ch of atom.s) { // a single word wider than a line
        const w = charWidth(ch.codePointAt(0));
        if (cur && w > 0 && em + w > WRAP_EM + 1e-9) flush();
        cur += ch; em += w;
      }
    }
    flush();
    return out.length ? out : [line];
  }

  /**
   * Label text → lines: strips quotes, reads "`Markdown strings`" as plain text, splits on <br>,
   * decodes entities and wraps long lines.
   */
  function toLines(raw) {
    let s = String(raw == null ? "" : raw).trim();
    if (s.length >= 2 && s[0] === '"' && s[s.length - 1] === '"') {
      s = s.slice(1, -1);
      const inner = s.trim();
      if (inner.length >= 2 && inner[0] === "`" && inner[inner.length - 1] === "`") s = plainMarkdown(inner.slice(1, -1));
    }
    s = decode(s.replace(/<br\s*\/?>/gi, "\n").replace(/\\n/g, "\n"));
    const lines = [];
    for (const line of s.split("\n")) for (const part of wrapLine(line.trim())) lines.push(part);
    return lines;
  }

  function text(cls, x, y, lines, anchor, central) {
    const attrs = `class="${cls}" x="${n(x)}" y="${n(y)}" text-anchor="${anchor}"` + (central ? ' dominant-baseline="central"' : "");
    if (lines.length === 1) return `<text ${attrs}>${xml(lines[0])}</text>`;
    const spans = lines.map((line, i) => `<tspan x="${n(x)}" dy="${i ? n(LH) : 0}">${xml(line || "\u00a0")}</tspan>`);
    return `<text ${attrs}>${spans.join("")}</text>`;
  }

  /** Lines centred vertically on cy. */
  function textBlock(cls, x, cy, lines, anchor) {
    return text(cls, x, cy - ((lines.length - 1) * LH) / 2, lines, anchor || "middle", true);
  }

  const MARKERS = {
    arrow: [9, '<path class="km-arrowhead" d="M0 1L10 5L0 9z"/>'],
    "arrow-start": [1, '<path class="km-arrowhead" d="M10 1L0 5L10 9z"/>'],
    circle: [9, '<circle class="km-arrowhead" cx="5" cy="5" r="4"/>'],
    cross: [8, '<path class="km-arrowhead-cross" fill="none" d="M1 1L9 9M9 1L1 9"/>'],
    open: [9, '<path class="km-arrowhead-open" fill="none" d="M1 1L9 5L1 9"/>'],
  };

  function markerDefs(prefix, used) {
    const names = Object.keys(MARKERS).filter((name) => used.has(name));
    if (!names.length) return "";
    return "<defs>" + names.map((name) =>
      `<marker id="${prefix}-${name}" viewBox="0 0 10 10" refX="${MARKERS[name][0]}" refY="5" markerWidth="10" markerHeight="10" markerUnits="userSpaceOnUse" orient="auto">${MARKERS[name][1]}</marker>`
    ).join("") + "</defs>";
  }

  function svg(type, width, height, label, body) {
    const w = Math.max(1, Math.round(width)), h = Math.max(1, Math.round(height));
    if (!isFinite(w) || !isFinite(h)) return null;
    return `<svg xmlns="http://www.w3.org/2000/svg" class="km-diagram km-diagram-${type}" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}" role="img" aria-label="${xml(label)}"><title>${xml(label)}</title>${body}</svg>`;
  }

  /** Front matter, directives and comments off; @returns {{lines: string[], title: string}} */
  function preprocess(source) {
    let src = source.replace(/\r\n?/g, "\n"), title = "";
    const front = /^\s*---[ \t]*\n([\s\S]*?)\n---[ \t]*(?:\n|$)/.exec(src);
    if (front) {
      const found = /^[ \t]*title:[ \t]*(.+)$/m.exec(front[1]);
      if (found) title = decode(found[1].trim().replace(/^(["'])(.*)\1$/, "$2"));
      src = src.slice(front[0].length);
    }
    src = src.replace(/%%\{[\s\S]*?\}%%/g, "");
    const lines = [];
    let described = false; // inside a multi-line accDescr { … }
    for (const raw of src.split("\n")) {
      const line = stripComment(raw).trim();
      if (described) { if (line.includes("}")) described = false; continue; }
      if (/^accDescr\s*\{/.test(line)) { described = !line.includes("}"); continue; }
      if (line) lines.push(line);
    }
    return { lines, title };
  }

  /** Cuts a `%%` comment: at the line start or after white space, never inside a "quoted label". */
  function stripComment(line) {
    let quoted = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (ch === '"') quoted = !quoted;
      else if (!quoted && ch === "%" && line[i + 1] === "%" && (i === 0 || /\s/.test(line[i - 1]))) return line.slice(0, i);
    }
    // An unbalanced quote (5" disk): only a comment without quotes can be told apart.
    return quoted ? line.replace(/\s%%[^"]*$/, "") : line;
  }

  // ------------------------------------------------------- flowchart: parse

  const ID = "[A-Za-z0-9_\\u0080-\\uFFFF]";
  const RE_ID = new RegExp(`${ID}+(?:[-.]${ID}+)*`, "y");
  const RE_CLASS = /:::[\w-]+/y;
  const RE_AMP = /\s*&\s*/y;
  const RE_EDGE = /\s*(?:(<|[xo](?=[-=]))?(?:(-{2,})([>xo])|(-{3,})|-(\.+)-([>xo])?|(={2,})([>xo])|(={3,}))|(~{3,}))/y;
  const RE_PIPE = /\s*\|([^|]*)\|/y;
  const RE_PIPE_QUOTED = /\s*\|\s*("[^"]*")\s*\|/y;
  const RE_EDGE_ID = new RegExp(`(${ID}+)@(?!\\{)`, "y");
  const RE_EDGE_META = new RegExp(`^(${ID}+)@\\{.*\\}$`);
  const RE_EDGE_OPEN = /\s*(<|[xo](?=[-=]))?(--|-\.|==)(?![-=.>])/y;
  const EDGE_CLOSE = { "--": /(-{2,})([>xo])?/g, "-.": /\.+-([>xo])?()/g, "==": /(={2,})([>xo])?/g };
  const HEADS = { ">": "arrow", x: "cross", o: "circle" };
  // [opener, closers, shape]; longer openers first.
  const SHAPES = [
    ["(((", [")))"], "circle"], ["([", ["])"], "stadium"], ["[[", ["]]"], "subroutine"], ["[(", [")]"], "cylinder"],
    ["((", ["))"], "circle"], ["{{", ["}}"], "hexagon"], ["[/", ["/]", "\\]"], "parallelogram"],
    ["[\\", ["\\]", "/]"], "parallelogram-alt"], ["[", ["]"], "rect"], ["(", [")"], "round"], ["{", ["}"], "diamond"],
    [">", ["]"], "asymmetric"],
  ];
  const RE_IGNORED = /^(classDef|class|style|linkStyle|click|direction|accTitle|accDescr)(\s|:|$)/;
  // Mermaid 11 `@{ shape: … }` names → the shapes drawn here; anything else is a rectangle.
  const META_SHAPES = {
    rect: "rect", rectangle: "rect", proc: "rect", process: "rect", doc: "rect", document: "rect",
    rounded: "round", event: "round", stadium: "stadium", pill: "stadium", terminal: "stadium",
    subproc: "subroutine", subprocess: "subroutine", subroutine: "subroutine", "fr-rect": "subroutine", "framed-rectangle": "subroutine",
    cyl: "cylinder", cylinder: "cylinder", db: "cylinder", database: "cylinder",
    circle: "circle", circ: "circle", "dbl-circ": "circle", "double-circle": "circle",
    diam: "diamond", diamond: "diamond", decision: "diamond", question: "diamond",
    hex: "hexagon", hexagon: "hexagon", prepare: "hexagon",
    "lean-r": "parallelogram", "lean-right": "parallelogram", "in-out": "parallelogram", parallelogram: "parallelogram",
    "lean-l": "parallelogram-alt", "lean-left": "parallelogram-alt", "out-in": "parallelogram-alt",
    "trap-t": "parallelogram", "trap-b": "parallelogram", odd: "asymmetric",
  };

  /** The `{ key: value, … }` block that opens at s[i] → {end, pairs}, or null when it does not close. */
  function scanMeta(s, i) {
    const pairs = [];
    let quote = "", start = i + 1, last = ":";
    for (let j = i + 1; j < s.length; j++) {
      const ch = s[j];
      if (quote) { if (ch === quote) quote = ""; }
      else if ((ch === '"' || ch === "'") && last === ":") quote = ch;
      else if (ch === "," || ch === "}") {
        pairs.push(s.slice(start, j));
        if (ch === "}") return { end: j + 1, pairs };
        start = j + 1;
      }
      if (ch !== " " && ch !== "\t") last = ch;
    }
    return null;
  }

  /** `{ shape: diam, label: "Text" }` → {end, shape, label}; other keys are ignored. Null when malformed. */
  function parseMeta(s, i) {
    const scan = scanMeta(s, i);
    if (!scan) return null;
    const meta = { end: scan.end };
    for (const pair of scan.pairs) {
      if (!pair.trim()) continue;
      const m = /^\s*([\w-]+)\s*:\s*(.*?)\s*$/.exec(pair);
      if (!m) return null;
      const value = m[2].replace(/^(["'])(.*)\1$/, "$2");
      if (m[1] === "shape") meta.shape = value;
      else if (m[1] === "label") meta.label = value;
    }
    return meta;
  }

  /** Splits on `;` outside quotes, brackets and |labels|; `#59;` style entities stay whole. */
  function splitStatements(line) {
    const out = [];
    let quoted = false, piped = false, depth = 0, start = 0;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (ch === '"') quoted = !quoted;
      else if (quoted) continue;
      else if (ch === "|") piped = !piped;
      else if (ch === "[" || ch === "(" || ch === "{") depth++;
      else if (ch === "]" || ch === ")" || ch === "}") depth = Math.max(0, depth - 1);
      else if (ch === ";" && !piped && !depth && !/[#&]\w+$/.test(line.slice(start, i))) { out.push(line.slice(start, i)); start = i + 1; }
    }
    out.push(line.slice(start));
    return out.map((part) => part.trim()).filter(Boolean);
  }

  /** One `A & B --> C` statement → node and edge mentions, or null when it does not parse. */
  function parseEdgeStatement(s) {
    let i = 0;
    const nodes = [], edges = [];
    const sticky = (re) => { re.lastIndex = i; const m = re.exec(s); if (m) i = re.lastIndex; return m; };

    function node() {
      const m = sticky(RE_ID);
      if (!m) return null;
      const out = { id: m[0] };
      if (s.startsWith("@{", i)) {
        const meta = parseMeta(s, i + 1);
        if (!meta) return null;
        if (meta.shape != null || meta.label != null) {
          out.shape = META_SHAPES[String(meta.shape == null ? "rect" : meta.shape).toLowerCase()] || "rect";
          if (meta.label != null) out.lines = toLines(`"${meta.label}"`);
        }
        i = meta.end;
      } else for (const [open, closers, shape] of SHAPES) {
        if (!s.startsWith(open, i)) continue;
        let j = i + open.length, label;
        while (s[j] === " ") j++;
        if (s[j] === '"') {
          const close = s.indexOf('"', j + 1);
          if (close < 0) return null;
          label = s.slice(j, close + 1); // with its quotes: toLines tells a "`Markdown string`" by them
          j = close + 1;
          while (s[j] === " ") j++;
          const closer = closers.find((c) => s.startsWith(c, j));
          if (!closer) return null;
          j += closer.length;
        } else {
          let best = -1, len = 0;
          for (const c of closers) {
            const at = s.indexOf(c, j);
            if (at >= 0 && (best < 0 || at < best)) { best = at; len = c.length; }
          }
          if (best < 0) return null;
          label = s.slice(j, best);
          j = best + len;
        }
        out.lines = toLines(label);
        out.shape = shape;
        i = j;
        break;
      }
      sticky(RE_CLASS);
      nodes.push(out);
      return out.id;
    }

    function group() {
      const ids = [];
      do {
        const id = node();
        if (id == null) return null;
        ids.push(id);
      } while (sticky(RE_AMP));
      return ids;
    }

    function edge() {
      let m = sticky(RE_EDGE);
      if (m) {
        const out = { style: "solid", head: "none", tail: m[1] === "<", lines: null };
        if (m[2]) out.head = HEADS[m[3]];
        else if (m[5]) { out.style = "dotted"; if (m[6]) out.head = HEADS[m[6]]; }
        else if (m[7]) { out.style = "thick"; out.head = HEADS[m[8]]; }
        else if (m[9]) out.style = "thick";
        else if (m[10]) out.style = "invisible";
        const pipe = sticky(RE_PIPE_QUOTED) || sticky(RE_PIPE);
        if (pipe) out.lines = toLines(pipe[1]);
        return out;
      }
      m = sticky(RE_EDGE_OPEN);
      if (!m) return null;
      const re = EDGE_CLOSE[m[2]];
      let j = i, label, close;
      while (s[j] === " " || s[j] === "\t") j++;
      if (s[j] === '"') {
        // A quoted label may hold the closing operator's own characters: -- "a -- b" -->
        const quote = s.indexOf('"', j + 1);
        if (quote < 0) return null;
        label = s.slice(j, quote + 1);
        re.lastIndex = quote + 1;
        close = re.exec(s);
        if (!close || s.slice(quote + 1, close.index).trim()) return null;
      } else {
        re.lastIndex = i;
        close = re.exec(s);
        if (!close) return null;
        label = s.slice(i, close.index);
      }
      const head = m[2] === "-." ? close[1] : close[2];
      const out = { style: m[2] === "--" ? "solid" : m[2] === "-." ? "dotted" : "thick", head: head ? HEADS[head] : "none", tail: m[1] === "<", lines: toLines(label) };
      i = re.lastIndex;
      return out;
    }

    const edgeIds = [];
    let from = group();
    if (!from) return null;
    for (;;) {
      while (s[i] === " " || s[i] === "\t") i++;
      if (i >= s.length) break;
      const named = sticky(RE_EDGE_ID); // `A e1@--> B`: the id only matters to styling
      if (named) edgeIds.push(named[1]);
      const link = edge();
      if (!link) return null;
      while (s[i] === " " || s[i] === "\t") i++;
      const to = group();
      if (!to) return null;
      for (const a of from) for (const b of to) edges.push(Object.assign({ from: a, to: b }, link));
      from = to;
    }
    return { nodes, edges, edgeIds };
  }

  /** @returns {{dir, nodes, edges, clusters}|null} */
  function parseFlowchart(lines) {
    const head = /^(?:graph|flowchart)(?:\s+(TD|TB|BT|LR|RL))?\s*(?:;(.*))?$/.exec(lines[0]);
    if (!head) return null;
    const g = { dir: head[1] === "TD" || !head[1] ? "TB" : head[1], nodes: [], edges: [], clusters: [] };
    const byId = new Map(), stack = [], edgeIds = new Set();
    let auto = 0;

    function touch(mention) {
      let nd = byId.get(mention.id);
      if (!nd) {
        nd = { id: mention.id, lines: [mention.id], shape: "rect", cluster: -1 };
        byId.set(nd.id, nd);
        g.nodes.push(nd);
      }
      if (mention.shape) { nd.shape = mention.shape; if (mention.lines) nd.lines = mention.lines; }
      if (nd.cluster < 0 && stack.length) nd.cluster = stack[stack.length - 1];
    }

    const rows = lines.slice(1), body = [];
    if (head[2]) rows.unshift(head[2]);
    // A `@{ … }` block may run over several lines; its lines become one statement.
    for (let k = 0; k < rows.length; k++) {
      let line = rows[k];
      for (let at = line.lastIndexOf("@{"); at >= 0 && !scanMeta(line, at + 1) && k + 1 < rows.length; at = line.lastIndexOf("@{")) {
        line += (/[{,]$/.test(line) ? " " : ", ") + rows[++k];
      }
      body.push(line);
    }
    for (const line of body) {
      for (const s of splitStatements(line)) {
        if (s === "end") { stack.pop(); continue; }
        if (RE_IGNORED.test(s)) continue;
        const styled = RE_EDGE_META.exec(s);
        if (styled && edgeIds.has(styled[1])) continue; // `e1@{ animate: true }`
        const sub = /^subgraph(?:\s+(.*))?$/.exec(s);
        if (sub) {
          const rest = (sub[1] || "").trim(), named = /^([^\s\[]+)\s*\[(.*)\]$/.exec(rest);
          const quoted = rest[0] === '"';
          const id = named ? named[1] : rest && !quoted ? rest : `km-subgraph-${auto++}`;
          g.clusters.push({ id, lines: toLines(named ? named[2] : rest), parent: stack.length ? stack[stack.length - 1] : -1 });
          stack.push(g.clusters.length - 1);
          if (g.clusters.length > MAX_CLUSTERS) return null;
          continue;
        }
        const parsed = parseEdgeStatement(s);
        if (!parsed) return null; // strict: a diagram with a statement missing would mislead
        parsed.nodes.forEach(touch);
        for (const id of parsed.edgeIds) edgeIds.add(id);
        for (const e of parsed.edges) g.edges.push(e);
        if (g.nodes.length > MAX_NODES || g.edges.length > MAX_EDGES) return null;
      }
    }

    // An edge to a subgraph id goes to the subgraph's first member instead.
    for (let c = 0; c < g.clusters.length; c++) {
      const ghost = byId.get(g.clusters[c].id);
      if (!ghost || ghost.shape !== "rect" || ghost.lines[0] !== ghost.id) continue;
      const member = g.nodes.find((nd) => nd !== ghost && inCluster(g, nd.cluster, c));
      if (!member) continue;
      for (const e of g.edges) {
        if (e.from === ghost.id) e.from = member.id;
        if (e.to === ghost.id) e.to = member.id;
      }
      g.nodes.splice(g.nodes.indexOf(ghost), 1);
    }
    g.edges = g.edges.filter((e) => !(e.style === "invisible" && e.from === e.to));
    return g.nodes.length ? g : null;
  }

  function inCluster(g, cluster, target) {
    for (let c = cluster; c >= 0; c = g.clusters[c].parent) if (c === target) return true;
    return false;
  }

  /** Cluster indices from outermost to innermost. */
  function clusterChain(g, cluster) {
    const chain = [];
    for (let c = cluster; c >= 0 && chain.length < 64; c = g.clusters[c].parent) chain.unshift(c);
    return chain;
  }

  // ------------------------------------------------------ flowchart: layout

  function sizeNode(nd) {
    const t = measure(nd.lines), w = Math.max(40, t.w + 24), h = t.h + 16;
    nd.w = w; nd.h = h; nd.tx = 0; nd.ty = 0; // tx, ty: label offset from the centre
    switch (nd.shape) {
      case "stadium": nd.w = w + h / 2; break;
      case "subroutine": nd.w = w + 16; break;
      case "cylinder": nd.h = h + 14; nd.ty = 3.5; break;
      case "circle": nd.w = nd.h = Math.max(40, Math.sqrt(t.w * t.w + t.h * t.h) + 16); break;
      case "diamond": nd.w = Math.max(56, t.w * 1.5 + 30); nd.h = t.h * 3 + 12; break;
      case "hexagon": nd.w = w + h / 2; break;
      case "parallelogram": case "parallelogram-alt": nd.w = w + (h / 3) * 2; break;
      case "asymmetric": nd.w = w + h / 4; nd.tx = h / 8; break;
    }
  }

  /** Distance from a node's centre to its outline towards one side ("l" "r" "t" "b"), `off` away from the axis. */
  function edgeDist(nd, side, off) {
    const horizontal = side === "l" || side === "r";
    const half = horizontal ? nd.w / 2 : nd.h / 2, cross = horizontal ? nd.h / 2 : nd.w / 2;
    if (nd.shape === "circle") return Math.sqrt(Math.max(0, half * half - off * off));
    if (nd.shape === "diamond") return half * Math.max(0, 1 - Math.abs(off) / cross);
    if (horizontal && nd.shape === "hexagon") return half - (nd.h / 4) * Math.min(1, Math.abs(off) / cross);
    if (horizontal && (nd.shape === "parallelogram" || nd.shape === "parallelogram-alt")) return half - nd.h / 6;
    if (side === "l" && nd.shape === "asymmetric") return half - (nd.h / 4) * Math.max(0, 1 - Math.abs(off) / cross);
    return half;
  }

  /**
   * Layered layout: reverse DFS back edges, rank by longest path, order layers
   * with barycenter sweeps, then place. Fills x, y on nodes and returns edge
   * routes, cluster boxes and the canvas size, all in final coordinates.
   */
  function layoutFlowchart(g, top) {
    const horiz = g.dir === "LR" || g.dir === "RL", flip = g.dir === "BT" || g.dir === "RL";
    const count = g.nodes.length, index = new Map();
    g.nodes.forEach((nd, i) => { sizeNode(nd); index.set(nd.id, i); });
    // L: layout items; real nodes first, long-edge dummies after.
    const L = g.nodes.map((nd) => ({ node: nd, os: horiz ? nd.h : nd.w, rs: horiz ? nd.w : nd.h, rank: 0, chain: clusterChain(g, nd.cluster), up: [], down: [], pos: 0, ord: 0 }));
    const links = [], loops = [], out = L.map(() => []), indeg = new Array(count).fill(0);
    for (const e of g.edges) {
      e.size = e.lines && e.lines.join("") ? measure(e.lines) : null;
      const a = index.get(e.from), b = index.get(e.to);
      if (a === b) { loops.push(e); continue; }
      const link = { e, s: a, t: b, rev: false };
      links.push(link); out[a].push(link); indeg[b]++;
    }

    // 1. Break cycles: an edge that reaches a node still on the DFS stack is reversed.
    const state = new Uint8Array(count);
    const roots = [];
    for (let i = 0; i < count; i++) if (!indeg[i]) roots.push(i);
    for (let i = 0; i < count; i++) if (indeg[i]) roots.push(i);
    for (const start of roots) {
      if (state[start]) continue;
      const stack = [[start, 0]];
      state[start] = 1;
      while (stack.length) {
        const frame = stack[stack.length - 1], v = frame[0];
        if (frame[1] < out[v].length) {
          const link = out[v][frame[1]++], w = link.t;
          if (state[w] === 0) { state[w] = 1; stack.push([w, 0]); }
          else if (state[w] === 1) link.rev = true;
        } else { state[v] = 2; stack.pop(); }
      }
    }
    for (const link of links) if (link.rev) { const s = link.s; link.s = link.t; link.t = s; }

    // 2. Ranks: longest path (Kahn order), then pull sources next to their first successor.
    // With edge labels every edge spans two ranks, so each label gets a slot of its own in between.
    const step = links.some((link) => link.e.size) ? 2 : 1;
    const succ = L.map(() => []), deg = new Array(count).fill(0);
    for (const link of links) { succ[link.s].push(link.t); deg[link.t]++; }
    const queue = [];
    for (let i = 0; i < count; i++) if (!deg[i]) queue.push(i);
    for (let q = 0; q < queue.length; q++) {
      const v = queue[q];
      for (const w of succ[v]) {
        L[w].rank = Math.max(L[w].rank, L[v].rank + step);
        if (--deg[w] === 0) queue.push(w);
      }
    }
    const hasPred = new Uint8Array(count);
    for (const link of links) hasPred[link.t] = 1;
    for (let i = 0; i < count; i++) {
      if (hasPred[i] || !succ[i].length) continue;
      let min = Infinity;
      for (const w of succ[i]) min = Math.min(min, L[w].rank);
      L[i].rank = min - step;
    }

    // 3. Dummy items keep long edges inside the layering (up to a budget; past it they run direct).
    let dummies = 0;
    for (const link of links) {
      const span = L[link.t].rank - L[link.s].rank;
      link.chain = [link.s];
      if (span > 1 && dummies + span - 1 <= MAX_DUMMIES) {
        const mid = L[link.s].rank + Math.ceil(span / 2);
        for (let r = L[link.s].rank + 1; r < L[link.t].rank; r++) {
          const label = r === mid && link.e.size;
          if (label) link.label = L.length;
          L.push({ dummy: true, os: label ? (horiz ? label.h : label.w) + 8 : 0, rs: label ? (horiz ? label.w + 8 : label.h + 4) : 0, rank: r, chain: [], up: [], down: [], pos: 0, ord: 0 });
          link.chain.push(L.length - 1);
          dummies++;
        }
      }
      link.chain.push(link.t);
      for (let k = 1; k < link.chain.length; k++) {
        L[link.chain[k - 1]].down.push(link.chain[k]);
        L[link.chain[k]].up.push(link.chain[k - 1]);
      }
    }
    let ranks = 0;
    for (const item of L) ranks = Math.max(ranks, item.rank + 1);
    const layers = [];
    for (let r = 0; r < ranks; r++) layers.push([]);
    L.forEach((item, i) => layers[item.rank].push(i));
    const reindex = (layer) => layer.forEach((i, k) => { L[i].ord = k; });
    layers.forEach(reindex);

    // 4. Crossing reduction: barycenter sweeps, down then up; the order with the fewest crossings wins.
    const sweep = (layer, side, flipTies) => {
      const key = new Map();
      for (const i of layer) {
        const near = L[i][side];
        let sum = 0;
        for (const j of near) sum += L[j].ord;
        key.set(i, near.length ? sum / near.length : L[i].ord);
      }
      layer.sort((a, b) => key.get(a) - key.get(b) || (flipTies ? L[b].ord - L[a].ord : L[a].ord - L[b].ord));
      reindex(layer);
    };
    const crossings = () => {
      let found = 0;
      for (let r = 0; r + 1 < ranks; r++) {
        const segs = [];
        for (const i of layers[r]) for (const j of L[i].down) if (L[j].rank === r + 1) segs.push([L[i].ord, L[j].ord]);
        segs.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
        for (let a = 0; a < segs.length; a++) for (let b = a + 1; b < segs.length; b++) if (segs[a][1] > segs[b][1]) found++;
      }
      return found;
    };
    let best = layers.map((layer) => layer.slice()), least = crossings();
    for (let it = 0; it < 12 && least > 0; it++) {
      // Every other pair of sweeps breaks ties the other way round, which gets out of local minima.
      if (it % 2 === 0) for (let r = 1; r < ranks; r++) sweep(layers[r], "up", it % 4 >= 2);
      else for (let r = ranks - 2; r >= 0; r--) sweep(layers[r], "down", it % 4 >= 2);
      const now = crossings();
      if (now < least) { least = now; best = layers.map((layer) => layer.slice()); }
    }
    best.forEach((layer, r) => { layers[r] = layer; reindex(layer); });
    // Members of one subgraph stay next to each other in every layer.
    if (g.clusters.length) {
      const sum = g.clusters.map(() => 0), seen = g.clusters.map(() => 0);
      for (const item of L) {
        item.norm = (item.ord + 0.5) / layers[item.rank].length;
        for (const c of item.chain) { sum[c] += item.norm; seen[c]++; }
      }
      const at = (item, d) => (d < item.chain.length ? sum[item.chain[d]] / seen[item.chain[d]] : item.norm);
      for (const layer of layers) {
        layer.sort((ia, ib) => {
          const a = L[ia], b = L[ib];
          for (let d = 0; d < a.chain.length || d < b.chain.length; d++) {
            if (a.chain[d] === b.chain[d]) continue;
            return at(a, d) - at(b, d) || (a.chain[d] === undefined ? -1 : b.chain[d] === undefined ? 1 : a.chain[d] - b.chain[d]);
          }
          return a.ord - b.ord;
        });
        reindex(layer);
      }
    }

    // 5. Order-axis coordinates: packed, then pulled towards neighbours while keeping the order.
    const clusterPad = horiz ? 26 : 14;
    const sep = (a, b) => {
      let common = 0;
      while (common < a.chain.length && common < b.chain.length && a.chain[common] === b.chain[common]) common++;
      const gap = a.dummy && b.dummy ? 16 : a.dummy || b.dummy ? 24 : 36;
      return (a.os + b.os) / 2 + gap + (a.chain.length + b.chain.length - 2 * common) * clusterPad;
    };
    for (const layer of layers) {
      let x = 0;
      layer.forEach((i, k) => { if (k) x += sep(L[layer[k - 1]], L[i]); L[i].pos = x; });
      for (const i of layer) L[i].pos -= x / 2;
    }
    const relax = (layer, sides) => {
      const want = layer.map((i) => {
        let sum = 0, weight = 0;
        for (const side of sides) for (const j of L[i][side]) {
          const w = L[i].dummy && L[j].dummy ? 4 : L[i].dummy || L[j].dummy ? 2 : 1;
          sum += L[j].pos * w; weight += w;
        }
        return weight ? sum / weight : L[i].pos;
      });
      const lo = want.slice(), hi = want.slice();
      for (let k = 1; k < layer.length; k++) lo[k] = Math.max(lo[k], lo[k - 1] + sep(L[layer[k - 1]], L[layer[k]]));
      for (let k = layer.length - 2; k >= 0; k--) hi[k] = Math.min(hi[k], hi[k + 1] - sep(L[layer[k]], L[layer[k + 1]]));
      layer.forEach((i, k) => { L[i].pos = (lo[k] + hi[k]) / 2; });
    };
    for (let it = 0; it < 8; it++) {
      if (it % 2 === 0) for (let r = 1; r < ranks; r++) relax(layers[r], ["up"]);
      else for (let r = ranks - 2; r >= 0; r--) relax(layers[r], ["down"]);
    }
    for (let r = 0; r < ranks; r++) relax(layers[r], ["up", "down"]);
    // Straighten one-to-one links where the layer leaves room.
    for (let r = 1; r < ranks; r++) {
      const layer = layers[r];
      layer.forEach((i, k) => {
        const item = L[i];
        if (item.up.length !== 1 || L[item.up[0]].down.length !== 1) return;
        let want = L[item.up[0]].pos;
        if (k > 0) want = Math.max(want, L[layer[k - 1]].pos + sep(L[layer[k - 1]], item));
        if (k < layer.length - 1) want = Math.min(want, L[layer[k + 1]].pos - sep(item, L[layer[k + 1]]));
        item.pos = want;
      });
    }

    // 6. Rank-axis bands. Subgraph frames and their titles need extra room between ranks.
    const pairs = new Map();
    for (const link of links) {
      const key = Math.min(link.s, link.t) + ":" + Math.max(link.s, link.t);
      if (!pairs.has(key)) pairs.set(key, []);
      pairs.get(key).push(link);
    }
    let depth = 0;
    for (const item of L) depth = Math.max(depth, item.chain.length);
    const rankSep = (50 + Math.min(depth, 4) * 26) / step;
    const bands = [];
    let cursor = 0;
    for (let r = 0; r < ranks; r++) {
      let size = 0;
      for (const i of layers[r]) size = Math.max(size, L[i].rs);
      bands.push({ s: cursor, c: cursor + size / 2, e: cursor + size });
      cursor += size + rankSep;
    }
    const total = cursor - rankSep;
    const screen = (o, r) => (horiz ? [flip ? total - r : r, o] : [o, flip ? total - r : r]);
    for (let i = 0; i < count; i++) {
      const p = screen(L[i].pos, bands[L[i].rank].c);
      g.nodes[i].x = p[0]; g.nodes[i].y = p[1];
    }
    const sideOf = (sign) => (horiz ? (sign > 0 !== flip ? "r" : "l") : (sign > 0 !== flip ? "b" : "t"));

    // 7. Routes: a port on each end node, straight through dummy bands, S-curves across the gaps.
    const routes = [];
    for (const link of links) {
      if (link.e.style === "invisible") continue;
      const group = pairs.get(Math.min(link.s, link.t) + ":" + Math.max(link.s, link.t));
      const a = L[link.s], b = L[link.t];
      const limit = Math.max(0, Math.min(a.os, b.os) / 2 - 8);
      const off = Math.max(-limit, Math.min(limit, (group.indexOf(link) - (group.length - 1) / 2) * 16));
      const pts = [[a.pos + off, bands[a.rank].c + edgeDist(a.node, sideOf(1), off)]];
      for (let k = 1; k < link.chain.length - 1; k++) {
        const d = L[link.chain[k]];
        // A dummy in a label rank that sits on the straight course is skipped: one curve, not two.
        if (d.rank % 2 && link.chain[k] !== link.label && Math.abs(d.pos - (L[link.chain[k - 1]].pos + L[link.chain[k + 1]].pos) / 2) < 4) continue;
        pts.push([d.pos, bands[d.rank].s], [d.pos, bands[d.rank].e]);
      }
      pts.push([b.pos + off, bands[b.rank].c - edgeDist(b.node, sideOf(-1), off)]);
      // Label: on its own dummy, or at the middle of a direct route.
      const slot = link.label === undefined ? null : L[link.label];
      const at = slot ? screen(slot.pos, bands[slot.rank].c) : screen((pts[0][0] + pts[pts.length - 1][0]) / 2, (pts[0][1] + pts[pts.length - 1][1]) / 2);
      if (link.rev) pts.reverse();
      const cmds = [["M", screen(pts[0][0], pts[0][1])]];
      for (let k = 1; k < pts.length; k++) {
        const p = pts[k - 1], q = pts[k], mid = (p[1] + q[1]) / 2;
        if (Math.abs(p[0] - q[0]) < 0.5) cmds.push(["L", screen(q[0], q[1])]);
        else cmds.push(["C", screen(p[0], mid), screen(q[0], mid), screen(q[0], q[1])]);
      }
      routes.push({ e: link.e, cmds, at });
    }
    for (const e of loops) {
      if (e.style === "invisible") continue;
      // A self loop hangs off the side that the layered edges do not use.
      const nd = g.nodes[index.get(e.from)];
      if (horiz) {
        const x = nd.x, y = nd.y + edgeDist(nd, "b", 6);
        routes.push({ e, cmds: [["M", [x + 6, y]], ["C", [x + 26, y + 34], [x - 26, y + 34], [x - 6, y]]], at: [x, y + 30 + (e.size ? e.size.h / 2 : 0)] });
      } else {
        const x = nd.x + edgeDist(nd, "r", 6), y = nd.y;
        routes.push({ e, cmds: [["M", [x, y - 6]], ["C", [x + 34, y - 26], [x + 34, y + 26], [x, y + 6]]], at: [x + 30 + (e.size ? e.size.w / 2 + 4 : 0), y] });
      }
    }

    // 8. Cluster boxes, innermost first so a parent wraps its children.
    const boxes = g.clusters.map(() => null);
    for (let c = g.clusters.length - 1; c >= 0; c--) {
      let x1 = Infinity, y1 = Infinity, x2 = -Infinity, y2 = -Infinity;
      const grow = (a, b, c2, d) => { x1 = Math.min(x1, a); y1 = Math.min(y1, b); x2 = Math.max(x2, c2); y2 = Math.max(y2, d); };
      for (const nd of g.nodes) if (nd.cluster === c) grow(nd.x - nd.w / 2, nd.y - nd.h / 2, nd.x + nd.w / 2, nd.y + nd.h / 2);
      g.clusters.forEach((child, k) => { if (child.parent === c && boxes[k]) grow(boxes[k].x, boxes[k].y, boxes[k].x + boxes[k].w, boxes[k].y + boxes[k].h); });
      if (x1 === Infinity) continue;
      const lines = g.clusters[c].lines, titled = lines.join("") !== "", t = measure(lines);
      const w = Math.max(x2 - x1 + 28, titled ? t.w + 20 : 0), cx = (x1 + x2) / 2;
      const head = titled ? t.h + 4 : 0;
      boxes[c] = { x: cx - w / 2, y: y1 - 12 - head, w, h: y2 - y1 + 24 + head, lines: titled ? lines : null };
    }

    // 9. Shift everything so the drawing starts at the margin.
    let x1 = Infinity, y1 = Infinity, x2 = -Infinity, y2 = -Infinity;
    const grow = (a, b, c, d) => { x1 = Math.min(x1, a); y1 = Math.min(y1, b); x2 = Math.max(x2, c); y2 = Math.max(y2, d); };
    for (const nd of g.nodes) grow(nd.x - nd.w / 2, nd.y - nd.h / 2, nd.x + nd.w / 2, nd.y + nd.h / 2);
    for (const box of boxes) if (box) grow(box.x, box.y, box.x + box.w, box.y + box.h);
    for (const route of routes) {
      for (const cmd of route.cmds) for (let k = 1; k < cmd.length; k++) grow(cmd[k][0] - 2, cmd[k][1] - 2, cmd[k][0] + 2, cmd[k][1] + 2);
      if (route.e.size) grow(route.at[0] - route.e.size.w / 2 - 4, route.at[1] - route.e.size.h / 2 - 2, route.at[0] + route.e.size.w / 2 + 4, route.at[1] + route.e.size.h / 2 + 2);
    }
    const dx = MARGIN - x1, dy = top - y1;
    for (const nd of g.nodes) { nd.x += dx; nd.y += dy; }
    for (const box of boxes) if (box) { box.x += dx; box.y += dy; }
    for (const route of routes) {
      for (const cmd of route.cmds) for (let k = 1; k < cmd.length; k++) cmd[k] = [cmd[k][0] + dx, cmd[k][1] + dy];
      route.at = [route.at[0] + dx, route.at[1] + dy];
    }
    return { routes, boxes: boxes.filter(Boolean), width: x2 - x1 + 2 * MARGIN, height: y2 - y1 + top + MARGIN };
  }

  // ------------------------------------------------------ flowchart: render

  function points(list) {
    return list.map((p) => `${n(p[0])},${n(p[1])}`).join(" ");
  }

  function nodeShape(nd) {
    const w = nd.w, h = nd.h, x = nd.x - w / 2, y = nd.y - h / 2, c = 'class="km-node-shape"';
    const box = `x="${n(x)}" y="${n(y)}" width="${n(w)}" height="${n(h)}"`;
    const poly = (list) => `<polygon ${c} points="${points(list)}"/>`;
    switch (nd.shape) {
      case "round": return `<rect ${c} ${box} rx="6" ry="6"/>`;
      case "stadium": return `<rect ${c} ${box} rx="${n(h / 2)}" ry="${n(h / 2)}"/>`;
      case "subroutine":
        return `<rect ${c} ${box}/><path ${c} fill="none" d="M${n(x + 8)} ${n(y)}V${n(y + h)}M${n(x + w - 8)} ${n(y)}V${n(y + h)}"/>`;
      case "cylinder": {
        const rx = n(w / 2), top = n(y + 7), bottom = n(y + h - 7);
        return `<path ${c} d="M${n(x)} ${top}A${rx} 7 0 0 1 ${n(x + w)} ${top}V${bottom}A${rx} 7 0 0 1 ${n(x)} ${bottom}Z"/>` +
          `<path ${c} fill="none" d="M${n(x)} ${top}A${rx} 7 0 0 0 ${n(x + w)} ${top}"/>`;
      }
      case "circle": return `<circle ${c} cx="${n(nd.x)}" cy="${n(nd.y)}" r="${n(w / 2)}"/>`;
      case "diamond": return poly([[nd.x, y], [x + w, nd.y], [nd.x, y + h], [x, nd.y]]);
      case "hexagon": { const k = h / 4; return poly([[x + k, y], [x + w - k, y], [x + w, nd.y], [x + w - k, y + h], [x + k, y + h], [x, nd.y]]); }
      case "parallelogram": { const k = h / 3; return poly([[x + k, y], [x + w, y], [x + w - k, y + h], [x, y + h]]); }
      case "parallelogram-alt": { const k = h / 3; return poly([[x, y], [x + w - k, y], [x + w, y + h], [x + k, y + h]]); }
      case "asymmetric": return poly([[x, y], [x + w, y], [x + w, y + h], [x, y + h], [x + h / 4, nd.y]]);
      default: return `<rect ${c} ${box}/>`;
    }
  }

  function renderFlowchart(g, title, prefix) {
    const top = MARGIN + (title ? TITLE_H : 0);
    const lay = layoutFlowchart(g, top);
    const width = Math.max(lay.width, title ? lineWidth(title) + 2 * MARGIN : 0);
    const used = new Set(), parts = [];
    if (title) parts.push(text("km-diagram-title", width / 2, MARGIN + 10, [title], "middle", true));
    for (const box of lay.boxes) {
      parts.push(`<g class="km-cluster"><rect class="km-cluster-box" x="${n(box.x)}" y="${n(box.y)}" width="${n(box.w)}" height="${n(box.h)}" rx="4" ry="4"/>` +
        (box.lines ? textBlock("km-cluster-label", box.x + box.w / 2, box.y + 6 + (box.lines.length * LH) / 2, box.lines) : "") + "</g>");
    }
    const labels = [];
    for (const route of lay.routes) {
      const e = route.e;
      const d = route.cmds.map((cmd) => cmd[0] + cmd.slice(1).map((p) => `${n(p[0])} ${n(p[1])}`).join(" ")).join("");
      let attrs = `class="km-edge${e.style === "dotted" ? " km-edge-dotted" : e.style === "thick" ? " km-edge-thick" : ""}" fill="none" d="${d}"`;
      if (e.head !== "none") { used.add(e.head); attrs += ` marker-end="url(#${prefix}-${e.head})"`; }
      if (e.tail) { used.add("arrow-start"); attrs += ` marker-start="url(#${prefix}-arrow-start)"`; }
      parts.push(`<path ${attrs}/>`);
      if (e.size) {
        const w = e.size.w + 8, h = e.size.h + 4;
        labels.push(`<rect class="km-edge-label-bg" x="${n(route.at[0] - w / 2)}" y="${n(route.at[1] - h / 2)}" width="${n(w)}" height="${n(h)}" rx="3" ry="3"/>` +
          textBlock("km-edge-label", route.at[0], route.at[1], e.lines));
      }
    }
    for (const nd of g.nodes) {
      parts.push(`<g class="km-node km-node-${nd.shape}">${nodeShape(nd)}${textBlock("km-node-label", nd.x + nd.tx, nd.y + nd.ty, nd.lines)}</g>`);
    }
    return svg("flowchart", width, lay.height, title || "flowchart", markerDefs(prefix, used) + parts.join("") + labels.join(""));
  }

  // --------------------------------------------------------------- sequence

  const RE_MESSAGE = /^(.+?)\s*(<<-->>|<<->>|-->>|->>|--x|-x|--\)|-\)|-->|->)\s*([+-])?\s*([^:]*?)\s*(?::\s*(.*))?$/;
  const RE_NOTE = /^note\s+(left of|right of|over)\s+([^:]+?)\s*:\s*(.*)$/i;
  const RE_BLOCK = /^(loop|alt|opt|par|critical|break|rect)(?:\s+(.*))?$/;
  const RE_DIVIDER = /^(else|and|option)(?:\s+(.*))?$/;
  const MESSAGE_HEADS = { ">>": "arrow", ">": "none", x: "cross", ")": "open" };

  /** @returns {{participants, items, title}|null} */
  function parseSequence(lines) {
    if (!/^sequenceDiagram\s*;?$/.test(lines[0])) return null;
    const m = { participants: [], items: [], title: "" };
    const byId = new Map(), open = [];
    let auto = false, counter = 0, messages = 0;
    const who = (id, label, person) => {
      let p = byId.get(id);
      if (!p) {
        p = { id, lines: toLines(label == null ? id : label), person: !!person };
        byId.set(id, p);
        m.participants.push(p);
      } else if (label != null) p.lines = toLines(label);
      return p;
    };

    for (const raw of lines.slice(1)) {
      const s = (/[#&]#?\w+;$/.test(raw) ? raw : raw.replace(/;$/, "")).trim(); // a closing &gt; is no separator
      let found;
      if (!s || /^(activate|deactivate|destroy|links?|properties|accTitle|accDescr)(\s|:|$)/.test(s)) continue;
      if (/^autonumber(\s|$)/.test(s)) { auto = !/\soff$/.test(s); continue; }
      if ((found = /^title(?:\s*:\s*|\s+)(.+)$/.exec(s))) { m.title = decode(found[1].trim()); continue; }
      if ((found = /^(?:create\s+)?(participant|actor)\s+(.+?)(?:\s+as\s+(.+))?$/.exec(s))) {
        const id = found[2].replace(/@\{[^}]*\}$/, "").trim(); // `API@{ "type": "boundary" }`
        if (!id) return null;
        who(id, found[3], found[1] === "actor");
        continue;
      }
      if (/^box(\s|$)/.test(s)) { open.push("box"); continue; }
      if (s === "end") { if (open.pop() !== "box") m.items.push({ t: "close" }); continue; }
      if ((found = RE_NOTE.exec(s))) {
        const ids = found[2].split(",").map((id) => id.trim()).filter(Boolean).slice(0, 2);
        if (!ids.length) return null;
        ids.forEach((id) => who(id));
        m.items.push({ t: "note", place: found[1].toLowerCase(), ids, lines: toLines(found[3]) });
        continue;
      }
      if ((found = RE_BLOCK.exec(s))) {
        open.push(found[1]);
        m.items.push({ t: "open", kind: found[1], label: found[1] === "rect" ? "" : decode((found[2] || "").trim()) });
        continue;
      }
      if ((found = RE_DIVIDER.exec(s))) {
        if (open.length && open[open.length - 1] !== "box") m.items.push({ t: "divider", label: decode((found[2] || "").trim()) });
        continue;
      }
      // Strict from here on: a line that is no message would leave a hole in the diagram.
      if (!(found = RE_MESSAGE.exec(s)) || !found[4]) return null;
      {
        if (++messages > MAX_MESSAGES) return null;
        const both = found[2].startsWith("<<"), arrow = both ? found[2].slice(2) : found[2], dashed = arrow.startsWith("--");
        const msg = { t: "message", from: who(found[1].trim()).id, to: who(found[4].trim()).id, dashed, both, head: MESSAGE_HEADS[arrow.slice(dashed ? 2 : 1)], lines: toLines(found[5] || "") };
        if (auto) msg.lines[0] = `${++counter}. ${msg.lines[0]}`.trim();
        m.items.push(msg);
      }
    }
    // `end` without an opener is dropped; an unclosed block is closed at the end.
    let depth = 0;
    m.items = m.items.filter((item) => {
      if (item.t === "open") depth++;
      else if (item.t === "close") { if (!depth) return false; depth--; }
      return true;
    });
    while (depth-- > 0) m.items.push({ t: "close" });
    return m.participants.length && m.participants.length <= MAX_PARTICIPANTS ? m : null;
  }

  function renderSequence(m, title, prefix) {
    const P = m.participants, at = new Map();
    P.forEach((p, i) => { const t = measure(p.lines); p.w = Math.max(72, t.w + 24); p.h = t.h + 16; at.set(p.id, i); });
    let actorH = 0;
    for (const p of P) actorH = Math.max(actorH, p.h);

    // Lifeline spacing: wide enough for the boxes, the message labels and the notes.
    const gaps = P.slice(1).map((p, i) => Math.max(100, (P[i].w + p.w) / 2 + 30));
    const need = (lo, hi, width) => {
      if (lo < 0 || hi >= P.length || lo >= hi) return;
      let span = 0;
      for (let k = lo; k < hi; k++) span += gaps[k];
      if (span < width) for (let k = lo; k < hi; k++) gaps[k] += (width - span) / (hi - lo);
    };
    for (const item of m.items) {
      if (item.lines) item.size = measure(item.lines);
      if (item.t === "message") {
        const a = at.get(item.from), b = at.get(item.to);
        if (a === b) need(a, a + 1, item.size.w + 64);
        else need(Math.min(a, b), Math.max(a, b), item.size.w + 28);
      } else if (item.t === "note") {
        const a = at.get(item.ids[0]), b = at.get(item.ids[item.ids.length - 1]), w = item.size.w + 20;
        if (item.place === "left of") need(a - 1, a, w + 24);
        else if (item.place === "right of") need(a, a + 1, w + 24);
        else if (a === b) { need(a - 1, a, w / 2 + 16); need(a, a + 1, w / 2 + 16); }
        else need(Math.min(a, b), Math.max(a, b), w - 16);
      }
    }
    const xs = [0];
    for (const gap of gaps) xs.push(xs[xs.length - 1] + gap);

    // Layout pass: `ops` draw later, once the horizontal offset is known.
    let minX = xs[0] - P[0].w / 2, maxX = xs[P.length - 1] + P[P.length - 1].w / 2;
    const ext = (a, b) => { minX = Math.min(minX, a); maxX = Math.max(maxX, b); };
    let ox = 0;
    const X = (v) => n(v + ox);
    const top = MARGIN + (title ? TITLE_H : 0), used = new Set(), ops = [], frames = [], stack = [];
    let y = top + actorH + 14;

    for (const item of m.items) {
      if (item.t === "message") {
        const a = xs[at.get(item.from)], b = xs[at.get(item.to)], lines = item.lines, has = lines.join("") !== "";
        const cls = `class="km-message${item.dashed ? " km-message-dashed" : ""}" fill="none"`;
        if (item.head !== "none") used.add(item.head);
        if (item.both) used.add("arrow-start");
        const marker = (item.head !== "none" ? ` marker-end="url(#${prefix}-${item.head})"` : "") + (item.both ? ` marker-start="url(#${prefix}-arrow-start)"` : "");
        if (a === b) {
          const h = Math.max(20, has ? item.size.h : 0), y0 = y + 10 + (h - 20) / 2, mid = y + 10 + h / 2;
          ops.push(() => `<path ${cls} d="M${X(a)} ${n(y0)}h40v20h-40"${marker}/>` + (has ? textBlock("km-message-label", a + ox + 48, mid, lines, "start") : ""));
          ext(a, a + 48 + (has ? item.size.w : 0));
          y += h + 24;
        } else {
          y += 8 + (has ? item.size.h : 10);
          const line = y;
          ops.push(() => (has ? text("km-message-label", (a + b) / 2 + ox, line - 7 - (lines.length - 1) * LH, lines, "middle", false) : "") +
            `<path ${cls} d="M${X(a)} ${n(line)}L${X(b)} ${n(line)}"${marker}/>`);
          ext((a + b) / 2 - item.size.w / 2, (a + b) / 2 + item.size.w / 2);
          y += 14;
        }
      } else if (item.t === "note") {
        const a = xs[at.get(item.ids[0])], b = xs[at.get(item.ids[item.ids.length - 1])];
        let w = item.size.w + 20, x;
        const h = item.size.h + 10, lines = item.lines;
        if (item.place === "left of") x = a - 12 - w;
        else if (item.place === "right of") x = a + 12;
        else { w = Math.max(w, Math.abs(b - a) + 40); x = (a + b) / 2 - w / 2; }
        y += 6;
        const y0 = y;
        ops.push(() => `<rect class="km-note" x="${X(x)}" y="${n(y0)}" width="${n(w)}" height="${n(h)}" rx="2" ry="2"/>` + textBlock("km-note-label", x + ox + w / 2, y0 + h / 2, lines));
        ext(x, x + w);
        y += h + 10;
      } else if (item.t === "open") {
        y += 8;
        stack.push({ kind: item.kind, label: item.label, y1: y, dividers: [], level: 1 });
        y += item.kind === "rect" ? 6 : 26;
      } else if (item.t === "divider" && stack.length) {
        y += 6;
        stack[stack.length - 1].dividers.push({ y, label: item.label });
        y += 24;
      } else if (item.t === "close" && stack.length) {
        const frame = stack.pop();
        y += 6;
        frame.y2 = y;
        if (stack.length) stack[stack.length - 1].level = Math.max(stack[stack.length - 1].level, frame.level + 1);
        frames.push(frame);
        y += 8;
      }
    }
    y += 10;
    const bottom = y, innerMin = minX, innerMax = maxX;

    const frameOps = frames.map((f) => {
      const tab = f.kind === "rect" ? 0 : lineWidth(f.kind) + 16, label = f.label ? `[${f.label}]` : "";
      const x1 = innerMin - 10 * f.level, x2 = Math.max(innerMax + 10 * f.level, x1 + tab + (label ? lineWidth(label) + 24 : 8));
      for (const d of f.dividers) if (d.label) ext(x1, x1 + lineWidth(d.label) + 36);
      ext(x1, x2);
      return () => {
        let out = `<rect class="km-frame" fill="none" x="${X(x1)}" y="${n(f.y1)}" width="${n(x2 - x1)}" height="${n(f.y2 - f.y1)}"/>`;
        if (tab) {
          out += `<path class="km-frame-tab" d="M${X(x1)} ${n(f.y1)}h${n(tab)}v14l-6 6h${n(6 - tab)}z"/>` + textBlock("km-frame-tab-label", x1 + ox + tab / 2, f.y1 + 10, [f.kind]);
          if (label) out += textBlock("km-frame-label", x1 + ox + tab + 8, f.y1 + 10, [label], "start");
        }
        for (const d of f.dividers) {
          out += `<path class="km-frame-divider" fill="none" d="M${X(x1)} ${n(d.y)}L${X(x2)} ${n(d.y)}"/>`;
          if (d.label) out += textBlock("km-frame-label", x1 + ox + 10, d.y + 12, [`[${d.label}]`], "start");
        }
        return out;
      };
    });

    const titleW = title ? lineWidth(title) : 0;
    let width = maxX - minX + 2 * MARGIN;
    ox = MARGIN - minX;
    if (titleW + 2 * MARGIN > width) { ox += (titleW + 2 * MARGIN - width) / 2; width = titleW + 2 * MARGIN; }
    const parts = [];
    if (title) parts.push(text("km-diagram-title", width / 2, MARGIN + 10, [title], "middle", true));
    P.forEach((p, i) => parts.push(`<path class="km-lifeline" fill="none" d="M${X(xs[i])} ${n(top + actorH)}L${X(xs[i])} ${n(bottom)}"/>`));
    for (const op of frameOps) parts.push(op());
    for (const op of ops) parts.push(op());
    const actor = (p, i, y0) => {
      const r = p.person ? n(actorH / 2) : "3";
      return `<g class="km-actor${p.person ? " km-actor-person" : ""}"><rect class="km-actor-box" x="${X(xs[i] - p.w / 2)}" y="${n(y0)}" width="${n(p.w)}" height="${n(actorH)}" rx="${r}" ry="${r}"/>` +
        textBlock("km-actor-label", xs[i] + ox, y0 + actorH / 2, p.lines) + "</g>";
    };
    P.forEach((p, i) => parts.push(actor(p, i, top), actor(p, i, bottom)));
    return svg("sequence", width, bottom + actorH + MARGIN, title || "sequence diagram", markerDefs(prefix, used) + parts.join(""));
  }

  // -------------------------------------------------------------------- pie

  /** @returns {{title, showData, slices}|null} */
  function parsePie(lines) {
    const head = /^pie(?=\s|$)(\s+showData)?(?:\s+title\s+(.*))?\s*$/.exec(lines[0]);
    if (!head) return null;
    const pie = { title: (head[2] || "").trim(), showData: !!head[1], slices: [] };
    for (const s of lines.slice(1)) {
      let found;
      if (s === "showData") pie.showData = true;
      else if ((found = /^title\s+(.+)$/.exec(s))) pie.title = found[1].trim();
      else if ((found = /^"([^"]*)"\s*:\s*(\d+(?:\.\d+)?|\.\d+)\s*;?\s*$/.exec(s))) { if (+found[2] > 0) pie.slices.push({ label: decode(found[1].trim()), value: +found[2] }); }
      else if (!/^(accTitle|accDescr)(\s|:|$)/.test(s)) return null; // strict, as in the other parsers
    }
    pie.title = decode(pie.title);
    if (!pie.slices.length || pie.slices.length > MAX_SLICES) return null;
    return pie;
  }

  function renderPie(pie, title) {
    const R = 90, ROW = 24, heading = pie.title || title;
    let sum = 0;
    for (const slice of pie.slices) sum += slice.value;
    const rows = pie.slices.map((slice) => {
      const pct = `${Math.round((slice.value / sum) * 1000) / 10}%`;
      return pie.showData ? `${slice.label}: ${n(slice.value)} (${pct})` : `${slice.label} (${pct})`;
    });
    let legendW = 0;
    for (const row of rows) legendW = Math.max(legendW, lineWidth(row));
    const top = MARGIN + (heading ? TITLE_H : 0), bodyH = Math.max(2 * R, rows.length * ROW);
    const width = Math.max(MARGIN + 2 * R + 28 + 20 + legendW + MARGIN, heading ? lineWidth(heading) + 2 * MARGIN : 0);
    const cx = MARGIN + R, cy = top + bodyH / 2, parts = [], inside = [];
    if (heading) parts.push(text("km-pie-title", width / 2, MARGIN + 10, [heading], "middle", true));
    let angle = -Math.PI / 2;
    pie.slices.forEach((slice, i) => {
      const cls = `km-pie-slice-${i % 8}`, sweep = (slice.value / sum) * 2 * Math.PI, end = angle + sweep, mid = angle + sweep / 2;
      if (pie.slices.length === 1 || sweep > 2 * Math.PI - 1e-6) parts.push(`<circle class="km-pie-slice ${cls}" cx="${n(cx)}" cy="${n(cy)}" r="${R}"/>`);
      else {
        parts.push(`<path class="km-pie-slice ${cls}" d="M${n(cx)} ${n(cy)}L${n(cx + R * Math.cos(angle))} ${n(cy + R * Math.sin(angle))}` +
          `A${R} ${R} 0 ${sweep > Math.PI ? 1 : 0} 1 ${n(cx + R * Math.cos(end))} ${n(cy + R * Math.sin(end))}Z"/>`);
      }
      if (slice.value / sum >= 0.06) inside.push(text("km-pie-label", cx + R * 0.62 * Math.cos(mid), cy + R * 0.62 * Math.sin(mid), [`${Math.round((slice.value / sum) * 100)}%`], "middle", true));
      const ly = cy - (rows.length * ROW) / 2 + i * ROW + ROW / 2, lx = MARGIN + 2 * R + 28;
      parts.push(`<rect class="km-pie-swatch ${cls}" x="${n(lx)}" y="${n(ly - 6)}" width="12" height="12" rx="2" ry="2"/>` + text("km-pie-legend-label", lx + 20, ly, [rows[i]], "start", true));
      angle = end;
    });
    return svg("pie", width, top + bodyH + MARGIN, heading || "pie chart", parts.join("") + inside.join(""));
  }

  // ------------------------------------------------------------------ entry

  /** @returns {string|null} SVG markup, or null when the source is unsupported, invalid or too big */
  NS.renderMermaid = function renderMermaid(source, options) {
    try {
      if (typeof source !== "string" || source.length > MAX_SOURCE) return null;
      const pre = preprocess(source);
      if (!pre.lines.length) return null;
      const custom = options && typeof options.idPrefix === "string" ? options.idPrefix.replace(/[^A-Za-z0-9_-]/g, "") : "";
      const prefix = custom || `km${hash(source)}`;
      const first = pre.lines[0];
      let out = null;
      if (/^(graph|flowchart)(?=\s|;|$)/.test(first)) {
        const g = parseFlowchart(pre.lines);
        if (g) out = renderFlowchart(g, pre.title, prefix);
      } else if (/^sequenceDiagram(?=\s|;|$)/.test(first)) {
        const m = parseSequence(pre.lines);
        if (m) out = renderSequence(m, m.title || pre.title, prefix);
      } else if (/^pie(?=\s|$)/.test(first)) {
        const pie = parsePie(pre.lines);
        if (pie) out = renderPie(pie, pre.title);
      }
      return out && out.length <= MAX_SVG ? out : null;
    } catch (error) {
      return null; // the reader keeps the code block
    }
  };

  NS.mermaidInternals = { preprocess, parseFlowchart, parseEdgeStatement, parseSequence, parsePie, layoutFlowchart, measure, toLines, wrapLine, decode, hash, xml };
})(typeof globalThis !== "undefined" ? globalThis : this);
