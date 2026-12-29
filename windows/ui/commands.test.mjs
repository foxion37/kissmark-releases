// Each window's command list in src-tauri/src/main.rs is what that window's pages invoke, no more and no less.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8").replace(/^\s*(\/\/|\/?\*).*$/gm, "");
const rust = read("../src-tauri/src/main.rs");

function listed(name) {
  const body = rust.match(new RegExp(`const ${name}: &\\[&str\\] = &\\[([\\s\\S]*?)\\];`))[1];
  return [...body.matchAll(/"(\w+)"/g)].map((m) => m[1]).sort();
}

// ipc.js: each top-level name with the commands it sends, itself or through another name of the file.
const chunks = read("./ipc.js").split(/^(?=(?:export )?(?:const|async function|function) )/m)
  .map((body) => [body.match(/^(?:export )?(?:const|async function|function) (\w+)/)?.[1], body])
  .filter(([name]) => name);
const ipc = new Map(chunks.map(([name, body]) => [name, [...body.matchAll(/\bcall\("(\w+)"/g)].map((m) => m[1])]));
for (const [name, body] of chunks) {
  for (const [other] of chunks) if (other !== name && new RegExp(`\\b${other}\\b`).test(body)) ipc.get(name).push(...ipc.get(other));
}

/** The commands invoked by the modules `entry` imports, `entry` included. */
function invoked(entry, skip = []) {
  const commands = new Set();
  const seen = new Set(skip);
  const queue = [entry];
  while (queue.length) {
    const file = queue.pop();
    if (seen.has(file)) continue;
    seen.add(file);
    const source = read(`./${file}`);
    queue.push(...[...source.matchAll(/(?:from|import) "\.\/([\w-]+\.js)"/g)].map((m) => m[1]));
    if (file === "ipc.js") continue;
    for (const m of source.matchAll(/\b(?:invoke|call)\(\s*"(\w+)"/g)) commands.add(m[1]);
    const imported = [...source.matchAll(/import \{([^}]*)\} from "\.\/ipc\.js"/g)].flatMap((m) => m[1].split(",").map((n) => n.trim()));
    const used = [...source.matchAll(/(?:\brealIpc|\bipc|#ipc)\??\.(\w+)/g)].map((m) => m[1]);
    for (const name of [...imported, ...used]) for (const command of ipc.get(name) ?? []) commands.add(command);
  }
  return [...commands].sort();
}

// Both windows load main.js; only the Settings window goes on into settings-window.js.
test("the shell window's list is what the shell invokes", () => {
  assert.deepEqual(listed("MAIN_COMMANDS"), invoked("main.js", ["settings-window.js"]));
});

test("the Settings window's list is what the Settings page invokes", () => {
  assert.deepEqual(listed("SETTINGS_COMMANDS"), invoked("settings-window.js"));
});
