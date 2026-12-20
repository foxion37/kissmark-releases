#!/usr/bin/env node
// Copies the shared editor bundle, reader.css, fonts and Lucide SVGs flat into
// dist/editor/ (the layout of the installed Mac app), adds bridge-shim.js and
// inserts its <script> before editor.bundle.js in the dist copy of editor.html.
// The shared files are read only; nothing under Kissmark/ is edited.
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const repo = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const res = join(repo, "Kissmark", "Resources");
const out = join(repo, "windows", "dist", "editor");

rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });

const copied = new Map(); // lower-case name -> source path (NTFS names are case-insensitive)
function put(src, name = src.split(/[\\/]/).pop()) {
  const key = name.toLowerCase();
  if (copied.has(key)) {
    // Identical bytes (the 13 Lucide SVGs in both places) are copied once; anything else is a conflict.
    if (!readFileSync(copied.get(key)).equals(readFileSync(src))) {
      throw new Error(`sync: ${name} exists twice with different bytes: ${copied.get(key)} and ${src}`);
    }
    return;
  }
  cpSync(src, join(out, name));
  copied.set(key, src);
}
const files = (dir, test = () => true) =>
  readdirSync(dir)
    .filter((n) => !n.startsWith(".") && statSync(join(dir, n)).isFile() && test(n))
    .map((n) => join(dir, n));

for (const f of files(join(res, "Editor"))) put(f);
for (const f of files(join(res, "Export"))) put(f); // 내보내기 library, loaded by ui/export.js on first use
put(join(res, "Reader", "reader.css"));
for (const f of files(join(res, "Fonts"))) put(f);
put(join(res, "ThirdPartyNotices.txt")); // the bundle is built with --legal-comments=none
for (const f of files(join(res, "Lucide"), (n) => n.endsWith(".svg"))) put(f);
const lucideAssets = join(repo, "Kissmark", "Assets.xcassets", "Lucide");
for (const set of readdirSync(lucideAssets)) {
  const dir = join(lucideAssets, set);
  if (statSync(dir).isDirectory()) for (const f of files(dir, (n) => n.endsWith(".svg"))) put(f);
}

put(join(repo, "windows", "ui", "bridge-shim.js"));
const htmlPath = join(out, "editor.html");
const html = readFileSync(htmlPath, "utf8");
const marker = '<script src="editor.bundle.js"></script>';
const hits = html.split(marker).length - 1;
if (hits !== 1) throw new Error(`sync: expected exactly one ${marker} in editor.html, found ${hits}`);
writeFileSync(htmlPath, html.replace(marker, `<script src="bridge-shim.js"></script>\n  ${marker}`));
console.log(`sync: ${copied.size} files -> ${out}`);
