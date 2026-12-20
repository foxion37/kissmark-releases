// Tests for the reader's Mermaid subset renderer (Kissmark/Resources/Editor/reader-mermaid.js).
// The script is loaded the way the web view loads it: a plain script in a bare global scope.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const scriptPath = join(dirname(fileURLToPath(import.meta.url)), "..", "Kissmark", "Resources", "Editor", "reader-mermaid.js");
const scriptText = readFileSync(scriptPath, "utf8");

function load() {
  const context = vm.createContext({ console, Math, JSON });
  vm.runInContext(scriptText, context, { filename: "reader-mermaid.js" });
  return context.KissmarkReaderBlocks;
}

const blocks = load();
const render = blocks.renderMermaid;
const internals = blocks.mermaidInternals;

// ------------------------------------------------------------------ helpers

/** Every tag of the markup, as written. Safe because text and attribute values escape < and >. */
const tagsOf = (svg) => svg.match(/<[^>]+>/g) || [];
const count = (svg, re) => (svg.match(re) || []).length;
const texts = (svg) => [...svg.matchAll(/<(?:text|tspan)\b[^>]*>([^<]+)</g)].map((m) => m[1]);

/** Parsed and laid-out flowchart: nodes carry x, y, w, h. */
function flow(source) {
  const g = internals.parseFlowchart(internals.preprocess(source).lines);
  assert.ok(g, "flowchart parses");
  const layout = internals.layoutFlowchart(g, 16);
  const byId = new Map(g.nodes.map((node) => [node.id, node]));
  return { g, layout, node: (id) => byId.get(id) };
}

const seq = (source) => internals.parseSequence(internals.preprocess(source).lines);
const plain = (value) => JSON.parse(JSON.stringify(value));

const ALLOWED_ELEMENTS = new Set(["svg", "title", "defs", "marker", "g", "rect", "circle", "polygon", "path", "text", "tspan"]);
const ALLOWED_ATTRIBUTES = new Set([
  "xmlns", "class", "viewBox", "width", "height", "role", "aria-label", "id", "refX", "refY", "markerWidth", "markerHeight",
  "markerUnits", "orient", "x", "y", "rx", "ry", "cx", "cy", "r", "points", "d", "fill", "marker-end", "marker-start",
  "text-anchor", "dominant-baseline", "dy",
]);

/** Asserts the output rules: allowed elements and attributes only, no colours, balanced tags. */
function assertSafe(svg) {
  assert.equal(typeof svg, "string");
  assert.match(svg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" class="km-diagram km-diagram-(flowchart|sequence|pie)" viewBox="0 0 \d+ \d+" width="\d+" height="\d+" role="img" aria-label="[^"]*"><title>[^<]*<\/title>/);
  assert.ok(svg.endsWith("</svg>"));
  assert.doesNotMatch(svg, /NaN|Infinity|undefined/);
  const stack = [];
  for (const tag of tagsOf(svg)) {
    const close = /^<\/([A-Za-z]+)>$/.exec(tag);
    if (close) { assert.equal(stack.pop(), close[1], `balanced ${tag}`); continue; }
    const open = /^<([A-Za-z]+)((?:\s+[A-Za-z:-]+="[^"<>]*")*)\s*(\/?)>$/.exec(tag);
    assert.ok(open, `well-formed tag: ${tag}`);
    assert.ok(ALLOWED_ELEMENTS.has(open[1]), `element ${open[1]}`);
    if (!open[3]) stack.push(open[1]);
    for (const [, name, value] of open[2].matchAll(/\s+([A-Za-z:-]+)="([^"]*)"/g)) {
      assert.ok(ALLOWED_ATTRIBUTES.has(name), `attribute ${name} in ${tag}`);
      assert.doesNotMatch(name, /^on|^style$|href/i);
      if (name === "fill") assert.equal(value, "none");
      if (name === "marker-end" || name === "marker-start") assert.match(value, /^url\(#[A-Za-z0-9_-]+\)$/);
      else assert.doesNotMatch(value, /url\(/i);
      if (name !== "aria-label" && name !== "class" && name !== "id") assert.doesNotMatch(value, /\d\.\d{3,}/, `two decimals at most: ${name}="${value}"`);
    }
  }
  assert.equal(stack.length, 0, "all tags closed");
  // Belt and braces, on the tags with their quoted values emptied.
  const bare = tagsOf(svg).map((tag) => tag.replace(/"[^"]*"/g, '""')).join("\n");
  assert.doesNotMatch(bare, /<\s*(script|style|foreignObject|a|image|use|iframe)\b/i);
  assert.doesNotMatch(bare, /\s(on\w+|style|href|xlink:href|stroke|color)\s*=/i);
  assert.doesNotMatch(svg, /#[0-9a-fA-F]{3,8}"|rgb\(|hsl\(/);
  const ids = [...svg.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]);
  assert.equal(new Set(ids).size, ids.length, "ids are unique");
  for (const [, ref] of svg.matchAll(/url\(#([^)]+)\)/g)) assert.ok(ids.includes(ref), `marker ${ref} is defined`);
  return svg;
}

const BIG_FLOW = `---
title: Release "pipeline" <1>
---
%%{init: {"theme": "dark"}}%%
flowchart LR
  %% a comment
  A([Start]) --> B{Checks & tests?}
  B -->|yes| C[[Build]] --> D[(Store)]
  B -- no --> E((Stop))
  C -.-> F>Flag] & G{{Hex}}
  D ==> H[/In/] --> I[\\Out\\]
  H --x J["quoted (parens) [x]"]
  I --o K(round<br/>two lines)
  K <--> A
  E -. retry .-> A
  F == strong ==> K
  K --> K
  subgraph one [First group]
    C
    D
    subgraph inner
      H
    end
  end
  subgraph two
    direction TB
    F --- G
  end
  classDef hot fill:#f00,stroke:#333;
  class A,B hot
  style C fill:#bbf
  linkStyle 0 stroke:#ff3
  click A "https://example.com" "tip"
  X:::hot --> Y`;

const BIG_SEQUENCE = `sequenceDiagram
  title Checkout
  autonumber
  participant W as Web <app>
  actor U as User
  participant S
  U->>W: open
  W-->>U: page
  W->S: plain
  S-->W: dashed
  W-xS: lost
  S--xW: lost too
  W-)S: async
  S--)W: async back
  W->>+S: activate
  S-->>-W: done
  S->>S: think<br/>twice
  Note left of W: left
  Note right of S: right
  Note over U: over one
  Note over W,S: over two
  loop every second
    U->>W: poll
  end
  alt ok
    W->>U: fine
  else failed
    W->>U: sorry
  end
  opt maybe
    U->>S: direct
  end
  par first
    W->>S: a
  and second
    W->>U: b
  end
  critical must
    S->>W: c
  option fallback
    S->>W: d
  end
  break stop
    W->>U: e
  end
  rect rgb(200, 220, 255)
    U->>W: f
  end
  activate S
  deactivate S`;

const BIG_PIE = `pie showData title What "agents" write & read
  "Markdown" : 62.5
  "Code <js>" : 25
  "Other" : 12.5`;

// ------------------------------------------------------------------ loading

test("exposes renderMermaid on the shared namespace without replacing it", () => {
  const context = vm.createContext({ console, Math, JSON });
  vm.runInContext("var KissmarkReaderBlocks = { existing: 1 };", context);
  vm.runInContext(scriptText, context);
  assert.equal(context.KissmarkReaderBlocks.existing, 1);
  assert.equal(typeof context.KissmarkReaderBlocks.renderMermaid, "function");
});

test("source uses no network, eval or DOM", () => {
  assert.doesNotMatch(scriptText, /\b(eval|fetch|XMLHttpRequest|document|window|import|require|innerHTML)\s*[.(]/);
  assert.doesNotMatch(scriptText, /new Function/);
});

// ---------------------------------------------------------------- flowchart

test("flowchart: TD and TB put the target below the source", () => {
  for (const dir of ["TD", "TB", ""]) {
    const f = flow(`flowchart ${dir}\n A --> B`);
    assert.ok(f.node("B").y > f.node("A").y + f.node("A").h / 2, dir);
    assert.ok(Math.abs(f.node("B").x - f.node("A").x) < 1, dir);
  }
});

test("flowchart: BT puts the target above the source", () => {
  const f = flow("graph BT\n A --> B");
  assert.ok(f.node("B").y < f.node("A").y - f.node("A").h / 2);
});

test("flowchart: LR puts the target to the right, RL to the left", () => {
  const lr = flow("graph LR\n A --> B"), rl = flow("graph RL\n A --> B");
  assert.ok(lr.node("B").x > lr.node("A").x + lr.node("A").w / 2);
  assert.ok(Math.abs(lr.node("B").y - lr.node("A").y) < 1);
  assert.ok(rl.node("B").x < rl.node("A").x - rl.node("A").w / 2);
});

test("flowchart: header variants", () => {
  assert.ok(render("graph TD; A-->B; B-->C"));
  assert.ok(render("flowchart\nA-->B"));
  assert.ok(render("  \n\ngraph LR;\nA-->B;"));
  assert.equal(render("graph sideways\nA-->B"), null);
  assert.equal(render("flowchart-elk TD\nA-->B"), null);
});

test("flowchart: every node shape parses and draws", () => {
  const shapes = {
    "A": "rect", "B[text]": "rect", "C(text)": "round", "D([text])": "stadium", "E[[text]]": "subroutine", "F[(text)]": "cylinder",
    "G((text))": "circle", "H>text]": "asymmetric", "I{text}": "diamond", "J{{text}}": "hexagon", "K[/text/]": "parallelogram",
    "L[\\text\\]": "parallelogram-alt",
  };
  const source = "flowchart TD\n" + Object.keys(shapes).join("\n");
  const { g } = flow(source);
  assert.deepEqual(plain(g.nodes.map((node) => node.shape)), Object.values(shapes));
  assert.deepEqual(plain(g.nodes.map((node) => node.lines[0])), ["A", ...Array(11).fill("text")]);
  const svg = assertSafe(render(source));
  for (const shape of new Set(Object.values(shapes))) assert.ok(svg.includes(`class="km-node km-node-${shape}"`), shape);
  assert.equal(count(svg, /class="km-node-label"/g), 12);
  assert.ok(count(svg, /<polygon class="km-node-shape"/g) >= 5);
  assert.equal(count(svg, /<circle class="km-node-shape"/g), 1);
});

test("flowchart: quoted labels keep brackets and parentheses", () => {
  const { g } = flow('graph TD\n A["text with (parens) and [brackets]"] --> B("round {x}")');
  assert.equal(g.nodes[0].lines[0], "text with (parens) and [brackets]");
  assert.equal(g.nodes[1].lines[0], "round {x}");
  assert.equal(g.nodes[1].shape, "round");
});

test("flowchart: a later definition names an earlier mention", () => {
  const { g } = flow("graph TD\n A --> B\n A[Alpha]\n B{Beta}");
  assert.deepEqual(plain(g.nodes.map((node) => [node.id, node.lines[0], node.shape])), [["A", "Alpha", "rect"], ["B", "Beta", "diamond"]]);
});

test("flowchart: edge operators", () => {
  const cases = {
    "A --> B": ["solid", "arrow", false], "A --- B": ["solid", "none", false], "A -.-> B": ["dotted", "arrow", false],
    "A -.- B": ["dotted", "none", false], "A ==> B": ["thick", "arrow", false], "A === B": ["thick", "none", false],
    "A --x B": ["solid", "cross", false], "A --o B": ["solid", "circle", false], "A <--> B": ["solid", "arrow", true],
    "A-->B": ["solid", "arrow", false], "A ----> B": ["solid", "arrow", false], "A -..-> B": ["dotted", "arrow", false],
  };
  for (const [statement, [style, head, tail]] of Object.entries(cases)) {
    const parsed = internals.parseEdgeStatement(statement);
    assert.ok(parsed, statement);
    assert.equal(parsed.edges.length, 1, statement);
    const e = parsed.edges[0];
    assert.deepEqual([e.from, e.to, e.style, e.head, e.tail], ["A", "B", style, head, tail], statement);
  }
});

test("flowchart: trailing comments and x/o start markers are accepted", () => {
  const { g } = flow("graph TD\n A --> B %% why\n B o--o C\n C x--x D");
  assert.deepEqual(plain(g.edges.map((e) => [e.from, e.to, e.head, e.tail])), [["A", "B", "arrow", false], ["B", "C", "circle", false], ["C", "D", "cross", false]]);
  assert.deepEqual(plain(g.nodes.map((node) => node.id)), ["A", "B", "C", "D"]);
});

test("flowchart: edge classes and markers in the output", () => {
  const svg = assertSafe(render("graph TD\n A --> B\n A -.-> C\n A ==> D\n A --x E\n A --o F\n A <--> G\n A --- H", { idPrefix: "t" }));
  assert.equal(count(svg, /<path class="km-edge[ "]/g), 7);
  assert.equal(count(svg, /class="km-edge km-edge-dotted"/g), 1);
  assert.equal(count(svg, /class="km-edge km-edge-thick"/g), 1);
  for (const name of ["arrow", "arrow-start", "cross", "circle"]) assert.ok(svg.includes(`<marker id="t-${name}"`), name);
  assert.equal(count(svg, /marker-end="url\(#t-arrow\)"/g), 4);
  assert.equal(count(svg, /marker-start="url\(#t-arrow-start\)"/g), 1);
  assert.equal(count(svg, /marker-end=/g), 6); // the open link has none
});

test("flowchart: only the markers in use are defined", () => {
  const svg = render("graph TD\n A --- B");
  assert.doesNotMatch(svg, /<marker|<defs/);
});

test("flowchart: both label syntaxes", () => {
  const statements = ["A -->|label| B", "A -- label --> B", "A -. label .-> B", "A == label ==> B", "A -- label --- B", 'A -->|"label"| B', "A --> |label| B"];
  for (const statement of statements) {
    const parsed = internals.parseEdgeStatement(statement);
    assert.ok(parsed, statement);
    assert.deepEqual(plain(parsed.edges[0].lines), ["label"], statement);
  }
  assert.equal(internals.parseEdgeStatement("A -. label .-> B").edges[0].style, "dotted");
  assert.equal(internals.parseEdgeStatement("A == label ==> B").edges[0].style, "thick");
  assert.equal(internals.parseEdgeStatement("A -- label --- B").edges[0].head, "none");
  const svg = assertSafe(render("graph TD\n A -->|first one| B\n B -- second --> C"));
  assert.equal(count(svg, /class="km-edge-label-bg"/g), 2);
  assert.deepEqual(texts(svg).filter((t) => t === "first one" || t === "second"), ["first one", "second"]);
});

test("flowchart: chains, ampersand groups and semicolons", () => {
  const chain = flow("graph TD\n A --> B --> C").g;
  assert.deepEqual(plain(chain.edges.map((e) => e.from + e.to)), ["AB", "BC"]);
  const amp = flow("graph TD\n A & B --> C & D").g;
  assert.deepEqual(plain(amp.edges.map((e) => e.from + e.to)), ["AC", "AD", "BC", "BD"]);
  const semi = flow("graph TD\n A --> B; B --> C; C --> D").g;
  assert.equal(semi.edges.length, 3);
  assert.equal(semi.nodes.length, 4);
  // A semicolon inside a label, an entity or an edge label does not end the statement.
  const kept = flow('graph TD\n A[a; b] -->|c; d| B["e; f"]; C[x #59; y] --> D{g; h}; A --> D').g;
  assert.deepEqual(plain(kept.nodes.map((node) => node.lines[0])), ["a; b", "e; f", "x ; y", "g; h"]);
  assert.deepEqual(plain(kept.edges.map((e) => e.from + e.to)), ["AB", "CD", "AD"]);
  assert.deepEqual(plain(kept.edges[0].lines), ["c; d"]);
});

test("flowchart: ids with dashes, dots and Hangul", () => {
  const { g } = flow("graph LR\n web-app --> api.v2 --> 서버[서버 노드]");
  assert.deepEqual(plain(g.nodes.map((node) => node.id)), ["web-app", "api.v2", "서버"]);
});

test("flowchart: subgraphs draw a titled frame around their members", () => {
  const source = "flowchart TB\n X --> A\n subgraph one [Group title]\n  A --> B\n end\n subgraph Other\n  C\n end\n B --> C";
  const f = flow(source);
  assert.deepEqual(plain(f.g.clusters.map((c) => [c.id, c.lines[0]])), [["one", "Group title"], ["Other", "Other"]]);
  assert.equal(f.node("A").cluster, 0);
  assert.equal(f.node("X").cluster, -1);
  const box = f.layout.boxes[0];
  for (const id of ["A", "B"]) {
    const node = f.node(id);
    assert.ok(box.x <= node.x - node.w / 2 && box.x + box.w >= node.x + node.w / 2, id);
    assert.ok(box.y <= node.y - node.h / 2 && box.y + box.h >= node.y + node.h / 2, id);
  }
  const svg = assertSafe(render(source));
  assert.equal(count(svg, /<g class="km-cluster">/g), 2);
  assert.ok(texts(svg).includes("Group title"));
  assert.ok(svg.indexOf("km-cluster") < svg.indexOf("km-node "), "frames sit under the nodes");
});

test("flowchart: nested subgraphs nest their frames", () => {
  const f = flow("graph TD\n subgraph outer\n  subgraph inner\n   A --> B\n  end\n  C\n end\n B --> C");
  assert.equal(f.g.clusters[1].parent, 0);
  const [outer, inner] = f.layout.boxes;
  assert.ok(outer.x < inner.x && outer.y < inner.y);
  assert.ok(outer.x + outer.w > inner.x + inner.w && outer.y + outer.h > inner.y + inner.h);
});

test("flowchart: an edge to a subgraph id lands on a member", () => {
  const { g } = flow("graph TD\n subgraph box\n  A --> B\n end\n Z --> box");
  assert.deepEqual(plain(g.nodes.map((node) => node.id)), ["A", "B", "Z"]);
  assert.equal(g.edges[1].to, "A");
});

test("flowchart: comments, classDef, class, style, linkStyle, click and ::: are ignored", () => {
  const source = "graph TD\n %% note\n A:::hot --> B:::cold\n classDef hot fill:#f96,stroke:#333\n class A hot\n style B fill:#bbf\n linkStyle 0 stroke:#f00\n click A callback \"tip\"\n %% end";
  const { g } = flow(source);
  assert.deepEqual(plain(g.nodes.map((node) => node.id)), ["A", "B"]);
  assert.equal(g.edges.length, 1);
  const svg = assertSafe(render(source));
  assert.doesNotMatch(svg, /f96|bbf|hot|callback/);
});

test("flowchart: <br> makes lines, the rest stays literal and escaped", () => {
  const svg = assertSafe(render("graph TD\n A[one<br>two<br/>three<BR />**four** `x`]"));
  assert.deepEqual(texts(svg), ["one", "two", "three", "**four** `x`"]);
  assert.equal(count(svg, /<tspan /g), 4);
  const one = flow("graph TD\n A[one]").node("A"), three = flow("graph TD\n A[one<br>two<br>three]").node("A");
  assert.ok(three.h > one.h + 30);
});

test("flowchart: cycles and self loops lay out and keep their direction", () => {
  const source = "graph TD\n A --> B --> C --> A\n C --> C";
  const f = flow(source);
  assert.ok(f.node("B").y > f.node("A").y && f.node("C").y > f.node("B").y);
  const back = f.layout.routes.find((route) => route.e.from === "C" && route.e.to === "A");
  const start = back.cmds[0][1], end = back.cmds[back.cmds.length - 1].slice(-1)[0];
  assert.ok(Math.abs(start[1] - f.node("C").y) < Math.abs(start[1] - f.node("A").y), "starts at C");
  assert.ok(Math.abs(end[1] - f.node("A").y) < Math.abs(end[1] - f.node("C").y), "ends at A");
  assertSafe(render(source));
});

test("flowchart: nodes of one layer do not overlap and edges meet node outlines", () => {
  const f = flow("flowchart TD\n R --> A[alpha] & B[a much longer label] & C((c)) & D{d?}\n A & B & C & D --> E");
  const ids = ["A", "B", "C", "D"];
  for (const id of ids) assert.ok(Math.abs(f.node(id).y - f.node("A").y) < 0.01, "same layer");
  const sorted = ids.map(f.node).sort((a, b) => a.x - b.x);
  for (let i = 1; i < sorted.length; i++) assert.ok(sorted[i].x - sorted[i].w / 2 >= sorted[i - 1].x + sorted[i - 1].w / 2 + 10);
  for (const route of f.layout.routes) {
    const from = f.node(route.e.from), to = f.node(route.e.to);
    const start = route.cmds[0][1], end = route.cmds[route.cmds.length - 1].slice(-1)[0];
    assert.ok(Math.abs(start[1] - (from.y + from.h / 2)) < 0.01, `${from.id} bottom`);
    assert.ok(Math.abs(end[1] - (to.y - to.h / 2)) < 0.01, `${to.id} top`);
    assert.ok(Math.abs(start[0] - from.x) <= from.w / 2 && Math.abs(end[0] - to.x) <= to.w / 2);
  }
});

test("flowchart: one unparseable statement gives null, and so does an empty diagram", () => {
  // The reader hides the code, so a diagram that silently lost a node or an edge would mislead.
  assert.ok(render("graph TD\n A --> B\n B --> C"));
  for (const bad of ["this is ??? not mermaid", "B -->", "B --> C[open", "B --> C extra", 'B -- "open --> C', "B@{ shape: rect --> C", "B@{ nonsense } --> C", "C ; ???"]) {
    assert.equal(render(`graph TD\n A --> B\n ${bad}\n B --> C`), null, bad);
    assert.equal(internals.parseFlowchart(["graph TD", "A --> B", bad, "B --> C"]), null, bad);
  }
  assert.equal(render("graph TD"), null);
  assert.equal(render("graph TD\n ???\n !!!"), null);
});

test("flowchart: the documented no-op statements are still ignored", () => {
  const source = "flowchart LR\n accTitle: A title\n accDescr: One line\n accDescr {\n several\n lines --> here\n }\n A --> B\n direction TB\n classDef c fill:#f00;\n class A c;\n style B fill:#0f0\n linkStyle default stroke:#00f\n click A href \"https://example.com\"";
  const { g } = flow(source);
  assert.deepEqual(plain(g.nodes.map((node) => node.id)), ["A", "B"]);
  assert.equal(g.edges.length, 1);
  assertSafe(render(source));
});

test("flowchart: Mermaid 11 node metadata picks the shape and the label", () => {
  const shapes = {
    rect: "rect", rounded: "round", stadium: "stadium", subproc: "subroutine", subroutine: "subroutine", cyl: "cylinder", cylinder: "cylinder",
    db: "cylinder", circle: "circle", diam: "diamond", diamond: "diamond", decision: "diamond", hex: "hexagon", hexagon: "hexagon",
    "lean-r": "parallelogram", "lean-l": "parallelogram-alt", parallelogram: "parallelogram", "trap-t": "parallelogram", "trap-b": "parallelogram",
    "dbl-circ": "circle", doc: "rect", document: "rect", "no-such-shape": "rect",
  };
  for (const [name, shape] of Object.entries(shapes)) {
    const { g } = flow(`flowchart TD\n N@{ shape: ${name}, label: "The ${name}" } --> Z`);
    assert.deepEqual(plain(g.nodes[0]), plain({ ...g.nodes[0], id: "N", shape, lines: [`The ${name}`] }), name);
    assert.equal(g.edges.length, 1, name);
    assertSafe(render(`flowchart TD\n N@{ shape: ${name}, label: "The ${name}" } --> Z`));
  }
  const { g, node } = flow('flowchart TD\n A[First] --> B@{ label: "Only, a label" }\n A@{ shape: diam }\n C@{ shape: \'hex\', label: \'single\', icon: "fa:x", w: 40 }\n D@{ icon: "fa:y" }\n B --> C --> D');
  assert.deepEqual(plain(g.nodes.map((nd) => [nd.id, nd.shape, nd.lines.join("|")])), [["A", "diamond", "First"], ["B", "rect", "Only, a label"], ["C", "hexagon", "single"], ["D", "rect", "D"]]);
  assert.equal(node("A").shape, "diamond");
  const svg = assertSafe(render('flowchart TD\n A@{ shape: cyl, label: "<b>x</b> & y" }'));
  assert.ok(svg.includes("&lt;b&gt;x&lt;/b&gt; &amp; y"));
  assert.match(svg, /class="km-node km-node-cylinder"/);
});

test("flowchart: metadata over several lines, edge ids and edge metadata", () => {
  const { g } = flow('flowchart TD\n A@{\n  shape: hex\n  label: "Multi"\n }\n A e1@--> B\n e1@{ animate: true }\n B e2@-- text --> C & D\n e2@{ animation: fast }');
  assert.deepEqual(plain(g.nodes.map((nd) => [nd.id, nd.shape, nd.lines[0]])), [["A", "hexagon", "Multi"], ["B", "rect", "B"], ["C", "rect", "C"], ["D", "rect", "D"]]);
  assert.deepEqual(plain(g.edges.map((e) => [e.from, e.to, e.lines && e.lines[0]])), [["A", "B", null], ["B", "C", "text"], ["B", "D", "text"]]);
  assert.equal(render("flowchart TD\n A@{\n shape: hex"), null, "a block that never closes");
});

test("flowchart: Markdown strings render as plain text", () => {
  const { g } = flow('flowchart LR\n A["`**Bold** and *italic* and _under_ with snake_case`"] -- "`edge **label**`" --> B["`plain`"]\n subgraph S ["`A __title__`"]\n B\n end\n C["not `markdown` **here**"]');
  assert.deepEqual(plain(g.nodes.map((nd) => nd.lines.join(" "))), ["Bold and italic and under with snake_case", "plain", "not `markdown` **here**"]);
  assert.deepEqual(plain(g.edges[0].lines), ["edge label"]);
  assert.deepEqual(plain(g.clusters[0].lines), ["A title"]);
  const svg = assertSafe(render('flowchart LR\n A["`**<i>Bold</i>**`"]'));
  assert.deepEqual(texts(svg).slice(-1), ["&lt;i&gt;Bold&lt;/i&gt;"]);
});

test("flowchart: quoted edge labels may hold dashes, pipes and arrows", () => {
  const cases = {
    'A -- "label with -- dashes" --> B': ["label with -- dashes", "solid", "arrow"],
    'A -- "a --> b" --- B': ["a --> b", "solid", "none"],
    'A -->|"a | b"| B': ["a | b", "solid", "arrow"],
    'A --> | "a | b" | B': ["a | b", "solid", "arrow"],
    'A -. "x .-> y" .-> B': ["x .-> y", "dotted", "arrow"],
    'A -."x".-> B': ["x", "dotted", "arrow"],
    'A == "y ==> z" ==> B': ["y ==> z", "thick", "arrow"],
    'A --"tight"--x B': ["tight", "solid", "cross"],
  };
  for (const [statement, [label, style, head]] of Object.entries(cases)) {
    const parsed = internals.parseEdgeStatement(statement);
    assert.ok(parsed, statement);
    assert.deepEqual(plain(parsed.nodes.map((nd) => nd.id)), ["A", "B"], statement);
    assert.deepEqual(plain([parsed.edges[0].lines, parsed.edges[0].style, parsed.edges[0].head]), [[label], style, head], statement);
  }
  assert.equal(internals.parseEdgeStatement('A -- "x" y --> B'), null);
  const svg = assertSafe(render('graph TD\n A -- "a -- b; c" --> B; B -->|"p | q"| C'));
  assert.deepEqual(texts(svg).filter((t) => /[-|]/.test(t)), ["a -- b; c", "p | q"]);
});

test("comments: trailing ones go, also with a quote in them; %% inside a quoted label stays", () => {
  const lines = internals.preprocess('graph TD\n A["100 %% sure"] --> B %% it\'s "odd\n %% whole "line\n B --> C %% plain\n C -->|"x %% y"| D %% and "this" too\n D --> E[5" disk] %% tail').lines;
  assert.deepEqual(plain(lines), ["graph TD", 'A["100 %% sure"] --> B', "B --> C", 'C -->|"x %% y"| D', 'D --> E[5" disk]']);
  const { g } = flow('graph TD\n A["100 %% sure"] --> B %% it\'s "odd\n B -->|"x %% y"| C %% "q"');
  assert.deepEqual(plain(g.nodes.map((nd) => nd.lines[0])), ["100 %% sure", "B", "C"]);
  assert.deepEqual(plain(g.edges[1].lines), ["x %% y"]);
  const m = seq('sequenceDiagram\n A->>B: hi %% say "hi"\n %% "c\n B-->>A: yo');
  assert.deepEqual(plain(m.items.map((item) => item.lines[0])), ["hi", "yo"]);
  const svg = render('pie\n "50 %% off" : 1 %% "c"\n "B" : 1');
  assert.ok(texts(svg).some((t) => t.startsWith("50 %% off")));
});

test("labels: HTML and Mermaid entities decode once, then escape on output", () => {
  assert.deepEqual(plain(internals.toLines("Tom &amp; Jerry &lt;3&gt; &quot;q&quot; &#39;s&#39; &apos;")), ["Tom & Jerry <3> \"q\" 's' '"]);
  assert.deepEqual(plain(internals.toLines("&#65;&#x42;&#X43; #68;#quot;#amp;#lt;#gt;")), ['ABC D"&<>']);
  assert.deepEqual(plain(internals.toLines("&amp;lt; &amp;#60; #amp;amp;")), ["&lt; &#60; &amp;"], "no double decoding");
  for (const literal of ["&bogus; &#1114112; &#xD800;", "&#0; #0; & ; #; 100% a&b #1"]) assert.deepEqual(plain(internals.toLines(literal)), [literal]);
  assert.deepEqual(plain(internals.toLines("a &lt;br&gt; b")), ["a <br> b"], "an escaped <br> is text, not a break");
  const flowSvg = assertSafe(render("graph TD\n A[R&amp;D &lt;b&gt;x&lt;/b&gt;] -->|p &gt; q| B[&quot;q&quot; &#39;s&#39;]; B --> C[&lt;script&gt;alert(1)&lt;/script&gt;]"));
  for (const t of ["R&amp;D &lt;b&gt;x&lt;/b&gt;", "p &gt; q", "&quot;q&quot; &#39;s&#39;", "&lt;script&gt;alert(1)&lt;/script&gt;"]) assert.ok(texts(flowSvg).includes(t), t);
  assert.doesNotMatch(flowSvg, /<b>|<script|&amp;amp;|&amp;lt;/);
  const seqSvg = assertSafe(render("sequenceDiagram\n participant A as R&amp;D\n A->>B: a &lt; b &amp;&amp; c &gt;\n Note over A: &quot;n&quot;\n loop x &gt; 1\n B-->>A: ok&#33;;\n end"));
  for (const t of ["R&amp;D", "a &lt; b &amp;&amp; c &gt;", "&quot;n&quot;", "[x &gt; 1]", "ok!"]) assert.ok(texts(seqSvg).includes(t), t);
  const pieSvg = assertSafe(render('pie title R&amp;D\n "A &lt; B" : 1\n "C" : 1'));
  assert.ok(texts(pieSvg).includes("R&amp;D") && texts(pieSvg).some((t) => t.startsWith("A &lt; B (")));
});

// ----------------------------------------------------------------- sequence

test("sequence: participants, aliases, actors and implicit ones in order", () => {
  const m = seq("sequenceDiagram\n participant A as Alice\n actor B as Bob\n C->>A: hi\n A->>D: yo\n participant E");
  assert.deepEqual(plain(m.participants.map((p) => [p.id, p.lines[0], p.person])), [
    ["A", "Alice", false], ["B", "Bob", true], ["C", "C", false], ["D", "D", false], ["E", "E", false],
  ]);
  const svg = assertSafe(render("sequenceDiagram\n participant A as Alice\n actor B as Bob\n A->>B: hi"));
  assert.equal(count(svg, /<g class="km-actor"/g), 2); // top and bottom
  assert.equal(count(svg, /<g class="km-actor km-actor-person"/g), 2);
  assert.equal(count(svg, /class="km-lifeline"/g), 2);
  assert.deepEqual(texts(svg).filter((t) => t === "Alice" || t === "Bob").length, 4);
});

test("sequence: all arrow types", () => {
  const arrows = { "->>": [false, "arrow"], "-->>": [true, "arrow"], "->": [false, "none"], "-->": [true, "none"], "-x": [false, "cross"], "--x": [true, "cross"], "-)": [false, "open"], "--)": [true, "open"] };
  const m = seq("sequenceDiagram\n" + Object.keys(arrows).map((arrow, i) => `A${arrow}B: m${i}`).join("\n"));
  assert.deepEqual(plain(m.items.map((item) => [item.dashed, item.head])), Object.values(arrows));
  assert.deepEqual(plain(m.items.map((item) => [item.from, item.to])), Array(8).fill(["A", "B"]));
  const svg = assertSafe(render("sequenceDiagram\n" + Object.keys(arrows).map((arrow, i) => `A${arrow}B: m${i}`).join("\n"), { idPrefix: "s" }));
  assert.equal(count(svg, /<path class="km-message[ "]/g), 8);
  assert.equal(count(svg, /class="km-message km-message-dashed"/g), 4);
  for (const name of ["arrow", "cross", "open"]) assert.equal(count(svg, new RegExp(`marker-end="url\\(#s-${name}\\)"`, "g")), 2, name);
  assert.equal(count(svg, /class="km-message-label"/g), 8);
});

test("sequence: two-way arrows, spaced arrows and colons in the text", () => {
  const m = seq("sequenceDiagram\n A<<->>B: both\n A<<-->>B: both dashed\n API Gateway ->> DB : key: value");
  assert.deepEqual(plain(m.items.map((item) => [item.from, item.to, item.both, item.dashed, item.lines[0]])), [
    ["A", "B", true, false, "both"], ["A", "B", true, true, "both dashed"], ["API Gateway", "DB", false, false, "key: value"],
  ]);
  const svg = assertSafe(render("sequenceDiagram\n A<<->>B: both", { idPrefix: "w" }));
  assert.match(svg, /marker-end="url\(#w-arrow\)" marker-start="url\(#w-arrow-start\)"/);
});

test("sequence: activation markers and messages without text", () => {
  const m = seq("sequenceDiagram\n A->>+B: go\n B-->>-A: back\n A->>B\n activate B\n deactivate B");
  assert.deepEqual(plain(m.items.map((item) => [item.from, item.to, item.lines[0]])), [["A", "B", "go"], ["B", "A", "back"], ["A", "B", ""]]);
  assert.equal(m.participants.length, 2);
});

test("sequence: notes", () => {
  const source = "sequenceDiagram\n A->>B: hi\n Note left of A: lefty\n Note right of B: righty\n Note over A: single\n note over A,B: both<br/>lines";
  const m = seq(source);
  assert.deepEqual(plain(m.items.slice(1).map((item) => [item.place, item.ids.join("+")])), [["left of", "A"], ["right of", "B"], ["over", "A"], ["over", "A+B"]]);
  const svg = assertSafe(render(source));
  assert.equal(count(svg, /<rect class="km-note"/g), 4);
  assert.equal(count(svg, /class="km-note-label"/g), 4);
  for (const t of ["lefty", "righty", "single", "both", "lines"]) assert.ok(texts(svg).includes(t), t);
});

test("sequence: loop, alt/else, opt, par/and, critical/option, break and rect frames", () => {
  const svg = assertSafe(render(BIG_SEQUENCE));
  assert.equal(count(svg, /<rect class="km-frame"/g), 7);
  assert.equal(count(svg, /class="km-frame-tab"/g), 6); // rect has no tab
  assert.equal(count(svg, /class="km-frame-divider"/g), 3); // else, and, option
  const shown = texts(svg);
  for (const t of ["loop", "alt", "opt", "par", "critical", "break", "[every second]", "[ok]", "[failed]", "[second]", "[fallback]"]) assert.ok(shown.includes(t), t);
  assert.ok(!shown.some((t) => t.includes("rgb")), "rect colour is dropped");
});

test("sequence: frames span their rows and close when left open", () => {
  const svg = assertSafe(render("sequenceDiagram\n A->>B: before\n loop forever\n A->>B: inside"));
  const frame = /<rect class="km-frame" fill="none" x="[^"]+" y="([^"]+)" width="[^"]+" height="([^"]+)"/.exec(svg);
  const ys = [...svg.matchAll(/<path class="km-message" fill="none" d="M[\d.]+ ([\d.]+)L/g)].map((m) => +m[1]);
  assert.ok(ys[0] < +frame[1], "first message above the frame");
  assert.ok(ys[1] > +frame[1] && ys[1] < +frame[1] + +frame[2], "second message inside it");
  assert.ok(render("sequenceDiagram\n A->>B: x\n end\n end"), "a stray end is harmless");
});

test("sequence: autonumber prefixes labels", () => {
  const svg = render("sequenceDiagram\n autonumber\n A->>B: first\n B-->>A: second\n A->>A: third");
  assert.deepEqual(texts(svg).filter((t) => /^\d/.test(t)), ["1. first", "2. second", "3. third"]);
  assert.ok(!texts(render("sequenceDiagram\n A->>B: first")).includes("1. first"));
});

test("sequence: a self message loops beside its lifeline", () => {
  const svg = assertSafe(render("sequenceDiagram\n A->>A: think"));
  assert.match(svg, /<path class="km-message" fill="none" d="M[\d.]+ [\d.]+h40v20h-40" marker-end=/);
  assert.match(svg, /<text class="km-message-label"[^>]*text-anchor="start"[^>]*>think</);
});

test("sequence: messages run top to bottom with even spacing", () => {
  const svg = render("sequenceDiagram\n A->>B: one\n B->>A: two\n A->>B: three\n B->>A: four");
  const ys = [...svg.matchAll(/<path class="km-message" fill="none" d="M[\d.]+ ([\d.]+)L/g)].map((m) => +m[1]);
  assert.equal(ys.length, 4);
  for (let i = 1; i < ys.length; i++) assert.ok(Math.abs(ys[i] - ys[i - 1] - (ys[1] - ys[0])) < 0.02 && ys[i] > ys[i - 1]);
});

test("sequence: long labels widen the gap between lifelines", () => {
  const xs = (svg) => [...svg.matchAll(/<path class="km-lifeline" fill="none" d="M([\d.]+) /g)].map((m) => +m[1]);
  const short = xs(render("sequenceDiagram\n A->>B: hi")), long = xs(render(`sequenceDiagram\n A->>B: ${"a long message ".repeat(4)}`));
  assert.ok(long[1] - long[0] > short[1] - short[0] + 100);
});

test("sequence: title, box and the no-op statements are accepted; no participants is null", () => {
  const source = "sequenceDiagram\n accTitle: T\n accDescr: D\n title: My flow\n box Team\n participant A\n end\n create participant C\n A->>C: new\n destroy C\n C-->>A: bye\n" +
    " activate A\n deactivate A\n link A: Docs @ https://example.com\n links A: {\"x\": \"https://example.com\"}\n properties A: {\"k\": \"v\"}\n A->>B: hi;";
  const svg = assertSafe(render(source));
  assert.match(svg, /aria-label="My flow"><title>My flow<\/title>/);
  assert.equal(count(svg, /class="km-frame"/g), 0);
  assert.deepEqual(plain(seq(source).items.map((item) => item.lines[0])), ["new", "bye", "hi"]);
  assert.doesNotMatch(svg, /example\.com/);
  assert.equal(render("sequenceDiagram"), null);
  assert.equal(render("sequenceDiagram\n nothing useful"), null);
});

test("sequence: one unparseable statement gives null", () => {
  assert.ok(render("sequenceDiagram\n A->>B: hi\n B-->>A: yo"));
  for (const bad of ["some nonsense here", "A->>: nobody", "Note over : x", "Note beside A: x", "participant", "A => B: wrong arrow"]) {
    assert.equal(render(`sequenceDiagram\n A->>B: hi\n ${bad}\n B-->>A: yo`), null, bad);
  }
  const m = seq('sequenceDiagram\n participant API@{ "type": "boundary" } as Public API\n API->>DB: q');
  assert.deepEqual(plain(m.participants.map((p) => [p.id, p.lines[0]])), [["API", "Public API"], ["DB", "DB"]]);
});

test("pie: an unparseable line gives null; a zero slice is left out", () => {
  assert.equal(render('pie\n "A" : 1\n B : 2'), null);
  assert.equal(render('pie\n "A" : 1\n "B" : -2'), null);
  assert.equal(render('pie\n "A" : 1\n nonsense'), null);
  const svg = assertSafe(render('pie\n accTitle: T\n "A" : 1\n "Zero" : 0\n "B" : 3;'));
  assert.equal(count(svg, /<path class="km-pie-slice /g), 2);
  assert.ok(!texts(svg).some((t) => t.startsWith("Zero")));
});

// ---------------------------------------------------------------------- pie

test("pie: slices, legend with percentages, title", () => {
  const svg = assertSafe(render('pie title Pets\n "Dogs" : 50\n "Cats" : 30\n "Fish" : 20'));
  assert.match(svg, /class="km-diagram km-diagram-pie"/);
  assert.equal(count(svg, /<path class="km-pie-slice km-pie-slice-\d"/g), 3);
  assert.equal(count(svg, /<rect class="km-pie-swatch km-pie-slice-\d"/g), 3);
  assert.match(svg, /<text class="km-pie-title"[^>]*>Pets</);
  assert.match(svg, /aria-label="Pets"/);
  const shown = texts(svg);
  for (const t of ["Dogs (50%)", "Cats (30%)", "Fish (20%)", "50%", "30%", "20%"]) assert.ok(shown.includes(t), t);
});

test("pie: showData adds the values, on the header or its own line", () => {
  for (const source of ['pie showData title T\n "A" : 12.5\n "B" : 37.5', 'pie\n showData\n title T\n "A" : 12.5\n "B" : 37.5']) {
    const shown = texts(assertSafe(render(source)));
    assert.ok(shown.includes("A: 12.5 (25%)") && shown.includes("B: 37.5 (75%)"), source);
    assert.ok(shown.includes("T"));
  }
  assert.ok(!texts(render('pie\n "A" : 12.5\n "B" : 37.5')).some((t) => t.includes("12.5")));
});

test("pie: slice classes cycle through eight, arcs add up to the circle", () => {
  const svg = render("pie\n" + Array.from({ length: 10 }, (_, i) => `"s${i}" : 1`).join("\n"));
  const classes = [...svg.matchAll(/<path class="km-pie-slice (km-pie-slice-\d+)"/g)].map((m) => m[1]);
  assert.deepEqual(classes, [0, 1, 2, 3, 4, 5, 6, 7, 0, 1].map((i) => `km-pie-slice-${i}`));
  const arcs = [...svg.matchAll(/d="M([\d.]+) ([\d.]+)L([\d.]+) ([\d.]+)A90 90 0 ([01]) 1 ([\d.]+) ([\d.]+)Z"/g)];
  assert.equal(arcs.length, 10);
  for (let i = 0; i < arcs.length; i++) {
    const next = arcs[(i + 1) % arcs.length];
    assert.ok(Math.abs(+arcs[i][6] - +next[3]) < 0.02 && Math.abs(+arcs[i][7] - +next[4]) < 0.02, "each slice starts where the last one ended");
    assert.ok(Math.abs(Math.hypot(+arcs[i][3] - +arcs[i][1], +arcs[i][4] - +arcs[i][2]) - 90) < 0.02);
  }
});

test("pie: one slice is a full circle, a big slice uses the large arc, empty is null", () => {
  assert.match(render('pie\n "All" : 3'), /<circle class="km-pie-slice km-pie-slice-0"/);
  assert.match(render('pie\n "Big" : 3\n "Small" : 1'), /A90 90 0 1 1 /);
  assert.equal(render("pie title Nothing"), null);
  assert.equal(render('pie\n "Zero" : 0'), null);
  assert.equal(render("pies\n \"A\" : 1"), null);
});

// ------------------------------------------------- front matter, directives

test("front matter and init directives are skipped; the title names the diagram", () => {
  const svg = assertSafe(render('---\ntitle: "My chart"\nconfig:\n  theme: dark\n---\n%%{init: {"theme": "forest"}}%%\n%% comment\nflowchart LR\n A --> B'));
  assert.match(svg, /aria-label="My chart"><title>My chart<\/title>/);
  assert.match(svg, /<text class="km-diagram-title"[^>]*>My chart</);
  assert.doesNotMatch(svg, /forest|theme/);
  const multi = render('%%{\n  init: { "theme": "dark" }\n}%%\npie\n "A" : 1\n "B" : 1');
  assert.ok(multi);
});

test("default accessible names", () => {
  assert.match(render("graph TD\n A"), /aria-label="flowchart"><title>flowchart<\/title>/);
  assert.match(render("sequenceDiagram\n A->>B: x"), /aria-label="sequence diagram"><title>sequence diagram<\/title>/);
  assert.match(render('pie\n "A" : 1'), /aria-label="pie chart"><title>pie chart<\/title>/);
});

// -------------------------------------------------------- unsupported input

test("unsupported diagram types give null", () => {
  const sources = [
    "classDiagram\n class Animal", "stateDiagram-v2\n [*] --> A", "stateDiagram\n A --> B", "gantt\n title G\n section S\n T :a1, 2024-01-01, 30d",
    "erDiagram\n A ||--o{ B : has", "mindmap\n root((x))", "journey\n title J", "gitGraph\n commit", "timeline\n title T", "quadrantChart\n title Q",
    "xychart-beta\n line [1,2]", "C4Context\n title C", "requirementDiagram", "sankey-beta\n a,b,1", "block-beta\n a b", "graphs TD\n A-->B", "sequenceDiagrams\n A->>B: x",
  ];
  for (const source of sources) assert.equal(render(source), null, source.split("\n")[0]);
});

test("garbage and non-strings give null", () => {
  for (const source of ["", "   \n\n ", "hello world", "{}", "<svg onload=alert(1)>", "%% only a comment", "---\ntitle: x\n---", "A --> B", "\u0000\u0001"]) assert.equal(render(source), null, JSON.stringify(source));
  for (const value of [null, undefined, 42, {}, [], true]) assert.equal(render(value), null);
});

test("renderMermaid never throws on hostile fragments", () => {
  const fragments = ["graph TD\n A[", "graph TD\n A -->", "graph TD\n -->", "graph TD\n A[\"x", "graph TD\n subgraph\n end\n end\n end", "graph TD\n A -- x", "graph LR\n A & & B", "graph TD\n A -->|x B",
    "sequenceDiagram\n ->>: x", "sequenceDiagram\n Note over : x", "sequenceDiagram\n A->>B: x\n else y\n and z", "sequenceDiagram\n loop\n loop\n loop\n A->>B: deep",
    'pie\n "A" : -1\n "B" : abc\n "C" 5', "graph TD\n __proto__ --> constructor --> toString", "sequenceDiagram\n __proto__->>constructor: hasOwnProperty"];
  for (const source of fragments) {
    let out;
    assert.doesNotThrow(() => { out = render(source); }, source);
    if (out !== null) assertSafe(out);
  }
});

// ------------------------------------------------------------------- limits

test("limits: source length", () => {
  const filler = "\n%% " + "x".repeat(96);
  const ok = "graph TD\n A --> B" + filler.repeat(190), tooLong = "graph TD\n A --> B" + filler.repeat(220);
  assert.ok(ok.length <= 20000 && tooLong.length > 20000);
  assert.ok(render(ok));
  assert.equal(render(tooLong), null);
});

test("limits: 300 nodes, 600 edges", () => {
  const nodes = (n) => "graph TD\n" + Array.from({ length: n }, (_, i) => `n${i}`).join("\n");
  assert.ok(render(nodes(300)));
  assert.equal(render(nodes(301)), null);
  const edges = (n) => "graph LR\n" + Array.from({ length: n }, (_, i) => `a${i % 40}-->b${(i * 7) % 40}`).join("\n");
  assert.ok(render(edges(600)));
  assert.equal(render(edges(601)), null);
});

test("limits: 400 sequence messages", () => {
  const messages = (n) => "sequenceDiagram\n" + Array.from({ length: n }, (_, i) => `A->>B: m${i}`).join("\n");
  assert.ok(render(messages(400)));
  assert.equal(render(messages(401)), null);
});

test("limits: 100 subgraphs, 60 participants, 60 slices", () => {
  const subgraphs = (n) => "graph TD\n" + Array.from({ length: n }, (_, i) => `subgraph s${i}\n n${i}\nend`).join("\n");
  assert.ok(render(subgraphs(100)));
  assert.equal(render(subgraphs(101)), null);
  const participants = (n) => "sequenceDiagram\n" + Array.from({ length: n }, (_, i) => `participant p${i}`).join("\n");
  assert.ok(render(participants(60)));
  assert.equal(render(participants(61)), null);
  const slices = (n) => "pie\n" + Array.from({ length: n }, (_, i) => `"s${i}" : 1`).join("\n");
  assert.ok(render(slices(60)));
  assert.equal(render(slices(61)), null);
});

test("large and cyclic graphs finish quickly", () => {
  let source = "flowchart TD\n";
  for (let i = 0; i < 299; i++) source += `n${i}-->n${i + 1}\n`;
  for (let i = 0; i < 300; i++) source += `n${(i * 37) % 300}-->n${(i * 91 + 5) % 300}\n`;
  const started = Date.now();
  const svg = render(source);
  assert.ok(Date.now() - started < 3000, "under three seconds");
  assertSafe(svg);
  assert.ok(svg.length < 2000000);
  assert.equal(count(svg, /<g class="km-node /g), 300);
});

// ----------------------------------------------------------------- security

test("escaping: markup in labels is text, never markup", () => {
  const evil = '<script>alert(1)</script>', attr = '"onload="alert(1)', amp = "&amp; & <b>";
  const sources = [
    `graph TD\n A["${evil}"] -->|${evil}| B[x ${attr.replace(/"/g, "#quot;")} y]\n C[${amp}]\n subgraph s [${evil}]\n A\n end`,
    `sequenceDiagram\n participant A as ${evil}\n A->>B: ${evil} ${attr}\n Note over A: ${amp}\n loop ${evil}\n A->>B: x\n end`,
    `pie title ${evil} ${attr}\n "${evil}" : 1\n "${amp}" : 2`,
    `---\ntitle: ${evil} ${attr}\n---\ngraph TD\n A`,
  ];
  for (const source of sources) {
    const svg = assertSafe(render(source));
    assert.doesNotMatch(svg, /<script|<\/script|<b>/i);
    assert.ok(svg.includes("&lt;script&gt;alert(1)&lt;/script&gt;"));
    assert.doesNotMatch(svg, /"onload=/);
    assert.ok(svg.includes("&quot;onload=&quot;alert(1)"), "the attribute-looking text is there, escaped");
  }
  const svg = render(`graph TD\n C[${amp}] --> D['single']`);
  assert.ok(svg.includes("&amp; &amp; &lt;b&gt;"), "&amp; decodes to one ampersand, escaped once");
  assert.doesNotMatch(svg, /&amp;amp;|<b>/);
  assert.ok(svg.includes("&#39;single&#39;"));
});

test("escaping: the accessible name cannot break out of its attribute", () => {
  const svg = assertSafe(render('---\ntitle: x" onload="alert(1)" y=\'\n---\npie\n "A" : 1'));
  assert.match(svg, /aria-label="x&quot; onload=&quot;alert\(1\)&quot; y=&#39;"/);
});

test("escaping: control characters are dropped", () => {
  const svg = assertSafe(render("graph TD\n A[a\u0001b\u0008c]"));
  assert.ok(texts(svg).includes("abc"));
});

test("output rules hold for a large fixture of every diagram type", () => {
  for (const source of [BIG_FLOW, BIG_SEQUENCE, BIG_PIE]) {
    const svg = assertSafe(render(source));
    assert.doesNotMatch(svg, /style=|<style|<script|foreignObject|href|\son[a-z]+=/i);
    assert.doesNotMatch(svg, /(?:fill|stroke)="(?!none")/);
    assert.doesNotMatch(svg, /example\.com|#f00|#bbf|#ff3|rgb/);
  }
  assert.match(render(BIG_FLOW), /aria-label="Release &quot;pipeline&quot; &lt;1&gt;"/);
  assert.match(render(BIG_SEQUENCE), /aria-label="Checkout"/);
});

test("text uses text-anchor and dominant-baseline attributes, tspans for lines", () => {
  const svg = render(BIG_FLOW);
  for (const tag of tagsOf(svg).filter((t) => t.startsWith("<text "))) assert.match(tag, /^<text class="km-[a-z-]+" x="-?[\d.]+" y="-?[\d.]+" text-anchor="(start|middle|end)"( dominant-baseline="central")?>$/);
  for (const tag of tagsOf(svg).filter((t) => t.startsWith("<tspan "))) assert.match(tag, /^<tspan x="-?[\d.]+" dy="[\d.]+">$/);
});

// ------------------------------------------------------- ids and determinism

test("idPrefix names the markers and their references", () => {
  const svg = assertSafe(render("graph TD\n A --> B\n B --x C", { idPrefix: "doc7-block3" }));
  assert.deepEqual([...svg.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]), ["doc7-block3-arrow", "doc7-block3-cross"]);
  assert.deepEqual([...svg.matchAll(/url\(#([^)]+)\)/g)].map((m) => m[1]), ["doc7-block3-arrow", "doc7-block3-cross"]);
  const sequence = render("sequenceDiagram\n A->>B: x", { idPrefix: "q" });
  assert.match(sequence, /<marker id="q-arrow"/);
  assert.match(sequence, /marker-end="url\(#q-arrow\)"/);
});

test("idPrefix is sanitised; the default is a stable hash of the source", () => {
  const unsafe = assertSafe(render("graph TD\n A --> B", { idPrefix: 'x" onload="1) url(' }));
  assert.match(unsafe, /<marker id="xonload1url-arrow"/);
  const a = render("graph TD\n A --> B"), b = render("graph TD\n A --> C");
  const idA = /<marker id="(km[0-9a-f]{8})-arrow"/.exec(a)[1], idB = /<marker id="(km[0-9a-f]{8})-arrow"/.exec(b)[1];
  assert.notEqual(idA, idB);
  assert.equal(idA, `km${internals.hash("graph TD\n A --> B")}`);
  assert.equal(internals.hash(""), "811c9dc5");
  assert.equal(internals.hash("a"), "e40c292c");
  assert.match(render("graph TD\n A --> B", { idPrefix: "###" }), /<marker id="km[0-9a-f]{8}-arrow"/);
});

test("output is deterministic, also across fresh contexts", () => {
  for (const source of [BIG_FLOW, BIG_SEQUENCE, BIG_PIE]) {
    const first = render(source);
    assert.equal(render(source), first);
    assert.equal(load().renderMermaid(source), first);
  }
});

// ------------------------------------------------------------------ measure

test("CJK labels make wider nodes than ASCII labels of the same length", () => {
  const ascii = flow("graph TD\n A[abcdefgh]").node("A"), hangul = flow("graph TD\n A[가나다라마바사아]").node("A");
  const kanji = flow("graph TD\n A[日本語中文漢字仮]").node("A"), full = flow("graph TD\n A[ＡＢＣＤＥＦＧＨ]").node("A");
  assert.ok(hangul.w > ascii.w + 30);
  assert.equal(kanji.w, hangul.w);
  assert.equal(full.w, hangul.w);
  assert.equal(ascii.h, hangul.h);
  assert.ok(Math.abs(internals.measure(["abcdefgh"]).w - 8 * 0.6 * 14) < 1e-9);
  assert.ok(Math.abs(internals.measure(["가나다라마바사아"]).w - 8 * 14) < 1e-9);
  assert.ok(Math.abs(internals.measure(["a", "b", "c"]).h - 3 * 1.4 * 14) < 1e-9);
  assert.equal(internals.measure(["👍"]).w, 14);
});

test("capitals and m / w are wider than other Latin letters", () => {
  const w = (s) => internals.measure([s]).w / 14;
  assert.ok(Math.abs(w("ABCXYZ") - 6 * 0.7) < 1e-9);
  assert.ok(Math.abs(w("MWmw") - 4 * 0.7) < 1e-9);
  assert.ok(Math.abs(w("abc xyz 019.,") - 13 * 0.6) < 1e-9);
  assert.ok(Math.abs(w("Mm가") - (0.7 + 0.7 + 1)) < 1e-9);
  const upper = flow("graph TD\n A[DEPLOYMENT PIPELINE WORKFLOW]").node("A"), lower = flow("graph TD\n A[deployment pipeline zorkfloz]").node("A");
  assert.ok(upper.w > lower.w + 20, "a capitals label gets a wider box");
  assert.ok(upper.w - 24 >= 28 * 0.66 * 14, "wide enough for real capitals");
});

test("long label lines wrap at about 40 characters, at spaces or between Han and kana characters", () => {
  const widest = (lines) => Math.max(...lines.map((line) => internals.measure([line]).w / 14));
  const short = "exactly forty characters fit on one line";
  assert.equal(short.length, 40);
  assert.deepEqual(plain(internals.toLines(short)), [short]);
  const text = "The quick brown fox jumps over the lazy dog and then keeps running for a very long while";
  const lines = plain(internals.toLines(text));
  assert.ok(lines.length >= 3 && widest(lines) <= 24 + 1e-9);
  assert.equal(lines.join(" "), text, "breaks only at spaces, nothing lost");
  const cjk = plain(internals.toLines("가나다라마".repeat(12)));
  assert.equal(cjk.length, 3);
  assert.equal(cjk.join(""), "가나다라마".repeat(12));
  assert.ok(widest(cjk) <= 24, "a Hangul run without spaces is cut like any long word");
  const korean = "배포 파이프라인은 빌드와 테스트 그리고 스테이징 검증을 거쳐 프로덕션 환경으로 나갑니다";
  const hangul = plain(internals.toLines(korean));
  assert.ok(hangul.length >= 2 && widest(hangul) <= 24);
  assert.equal(hangul.join(" "), korean, "Hangul breaks at its spaces");
  const kanji = plain(internals.toLines("日本語の長いラベルは、どこでも折り返せます。" .repeat(3)));
  assert.ok(kanji.length >= 3 && widest(kanji) <= 24 && !kanji.some((line) => /^[、。]/.test(line)), "no line starts with closing punctuation");
  assert.equal(kanji.join(""), "日本語の長いラベルは、どこでも折り返せます。".repeat(3));
  const url = plain(internals.toLines("x".repeat(100)));
  assert.deepEqual(url.map((line) => line.length), [40, 40, 20], "a word wider than a line is cut");
  assert.deepEqual(plain(internals.toLines("one<br>" + text + "<br/>three")).length, lines.length + 2, "explicit breaks stay");
  assert.deepEqual(plain(internals.toLines("a<br><br>b")), ["a", "", "b"]);
  const family = "👨‍👩‍👧‍👦".repeat(30);
  assert.equal(plain(internals.toLines(family)).join(""), family);
  assert.ok(plain(internals.toLines(family)).every((line) => !line.startsWith("\u200d") && !line.endsWith("\u200d")), "emoji sequences stay whole");

  const node = flow(`graph TD\n A[${text}] --> B`).node("A");
  assert.ok(node.w <= 24 * 14 + 24 + 1e-6 && node.h > 3 * 19, "the node grows down, not sideways");
  for (const source of [`graph LR\n A[${text}] -->|${text}| B{${text}}`, `sequenceDiagram\n participant A as ${text}\n A->>B: ${text}\n Note over A,B: ${text}\n A->>A: ${text}`]) {
    const svg = assertSafe(render(source));
    assert.ok(+/viewBox="0 0 (\d+)/.exec(svg)[1] < 1500, "no huge thin drawing");
    assert.ok(count(svg, /<tspan /g) >= 6);
    assert.equal(render(source), svg, "deterministic");
  }
});

test("short labels keep the minimum node width", () => {
  assert.equal(flow("graph TD\n A[i]").node("A").w, 40);
  assert.equal(flow("graph TD\n A").node("A").w, 40);
});

test("viewBox numbers are finite, positive integers that contain the drawing", () => {
  for (const source of [BIG_FLOW, BIG_SEQUENCE, BIG_PIE, "graph RL\n A --> B", "graph BT\n A --> B --> A", "sequenceDiagram\n A->>A: self", 'pie\n "A" : 1']) {
    const svg = render(source);
    const box = /viewBox="0 0 (\d+) (\d+)" width="(\d+)" height="(\d+)"/.exec(svg);
    assert.ok(box, source.slice(0, 20));
    const [w, h] = [+box[1], +box[2]];
    assert.ok(Number.isInteger(w) && Number.isInteger(h) && w > 0 && h > 0 && w < 20000 && h < 20000);
    assert.equal(+box[3], w);
    assert.equal(+box[4], h);
    for (const [, x, y, width, height] of svg.matchAll(/<rect [^>]*x="([^"]+)" y="([^"]+)" width="([^"]+)" height="([^"]+)"/g)) {
      assert.ok(+x >= 0 && +y >= 0 && +x + +width <= w + 0.5 && +y + +height <= h + 0.5, `rect inside the canvas: ${x},${y} ${width}x${height} in ${w}x${h}`);
    }
    for (const [, x, y] of svg.matchAll(/<text [^>]*x="([^"]+)" y="([^"]+)"/g)) assert.ok(+x >= 0 && +x <= w && +y >= 0 && +y <= h);
  }
});
