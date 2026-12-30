// Dependency code that is quadratic or wasted on large Documents, or loses an
// edit, patched while bundling (build.mjs; the rewrites are checked against the
// originals in patches.test.mjs).
// Each patch must match its file exactly once, or the build fails: a dependency
// update has to be re-read, never silently shipped unpatched.
import { readFile } from "node:fs/promises";

export const patches = [
  {
    // micromark 4.0.2: merging adjacent `data` events spliced the event list
    // once per run, so one paragraph of many lines parsed in O(lines × events).
    // Same runs, same merged tokens; the list is compacted in one pass.
    file: /[\\/]micromark[\\/]lib[\\/]initialize[\\/]text\.js$/,
    from: `    let enter;

    // A rather boring computation (to merge adjacent \`data\` events) which
    // improves mm performance by 29%.
    while (++index <= events.length) {
      if (enter === undefined) {
        if (events[index] && events[index][1].type === "data") {
          enter = index;
          index++;
        }
      } else if (!events[index] || events[index][1].type !== "data") {
        // Don’t do anything if there is one data token.
        if (index !== enter + 2) {
          events[enter][1].end = events[index - 1][1].end;
          events.splice(enter + 2, index - enter - 2);
          index = enter + 2;
        }
        enter = undefined;
      }
    }
`,
    to: `    let enter;
    let read = 0;
    let write = 0;
    while (++index <= events.length) {
      if (enter === undefined) {
        if (events[index] && events[index][1].type === "data") {
          enter = index;
          index++;
        }
      } else if (!events[index] || events[index][1].type !== "data") {
        if (index !== enter + 2) {
          events[enter][1].end = events[index - 1][1].end;
          while (read < enter + 2) events[write++] = events[read++];
          read = index;
        }
        enter = undefined;
      }
    }
    if (read !== write) {
      while (read < events.length) events[write++] = events[read++];
      events.length = write;
    }
`,
  },
  {
    // @milkdown/transformer 7.22.2: the serializer rebuilt every node's child
    // list with concat per child, O(children²) for 40,000 blocks or one
    // paragraph of 58,000 lines. The match includes the `[child]` start and the
    // `[]` seed: the accumulator is always a fresh array, so it can grow in place.
    file: /[\\/]@milkdown[\\/]transformer[\\/]lib[\\/]index\.js$/,
    from: `\t\t\tnode.children = children.reduce((nextChildren, child, index) => {
\t\t\t\tif (index === 0) return [child];
\t\t\t\tconst last = nextChildren.at(-1);
\t\t\t\tif (last && last.isMark && child.isMark) {
\t\t\t\t\tconst { children: currChildren, ...currRest } = child;
\t\t\t\t\tconst { children: prevChildren, ...prevRest } = last;
\t\t\t\t\tif (child.type === last.type && currChildren && prevChildren && JSON.stringify(currRest) === JSON.stringify(prevRest)) {
\t\t\t\t\t\tconst next = {
\t\t\t\t\t\t\t...prevRest,
\t\t\t\t\t\t\tchildren: [...prevChildren, ...currChildren]
\t\t\t\t\t\t};
\t\t\t\t\t\treturn nextChildren.slice(0, -1).concat(this.#maybeMergeChildren(next));
\t\t\t\t\t}
\t\t\t\t}
\t\t\t\treturn nextChildren.concat(child);
\t\t\t}, []);
`,
    to: `\t\t\tnode.children = children.reduce((nextChildren, child, index) => {
\t\t\t\tif (index === 0) return [child];
\t\t\t\tconst last = nextChildren.at(-1);
\t\t\t\tif (last && last.isMark && child.isMark) {
\t\t\t\t\tconst { children: currChildren, ...currRest } = child;
\t\t\t\t\tconst { children: prevChildren, ...prevRest } = last;
\t\t\t\t\tif (child.type === last.type && currChildren && prevChildren && JSON.stringify(currRest) === JSON.stringify(prevRest)) {
\t\t\t\t\t\tconst next = {
\t\t\t\t\t\t\t...prevRest,
\t\t\t\t\t\t\tchildren: [...prevChildren, ...currChildren]
\t\t\t\t\t\t};
\t\t\t\t\t\tnextChildren[nextChildren.length - 1] = this.#maybeMergeChildren(next);
\t\t\t\t\t\treturn nextChildren;
\t\t\t\t\t}
\t\t\t\t}
\t\t\t\tnextChildren.push(child);
\t\t\t\treturn nextChildren;
\t\t\t}, []);
`,
  },
  {
    // @milkdown/plugin-listener 7.22.2 serialized the whole document when the
    // editor state was created, only to hand it to the first markdownUpdated
    // listener as `prevMarkdown`. Nothing in Kissmark or Crepe reads it.
    file: /[\\/]@milkdown[\\/]plugin-listener[\\/]lib[\\/]index\.js$/,
    from: "prevMarkdown = serializer(instance.doc);",
    to: "prevMarkdown = null;",
  },
  {
    // @milkdown/components 7.22.2: a code block handed its CodeMirror's edits to
    // the Document only while it had focus, and it has none while another app is
    // in front. Text dropped in from that app showed in the block but was never
    // saved, and later typing landed in the next paragraph. Only a move of the
    // selection needs focus. Checked by scripts/check-code-block-edit.swift.
    file: /[\\/]@milkdown[\\/]components[\\/]lib[\\/]code-block[\\/]index\.js$/,
    from: "if (this.updating || !this.cm.hasFocus) return;",
    to: "if (this.updating || !update.docChanged && !this.cm.hasFocus) return;",
  },
];

/**
 * esbuild plugin applying `patches`. A patch that does not match exactly once
 * fails its load; a patched file the bundle never loaded fails the build.
 * @param {RegExp[]} [only] limit to the patches of these files (tests bundle a subset)
 */
export function patchPlugin(only) {
  const wanted = only ? patches.filter((p) => only.some((r) => r.source === p.file.source)) : patches;
  return {
    name: "patch-dependencies",
    setup(b) {
      const applied = new Set();
      b.onStart(() => applied.clear());
      for (const file of new Set(wanted.map((p) => p.file.source))) {
        b.onLoad({ filter: new RegExp(file) }, async (args) => {
          let source = await readFile(args.path, "utf8");
          for (const p of wanted.filter((x) => x.file.source === file)) {
            const hits = source.split(p.from).length - 1;
            if (hits !== 1) throw new Error(`patch for ${args.path} matched ${hits} times: ${p.from.trim().split("\n")[0]}`);
            source = source.replace(p.from, () => p.to);
            applied.add(p);
          }
          return { contents: source, loader: "js" };
        });
      }
      b.onEnd(() => ({
        errors: wanted.filter((p) => !applied.has(p)).map((p) => ({ text: `patched file never loaded: ${p.file}` })),
      }));
    },
  };
}
