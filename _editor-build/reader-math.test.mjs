// Tests for the reader's TeX → MathML converter (Kissmark/Resources/Editor/reader-math.js),
// loaded the way the web view loads it: a plain script in a fresh global.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const scriptPath = join(dirname(fileURLToPath(import.meta.url)), "..", "Kissmark", "Resources", "Editor", "reader-math.js");
const scriptSource = readFileSync(scriptPath, "utf8");

function load() {
  const context = vm.createContext({});
  vm.runInContext(scriptSource, context, { filename: "reader-math.js" });
  return context.KissmarkReaderBlocks;
}

const blocks = load();
const renderMath = blocks.renderMath;
const R = String.raw;

const OPEN = '<math xmlns="http://www.w3.org/1998/Math/MathML" display="block" class="km-math"><semantics><mrow>';
const ALLOWED_TAGS = new Set(["math", "semantics", "annotation", "mi", "mn", "mo", "mtext", "mspace", "mrow", "mfrac", "msqrt", "mroot", "msub", "msup",
  "msubsup", "munder", "mover", "munderover", "mtable", "mtr", "mtd", "mpadded", "mphantom", "mstyle"]);
const ALLOWED_ATTRS = new Set(["xmlns", "display", "class", "mathvariant", "stretchy", "fence", "separator", "form", "lspace", "rspace", "minsize",
  "maxsize", "symmetric", "largeop", "movablelimits", "accent", "accentunder", "linethickness", "columnalign", "rowspacing", "columnspacing", "width",
  "height", "depth", "displaystyle", "scriptlevel", "encoding"]);

/** The markup inside <semantics><mrow>…</mrow>, without the annotation. */
function body(tex, options) {
  const out = renderMath(tex, options);
  assert.notEqual(out, null, `expected markup for: ${tex}`);
  const start = out.indexOf("<semantics><mrow>") + "<semantics><mrow>".length;
  const end = out.lastIndexOf("</mrow><annotation");
  assert.ok(start > 16 && end > 0, "semantics wrapper present");
  return out.slice(start, end);
}

/** Fails on any tag, attribute or stray angle bracket outside the allowlist; checks nesting too. */
function assertSafeMarkup(out) {
  const stack = [];
  const tagPattern = /<(\/?)([a-zA-Z][a-zA-Z0-9-]*)((?:\s+[a-zA-Z-]+="[^"<>]*")*)\s*(\/?)>/g;
  let last = 0;
  let match;
  while ((match = tagPattern.exec(out)) !== null) {
    const between = out.slice(last, match.index);
    assert.ok(!/[<>"']/.test(between), `unescaped character in text: ${between}`);
    last = tagPattern.lastIndex;
    const [, closing, tag, attrs, selfClosing] = match;
    assert.ok(ALLOWED_TAGS.has(tag), `tag not allowed: ${tag}`);
    for (const attr of attrs.matchAll(/([a-zA-Z-]+)="([^"]*)"/g)) {
      assert.ok(ALLOWED_ATTRS.has(attr[1]), `attribute not allowed: ${attr[1]}`);
      if (attr[1] === "class") assert.match(attr[2], /^km-math(-[a-z]+)?( km-math-[a-z]+)*$/);
    }
    if (closing) assert.equal(stack.pop(), tag, `mismatched </${tag}>`);
    else if (!selfClosing) stack.push(tag);
  }
  assert.ok(!/[<>"']/.test(out.slice(last)), "no trailing text");
  assert.deepEqual(stack, [], "every element closed");
}

// ---- Shape of the output ---------------------------------------------------

test("exposes renderMath on the shared namespace without replacing it", () => {
  const context = vm.createContext({ KissmarkReaderBlocks: { existing: 1 } });
  vm.runInContext(scriptSource, context);
  assert.equal(context.KissmarkReaderBlocks.existing, 1);
  assert.equal(typeof context.KissmarkReaderBlocks.renderMath, "function");
});

test("display block root with semantics and TeX annotation", () => {
  assert.equal(renderMath("x"),
    OPEN + '<mi>x</mi></mrow><annotation encoding="application/x-tex">x</annotation></semantics></math>');
});

test("inline root when display is false", () => {
  const out = renderMath("x", { display: false });
  assert.ok(out.startsWith('<math xmlns="http://www.w3.org/1998/Math/MathML" display="inline" class="km-math">'));
  assert.ok(renderMath("x", {}).startsWith(OPEN));
  assert.ok(renderMath("x", { display: true }).startsWith(OPEN));
});

test("annotation: false leaves out the semantics wrapper", () => {
  assert.equal(renderMath("x", { annotation: false }),
    '<math xmlns="http://www.w3.org/1998/Math/MathML" display="block" class="km-math"><mrow><mi>x</mi></mrow></math>');
});

test("annotation carries the escaped source", () => {
  const out = renderMath(R`a < b \& "c" 'd'`);
  assert.ok(out.includes('<annotation encoding="application/x-tex">a &lt; b \\&amp; &quot;c&quot; &#39;d&#39;</annotation>'));
});

test("blank or non-string input is null", () => {
  assert.equal(renderMath(""), null);
  assert.equal(renderMath("  \n\n "), null);
  assert.equal(renderMath(undefined), null);
  assert.equal(renderMath(42), null);
  assert.equal(renderMath("$$ $$"), null);
});

// ---- Atoms -----------------------------------------------------------------

test("identifiers, numbers and decimals", () => {
  assert.equal(body("x"), "<mi>x</mi>");
  assert.equal(body("ab"), "<mi>a</mi><mi>b</mi>");
  assert.equal(body("3.14"), "<mn>3.14</mn>");
  assert.equal(body("2x"), "<mn>2</mn><mi>x</mi>");
  assert.equal(body(".5"), "<mn>.5</mn>");
});

test("operators and punctuation", () => {
  assert.equal(body("a+b=c"), "<mi>a</mi><mo>+</mo><mi>b</mi><mo>=</mo><mi>c</mi>");
  assert.equal(body("a-b"), "<mi>a</mi><mo>−</mo><mi>b</mi>");
  assert.equal(body("a<b>c"), "<mi>a</mi><mo>&lt;</mo><mi>b</mi><mo>&gt;</mo><mi>c</mi>");
  assert.equal(body("(a,b]"), '<mo stretchy="false">(</mo><mi>a</mi><mo separator="true">,</mo><mi>b</mi><mo stretchy="false">]</mo>');
  assert.ok(body("n!").includes(">!</mo>"));
  assert.ok(body("a/b").includes(">/</mo>"));
  assert.ok(body("|x|").startsWith('<mo stretchy="false" lspace="0em" rspace="0em">|</mo><mi>x</mi>'));
});

test("a leading minus is unary, a minus between terms is binary", () => {
  assert.equal(body("-x"), '<mo lspace="0em" rspace="0em">−</mo><mi>x</mi>');
  assert.equal(body("a=-x"), '<mi>a</mi><mo>=</mo><mo lspace="0em" rspace="0em">−</mo><mi>x</mi>');
  assert.equal(body("x^{-1}"), '<msup><mi>x</mi><mrow><mo lspace="0em" rspace="0em">−</mo><mn>1</mn></mrow></msup>');
});

test("escaped braces and specials", () => {
  assert.equal(body(R`\{a\}`), '<mo stretchy="false">{</mo><mi>a</mi><mo stretchy="false">}</mo>');
  assert.equal(body(R`50\%`), '<mn>50</mn><mi mathvariant="normal">%</mi>');
  assert.ok(body(R`a \& b`).includes('<mi mathvariant="normal">&amp;</mi>'));
});

test("comments are dropped", () => {
  assert.equal(body("a % note {\n+ b"), "<mi>a</mi><mo>+</mo><mi>b</mi>");
});

// ---- Scripts ---------------------------------------------------------------

test("superscripts and subscripts with a token or a group", () => {
  assert.equal(body("x^2"), "<msup><mi>x</mi><mn>2</mn></msup>");
  assert.equal(body("x_i"), "<msub><mi>x</mi><mi>i</mi></msub>");
  assert.equal(body("x^{a+b}"), "<msup><mi>x</mi><mrow><mi>a</mi><mo>+</mo><mi>b</mi></mrow></msup>");
  assert.equal(body("x^23"), "<msup><mi>x</mi><mn>2</mn></msup><mn>3</mn>");
});

test("both scripts in either order", () => {
  const expected = "<msubsup><mi>x</mi><mi>i</mi><mn>2</mn></msubsup>";
  assert.equal(body("x_i^2"), expected);
  assert.equal(body("x^2_i"), expected);
  assert.equal(body("x^{2}_{i}"), expected);
});

test("nested scripts and a script on nothing", () => {
  assert.equal(body("e^{x^2}"), "<msup><mi>e</mi><msup><mi>x</mi><mn>2</mn></msup></msup>");
  assert.equal(body("x_{i_j}"), "<msub><mi>x</mi><msub><mi>i</mi><mi>j</mi></msub></msub>");
  assert.equal(body("{}^2x"), "<msup><mrow></mrow><mn>2</mn></msup><mi>x</mi>");
  assert.equal(body("^2"), "<msup><mrow></mrow><mn>2</mn></msup>");
});

test("primes", () => {
  assert.equal(body("f'(x)"), '<msup><mi>f</mi><mo>′</mo></msup><mo stretchy="false">(</mo><mi>x</mi><mo stretchy="false">)</mo>');
  assert.equal(body("f''"), "<msup><mi>f</mi><mo>″</mo></msup>");
  assert.equal(body("f'_n"), "<msubsup><mi>f</mi><mi>n</mi><mo>′</mo></msubsup>");
});

// ---- Fractions and roots ---------------------------------------------------

test("fractions", () => {
  assert.equal(body(R`\frac{a}{b}`), "<mfrac><mi>a</mi><mi>b</mi></mfrac>");
  assert.equal(body(R`\frac12`), "<mfrac><mn>1</mn><mn>2</mn></mfrac>");
  assert.equal(body(R`\frac{x+1}{2}`), "<mfrac><mrow><mi>x</mi><mo>+</mo><mn>1</mn></mrow><mn>2</mn></mfrac>");
  assert.equal(body(R`\dfrac{a}{b}`), '<mstyle displaystyle="true" scriptlevel="0"><mfrac><mi>a</mi><mi>b</mi></mfrac></mstyle>');
  assert.equal(body(R`\tfrac{a}{b}`), '<mstyle displaystyle="false" scriptlevel="0"><mfrac><mi>a</mi><mi>b</mi></mfrac></mstyle>');
});

test("binomial", () => {
  assert.equal(body(R`\binom{n}{k}`),
    '<mrow><mo fence="true" stretchy="true">(</mo><mfrac linethickness="0"><mi>n</mi><mi>k</mi></mfrac><mo fence="true" stretchy="true">)</mo></mrow>');
});

test("square and nth roots", () => {
  assert.equal(body(R`\sqrt{x}`), "<msqrt><mi>x</mi></msqrt>");
  assert.equal(body(R`\sqrt{x+1}`), "<msqrt><mi>x</mi><mo>+</mo><mn>1</mn></msqrt>");
  assert.equal(body(R`\sqrt[3]{x}`), "<mroot><mi>x</mi><mn>3</mn></mroot>");
  assert.equal(body(R`\sqrt[n+1]{x}`), "<mroot><mi>x</mi><mrow><mi>n</mi><mo>+</mo><mn>1</mn></mrow></mroot>");
  assert.equal(body(R`\sqrt 2`), "<msqrt><mn>2</mn></msqrt>");
});

// ---- Symbols ---------------------------------------------------------------

test("Greek letters: lowercase italic, uppercase upright, variants", () => {
  assert.equal(body(R`\alpha\beta`), "<mi>α</mi><mi>β</mi>");
  assert.equal(body(R`\Gamma`), '<mi mathvariant="normal">Γ</mi>');
  assert.equal(body(R`\varepsilon\vartheta\varphi\varrho\varsigma`), "<mi>ε</mi><mi>ϑ</mi><mi>φ</mi><mi>ϱ</mi><mi>ς</mi>");
  assert.equal(body(R`\epsilon\phi`), "<mi>ϵ</mi><mi>ϕ</mi>");
});

test("letter-like symbols", () => {
  const out = body(R`\ell \hbar \infty \partial \nabla \emptyset \varnothing \aleph`);
  for (const ch of ["ℓ", "ℏ", "∞", "∂", "∇", "∅", "ℵ"]) assert.ok(out.includes(`<mi mathvariant="normal">${ch}</mi>`), ch);
});

test("relations, binary operators and arrows", () => {
  const pairs = { cdot: "⋅", times: "×", div: "÷", pm: "±", mp: "∓", ast: "∗", star: "⋆", circ: "∘", bullet: "∙", oplus: "⊕", otimes: "⊗",
    leq: "≤", le: "≤", geq: "≥", ge: "≥", neq: "≠", ne: "≠", approx: "≈", equiv: "≡", sim: "∼", simeq: "≃", cong: "≅", propto: "∝", ll: "≪", gg: "≫",
    in: "∈", notin: "∉", ni: "∋", subset: "⊂", subseteq: "⊆", supset: "⊃", supseteq: "⊇", cup: "∪", cap: "∩", setminus: "∖", wedge: "∧", vee: "∨",
    neg: "¬", lnot: "¬", to: "→", gets: "←", rightarrow: "→", leftarrow: "←", leftrightarrow: "↔", Rightarrow: "⇒", Leftarrow: "⇐",
    Leftrightarrow: "⇔", iff: "⟺", implies: "⟹", mapsto: "↦", perp: "⟂", parallel: "∥", mid: "∣", uparrow: "↑", downarrow: "↓" };
  for (const [name, ch] of Object.entries(pairs)) {
    const out = body(`a \\${name} b`);
    assert.match(out, new RegExp(`^<mi>a</mi><mo[^>]*>${ch}</mo><mi>b</mi>$`), name);
  }
});

test("quantifiers, dots and misc symbols need no fallback", () => {
  const out = body(R`\forall x \exists y \nexists z \ldots \cdots \vdots \ddots \dots \colon \angle \triangle \degree`);
  assert.ok(!out.includes("km-math-unknown"));
  for (const ch of ["∀", "∃", "∄", "…", "⋯", "⋮", "⋱", "∠", "△", "°"]) assert.ok(out.includes(ch), ch);
});

test("spaces become mspace widths", () => {
  assert.equal(body(R`a\,b`), '<mi>a</mi><mspace width="0.1667em"/><mi>b</mi>');
  assert.equal(body(R`a\:b\;c`), '<mi>a</mi><mspace width="0.2222em"/><mi>b</mi><mspace width="0.2778em"/><mi>c</mi>');
  assert.equal(body(R`a\!b`), '<mi>a</mi><mspace width="-0.1667em"/><mi>b</mi>');
  assert.equal(body(R`a\quad b\qquad c`), '<mi>a</mi><mspace width="1em"/><mi>b</mi><mspace width="2em"/><mi>c</mi>');
  assert.equal(body("a~b"), '<mi>a</mi><mspace width="0.3333em"/><mi>b</mi>');
});

test("Unicode typed directly behaves like its command", () => {
  assert.equal(body("α ≤ β"), "<mi>α</mi><mo>≤</mo><mi>β</mi>");
  assert.equal(body("∑_{i} x"), body(R`\sum_{i} x`));
  assert.equal(body("한"), "<mi>한</mi>");
});

// ---- Large operators and functions -----------------------------------------

test("sum and product set limits above and below in display mode", () => {
  assert.equal(body(R`\sum_{i=1}^{n} i`),
    "<munderover><mo>∑</mo><mrow><mi>i</mi><mo>=</mo><mn>1</mn></mrow><mi>n</mi></munderover><mi>i</mi>");
  assert.equal(body(R`\prod_i x`), "<munder><mo>∏</mo><mi>i</mi></munder><mi>x</mi>");
  assert.ok(body(R`\bigcup_i A \bigcap^n B \coprod_i`).includes("<munder><mo>⋃</mo>"));
});

test("inline mode keeps limits as scripts", () => {
  assert.equal(body(R`\sum_{i}^{n}`, { display: false }), "<msubsup><mo>∑</mo><mi>i</mi><mi>n</mi></msubsup>");
  assert.ok(body(R`\lim_{x} f`, { display: false }).startsWith("<msub><mo"));
});

test("integrals use scripts unless \\limits", () => {
  assert.equal(body(R`\int_0^1`), "<msubsup><mo>∫</mo><mn>0</mn><mn>1</mn></msubsup>");
  assert.equal(body(R`\int\limits_0^1`), '<munderover><mo movablelimits="false">∫</mo><mn>0</mn><mn>1</mn></munderover>');
  for (const [name, ch] of [["iint", "∬"], ["iiint", "∭"], ["oint", "∮"]]) assert.ok(body(`\\${name} f`).includes(`<mo>${ch}</mo>`));
});

test("\\limits and \\nolimits override the mode", () => {
  assert.equal(body(R`\sum\nolimits_i`), "<msub><mo>∑</mo><mi>i</mi></msub>");
  assert.equal(body(R`\sum\limits_i`, { display: false }), '<munder><mo movablelimits="false">∑</mo><mi>i</mi></munder>');
});

test("limit-style functions", () => {
  assert.equal(body(R`\lim_{x \to 0} f`),
    '<munder><mo movablelimits="true" lspace="0em" rspace="0em">lim</mo><mrow><mi>x</mi><mo>→</mo><mn>0</mn></mrow></munder><mspace width="0.1667em"/><mi>f</mi>');
  for (const name of ["max", "min", "sup", "inf", "det", "limsup", "liminf"]) {
    const out = body(`\\${name}_{x} f`);
    assert.ok(out.startsWith("<munder><mo"), name);
    assert.ok(!out.includes("km-math-unknown"), name);
  }
});

test("named functions are upright words with TeX spacing", () => {
  assert.equal(body(R`\sin x`), '<mi>sin</mi><mspace width="0.1667em"/><mi>x</mi>');
  assert.equal(body(R`\sin(x)`), '<mi>sin</mi><mo stretchy="false">(</mo><mi>x</mi><mo stretchy="false">)</mo>');
  assert.equal(body(R`2\cos^2 x`), '<mn>2</mn><mspace width="0.1667em"/><msup><mi>cos</mi><mn>2</mn></msup><mspace width="0.1667em"/><mi>x</mi>');
  const names = "sin cos tan cot sec csc arcsin arccos arctan sinh cosh tanh log ln exp lg gcd deg dim ker arg Pr".split(" ");
  for (const name of names) assert.ok(body(`\\${name} x`).startsWith(`<mi>${name}</mi>`), name);
});

test("\\operatorname, \\bmod and \\pmod", () => {
  assert.equal(body(R`\operatorname{ReLU}(x)`), '<mi>ReLU</mi><mo stretchy="false">(</mo><mi>x</mi><mo stretchy="false">)</mo>');
  assert.ok(body(R`\operatorname*{argmax}_\theta L`).startsWith('<munder><mo movablelimits="true" lspace="0em" rspace="0em">argmax</mo><mi>θ</mi></munder>'));
  assert.ok(body(R`a \bmod n`).includes(">mod</mo>"));
  assert.ok(body(R`a \mod n`).includes("<mi>mod</mi>"));
  assert.match(body(R`a \equiv b \pmod{n}`), /\(<\/mo><mi>mod<\/mi><mspace width="0.3333em"\/><mi>n<\/mi><mo stretchy="false">\)<\/mo>/);
});

// ---- Fonts and text --------------------------------------------------------

test("\\mathbb, \\mathcal and \\mathfrak map to Unicode math letters", () => {
  assert.equal(body(R`\mathbb{R}`), '<mi mathvariant="normal">ℝ</mi>');
  assert.equal(body(R`\mathbb{N}\mathbb{Z}\mathbb{Q}\mathbb{C}`),
    '<mi mathvariant="normal">ℕ</mi><mi mathvariant="normal">ℤ</mi><mi mathvariant="normal">ℚ</mi><mi mathvariant="normal">ℂ</mi>');
  assert.equal(body(R`\mathbb{E}`), '<mi mathvariant="normal">𝔼</mi>');
  assert.equal(body(R`\mathbb R^n`), '<msup><mi mathvariant="normal">ℝ</mi><mi>n</mi></msup>');
  assert.equal(body(R`\mathcal{A}\mathcal{L}`), '<mi mathvariant="normal">𝒜</mi><mi mathvariant="normal">ℒ</mi>');
  assert.equal(body(R`\mathfrak{g}`), '<mi mathvariant="normal">𝔤</mi>');
});

test("bold, roman and other math fonts", () => {
  assert.equal(body(R`\mathbf{x}`), '<mi mathvariant="normal">𝐱</mi>');
  assert.equal(body(R`\mathbf{W}_1`), '<msub><mi mathvariant="normal">𝐖</mi><mn>1</mn></msub>');
  assert.equal(body(R`\boldsymbol{\theta}`), '<mi mathvariant="normal">𝜽</mi>');
  assert.equal(body(R`\mathrm{d}x`), '<mi mathvariant="normal">d</mi><mi>x</mi>');
  assert.equal(body(R`\mathrm{softmax}`), "<mi>softmax</mi>");
  assert.equal(body(R`\mathit{diff}`), '<mi mathvariant="normal">𝑑𝑖𝑓𝑓</mi>');
  assert.equal(body(R`\mathsf{A}\mathtt{b}`), '<mi mathvariant="normal">𝖠</mi><mi mathvariant="normal">𝚋</mi>');
  assert.equal(body(R`\mathbf{1}`), "<mn>𝟏</mn>");
});

test("\\text keeps words, spaces and Hangul", () => {
  assert.equal(body(R`\text{hello world}`), "<mtext>hello world</mtext>");
  assert.equal(body(R`x \text{ if } y`), "<mi>x</mi><mtext>\u00a0if\u00a0</mtext><mi>y</mi>");
  assert.equal(body(R`\text{손실 함수}`), "<mtext>손실 함수</mtext>");
  assert.equal(body(R`\mbox{a}\textrm{b}`), "<mtext>a</mtext><mtext>b</mtext>");
  assert.equal(body(R`\textbf{ab}`), "<mtext>𝐚𝐛</mtext>");
  assert.equal(body(R`\text{a\_b 5\%}`), "<mtext>a_b 5%</mtext>");
});

test("inline math inside \\text", () => {
  assert.equal(body(R`\text{for $x^2$ only}`), "<mrow><mtext>for\u00a0</mtext><msup><mi>x</mi><mn>2</mn></msup><mtext>\u00a0only</mtext></mrow>");
});

// ---- Accents ---------------------------------------------------------------

test("accents", () => {
  assert.equal(body(R`\hat{x}`), '<mover accent="true"><mi>x</mi><mo stretchy="false">^</mo></mover>');
  assert.equal(body(R`\bar x`), '<mover accent="true"><mi>x</mi><mo stretchy="false">‾</mo></mover>');
  assert.equal(body(R`\vec{v}`), '<mover accent="true"><mi>v</mi><mo stretchy="false">→</mo></mover>');
  assert.equal(body(R`\overline{ab}`), '<mover accent="true"><mrow><mi>a</mi><mi>b</mi></mrow><mo stretchy="true">‾</mo></mover>');
  assert.equal(body(R`\underline{x}`), '<munder accentunder="true"><mi>x</mi><mo stretchy="true">_</mo></munder>');
  for (const name of ["widehat", "overrightarrow", "dot", "ddot", "tilde", "widetilde", "check", "breve", "acute", "grave"]) {
    assert.ok(body(`\\${name}{x}`).startsWith('<mover accent="true"><mi>x</mi><mo stretchy='), name);
  }
});

test("braces take a label", () => {
  assert.equal(body(R`\underbrace{a+b}_{n}`),
    '<munder><munder accentunder="true"><mrow><mi>a</mi><mo>+</mo><mi>b</mi></mrow><mo stretchy="true">⏟</mo></munder><mi>n</mi></munder>');
  assert.ok(body(R`\overbrace{a+b}^{n}`).startsWith('<mover><mover accent="true">'));
  assert.ok(body(R`\overbrace{a+b}`).startsWith('<mover accent="true">'));
});

// ---- Delimiters ------------------------------------------------------------

test("\\left … \\right gives stretchy fences", () => {
  assert.equal(body(R`\left( x \right)`),
    '<mrow><mo fence="true" stretchy="true">(</mo><mi>x</mi><mo fence="true" stretchy="true">)</mo></mrow>');
  const pairs = [["[", "]", "[", "]"], [R`\{`, R`\}`, "{", "}"], ["|", "|", "|", "|"], [R`\|`, R`\|`, "‖", "‖"], [R`\langle`, R`\rangle`, "⟨", "⟩"],
    [R`\lfloor`, R`\rfloor`, "⌊", "⌋"], [R`\lceil`, R`\rceil`, "⌈", "⌉"]];
  for (const [l, r, lc, rc] of pairs) {
    assert.equal(body(`\\left${l} x \\right${r}`),
      `<mrow><mo fence="true" stretchy="true">${lc}</mo><mi>x</mi><mo fence="true" stretchy="true">${rc}</mo></mrow>`, l);
  }
});

test("null delimiter and \\middle", () => {
  assert.equal(body(R`\left. x \right|`), '<mrow><mi>x</mi><mo fence="true" stretchy="true">|</mo></mrow>');
  assert.equal(body(R`\left\{ a \middle| b \right\}`),
    '<mrow><mo fence="true" stretchy="true">{</mo><mi>a</mi><mo fence="true" stretchy="true">|</mo><mi>b</mi><mo fence="true" stretchy="true">}</mo></mrow>');
});

test("\\big family sets a fixed size", () => {
  assert.equal(body(R`\big(`), '<mo fence="true" stretchy="true" symmetric="true" minsize="1.2em" maxsize="1.2em">(</mo>');
  assert.ok(body(R`\Big[`).includes('minsize="1.8em" maxsize="1.8em"'));
  assert.ok(body(R`\biggl\{ x \biggr\}`).includes('minsize="2.4em"'));
  assert.ok(body(R`a \Biggm| b`).includes('minsize="3em" maxsize="3em">|</mo>'));
});

// ---- Environments ----------------------------------------------------------

test("matrix environments", () => {
  const cells = "<mtr><mtd><mi>a</mi></mtd><mtd><mi>b</mi></mtd></mtr><mtr><mtd><mi>c</mi></mtd><mtd><mi>d</mi></mtd></mtr>";
  const tableMarkup = `<mtable class="km-math-matrix" columnalign="center center">${cells}</mtable>`;
  assert.equal(body(R`\begin{matrix} a & b \\ c & d \end{matrix}`), tableMarkup);
  const fences = { pmatrix: ["(", ")"], bmatrix: ["[", "]"], Bmatrix: ["{", "}"], vmatrix: ["|", "|"], Vmatrix: ["‖", "‖"] };
  for (const [name, [l, r]] of Object.entries(fences)) {
    assert.equal(body(`\\begin{${name}} a & b \\\\ c & d \\end{${name}}`),
      `<mrow><mo fence="true" stretchy="true">${l}</mo>${tableMarkup}<mo fence="true" stretchy="true">${r}</mo></mrow>`, name);
  }
  assert.ok(body(R`\begin{smallmatrix} a & b \\ c & d \end{smallmatrix}`).startsWith('<mstyle scriptlevel="1"><mtable'));
});

test("a trailing row break and \\hline add no row", () => {
  const out = body(R`\begin{bmatrix} 1 & 0 \\ 0 & 1 \\ \end{bmatrix}`);
  assert.equal(out.match(/<mtr>/g).length, 2);
  assert.equal(body(R`\begin{array}{c} a \\ \hline b \\ \hline \end{array}`).match(/<mtr>/g).length, 2);
  assert.equal(body(R`\begin{matrix} a \\[2pt] b \end{matrix}`).match(/<mtr>/g).length, 2);
});

test("cases: left brace and left-aligned columns", () => {
  assert.equal(body(R`\begin{cases} x & \text{if } x > 0 \\ 0 & \text{otherwise} \end{cases}`),
    '<mrow><mo fence="true" stretchy="true">{</mo><mtable class="km-math-cases" columnalign="left left">' +
    '<mtr><mtd class="km-math-left"><mi>x</mi></mtd><mtd class="km-math-left"><mtext>if\u00a0</mtext><mi>x</mi><mo>&gt;</mo><mn>0</mn></mtd></mtr>' +
    '<mtr><mtd class="km-math-left"><mn>0</mn></mtd><mtd class="km-math-left"><mtext>otherwise</mtext></mtd></mtr></mtable></mrow>');
});

test("aligned environments alternate right and left columns", () => {
  const expected = '<mtable class="km-math-aligned" displaystyle="true" columnalign="right left">' +
    '<mtr><mtd class="km-math-right"><mi>a</mi></mtd><mtd class="km-math-left"><mo lspace="0.2778em" rspace="0.2778em">=</mo><mi>b</mi></mtd></mtr>' +
    '<mtr><mtd class="km-math-right"></mtd><mtd class="km-math-left"><mo lspace="0.2778em" rspace="0.2778em">=</mo><mi>c</mi></mtd></mtr></mtable>';
  for (const name of ["aligned", "align", "align*", "split"]) {
    assert.equal(body(`\\begin{${name}} a &= b \\\\ &= c \\end{${name}}`), expected, name);
  }
});

test("gather environments centre their rows", () => {
  for (const name of ["gathered", "gather", "gather*"]) {
    assert.equal(body(`\\begin{${name}} a \\\\ b \\end{${name}}`),
      '<mtable class="km-math-rows" displaystyle="true" columnalign="center"><mtr><mtd><mi>a</mi></mtd></mtr><mtr><mtd><mi>b</mi></mtd></mtr></mtable>', name);
  }
});

test("array reads its column alignment", () => {
  assert.equal(body(R`\begin{array}{l|cr} a & b & c \end{array}`),
    '<mtable class="km-math-matrix km-math-array" columnalign="left center right"><mtr><mtd class="km-math-left"><mi>a</mi></mtd>' +
    '<mtd><mi>b</mi></mtd><mtd class="km-math-right"><mi>c</mi></mtd></mtr></mtable>');
});

test("environments nest inside \\left … \\right", () => {
  const out = body(R`\left\{ \begin{aligned} x &= 1 \\ y &= 2 \end{aligned} \right.`);
  assert.ok(out.startsWith('<mrow><mo fence="true" stretchy="true">{</mo><mtable class="km-math-aligned"'));
  assert.ok(out.endsWith("</mtable></mrow>"));
});

// ---- Rows and wrappers -----------------------------------------------------

test("top-level \\\\ makes rows", () => {
  assert.equal(body(R`a = b \\ c = d`),
    '<mtable class="km-math-rows" displaystyle="true" columnalign="center"><mtr><mtd><mi>a</mi><mo>=</mo><mi>b</mi></mtd></mtr>' +
    "<mtr><mtd><mi>c</mi><mo>=</mo><mi>d</mi></mtd></mtr></mtable>");
  assert.equal(body("a \\\\\n"), "<mi>a</mi>");
});

test("blank lines make rows, single newlines do not", () => {
  assert.equal(body("a = b\n\nc = d"), body(R`a = b \\ c = d`));
  assert.equal(body("a = b\r\n\r\nc = d"), body(R`a = b \\ c = d`));
  assert.equal(body("a +\nb"), "<mi>a</mi><mo>+</mo><mi>b</mi>");
  assert.equal(body("\\frac{a\n\n}{b}"), "<mfrac><mi>a</mi><mi>b</mi></mfrac>");
});

test("top-level & aligns rows", () => {
  const out = body(R`a &= b + c \\ &= d`);
  assert.ok(out.startsWith('<mtable class="km-math-aligned" displaystyle="true" columnalign="right left">'));
  assert.equal(out.match(/<mtr>/g).length, 2);
  assert.ok(!body(R`a &= b \\ &= d`, { display: false }).includes("displaystyle"));
});

test("display wrappers are stripped", () => {
  const plain = body("x^2");
  for (const wrapped of ["$$x^2$$", "$$\nx^2\n$$", R`\[ x^2 \]`, R`\( x^2 \)`, "$x^2$", R`\begin{equation} x^2 \end{equation}`,
    R`\begin{equation*}x^2\end{equation*}`, R`$$ \begin{equation} x^2 \end{equation} $$`]) {
    assert.equal(body(wrapped), plain, wrapped);
  }
  assert.ok(renderMath("$$x^2$$").includes('<annotation encoding="application/x-tex">$$x^2$$</annotation>'));
});

// ---- Leniency and failure --------------------------------------------------

test("colour is dropped, content kept", () => {
  assert.equal(body(R`\color{red} x`), "<mi>x</mi>");
  assert.equal(body(R`\textcolor{#ff0000}{x} + y`), "<mi>x</mi><mo>+</mo><mi>y</mi>");
  assert.ok(!/color|red|ff0000/.test(body(R`{\color{red} a} \textcolor{red}{b}`)));
});

test("labels, tags and style switches", () => {
  assert.equal(body(R`x \label{eq:one} \nonumber`), "<mi>x</mi>");
  assert.equal(body(R`x \tag{1}`), '<mi>x</mi><mrow><mspace width="2em"/><mtext>(1)</mtext></mrow>');
  assert.equal(body(R`\displaystyle \frac{a}{b}`), '<mstyle displaystyle="true"><mfrac><mi>a</mi><mi>b</mi></mfrac></mstyle>');
  assert.equal(body(R`a {\textstyle b} c`), '<mi>a</mi><mstyle displaystyle="false"><mi>b</mi></mstyle><mi>c</mi>');
  assert.equal(body(R`\displaystyle\sum_i`, { display: false }), '<mstyle displaystyle="true"><munder><mo>∑</mo><mi>i</mi></munder></mstyle>');
  assert.equal(body(R`\phantom{x}`), "<mphantom><mi>x</mi></mphantom>");
});

test("an unknown command is marked and parsing continues", () => {
  assert.equal(body(R`\foo + x`), '<mtext class="km-math-unknown">\\foo</mtext><mo>+</mo><mi>x</mi>');
  assert.equal(body(R`\foo{x}`), '<mtext class="km-math-unknown">\\foo</mtext><mi>x</mi>');
  assert.equal(body(R`\constructor \toString \hasOwnProperty`).match(/km-math-unknown/g).length, 3);
});

test("structural errors return null", () => {
  for (const bad of ["{a", "a}", R`\frac{a}{b`, R`\frac{a}`, "x^", "x_}", R`\left( x`, R`x \right)`, R`\left( x \right`, R`\left x \right)`,
    R`\begin{matrix} a`, R`\begin{matrix} a \end{pmatrix}`, R`a \end{matrix}`, R`\begin{nosuchenv} a \end{nosuchenv}`, R`\begin{constructor}a\end{constructor}`,
    R`\sqrt[3{x}`, R`\text{abc`, "{a & b}", R`\left( a \\ b \right)`]) {
    assert.equal(renderMath(bad), null, bad);
  }
});

test("size limits return null", () => {
  assert.notEqual(renderMath("x".repeat(4000)), null);
  assert.equal(renderMath("x".repeat(10001)), null);
  assert.equal(renderMath(" ".repeat(10001) + "x"), null);
  assert.notEqual(renderMath("x ".repeat(5000)), null);
  assert.equal(renderMath("x ".repeat(5001)), null);
  assert.notEqual(renderMath("{".repeat(64) + "x" + "}".repeat(64)), null);
  assert.equal(renderMath("{".repeat(65) + "x" + "}".repeat(65)), null);
  assert.equal(renderMath(R`\sqrt`.repeat(70) + " x"), null);
  assert.equal(renderMath(R`\left(`.repeat(65) + "x" + R`\right)`.repeat(65)), null);
});

test("worst-case inputs finish quickly", () => {
  const inputs = ["x^".repeat(2400) + "x", "{}".repeat(2500), "\\frac".repeat(1600), "a&".repeat(2400), "\\\\".repeat(4900), "'".repeat(4900),
    "\\text{" + "$".repeat(4000) + "}", "\\begin{matrix}" + "a&b\\\\".repeat(1000) + "\\end{matrix}", "\\left(".repeat(3000), "\\".repeat(9999),
    "$".repeat(9999), "[".repeat(4000) + "]".repeat(900), "\\sqrt[".repeat(1500), "\\\\[".repeat(1600), "\\label{".repeat(1400)];
  const started = Date.now();
  for (const input of inputs) {
    const out = renderMath(input);
    assert.ok(out === null || typeof out === "string");
  }
  assert.ok(Date.now() - started < 2000, `took ${Date.now() - started} ms`);
});

// ---- Security --------------------------------------------------------------

test("text is XML-escaped everywhere", () => {
  assert.equal(body(R`\text{<script>alert(1)</script>}`), "<mtext>&lt;script&gt;alert(1)&lt;/script&gt;</mtext>");
  assert.equal(body("a<b"), "<mi>a</mi><mo>&lt;</mo><mi>b</mi>");
  assert.equal(body(R`\text{a & b}`), "<mtext>a &amp; b</mtext>");
  assert.equal(body(R`\text{"q" 'r'}`), "<mtext>&quot;q&quot; &#39;r&#39;</mtext>");
  assert.equal(body(R`\operatorname{<b>}`), "<mi>&lt;b&gt;</mi>");
  assert.equal(body(`"`), "<mo>&quot;</mo>");
});

test("hostile input cannot add tags or attributes", () => {
  const attacks = [R`\text{<img src=x onerror=alert(1)>}`, R`\href{javascript:alert(1)}{x}`, R`\color{red" onclick="alert(1)} x`,
    R`\textcolor{"><script>alert(1)</script>}{x}`, R`\style{color:red}{x} \class{evil}{y}`, R`\begin{array}{" onload="x} a \end{array}`,
    R`\hspace{1em" style="x} y \hspace{2em}`, R`\tag{"><script>}`, R`\operatorname{" onmouseover="x}`, R`\label{</math><script>alert(1)</script>} x`,
    R`\<script> \"onerror= \'x`, `</annotation></semantics></math><script>alert(1)</script>`, R`\mathbb{<svg onload=alert(1)>}`,
    R`\left< x \right> \big< \text{$<$}`, R`\htmlClass{x}{y} \unicode{x3c} \url{javascript:1}`];
  for (const attack of attacks) {
    const out = renderMath(attack);
    assert.notEqual(out, null, attack);
    assertSafeMarkup(out);
    // Attribute names are checked tag by tag above; hostile words may remain only as escaped text.
    assert.ok(!/<(script|style|img|svg|a)[\s>]/i.test(out), attack);
    assert.ok(!/<[^>]*\s(on[a-z]+|style|href|mathcolor|mathbackground)=/i.test(out), attack);
  }
});

test("a big mixed fixture uses only allowed elements and attributes", () => {
  const fixture = R`
    \begin{aligned}
      \hat{y} &= \operatorname*{argmax}_{k} \frac{e^{z_k}}{\sum_{j=1}^{K} e^{z_j}} \tag{1} \label{eq:a} \\
      \mathcal{L}(\boldsymbol{\theta}) &= -\frac{1}{N} \sum\limits_{i=1}^{N} \left[ y_i \log \hat{y}_i + (1 - y_i) \log\left(1 - \hat{y}_i\right) \right] \\
      \mathbf{A}\mathbf{x} &= \begin{pmatrix} a_{11} & \cdots & a_{1n} \\ \vdots & \ddots & \vdots \\ a_{m1} & \cdots & a_{mn} \end{pmatrix}
        \begin{bmatrix} x_1 \\ \vdots \\ x_n \end{bmatrix}, \quad \mathbb{E}[X] \in \mathbb{R} \\
      f(x) &= \begin{cases} \sqrt[3]{x} & \text{if } x \geq 0, \\ \binom{n}{k}\,\overline{z} & \text{otherwise <&> "quoted"} \end{cases} \\
      \int_{-\infty}^{\infty} e^{-x^2}\,\mathrm{d}x &= \sqrt{\pi} \qquad \lim_{n \to \infty} \bigl( 1 + \tfrac{1}{n} \bigr)^n = e \\
      \underbrace{a + \dots + a}_{n \text{ times}} &\neq \overbrace{b \cdot b}^{2}, \; \vec{v} \perp \tilde{w}, \; \forall \varepsilon > 0\ \exists \delta \colon |x| < \delta \\
      \color{blue} \textcolor{red}{T(n)} &= \mathcal{O}(n \log n) \bmod p \; \foo \; \left\| \nabla f \right\|_2 \; \left. \frac{\partial f}{\partial x} \right|_{x=0} \\
      \displaystyle \prod_{i} \phantom{x} {\rm d} \boxed{E = mc^2} &\Leftrightarrow \not\in \; \Biggl\langle \psi \Biggm| \phi \Biggr\rangle \; \substack{a \\ b} \; \mathfrak{g} \; \texttt{code}
    \end{aligned}`;
  for (const options of [undefined, { display: false }, { annotation: false }]) {
    const out = renderMath(fixture, options);
    assert.notEqual(out, null);
    assertSafeMarkup(out);
    assert.equal(out.match(/km-math-unknown/g).length, 1);
  }
});

test("a script context has no access to the page", () => {
  assert.ok(!/\b(document|window|eval|Function|innerHTML|setTimeout|fetch|XMLHttpRequest|import)\b/.test(scriptSource.replace(/\/\*[\s\S]*?\*\//g, "")));
});

// ---- Determinism and realistic documents -----------------------------------

test("output is deterministic across calls and contexts", () => {
  const tex = R`\sum_{i=1}^{n} \frac{x_i^2}{\sqrt{\mathbb{E}[y]}} \begin{cases} a & b \\ c & d \end{cases}`;
  const first = renderMath(tex);
  assert.equal(renderMath(tex), first);
  assert.equal(load().renderMath(tex), first);
  assert.equal(renderMath("x^23"), renderMath("x^23"));
});

const SAMPLES = {
  "quadratic formula": R`x = \frac{-b \pm \sqrt{b^2 - 4ac}}{2a}`,
  softmax: R`\mathrm{softmax}(z)_i = \frac{e^{z_i}}{\sum_{j=1}^{K} e^{z_j}}`,
  "cross-entropy loss": R`\mathcal{L} = -\frac{1}{N} \sum_{i=1}^{N} \sum_{c=1}^{C} y_{i,c} \log \hat{y}_{i,c}`,
  "Bayes' rule": R`P(A \mid B) = \frac{P(B \mid A)\, P(A)}{P(B)}`,
  "matrix multiplication": R`\begin{bmatrix} a & b \\ c & d \end{bmatrix} \begin{bmatrix} x \\ y \end{bmatrix} = \begin{bmatrix} ax + by \\ cx + dy \end{bmatrix}`,
  "big-O": R`T(n) = 2T\left(\frac{n}{2}\right) + \mathcal{O}(n) = \mathcal{O}(n \log n)`,
  "Gaussian integral": R`\int_{-\infty}^{\infty} e^{-x^2} \, dx = \sqrt{\pi}`,
  "piecewise ReLU": R`\operatorname{ReLU}(x) = \begin{cases} x & \text{if } x > 0 \\ 0 & \text{otherwise} \end{cases}`,
  "aligned derivation": R`\begin{aligned} (a + b)^2 &= (a + b)(a + b) \\ &= a^2 + 2ab + b^2 \end{aligned}`,
  "gradient descent": R`\theta_{t+1} = \theta_t - \eta \nabla_\theta \mathcal{L}(\theta_t)`,
  attention: R`\mathrm{Attention}(Q, K, V) = \mathrm{softmax}\left(\frac{QK^T}{\sqrt{d_k}}\right)V`,
  "KL divergence": R`D_{\mathrm{KL}}(P \parallel Q) = \sum_{x \in \mathcal{X}} P(x) \log \frac{P(x)}{Q(x)}`,
  "normal density": R`f(x) = \frac{1}{\sigma\sqrt{2\pi}} \exp\left(-\frac{(x - \mu)^2}{2\sigma^2}\right)`,
  "expectation and variance": R`\mathrm{Var}(X) = \mathbb{E}\left[(X - \mathbb{E}[X])^2\right] = \mathbb{E}[X^2] - \mathbb{E}[X]^2`,
  "limit definition": R`f'(x) = \lim_{h \to 0} \frac{f(x + h) - f(x)}{h}`,
  "cosine similarity": R`\cos(\theta) = \frac{\mathbf{a} \cdot \mathbf{b}}{\|\mathbf{a}\| \, \|\mathbf{b}\|}`,
  "argmax policy": R`\pi^*(s) = \operatorname*{arg\,max}_{a \in \mathcal{A}} Q^*(s, a)`,
  "two equations with Korean text": "$$\nE = mc^2 \\\\\n\\text{정확도} = \\frac{TP + TN}{TP + TN + FP + FN} \\times 100\\%\n$$",
  "set builder": R`S = \{\, x \in \mathbb{R}^n : \|x\|_2 \leq 1 \,\}, \quad |S| \to \infty`,
  "Euler identity": R`e^{i\pi} + 1 = 0, \qquad \sum_{k=0}^{\infty} \frac{x^k}{k!} = e^x`,
};

for (const [name, tex] of Object.entries(SAMPLES)) {
  test(`sample: ${name}`, () => {
    for (const options of [undefined, { display: false }]) {
      const out = renderMath(tex, options);
      assert.notEqual(out, null);
      assert.ok(!out.includes("km-math-unknown"));
      assertSafeMarkup(out);
    }
  });
}

test("tokenizer internals", () => {
  const { tokenize, stripWrappers, limits } = blocks.mathInternals;
  assert.deepEqual(Array.from(tokenize(R`\frac a1.5\\`), (t) => t.t + ":" + t.v), ["cmd:\\frac", "chr:a", "num:1.5", "cmd:\\\\"]);
  assert.deepEqual(Array.from(tokenize("a\n\nb"), (t) => t.t), ["chr", "par", "chr"]);
  assert.equal(tokenize("x ".repeat(5001)), null);
  assert.equal(stripWrappers(" $$ a $$ "), "a");
  assert.equal(stripWrappers("$$a$$ and $$b$$"), "$$a$$ and $$b$$");
  assert.equal(limits.chars, 10000);
  assert.equal(typeof blocks.mathStyle, "string");
});

// ---- Review fixes: matrix padding, brace-less nesting, \hspace, strict mode ----

/** Deepest element nesting in a piece of markup. */
function elementDepth(markup) {
  let deepest = 0;
  let current = 0;
  for (const tag of markup.matchAll(/<(\/?)[a-z]+[^>]*?(\/?)>/g)) {
    if (tag[1]) current--;
    else if (!tag[2] && ++current > deepest) deepest = current;
  }
  return deepest;
}

test("every table class the converter emits has a padding rule", () => {
  const style = blocks.mathStyle;
  assert.ok(style.split("\n").includes("math.km-math mtable.km-math-matrix > mtr > mtd { padding: 0.25em 0.4em; }"));
  // The smaller padding of smallmatrix / \substack has to come after the matrix rule (same specificity).
  assert.ok(style.indexOf("mtable.km-math-small >") > style.indexOf("mtable.km-math-matrix >"));
  const sources = [R`\begin{matrix}a&b\\c&d\end{matrix}`, R`\begin{pmatrix}a&b\end{pmatrix}`, R`\begin{bmatrix}a&b\end{bmatrix}`,
    R`\begin{array}{lr}a&b\end{array}`, R`\begin{smallmatrix}a&b\end{smallmatrix}`, R`\sum_{\substack{i<n\\j<m}} x`,
    R`\begin{cases}a&b\\c&d\end{cases}`, R`\begin{aligned}a&=b\\c&=d\end{aligned}`, R`\begin{gathered}a\\b\end{gathered}`, "a = b \\\\ c = d", "a &= b \\\\ c &= d"];
  for (const tex of sources) {
    const tables = [...body(tex).matchAll(/<mtable class="([^"]*)"/g)];
    assert.ok(tables.length > 0, tex);
    for (const [, classes] of tables) {
      const covered = classes.split(" ").some((cls) => new RegExp("mtable\\." + cls + " > mtr > mtd[^{]*\\{[^}]*padding").test(style));
      assert.ok(covered, `no padding rule for "${classes}" (${tex})`);
    }
  }
  for (const env of ["matrix", "pmatrix", "bmatrix"]) assert.ok(body(`\\begin{${env}}a&b\\end{${env}}`).includes('<mtable class="km-math-matrix"'));
  assert.ok(body(R`\begin{array}{cc}a&b\end{array}`).includes('<mtable class="km-math-matrix km-math-array"'));
});

test("nesting without braces counts toward the depth limit", () => {
  const n = 300;
  const tooDeep = {
    superscripts: "x" + "^x".repeat(n),
    subscripts: "x" + "_x".repeat(n),
    alternating: "x" + "^a_b".repeat(n),
    primes: "x" + "'^a".repeat(n),
    fractions: R`\frac`.repeat(n) + " a" + " b".repeat(n),
    roots: R`\sqrt`.repeat(n) + " x",
    "scripted fractions": "x" + R`^\frac a`.repeat(n) + " b",
    accents: R`\bar`.repeat(n) + " x",
    styles: R`\displaystyle a `.repeat(n),
    "scripts spread over groups": "{x^x^x^x^x^x^x^x^x^x}^".repeat(20) + "y",
    "scripts inside \\text math": R`\text{a $` + "x" + "^x".repeat(n) + "$ b}",
  };
  for (const [name, tex] of Object.entries(tooDeep)) assert.equal(renderMath(tex), null, name);

  // Whatever does render stays shallow: a small multiple of the 64-level limit.
  const depth = blocks.mathInternals.limits.depth;
  for (const count of [1, 2, 8, 30, 60, 63, 64, 65, 100]) {
    for (const tex of ["x" + "^x".repeat(count), R`\frac`.repeat(count) + " a" + " b".repeat(count), R`\sqrt`.repeat(count) + " x",
      R`\displaystyle a `.repeat(count), R`\sqrt{`.repeat(Math.min(count, 60)) + "x" + "}^2".repeat(Math.min(count, 60))]) {
      const out = renderMath(tex);
      if (out !== null) assert.ok(elementDepth(out) <= depth * 3, `${elementDepth(out)} levels for ${tex.slice(0, 40)}`);
    }
  }

  // Ordinary input is untouched.
  assert.equal(body("x^a^b"), "<msup><msup><mi>x</mi><mi>a</mi></msup><mi>b</mi></msup>");
  assert.notEqual(renderMath(R`\frac\frac a b c + \sqrt\sqrt x + x_i^2 + f''^2`), null);
  assert.notEqual(renderMath(R`\displaystyle\sum_i x_i \textstyle + y \displaystyle + z`), null);
  const manyCells = Array.from({ length: 80 }, (_, i) => R`\displaystyle x_${i}^2 &= \frac{a}{b}`).join(" \\\\\n");
  assert.notEqual(renderMath(R`\begin{aligned}` + manyCells + R`\end{aligned}`), null);
});

test("\\hspace with an invalid dimension shows as an unknown command", () => {
  for (const name of ["hspace", "mspace", "hskip", "kern"]) {
    assert.equal(body(`a\\${name}{bad}b`), `<mi>a</mi><mtext class="km-math-unknown">\\${name}</mtext><mi>b</mi>`);
  }
  assert.equal(body(R`a\hspace*{<b>}b`), R`<mi>a</mi><mtext class="km-math-unknown">\hspace</mtext><mi>b</mi>`);
  assert.equal(body(R`a\hspace{1em}b`), '<mi>a</mi><mspace width="1em"/><mi>b</mi>');
  assert.equal(body(R`a\hspace*{-2 pt}b`), '<mi>a</mi><mspace width="-2pt"/><mi>b</mi>');
  assertSafeMarkup(renderMath(R`a\hspace{"><script>}b`));
});

test("strict mode: unknown commands return null", () => {
  assert.notEqual(renderMath(R`a \foo b`), null);
  assert.notEqual(renderMath(R`a \foo b`, { strict: false }), null);
  assert.notEqual(renderMath(R`a \foo b`, { strict: 1 }), null, "only strict: true switches it on");
  assert.equal(renderMath(R`a \foo b`, { strict: true }), null);
  assert.equal(renderMath(R`a \hspace{bad} b`, { strict: true }), null);
  assert.equal(renderMath(R`a \not b`, { strict: true }), null);
  assert.equal(renderMath(R`\frac{\foo}{2}`, { strict: true, annotation: false }), null);
  assert.equal(renderMath(R`\text{a $\foo$ b}`, { strict: true }), null);
  // Text that merely mentions the class is not an unknown command.
  assert.notEqual(renderMath(R`\text{<mtext class="km-math-unknown">} + \text{km-math-unknown}`, { strict: true }), null);
  assert.equal(renderMath(R`\frac{a}{b}`, { strict: true }), renderMath(R`\frac{a}{b}`));
  assert.equal(renderMath("x^2", { strict: true, display: false }), renderMath("x^2", { display: false }));
});

test("strict mode: LaTeX document source is not math", () => {
  const documents = [
    "\\documentclass{article}\n\\begin{document}\nHello\n\\end{document}",
    R`\usepackage{amsmath}`, R`\usepackage[utf8]{inputenc}`, R`\newcommand{\R}{\mathbb{R}}`, R`\renewcommand\vec[1]{\mathbf{#1}}`,
    R`\def\x{1}`, R`\section{Intro}`, R`\subsection*{Details}`, R`\chapter{One}`, R`\maketitle`,
    "\\begin{itemize}\n\\item one\n\\end{itemize}", R`\item x`, R`\begin{enumerate} a \end{enumerate}`, R`\begin{figure}[h] x \end{figure}`,
    R`\begin{table} x \end{table}`, R`\begin{table*} x \end{table*}`, R`\begin{tabular}{ll} a & b \end{tabular}`, R`\begin{abstract} x \end{abstract}`,
    R`\begin {document} x \end{document}`, "x = 1 \\\\\n\\section{Next}", R`$$ \def\a{b} a $$`,
  ];
  for (const tex of documents) assert.equal(renderMath(tex, { strict: true }), null, tex);
  // Lenient mode is as before: the same sources render (with a fallback) or fail on their own structure.
  assert.ok(renderMath(R`\section x`).includes("km-math-unknown"));
  assert.ok(renderMath(R`\item x`).includes("km-math-unknown"));

  // Math that only starts like those names is still math.
  const math = [R`\deg f + \delta + \det A`, R`\begin{matrix}a&b\end{matrix}`, R`\begin{array}{cc}a&b\end{array}`, R`\begin{aligned}a&=b\end{aligned}`,
    R`\begin{equation}E = mc^2\end{equation}`, R`\text{item, section and usepackage}`, R`\iota + \in + \int_0^1 x\,dx`];
  for (const tex of math) {
    const out = renderMath(tex, { strict: true });
    assert.notEqual(out, null, tex);
    assert.equal(out, renderMath(tex), tex);
  }
});

for (const [name, tex] of Object.entries(SAMPLES)) {
  test(`strict sample: ${name}`, () => {
    assert.equal(renderMath(tex, { strict: true }), renderMath(tex));
  });
}
