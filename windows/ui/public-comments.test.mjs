// The exported Windows sources must not point at documents or machines a public reader cannot see.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ui = fileURLToPath(new URL(".", import.meta.url));
const win = join(ui, "..");
const SKIP = new Set(["public-comments.test.mjs", "tokens.test.mjs"]);
const inDir = (dir, re) => readdirSync(dir).filter((n) => re.test(n) && !SKIP.has(n)).map((n) => join(dir, n));
const FILES = [
  ...inDir(ui, /\.(js|mjs)$|^shell\.css$/),
  ...inDir(join(win, "src-tauri", "src"), /\.rs$/),
  ...["files", "mirror", "review", "settings"].map((n) => join(win, "src-tauri", "src", n, "tests.rs")),
  ...["check.ps1", "e2e.ps1", "e2e.mjs", "sync-editor.mjs", "make-fixtures.mjs"].map((n) => join(win, "scripts", n)),
  join(win, "..", ".github", "workflows", "windows.yml"),
];

// Matched anywhere on a line.
const ANYWHERE = [
  /DESIGN\.md/,
  /design-system/,
  /windows-technical-design/,
  /\bdesign doc\b/i,
  /\bplan Task\b/i,
  /\bTask \d+\b/,
  /\bCycle \d+\b/,
  /\bQ decisions?\b/,
  /\btest (PC|machine)\b/i,
  /\bthe PC\b/,
  /C:\\Users\\/i,
];
// The code keeps a short ASCII folder on purpose; only comments must not name it.
const COMMENT_ONLY = /(?:\/\/|\/\*|^\s*\*|(?:^|\s)#).*C:\\km\b/i;
const flagged = (l) => ANYWHERE.some((re) => re.test(l)) || COMMENT_ONLY.test(l);

test("exported Windows sources carry no private pointers", () => {
  const hits = [];
  for (const f of FILES) {
    readFileSync(f, "utf8").split(/\r?\n/).forEach((line, i) => {
      if (flagged(line)) hits.push(`${f}:${i + 1}: ${line.trim()}`);
    });
  }
  assert.deepEqual(hits, []);
});

test("the guard catches a private pointer and leaves ordinary text alone", () => {
  const bad = ["// see DESIGN.md", "// (plan Task 6)", "/* Q decision 4 */", "# keep caches under C:\\km", "// Cycle 2", "// on the test PC"];
  const ok = ["icu_locale", "let x = r\"C:\\km\\tmp\";", "// the focus cycles over the buttons", "// a task list"];
  for (const l of bad) assert.ok(flagged(l), l);
  for (const l of ok) assert.ok(!flagged(l), l);
});
