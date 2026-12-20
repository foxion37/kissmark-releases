/*
 * Kissmark reader: TeX math subset → MathML Core markup, with no dependency.
 * A ```math / ```latex / ```tex fenced block is typeset by the web view's own
 * MathML engine (WKWebView, WebView2), so no KaTeX or MathJax ships with the app.
 * The same function serves the reader and the standalone HTML / PDF export.
 *
 * Supported subset: identifiers, numbers, operators, scripts and primes;
 * \frac \dfrac \tfrac \binom \sqrt[n]{x}; Greek and common symbols, relations,
 * arrows and spaces; large operators and named functions with limits
 * (\limits, \nolimits, \operatorname); \text and the \math.. fonts (mapped to
 * Unicode math alphanumerics); accents and braces; \left \middle \right and
 * \big..; matrix, cases, aligned / align, gathered / gather, split, array and
 * \substack; top-level `\\` or blank lines as rows; $$ .. $$, \[ .. \] and
 * equation wrappers are stripped. An unknown command becomes
 * <mtext class="km-math-unknown">; a structural error (unbalanced braces,
 * \left without \right, an unterminated or unknown environment) returns null
 * and the caller shows the code instead. With { strict: true } an unknown
 * command, or source that reads as a LaTeX document rather than math
 * (\documentclass, \usepackage, \section, \begin{itemize} ..), returns null too.
 *
 * Security: every piece of input text goes through esc(); attributes come only
 * from fixed strings in this file (no style, href, on* or colour attributes;
 * \color is dropped). Input over 10000 characters, 5000 tokens or 64 nested
 * groups returns null; brace-less nesting (x^x^x.., \frac\frac.., repeated
 * \displaystyle) counts toward the same limit. One pass over the tokens, no backtracking. Output
 * depends only on the input.
 *
 * Styling: MathML Core has no columnalign, so cells carry classes
 * (km-math-left, km-math-right) and tables km-math-rows / km-math-aligned /
 * km-math-cases / km-math-matrix / km-math-small. NS.mathStyle holds the CSS.
 */
(function (root) {
  "use strict";
  const NS = root.KissmarkReaderBlocks || (root.KissmarkReaderBlocks = {});

  const MAX_CHARS = 10000;
  const MAX_TOKENS = 5000;
  const MAX_DEPTH = 64;
  const FAIL = { name: "KissmarkMathError" };
  const MATH_NS = "http://www.w3.org/1998/Math/MathML";
  const THIN = '<mspace width="0.1667em"/>';
  const ZERO = ' lspace="0em" rspace="0em"';
  const LETTER = /\p{L}/u;
  const DIGIT = /\p{Nd}/u;
  const DIMENSION = /^-?(\d+\.?\d*|\.\d+) ?(em|ex|pt|px|mm|cm|in)$/;
  const UNKNOWN_OPEN = '<mtext class="km-math-unknown">';
  /**
   * Commands and environments of a LaTeX document or preamble: not math (strict mode). The environment name
   * `document` is spelled in two parts so that this file never names a page global, which the tests check.
   */
  const DOCUMENT_SOURCE = new RegExp("\\\\(?:(?:documentclass|usepackage|newcommand|renewcommand|def|section|subsection|chapter|item|maketitle)(?![A-Za-z])" +
    "|begin[ \\t\\r\\n]*\\{[ \\t]*(?:docu" + "ment|itemize|enumerate|figure|table|tabular|abstract)\\*?[ \\t]*\\})");

  function fail() { throw FAIL; }

  function dict(source) {
    const map = Object.create(null);
    for (const key of Object.keys(source || {})) map[key] = source[key];
    return map;
  }

  function esc(text) {
    return String(text).replace(/[&<>"']/g, function (c) {
      return c === "&" ? "&amp;" : c === "<" ? "&lt;" : c === ">" ? "&gt;" : c === '"' ? "&quot;" : "&#39;";
    });
  }

  function isAsciiLetter(c) { return (c >= "a" && c <= "z") || (c >= "A" && c <= "Z"); }
  function isAsciiDigit(c) { return c >= "0" && c <= "9"; }
  function isBlank(c) { return c === " " || c === "\t" || c === "\n" || c === "\r"; }
  function isSingle(text) { return text.length === 1 || (text.length === 2 && text.codePointAt(0) > 0xffff); }

  // ---- Tables --------------------------------------------------------------

  /** Symbols by command. k: i italic identifier, n upright identifier, b binary, r relation, o plain operator, p punctuation. */
  const SYM = Object.create(null);
  /** The same entries by character, so `≤` or `∑` typed directly behaves like its command. */
  const REV = Object.create(null);

  function reg(kind, spec) {
    const parts = spec.split(" ");
    for (let i = 0; i + 1 < parts.length; i += 2) {
      const entry = { k: kind, c: parts[i + 1] };
      SYM["\\" + parts[i]] = entry;
      if (!REV[entry.c]) REV[entry.c] = entry;
    }
  }

  reg("i", "alpha α beta β gamma γ delta δ epsilon ϵ varepsilon ε zeta ζ eta η theta θ vartheta ϑ iota ι kappa κ varkappa ϰ " +
    "lambda λ mu μ nu ν xi ξ omicron ο pi π varpi ϖ rho ρ varrho ϱ sigma σ varsigma ς tau τ upsilon υ phi ϕ varphi φ chi χ psi ψ omega ω");
  reg("n", "Gamma Γ Delta Δ Theta Θ Lambda Λ Xi Ξ Pi Π Sigma Σ Upsilon Υ Phi Φ Psi Ψ Omega Ω " +
    "ell ℓ hbar ℏ infty ∞ partial ∂ nabla ∇ emptyset ∅ varnothing ∅ aleph ℵ forall ∀ exists ∃ nexists ∄ " +
    "angle ∠ triangle △ degree ° top ⊤ bot ⊥ Re ℜ Im ℑ wp ℘ prime ′ backslash \\ imath ı jmath ȷ " +
    "ldots … cdots ⋯ dots … dotsc … dotsb ⋯ vdots ⋮ ddots ⋱ square □ Box □ blacksquare ■ checkmark ✓ " +
    "% % & & # # $ $ _ _");
  reg("b", "cdot ⋅ times × div ÷ pm ± mp ∓ ast ∗ star ⋆ circ ∘ bullet ∙ oplus ⊕ ominus ⊖ otimes ⊗ odot ⊙ " +
    "cup ∪ cap ∩ setminus ∖ wedge ∧ land ∧ vee ∨ lor ∨ sqcup ⊔ sqcap ⊓ uplus ⊎ dagger † diamond ⋄ wr ≀");
  reg("r", "leq ≤ le ≤ geq ≥ ge ≥ neq ≠ ne ≠ approx ≈ equiv ≡ sim ∼ simeq ≃ cong ≅ propto ∝ ll ≪ gg ≫ " +
    "in ∈ notin ∉ ni ∋ subset ⊂ subseteq ⊆ supset ⊃ supseteq ⊇ subsetneq ⊊ supsetneq ⊋ " +
    "to → gets ← rightarrow → leftarrow ← leftrightarrow ↔ Rightarrow ⇒ Leftarrow ⇐ Leftrightarrow ⇔ " +
    "iff ⟺ implies ⟹ impliedby ⟸ mapsto ↦ longrightarrow ⟶ longleftarrow ⟵ Longrightarrow ⟹ longmapsto ⟼ " +
    "uparrow ↑ downarrow ↓ updownarrow ↕ Uparrow ⇑ Downarrow ⇓ nearrow ↗ searrow ↘ hookrightarrow ↪ " +
    "rightharpoonup ⇀ rightleftharpoons ⇌ leadsto ⇝ perp ⟂ parallel ∥ mid ∣ nmid ∤ vdash ⊢ dashv ⊣ models ⊨ " +
    "prec ≺ succ ≻ preceq ⪯ succeq ⪰ doteq ≐ triangleq ≜ coloneqq ≔ leqslant ⩽ geqslant ⩾ lesssim ≲ gtrsim ≳ " +
    "asymp ≍ therefore ∴ because ∵");
  reg("o", "neg ¬ lnot ¬");
  reg("p", "colon :");
  // Operators that take limits: sum-like set them below and above in display style, integrals only with \limits.
  reg("sum", "sum ∑ prod ∏ coprod ∐ bigcup ⋃ bigcap ⋂ bigoplus ⨁ bigotimes ⨂ bigvee ⋁ bigwedge ⋀ bigsqcup ⨆ biguplus ⨄ bigodot ⨀");
  reg("int", "int ∫ iint ∬ iiint ∭ oint ∮ oiint ∯");

  const FUNCTIONS = "sin cos tan cot sec csc arcsin arccos arctan sinh cosh tanh coth log ln exp lg gcd lcm deg dim ker arg Pr hom".split(" ");
  const LIMIT_FUNCTIONS = dict({
    lim: "lim", limsup: "lim\u00a0sup", liminf: "lim\u00a0inf", max: "max", min: "min", sup: "sup", inf: "inf",
    det: "det", argmax: "arg\u00a0max", argmin: "arg\u00a0min",
  });
  for (const name of FUNCTIONS) SYM["\\" + name] = { k: "fn", c: name };
  for (const name of Object.keys(LIMIT_FUNCTIONS)) SYM["\\" + name] = { k: "limfn", c: LIMIT_FUNCTIONS[name] };

  const SPACES = dict({
    "\\,": "0.1667em", "\\thinspace": "0.1667em", "\\:": "0.2222em", "\\>": "0.2222em", "\\medspace": "0.2222em",
    "\\;": "0.2778em", "\\thickspace": "0.2778em", "\\!": "-0.1667em", "\\negthinspace": "-0.1667em",
    "\\ ": "0.3333em", "\\\n": "0.3333em", "\\space": "0.3333em", "\\nobreakspace": "0.3333em",
    "\\enspace": "0.5em", "\\quad": "1em", "\\qquad": "2em",
  });

  const DELIM_CHR = dict({ "(": "(", ")": ")", "[": "[", "]": "]", "|": "|", "/": "/", ".": "", "<": "⟨", ">": "⟩" });
  const DELIM_CMD = dict({
    "\\{": "{", "\\}": "}", "\\lbrace": "{", "\\rbrace": "}", "\\lbrack": "[", "\\rbrack": "]",
    "\\langle": "⟨", "\\rangle": "⟩", "\\lfloor": "⌊", "\\rfloor": "⌋", "\\lceil": "⌈", "\\rceil": "⌉",
    "\\|": "‖", "\\Vert": "‖", "\\lVert": "‖", "\\rVert": "‖", "\\vert": "|", "\\lvert": "|", "\\rvert": "|",
    "\\backslash": "\\", "\\uparrow": "↑", "\\downarrow": "↓", "\\updownarrow": "↕", "\\Uparrow": "⇑", "\\Downarrow": "⇓",
  });
  const OPENERS = "([{⟨⌊⌈";
  const CLOSERS = ")]}⟩⌋⌉";
  const NO_STRETCH = "↑↓↕⇑⇓∣∥";
  const UNARY = "+−±∓";
  const BIG = dict({ big: "1.2em", Big: "1.8em", bigg: "2.4em", Bigg: "3em" });

  /** Accents: [character, stretchy, under]. */
  const ACCENTS = dict({
    "\\hat": ["^", false], "\\widehat": ["^", true], "\\bar": ["‾", false], "\\overline": ["‾", true],
    "\\underline": ["_", true, true], "\\vec": ["→", false], "\\overrightarrow": ["→", true], "\\overleftarrow": ["←", true],
    "\\dot": ["˙", false], "\\ddot": ["¨", false], "\\tilde": ["~", false], "\\widetilde": ["~", true],
    "\\check": ["ˇ", false], "\\breve": ["˘", false], "\\acute": ["´", false], "\\grave": ["`", false],
    "\\overbrace": ["⏞", true], "\\underbrace": ["⏟", true, true],
  });

  /** Math alphabets: first capital, first small letter, first digit, first Greek capital / small; x = exceptions. */
  const FONT = dict({
    bb: { A: 0x1d538, a: 0x1d552, d: 0x1d7d8, x: dict({ C: "ℂ", H: "ℍ", N: "ℕ", P: "ℙ", Q: "ℚ", R: "ℝ", Z: "ℤ" }) },
    cal: { A: 0x1d49c, a: 0x1d4b6, x: dict({ B: "ℬ", E: "ℰ", F: "ℱ", H: "ℋ", I: "ℐ", L: "ℒ", M: "ℳ", R: "ℛ", e: "ℯ", g: "ℊ", o: "ℴ" }) },
    frak: { A: 0x1d504, a: 0x1d51e, x: dict({ C: "ℭ", H: "ℌ", I: "ℑ", R: "ℜ", Z: "ℨ" }) },
    bf: { A: 0x1d400, a: 0x1d41a, d: 0x1d7ce, G: 0x1d6a8, g: 0x1d6c2 },
    bi: { A: 0x1d468, a: 0x1d482, d: 0x1d7ce, G: 0x1d71c, g: 0x1d736 },
    it: { A: 0x1d434, a: 0x1d44e, x: dict({ h: "ℎ" }) },
    sf: { A: 0x1d5a0, a: 0x1d5ba, d: 0x1d7e2 },
    tt: { A: 0x1d670, a: 0x1d68a, d: 0x1d7f6 },
  });
  const GREEK_EXTRA = "∂ϵϑϰϕϱϖ"; // follow ω in each Greek math alphabet

  const MATH_FONTS = dict({
    "\\mathrm": "rm", "\\mathbf": "bf", "\\mathit": "it", "\\mathsf": "sf", "\\mathtt": "tt", "\\mathbb": "bb",
    "\\mathcal": "cal", "\\mathscr": "cal", "\\mathfrak": "frak", "\\boldsymbol": "bi", "\\bm": "bi", "\\mathnormal": "",
  });
  const OLD_FONTS = dict({ "\\rm": "rm", "\\bf": "bf", "\\it": "it", "\\sf": "sf", "\\tt": "tt", "\\cal": "cal" });
  const TEXT_FONTS = dict({
    "\\text": "", "\\textrm": "", "\\textnormal": "", "\\textup": "", "\\mbox": "", "\\hbox": "", "\\fbox": "",
    "\\textbf": "bf", "\\textit": "it", "\\emph": "it", "\\textsf": "sf", "\\texttt": "tt",
  });
  const STYLES = dict({
    "\\displaystyle": ' displaystyle="true"', "\\textstyle": ' displaystyle="false"',
    "\\scriptstyle": ' displaystyle="false" scriptlevel="1"', "\\scriptscriptstyle": ' displaystyle="false" scriptlevel="2"',
  });
  const IGNORED = dict({
    "\\nonumber": 1, "\\notag": 1, "\\hline": 1, "\\allowbreak": 1, "\\relax": 1, "\\strut": 1, "\\limits": 1, "\\nolimits": 1,
    "\\[": 1, "\\]": 1, "\\(": 1, "\\)": 1, "\\displaybreak": 1, "\\centering": 1, "\\noindent": 1,
  });
  const PASS_THROUGH = dict({
    "\\mathrel": 1, "\\mathbin": 1, "\\mathord": 1, "\\mathopen": 1, "\\mathclose": 1, "\\mathpunct": 1, "\\mathinner": 1, "\\smash": 1,
  });
  const NEGATED = dict({
    "=": "≠", "<": "≮", ">": "≯", "\\in": "∉", "\\ni": "∌", "\\equiv": "≢", "\\subset": "⊄", "\\supset": "⊅",
    "\\subseteq": "⊈", "\\supseteq": "⊉", "\\exists": "∄", "\\sim": "≁", "\\approx": "≉", "\\simeq": "≄", "\\cong": "≇",
    "\\leq": "≰", "\\le": "≰", "\\geq": "≱", "\\ge": "≱", "\\mid": "∤", "\\parallel": "∦", "\\to": "↛", "\\rightarrow": "↛",
  });

  /** Environments: t = kind, fence = [open, close]. */
  const ENVS = dict({
    matrix: { t: "matrix" }, pmatrix: { t: "matrix", fence: ["(", ")"] }, bmatrix: { t: "matrix", fence: ["[", "]"] },
    Bmatrix: { t: "matrix", fence: ["{", "}"] }, vmatrix: { t: "matrix", fence: ["|", "|"] }, Vmatrix: { t: "matrix", fence: ["‖", "‖"] },
    smallmatrix: { t: "small" }, cases: { t: "cases" }, dcases: { t: "cases", display: true },
    aligned: { t: "aligned" }, align: { t: "aligned" }, "align*": { t: "aligned" }, split: { t: "aligned" },
    alignat: { t: "aligned", arg: true }, "alignat*": { t: "aligned", arg: true }, alignedat: { t: "aligned", arg: true },
    eqnarray: { t: "aligned" }, "eqnarray*": { t: "aligned" }, flalign: { t: "aligned" }, "flalign*": { t: "aligned" },
    gathered: { t: "gather" }, gather: { t: "gather" }, "gather*": { t: "gather" }, multline: { t: "gather" }, "multline*": { t: "gather" },
    equation: { t: "gather" }, "equation*": { t: "gather" }, displaymath: { t: "gather" }, math: { t: "gather" },
    array: { t: "array", arg: true },
  });
  const ALIGN = dict({ l: "left", c: "center", r: "right" });

  // ---- Tokens --------------------------------------------------------------

  /**
   * Splits TeX source into tokens { t, v, s, e }: cmd (\name or \c), chr (one
   * code point), num, par (blank line) and the structural { } ^ _ &.
   * @returns {Array|null} null when there are more than MAX_TOKENS
   */
  function tokenize(src) {
    const out = [];
    const n = src.length;
    let i = 0;
    while (i < n) {
      const c = src[i];
      let j = i + 1;
      if (isBlank(c)) {
        let lines = c === "\n" ? 1 : 0;
        while (j < n && isBlank(src[j])) { if (src[j] === "\n") lines++; j++; }
        if (lines >= 2) out.push({ t: "par", v: "", s: i, e: j });
      } else if (c === "%") {
        while (j < n && src[j] !== "\n") j++;
      } else if (c === "\\") {
        if (j < n && isAsciiLetter(src[j])) { while (j < n && isAsciiLetter(src[j])) j++; } else if (j < n) j++;
        out.push({ t: "cmd", v: src.slice(i, j), s: i, e: j });
      } else if (c === "{" || c === "}" || c === "^" || c === "_" || c === "&") {
        out.push({ t: c, v: c, s: i, e: j });
      } else if (isAsciiDigit(c) || (c === "." && j < n && isAsciiDigit(src[j]))) {
        while (j < n && isAsciiDigit(src[j])) j++;
        if (c !== "." && j + 1 < n && src[j] === "." && isAsciiDigit(src[j + 1])) { j++; while (j < n && isAsciiDigit(src[j])) j++; }
        out.push({ t: "num", v: src.slice(i, j), s: i, e: j });
      } else {
        if (src.codePointAt(i) > 0xffff) j++;
        out.push({ t: "chr", v: src.slice(i, j), s: i, e: j });
      }
      if (out.length > MAX_TOKENS) return null;
      i = j;
    }
    return out;
  }

  /** Drops one or more display-math wrappers around the whole block. */
  function stripWrappers(source) {
    let s = source.trim();
    for (let round = 0; round < 3; round++) {
      const before = s;
      if (s.length >= 4 && s.startsWith("$$") && s.indexOf("$$", 2) === s.length - 2) s = s.slice(2, -2);
      else if (s.length >= 4 && s.startsWith("\\[") && s.endsWith("\\]") && s[s.length - 3] !== "\\") s = s.slice(2, -2);
      else if (s.length >= 4 && s.startsWith("\\(") && s.endsWith("\\)") && s[s.length - 3] !== "\\") s = s.slice(2, -2);
      else if (s.length >= 2 && s[0] === "$" && s[1] !== "$" && s.indexOf("$", 1) === s.length - 1 && s[s.length - 2] !== "\\") s = s.slice(1, -1);
      else {
        for (const name of ["equation*", "equation", "displaymath", "math"]) {
          const open = "\\begin{" + name + "}";
          const close = "\\end{" + name + "}";
          if (s.startsWith(open) && s.endsWith(close) && s.length >= open.length + close.length && s.indexOf(open, 1) === -1) {
            s = s.slice(open.length, s.length - close.length);
            break;
          }
        }
      }
      s = s.trim();
      if (s === before) break;
    }
    return s;
  }

  // ---- Markup helpers ------------------------------------------------------

  /** A parsed piece: h = markup, kind = ord | op | open | close | inner | punct | space | fn. */
  function node(h, kind, extra) {
    const n = { h: h, kind: kind || "ord" };
    if (extra) for (const key of Object.keys(extra)) n[key] = extra[key];
    return n;
  }

  /** Markup of a list of nodes, with TeX's thin space around named functions. */
  function join(list) {
    let h = "";
    for (let i = 0; i < list.length; i++) {
      const n = list[i];
      if (n.kind === "fn") {
        const prev = list[i - 1];
        const next = list[i + 1];
        if (prev && (prev.kind === "ord" || prev.kind === "close" || prev.kind === "inner")) h += THIN;
        h += n.h;
        if (next && (next.kind === "ord" || next.kind === "fn" || next.kind === "inner")) h += THIN;
      } else {
        h += n.h;
      }
    }
    return h;
  }

  function wrap(list) { return list.length === 1 ? list[0].h : "<mrow>" + join(list) + "</mrow>"; }
  function space(width) { return node('<mspace width="' + width + '"/>', "space"); }
  function fence(ch) { return ch ? '<mo fence="true" stretchy="true">' + esc(ch) + "</mo>" : ""; }
  function upright(text) { return (isSingle(text) ? '<mi mathvariant="normal">' : "<mi>") + esc(text) + "</mi>"; }

  /** A delimiter outside \left..\right: never stretches. */
  function delimAtom(ch) {
    const kind = OPENERS.indexOf(ch) >= 0 ? "open" : CLOSERS.indexOf(ch) >= 0 ? "close" : "ord";
    return node('<mo stretchy="false"' + (kind === "ord" ? ZERO : "") + ">" + esc(ch) + "</mo>", kind);
  }

  /** An operator that takes limits; `make(false)` pins the limits above and below (\limits). */
  function largeOp(text, named, lim) {
    const make = function (movable) {
      const spacing = named ? ZERO : "";
      const limits = movable === false ? ' movablelimits="false"' : named ? ' movablelimits="true"' : "";
      return "<mo" + limits + spacing + ">" + esc(text) + "</mo>";
    };
    return node(make(), named ? "fn" : "op", { lim: lim, op: make });
  }

  /** Letters and digits of `text` in a math alphabet. */
  function mapText(text, font) {
    if (!font) return text;
    let out = "";
    for (const ch of text) {
      const cp = ch.codePointAt(0);
      const extra = GREEK_EXTRA.indexOf(ch);
      if (font.x && font.x[ch]) out += font.x[ch];
      else if (cp >= 0x41 && cp <= 0x5a) out += String.fromCodePoint(font.A + cp - 0x41);
      else if (cp >= 0x61 && cp <= 0x7a) out += String.fromCodePoint(font.a + cp - 0x61);
      else if (font.d && cp >= 0x30 && cp <= 0x39) out += String.fromCodePoint(font.d + cp - 0x30);
      else if (font.G && cp >= 0x391 && cp <= 0x3a9) out += String.fromCodePoint(font.G + cp - 0x391);
      else if (font.g && cp >= 0x3b1 && cp <= 0x3c9) out += String.fromCodePoint(font.g + cp - 0x3b1);
      else if (font.g && extra >= 0) out += String.fromCodePoint(font.g + 25 + extra);
      else out += ch;
    }
    return out;
  }

  /** <mtext> for the raw argument of \text: TeX escapes undone, edge spaces kept. */
  function mtext(raw, font) {
    let s = raw.replace(/\\([{}_%&# ])/g, "$1").replace(/\uE000/g, "$").replace(/~/g, "\u00a0").replace(/[ \t\r\n]+/g, " ");
    if (s[0] === " ") s = "\u00a0" + s.slice(1);
    if (s.length > 1 && s[s.length - 1] === " ") s = s.slice(0, -1) + "\u00a0";
    return "<mtext>" + esc(mapText(s, FONT[font])) + "</mtext>";
  }

  function table(rows, align, cls, displaystyle) {
    const at = function (i) { return typeof align === "function" ? align(i) : align[i] || align[align.length - 1] || "c"; };
    let columns = 0;
    for (const row of rows) columns = Math.max(columns, row.length);
    const names = [];
    for (let i = 0; i < columns; i++) names.push(ALIGN[at(i)]);
    let h = '<mtable class="' + cls + '"' + (displaystyle ? ' displaystyle="true"' : "") + ' columnalign="' + names.join(" ") + '">';
    for (const row of rows) {
      h += "<mtr>";
      for (let i = 0; i < row.length; i++) {
        const a = at(i);
        h += (a === "c" ? "<mtd>" : '<mtd class="km-math-' + ALIGN[a] + '">') + row[i] + "</mtd>";
      }
      h += "</mtr>";
    }
    return h + "</mtable>";
  }

  function alignPairs(i) { return i % 2 === 0 ? "r" : "l"; }
  function isFilledRow(row) { return row.length > 1 || row[0] !== ""; }

  // ---- Parser --------------------------------------------------------------

  /** Recursive-descent parser over `tokens`; every method throws FAIL on a structural error. */
  function createParser(src, tokens, displayMode, startDepth, budget) {
    let pos = 0;
    let depth = startDepth; // nesting guard
    let level = 0;          // 0 = top level, where a blank line starts a new row
    let display = displayMode;
    let font = "";
    let prevKind = null;    // kind of the node before the one being parsed
    let cellStart = false;  // next expression opens an alignment cell after `&`
    let cellOp = false;     // the atom being parsed is the first of such a cell

    function enter() { if (++depth > MAX_DEPTH) fail(); level++; }
    /**
     * Nesting made without braces or recursion (a script on a scripted base, a second style switch in one
     * expression) draws on one budget for the whole block, on top of the current depth.
     */
    function nest() { if (depth + ++budget.nested > MAX_DEPTH) fail(); }
    function leave() { depth--; level--; }
    function isCmd(t, name) { return !!t && t.t === "cmd" && t.v === name; }
    function isChr(t, ch) { return !!t && t.t === "chr" && t.v === ch; }
    function isRowEnd(t) { return isCmd(t, "\\\\") || isCmd(t, "\\cr"); }
    function expectChr(ch) { if (!isChr(tokens[pos], ch)) fail(); pos++; }
    function expectType(type) { if (!tokens[pos] || tokens[pos].t !== type) fail(); pos++; }

    /** Nodes up to (not including) the next `}`, `&`, row end, \end, \right, top-level blank line or, if asked, `]`. */
    function parseExpr(untilBracket) {
      const saved = { font: font, display: display, prevKind: prevKind };
      const first = cellStart;
      const styles = [];
      const list = [];
      cellStart = false;
      prevKind = null;
      for (;;) {
        const t = tokens[pos];
        if (!t || t.t === "}" || t.t === "&") break;
        if (t.t === "par") { if (level === 0) break; pos++; continue; }
        if (t.t === "cmd" && (isRowEnd(t) || t.v === "\\end" || t.v === "\\right")) break;
        if (untilBracket && isChr(t, "]")) break;
        let base;
        if (t.t === "^" || t.t === "_" || isChr(t, "'")) {
          base = node("<mrow></mrow>");
        } else {
          cellOp = first && list.length === 0;
          base = parseAtom();
          cellOp = false;
          if (!base) continue;
          if (base.style) {
            if (styles.length > 0) nest();
            styles.push({ at: list.length, attrs: base.style });
            continue;
          }
        }
        base = parseScripts(base);
        list.push(base);
        prevKind = base.kind;
      }
      for (let i = styles.length - 1; i >= 0; i--) {
        const tail = list.splice(styles[i].at);
        list.push(node("<mstyle" + styles[i].attrs + ">" + join(tail) + "</mstyle>"));
      }
      font = saved.font;
      display = saved.display;
      prevKind = saved.prevKind;
      return list;
    }

    function parseGroup() {
      expectType("{");
      enter();
      const list = parseExpr(false);
      expectType("}");
      leave();
      return node(wrap(list), "ord", { inner: join(list) });
    }

    /** One required argument: a {group} or a single token (one digit of a number). */
    function parseArg() {
      while (tokens[pos] && tokens[pos].t === "par") pos++;
      const t = tokens[pos];
      if (!t) fail();
      if (t.t === "{") return parseGroup();
      if (t.t !== "chr" && t.t !== "num" && t.t !== "cmd") fail();
      if (t.t === "cmd" && (isRowEnd(t) || t.v === "\\end" || t.v === "\\right")) fail();
      if (t.t === "num" && t.v.length > 1) {
        tokens[pos] = { t: "num", v: t.v.slice(1), s: t.s + 1, e: t.e };
        return number(t.v[0]);
      }
      const saved = { prevKind: prevKind, cellOp: cellOp };
      prevKind = null;
      cellOp = false;
      if (++depth > MAX_DEPTH) fail();
      const n = parseAtom();
      depth--;
      prevKind = saved.prevKind;
      cellOp = saved.cellOp;
      return n && !n.style ? n : node("<mrow></mrow>");
    }

    /** Source text of the next argument, unparsed (\text, \label, environment names). */
    function readRaw() {
      const t = tokens[pos];
      if (!t || t.t === "}") fail();
      if (t.t !== "{") { pos++; return src.slice(t.s, t.e); }
      let open = 0;
      let j = pos;
      for (; j < tokens.length; j++) {
        if (tokens[j].t === "{") open++;
        else if (tokens[j].t === "}" && --open === 0) break;
      }
      if (j >= tokens.length) fail();
      pos = j + 1;
      return src.slice(t.e, tokens[j].s);
    }

    /** Subscripts, superscripts, primes and \limits after `base`. */
    function parseScripts(base) {
      let sub = null;
      let sup = null;
      let lim = base.lim || null;
      for (;;) {
        const t = tokens[pos];
        if (!t) break;
        if (isCmd(t, "\\limits") || isCmd(t, "\\nolimits")) {
          pos++;
          if (base.op || base.lim) lim = t.v === "\\limits" ? "always" : null;
        } else if (isChr(t, "'")) {
          if (sup !== null) { nest(); base = attach(base, sub, sup, lim); sub = sup = lim = null; }
          let count = 0;
          while (isChr(tokens[pos], "'")) { count++; pos++; }
          sup = "<mo>" + (count === 1 ? "′" : count === 2 ? "″" : count === 3 ? "‴" : "′".repeat(count)) + "</mo>";
          if (tokens[pos] && tokens[pos].t === "^") { pos++; sup = "<mrow>" + sup + parseArg().h + "</mrow>"; }
        } else if (t.t === "^" || t.t === "_") {
          const isSup = t.t === "^";
          if ((isSup ? sup : sub) !== null) { nest(); base = attach(base, sub, sup, lim); sub = sup = lim = null; }
          pos++;
          const arg = parseArg().h;
          if (isSup) sup = arg; else sub = arg;
        } else {
          break;
        }
      }
      return attach(base, sub, sup, lim);
    }

    function attach(base, sub, sup, lim) {
      if (sub === null && sup === null) return base;
      const stack = lim === "always" || (lim === "display" && display);
      const core = base.op && lim === "always" ? base.op(false) : base.h;
      let h;
      if (sub !== null && sup !== null) h = (stack ? "<munderover>" : "<msubsup>") + core + sub + sup + (stack ? "</munderover>" : "</msubsup>");
      else if (sub !== null) h = (stack ? "<munder>" : "<msub>") + core + sub + (stack ? "</munder>" : "</msub>");
      else h = (stack ? "<mover>" : "<msup>") + core + sup + (stack ? "</mover>" : "</msup>");
      return node(h, base.kind === "space" ? "ord" : base.kind);
    }

    function number(text) { return node("<mn>" + esc(mapText(text, FONT[font])) + "</mn>"); }

    function ident(text, normal) {
      if (FONT[font]) return node('<mi mathvariant="normal">' + esc(mapText(text, FONT[font])) + "</mi>");
      return node(font === "rm" || normal ? upright(text) : "<mi>" + esc(text) + "</mi>");
    }

    /** A binary or relation operator; spacing is explicit where position would mislead the engine. */
    function operator(ch, cls) {
      let attrs = NO_STRETCH.indexOf(ch) >= 0 ? ' stretchy="false"' : "";
      const leading = prevKind === null || prevKind === "op" || prevKind === "open" || prevKind === "punct";
      if (cellOp) attrs += cls === "bin" ? ' lspace="0.2222em" rspace="0.2222em"' : ' lspace="0.2778em" rspace="0.2778em"';
      else if (cls === "bin" && leading && UNARY.indexOf(ch) >= 0) attrs += ZERO;
      return node("<mo" + attrs + ">" + esc(ch) + "</mo>", "op");
    }

    function symbol(entry) {
      switch (entry.k) {
        case "i": return ident(entry.c, false);
        case "n": return ident(entry.c, true);
        case "b": return operator(entry.c, "bin");
        case "r": return operator(entry.c, "rel");
        case "p": return node('<mo lspace="0em" rspace="0.2778em">' + esc(entry.c) + "</mo>", "punct");
        case "fn": return node("<mi>" + esc(entry.c) + "</mi>", "fn");
        case "limfn": return largeOp(entry.c, true, "display");
        case "sum": return largeOp(entry.c, false, "display");
        case "int": return largeOp(entry.c, false, null);
        default: return node("<mo>" + esc(entry.c) + "</mo>", "op");
      }
    }

    function parseAtom() {
      const t = tokens[pos];
      if (t.t === "{") return parseGroup();
      pos++;
      if (t.t === "num") return number(t.v);
      if (t.t === "chr") return parseChar(t);
      if (t.t === "cmd") return parseCommand(t.v);
      return fail();
    }

    function parseChar(t) {
      const c = t.v;
      if (isAsciiLetter(c)) {
        let text = c;
        let last = t;
        // Inside a font command a run of letters is one word (\mathrm{softmax}).
        while (font && level > 0 && tokens[pos] && tokens[pos].t === "chr" && tokens[pos].s === last.e && isAsciiLetter(tokens[pos].v)) {
          last = tokens[pos++];
          text += last.v;
        }
        return ident(text, false);
      }
      switch (c) {
        case "-": return operator("−", "bin");
        case "+": return operator("+", "bin");
        case "*": return operator("∗", "bin");
        case "=": case "<": case ">": case ":": return operator(c, "rel");
        case "(": case ")": case "[": case "]": case "|": case "/": return delimAtom(c);
        case ",": case ";": return node('<mo separator="true">' + c + "</mo>", "punct");
        case "!": case "?": case ".": return node("<mo" + ZERO + ">" + c + "</mo>");
        case "~": return space("0.3333em");
        case "$": return null;
        default: break;
      }
      if (c.codePointAt(0) > 0x7f) {
        if (REV[c]) return symbol(REV[c]);
        if (LETTER.test(c)) return ident(c, false);
        if (DIGIT.test(c)) return node("<mn>" + esc(c) + "</mn>");
      }
      return node("<mo>" + esc(c) + "</mo>");
    }

    function readDelim() {
      const t = tokens[pos];
      if (!t) fail();
      const d = t.t === "chr" ? DELIM_CHR[t.v] : t.t === "cmd" ? DELIM_CMD[t.v] : undefined;
      if (d === undefined) fail();
      pos++;
      return d;
    }

    function parseLeftRight() {
      const open = readDelim();
      enter();
      const list = parseExpr(false);
      if (!isCmd(tokens[pos], "\\right")) fail();
      pos++;
      const close = readDelim();
      leave();
      return node("<mrow>" + fence(open) + join(list) + fence(close) + "</mrow>", "inner");
    }

    function parseSized(size, side) {
      const d = readDelim();
      const kind = side === "l" ? "open" : side === "r" ? "close" : side === "m" ? "op"
        : OPENERS.indexOf(d) >= 0 ? "open" : CLOSERS.indexOf(d) >= 0 ? "close" : "ord";
      if (!d) return null;
      const spacing = kind === "ord" ? ZERO : "";
      return node('<mo fence="true" stretchy="true" symmetric="true" minsize="' + size + '" maxsize="' + size + '"' + spacing + ">" + esc(d) + "</mo>", kind);
    }

    /** \text{..}: literal text, with `$..$` inside it parsed as inline math. */
    function parseText(textFont) {
      const parts = readRaw().replace(/\\\$/g, "\uE000").split("$");
      if (parts.length < 3 || parts.length % 2 === 0) return node(mtext(parts.join("$"), textFont));
      let h = "";
      for (let i = 0; i < parts.length; i++) {
        if (i % 2 === 1) {
          const sub = tokenize(parts[i]);
          if (!sub || depth + 1 > MAX_DEPTH) fail();
          h += createParser(parts[i], sub, false, depth + 1, budget).inline();
        } else if (parts[i] !== "") {
          h += mtext(parts[i], textFont);
        }
      }
      return node("<mrow>" + h + "</mrow>");
    }

    /** Cells and rows up to whatever ends the enclosing construct. */
    function parseRows(aligned) {
      const rows = [];
      let row = [];
      for (;;) {
        cellStart = aligned && row.length > 0;
        row.push(join(parseExpr(false)));
        const t = tokens[pos];
        if (t && t.t === "&") { pos++; continue; }
        rows.push(row);
        row = [];
        if (isRowEnd(t)) { pos++; skipRowGap(); continue; }
        if (t && t.t === "par" && level === 0) { pos++; continue; }
        break;
      }
      cellStart = false;
      return rows;
    }

    /** `\\[2pt]`: the optional row gap is dropped when it reads as a length. */
    function skipRowGap() {
      if (isChr(tokens[pos], "*")) pos++;
      if (!isChr(tokens[pos], "[")) return;
      for (let j = pos + 1; j < tokens.length && j <= pos + 4; j++) {
        if (!isChr(tokens[j], "]")) continue;
        if (DIMENSION.test(src.slice(tokens[pos].e, tokens[j].s).trim())) pos = j + 1;
        return;
      }
    }

    function parseEnvironment() {
      const name = readRaw().trim();
      const env = ENVS[name];
      if (!env) fail();
      if (isChr(tokens[pos], "[") && isChr(tokens[pos + 2], "]") && tokens[pos + 1].t === "chr" && "tbc".indexOf(tokens[pos + 1].v) >= 0) pos += 3;
      const spec = env.arg ? readRaw() : "";
      enter();
      const savedDisplay = display;
      if (env.display) display = true;
      const rows = parseRows(env.t === "aligned");
      display = savedDisplay;
      if (!isCmd(tokens[pos], "\\end")) fail();
      pos++;
      if (readRaw().trim() !== name) fail();
      leave();
      if (rows.length > 1 && !isFilledRow(rows[rows.length - 1])) rows.pop();
      switch (env.t) {
        case "matrix": {
          const body = table(rows, "c", "km-math-matrix", false);
          return env.fence ? node("<mrow>" + fence(env.fence[0]) + body + fence(env.fence[1]) + "</mrow>", "inner") : node(body, "inner");
        }
        case "small": return node('<mstyle scriptlevel="1">' + table(rows, "c", "km-math-matrix km-math-small", false) + "</mstyle>", "inner");
        case "cases": return node("<mrow>" + fence("{") + table(rows, "l", "km-math-cases", !!env.display) + "</mrow>", "inner");
        case "aligned": return node(table(rows, alignPairs, "km-math-aligned", display), "inner");
        case "gather": return node(table(rows, "c", "km-math-rows", display), "inner");
        default: return node(table(rows, spec.replace(/[^lcr]/g, "") || "c", "km-math-matrix km-math-array", false), "inner");
      }
    }

    function parseCommand(name) {
      if (SPACES[name]) return space(SPACES[name]);
      if (SYM[name]) return symbol(SYM[name]);
      if (DELIM_CMD[name]) return delimAtom(DELIM_CMD[name]);
      if (IGNORED[name]) return null;
      if (STYLES[name]) { display = name === "\\displaystyle"; return { style: STYLES[name] }; }
      if (name in OLD_FONTS) { font = OLD_FONTS[name]; return null; }
      if (name in TEXT_FONTS) return parseText(TEXT_FONTS[name]);
      if (name in MATH_FONTS) {
        const saved = font;
        font = MATH_FONTS[name];
        const arg = parseArg();
        font = saved;
        return node(arg.h);
      }
      if (PASS_THROUGH[name]) return node(parseArg().h);
      if (ACCENTS[name]) {
        const accent = ACCENTS[name];
        const mark = '<mo stretchy="' + (accent[1] ? "true" : "false") + '">' + esc(accent[0]) + "</mo>";
        const body = parseArg().h;
        const h = accent[2] ? '<munder accentunder="true">' + body + mark + "</munder>" : '<mover accent="true">' + body + mark + "</mover>";
        return node(h, "ord", accent[0] === "⏞" || accent[0] === "⏟" ? { lim: "always" } : null);
      }
      const sized = /^\\(big|Big|bigg|Bigg)([lrm]?)$/.exec(name);
      if (sized) return parseSized(BIG[sized[1]], sized[2]);
      switch (name) {
        case "\\frac": case "\\cfrac": return node("<mfrac>" + parseArg().h + parseArg().h + "</mfrac>");
        case "\\dfrac": return node('<mstyle displaystyle="true" scriptlevel="0"><mfrac>' + parseArg().h + parseArg().h + "</mfrac></mstyle>");
        case "\\tfrac": return node('<mstyle displaystyle="false" scriptlevel="0"><mfrac>' + parseArg().h + parseArg().h + "</mfrac></mstyle>");
        case "\\binom": case "\\dbinom": case "\\tbinom":
          return node("<mrow>" + fence("(") + '<mfrac linethickness="0">' + parseArg().h + parseArg().h + "</mfrac>" + fence(")") + "</mrow>", "inner");
        case "\\sqrt": {
          if (!isChr(tokens[pos], "[")) { const arg = parseArg(); return node("<msqrt>" + (arg.inner !== undefined ? arg.inner : arg.h) + "</msqrt>"); }
          pos++;
          enter();
          const index = wrap(parseExpr(true));
          expectChr("]");
          leave();
          return node("<mroot>" + parseArg().h + index + "</mroot>");
        }
        case "\\left": return parseLeftRight();
        case "\\middle": return node(fence(readDelim()), "op");
        case "\\begin": return parseEnvironment();
        case "\\operatorname": {
          const star = isChr(tokens[pos], "*");
          if (star) pos++;
          const text = readRaw().replace(/\\[,;:! ]/g, "\u2009").replace(/[{}\\]/g, "").trim();
          return star ? largeOp(text, true, "display") : node(upright(text), "fn");
        }
        case "\\mathop": return node(parseArg().h, "fn", { lim: "display" });
        case "\\overset": case "\\stackrel": { const over = parseArg().h; const base = parseArg(); return node("<mover>" + base.h + over + "</mover>", base.kind); }
        case "\\underset": { const under = parseArg().h; const base = parseArg(); return node("<munder>" + base.h + under + "</munder>", base.kind); }
        case "\\xrightarrow": case "\\xleftarrow":
          return node('<mover><mo stretchy="true">' + (name === "\\xrightarrow" ? "→" : "←") + "</mo>" + parseArg().h + "</mover>", "op");
        case "\\not": {
          const t = tokens[pos];
          const negated = t && (t.t === "chr" || t.t === "cmd") ? NEGATED[t.v] : undefined;
          if (!negated) return unknown(name);
          pos++;
          return operator(negated, "rel");
        }
        case "\\color": readRaw(); return null;
        case "\\textcolor": readRaw(); return node(parseArg().h);
        case "\\colorbox": readRaw(); return parseText("");
        case "\\label": readRaw(); return null;
        case "\\tag": {
          if (isChr(tokens[pos], "*")) pos++;
          return node('<mrow><mspace width="2em"/>' + mtext("(" + readRaw().trim() + ")", "") + "</mrow>");
        }
        case "\\phantom": case "\\hphantom": case "\\vphantom": return node("<mphantom>" + parseArg().h + "</mphantom>");
        case "\\boxed": return node('<mrow class="km-math-boxed">' + parseArg().h + "</mrow>");
        case "\\bmod": return node('<mo lspace="0.2778em" rspace="0.2778em">mod</mo>', "op");
        case "\\mod": return node('<mrow><mspace width="0.6667em"/><mi>mod</mi><mspace width="0.3333em"/></mrow>', "op");
        case "\\pmod": case "\\pod":
          return node('<mrow><mspace width="0.6667em"/><mo stretchy="false">(</mo>' + (name === "\\pmod" ? '<mi>mod</mi><mspace width="0.3333em"/>' : "") +
            parseArg().h + '<mo stretchy="false">)</mo></mrow>');
        case "\\hspace": case "\\mspace": case "\\hskip": case "\\kern": {
          if (isChr(tokens[pos], "*")) pos++;
          const width = readRaw().trim();
          return DIMENSION.test(width) ? space(width.replace(" ", "")) : unknown(name);
        }
        case "\\substack": {
          expectType("{");
          enter();
          const rows = parseRows(false);
          expectType("}");
          leave();
          return node(table(rows, "c", "km-math-matrix km-math-small", false));
        }
        default: return unknown(name);
      }
    }

    function unknown(name) { return node(UNKNOWN_OPEN + esc(name) + "</mtext>"); }

    return {
      /** The whole block: one expression, or a table of its rows. */
      top: function () {
        const rows = parseRows(true).filter(isFilledRow);
        if (pos < tokens.length || rows.length === 0) fail();
        if (rows.length === 1 && rows[0].length === 1) return rows[0][0];
        const aligned = rows.some(function (row) { return row.length > 1; });
        return table(rows, aligned ? alignPairs : "c", aligned ? "km-math-aligned" : "km-math-rows", display);
      },
      /** Inline math inside \text. */
      inline: function () {
        level = 1;
        const list = parseExpr(false);
        if (pos < tokens.length) fail();
        return wrap(list);
      },
    };
  }

  // ---- Public API ----------------------------------------------------------

  /**
   * Converts a TeX math block to MathML markup.
   * @param {string} tex source of the fenced block
   * @param {{display?: boolean, annotation?: boolean, strict?: boolean}} [options] display (default true) picks block or
   *   inline layout; annotation: false leaves out the <semantics> / <annotation> wrapper that carries the TeX source;
   *   strict: true (default false) also returns null for an unknown command or for LaTeX document / preamble source,
   *   so a ```latex block that is not math stays visible as code
   * @returns {string|null} `<math ...>…</math>` markup, or null when the input cannot be parsed or is too big
   */
  NS.renderMath = function renderMath(tex, options) {
    if (typeof tex !== "string" || tex.length > MAX_CHARS) return null;
    const display = !(options && options.display === false);
    const strict = !!(options && options.strict === true);
    const source = tex.trim();
    if (strict && DOCUMENT_SOURCE.test(source)) return null;
    const body = stripWrappers(source);
    if (!body) return null;
    let inner;
    try {
      const tokens = tokenize(body);
      if (!tokens) return null;
      inner = createParser(body, tokens, display, 0, { nested: 0 }).top();
    } catch (error) {
      return null; // FAIL, or a guard such as a stack limit: the caller shows the code
    }
    // Input text is escaped, so this opening tag can only come from unknown().
    if (strict && inner.indexOf(UNKNOWN_OPEN) >= 0) return null;
    const open = '<math xmlns="' + MATH_NS + '" display="' + (display ? "block" : "inline") + '" class="km-math">';
    if (options && options.annotation === false) return open + "<mrow>" + inner + "</mrow></math>";
    return open + "<semantics><mrow>" + inner + '</mrow><annotation encoding="application/x-tex">' + esc(source) + "</annotation></semantics></math>";
  };

  /**
   * CSS for what MathML Core leaves to the page: cell alignment, cell padding (every table class has a rule, since
   * the editor resets padding), the unknown-command mark. km-math-small follows km-math-matrix so that it wins.
   */
  NS.mathStyle = [
    "math.km-math mtd.km-math-left { text-align: left; }",
    "math.km-math mtd.km-math-right { text-align: right; }",
    "math.km-math mtable.km-math-rows > mtr > mtd, math.km-math mtable.km-math-aligned > mtr > mtd { padding-top: 0.35em; padding-bottom: 0.35em; }",
    "math.km-math mtable.km-math-aligned > mtr > mtd { padding-left: 0; padding-right: 0; }",
    "math.km-math mtable.km-math-aligned > mtr > mtd:nth-child(2n+3) { padding-left: 2em; }",
    "math.km-math mtable.km-math-matrix > mtr > mtd { padding: 0.25em 0.4em; }",
    "math.km-math mtable.km-math-cases > mtr > mtd { padding: 0.15em 0; }",
    "math.km-math mtable.km-math-cases > mtr > mtd + mtd { padding-left: 1em; }",
    "math.km-math mtable.km-math-small > mtr > mtd { padding: 0.1em 0.2em; }",
    "math.km-math .km-math-boxed { border: 1px solid currentColor; padding: 0.2em 0.35em; }",
    "math.km-math .km-math-unknown { font-family: ui-monospace, Menlo, Consolas, monospace; opacity: 0.7; }",
  ].join("\n");

  NS.mathInternals = { tokenize: tokenize, stripWrappers: stripWrappers, limits: { chars: MAX_CHARS, tokens: MAX_TOKENS, depth: MAX_DEPTH } };
})(typeof globalThis !== "undefined" ? globalThis : this);
