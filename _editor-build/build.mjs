// `npm run build`: the editor bundle, with the dependency patches of patches.mjs.
// Nothing is written unless every patch applied.
import { build } from "esbuild";
import { writeFile } from "node:fs/promises";
import { patchPlugin } from "./patches.mjs";

const result = await build({
  entryPoints: ["entry.js"],
  bundle: true,
  format: "iife",
  platform: "browser",
  target: "safari15",
  outfile: "../Kissmark/Resources/Editor/editor.bundle.js",
  loader: { ".css": "css", ".woff": "empty", ".woff2": "empty", ".ttf": "empty", ".eot": "empty" },
  minify: true,
  legalComments: "none",
  logLevel: "info",
  write: false,
  plugins: [patchPlugin()],
});
for (const file of result.outputFiles) {
  await writeFile(file.path, file.contents);
  console.log(`  ${file.path}  ${(file.contents.length / 1024).toFixed(1)} KB`);
}
