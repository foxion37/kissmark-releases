import { test } from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { patchPlugin } from "./patches.mjs";

const MICROMARK = /[\\/]micromark[\\/]lib[\\/]initialize[\\/]text\.js$/;
const TRANSFORMER = /[\\/]@milkdown[\\/]transformer[\\/]lib[\\/]index\.js$/;
const ENTRY = `
export { fromMarkdown } from "mdast-util-from-markdown";
export { gfm } from "micromark-extension-gfm";
export { gfmFromMarkdown } from "mdast-util-gfm";
export { SerializerState } from "@milkdown/transformer";
export { Schema } from "prosemirror-model";
export { unified } from "unified";
export { default as remarkStringify } from "remark-stringify";
`;

async function bundle(contents, plugins) {
  const result = await build({
    stdin: { contents, resolveDir: import.meta.dirname, loader: "js" },
    bundle: true,
    format: "esm",
    platform: "node",
    write: false,
    logLevel: "silent",
    plugins,
  });
  return import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString("base64")}`);
}

const stock = await bundle(ENTRY, []);
const patched = await bundle(ENTRY, [patchPlugin([MICROMARK, TRANSFORMER])]);

const parse = (m, text) =>
  JSON.stringify(m.fromMarkdown(text, { extensions: [m.gfm()], mdastExtensions: [m.gfmFromMarkdown()] }));

test("patched micromark gives the same mdast, positions included", () => {
  const line = "큰 *문서* `code` [link](x) www.example.com a@b.co \\* ~~del~~ 0123";
  const lines = Array.from({ length: 1500 }, (_, i) => `${line} ${i}`);
  const inputs = {
    "one paragraph of many lines": `# 제목\n\n${lines.join("\n")}\n`,
    "CRLF": `# 제목\r\n\r\n${lines.join("\r\n")}\r\n\r\n- a\r\n- b\r\n`,
    "mixed blocks": "| a | b |\n| - | - |\n| *x* | `y` |\n\n> q\n> **r**\n\n1. one\n2. two\n",
  };
  for (const [name, text] of Object.entries(inputs)) assert.equal(parse(patched, text), parse(stock, text), name);
});

/** A small schema in Milkdown's serializer contract; `tag` carries a value, so it closes after every text node. */
function schemaFor(m) {
  const is = (name) => (x) => x.type.name === name;
  return new m.Schema({
    nodes: {
      doc: { content: "paragraph+", toMarkdown: { match: is("doc"), runner: (s, n) => { s.openNode("root"); s.next(n.content); } } },
      paragraph: { content: "inline*", toMarkdown: { match: is("paragraph"), runner: (s, n) => { s.openNode("paragraph"); s.next(n.content); s.closeNode(); } } },
      text: { group: "inline", toMarkdown: { match: is("text"), runner: (s, n) => { s.addNode("text", undefined, n.text); } } },
      hard_break: { group: "inline", inline: true, toMarkdown: { match: is("hard_break"), runner: (s) => { s.addNode("break"); } } },
    },
    marks: {
      strong: { toMarkdown: { match: is("strong"), runner: (s, mark) => { s.withMark(mark, "strong"); } } },
      emphasis: { toMarkdown: { match: is("emphasis"), runner: (s, mark) => { s.withMark(mark, "emphasis"); } } },
      tag: { priority: 10, toMarkdown: { match: is("tag"), runner: (s, mark) => { s.withMark(mark, "tag", "v"); } } },
    },
  });
}

/** Serializer tree for `make(schema)` in both builds. */
function trees(make) {
  return [stock, patched].map((m) => {
    const schema = schemaFor(m);
    const state = new m.SerializerState(schema);
    state.run(make(schema));
    return state.build();
  });
}

test("patched serializer merges adjacent same-mark children like the original", () => {
  const [before, after] = trees((s) => {
    const { strong, tag } = s.marks;
    const x = [tag.create()], xs = [tag.create(), strong.create()];
    return s.node("doc", null, [s.node("paragraph", null, [s.text("a", x), s.text("b", xs), s.text("c", x)])]);
  });
  assert.deepEqual(after, before);
  assert.equal(after.children[0].children.length, 1, "the three tag nodes merged into one");

  let seed = 11;
  const random = (n) => (seed = (seed * 1103515245 + 12345) % 2 ** 31) % n;
  for (let k = 0; k < 300; k++) {
    const shape = Array.from({ length: 1 + random(20) }, () => [0, 1, 2].filter(() => random(2)));
    const [b, a] = trees((s) => {
      const kinds = [s.marks.strong, s.marks.emphasis, s.marks.tag];
      const nodes = shape.map((marks, i) => s.text(`t${i} `, marks.map((j) => kinds[j].create())));
      return s.node("doc", null, [s.node("paragraph", null, nodes)]);
    });
    assert.deepEqual(a, b, `random paragraph ${k}`);
  }
});

test("patched serializer writes one paragraph of many lines and CRLF text like the original", () => {
  const [before, after] = [stock, patched].map((m) => {
    const schema = schemaFor(m);
    const lines = [];
    for (let i = 0; i < 4000; i++) lines.push(schema.text(`줄 ${i} line\r\nwith CRLF`), schema.nodes.hard_break.create());
    const doc = schema.node("doc", null, [schema.node("paragraph", null, lines), schema.node("paragraph", null, [schema.text("끝")])]);
    return m.SerializerState.create(schema, m.unified().use(m.remarkStringify))(doc);
  });
  assert.equal(after, before);
});

test("a patch whose file the bundle never loads fails the build", async () => {
  await assert.rejects(bundle('export const x = 1;', [patchPlugin([MICROMARK])]), /patched file never loaded/);
});
