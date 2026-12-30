#!/usr/bin/env node
// Real-app E2E run for the Windows build: drives a running debug Kissmark over the Chrome DevTools Protocol.
// No npm packages: Node's built-in fetch and WebSocket (Node 22.4+ / 24), the approach of gui-cdp.mjs.
//
//   node scripts/e2e.mjs --list
//   node scripts/e2e.mjs --root <dir> [--phase first|relaunch] [--port 9222] [--host 127.0.0.1]
//                        [--app-pid N] [--only text] [--skip-external] [--timeout 8000]
//
// The app must be the debug build (tauri.debug.conf.json: it keeps `window.__kmShell`) started with
//   WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port=9222
//   KISSMARK_TEST_PROFILE_DIR=<root>\profile     settings, pins, recents, Draft recovery (never the user's)
//   KISSMARK_TEST_PICK_FILE=<root>\pick.txt      answers every native folder dialog
//   KISSMARK_TEST_REVIEW_DIR=<root>\review       review records
//   WEBVIEW2_USER_DATA_FOLDER=<root>\webview     localStorage (zoom)
// and this script must run on the same machine: it writes pick.txt and reads the fixture files back.
// `scripts/e2e.ps1` does all of it: build, launch, phase `first`, kill, relaunch, phase `relaunch`, stop.
// Every file this run touches lives under <root>, which must hold the marker file `.kissmark-e2e`.

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MARKER = ".kissmark-e2e";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- arguments

const USAGE = `Usage:
  node e2e.mjs --list [--phase first|relaunch]
  node e2e.mjs --root <dir> [--phase first|relaunch] [--port 9222] [--host 127.0.0.1] [--app-pid N]
               [--only text] [--skip-external] [--timeout 8000]`;

export function parseArgs(argv) {
  const o = { port: 9222, host: "127.0.0.1", phase: "first", timeout: 8000, list: false, root: null, only: null, appPid: null, skipExternal: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const value = () => { const v = argv[++i]; if (v == null) throw new Error(`Missing value for ${a}`); return v; };
    if (a === "--list") o.list = true;
    else if (a === "--skip-external") o.skipExternal = true;
    else if (a === "--root") o.root = value();
    else if (a === "--phase") o.phase = value();
    else if (a === "--only") o.only = value();
    else if (a === "--host") o.host = value();
    else if (a === "--port") o.port = Number(value());
    else if (a === "--timeout") o.timeout = Number(value());
    else if (a === "--app-pid") o.appPid = Number(value());
    else if (a === "--help" || a === "-h") { console.log(USAGE); process.exit(0); }
    else throw new Error(`Unknown argument ${a}\n${USAGE}`);
  }
  if (!["first", "relaunch", "language"].includes(o.phase)) throw new Error(`--phase must be first, relaunch or language (got ${o.phase})`);
  if (!Number.isInteger(o.port) || !Number.isFinite(o.timeout)) throw new Error("--port and --timeout take numbers");
  return o;
}

// ---------------------------------------------------------------- CDP

class Cdp {
  #ws; #next = 1; #pending = new Map(); closed = false;
  constructor(url, timeoutMs) { this.url = url; this.timeoutMs = timeoutMs; }

  async connect() {
    this.#ws = new WebSocket(this.url);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`WebSocket connect timed out: ${this.url}`)), this.timeoutMs);
      this.#ws.addEventListener("open", () => { clearTimeout(timer); resolve(); });
      this.#ws.addEventListener("error", (e) => { clearTimeout(timer); reject(new Error(`WebSocket error: ${e.message ?? "connection failed"}`)); });
    });
    this.#ws.addEventListener("message", (e) => {
      let m;
      try { m = JSON.parse(String(e.data)); } catch { return; }
      const p = m.id != null && this.#pending.get(m.id);
      if (!p) return;
      this.#pending.delete(m.id);
      clearTimeout(p.timer);
      if (m.error) p.reject(new Error(`CDP ${p.method}: ${m.error.message}`));
      else p.resolve(m.result ?? {});
    });
    this.#ws.addEventListener("close", () => {
      this.closed = true;
      for (const p of this.#pending.values()) { clearTimeout(p.timer); p.reject(new Error("CDP connection closed")); }
      this.#pending.clear();
    });
  }

  send(method, params = {}, timeoutMs = this.timeoutMs) {
    if (this.closed) return Promise.reject(new Error("CDP connection closed"));
    const id = this.#next++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.#pending.delete(id); reject(new Error(`CDP ${method} timed out after ${timeoutMs} ms`)); }, timeoutMs);
      this.#pending.set(id, { method, resolve, reject, timer });
      this.#ws.send(JSON.stringify({ id, method, params }));
    });
  }

  close() { try { this.#ws?.close(); } catch { /* already gone */ } }
}

const isSettingsTarget = (t) => t.type === "page" && /[?&]settings\b/.test(t.url);
const isMainTarget = (t) => t.type === "page" && !isSettingsTarget(t) && /^(https?|tauri):/.test(t.url) && !/\/editor\//.test(t.url);

async function listTargets(o) {
  const res = await fetch(`http://${o.host}:${o.port}/json`, { signal: AbortSignal.timeout(o.timeout) });
  if (!res.ok) throw new Error(`GET /json failed: HTTP ${res.status}`);
  return res.json();
}

// ---------------------------------------------------------------- keys

const NAMED_KEYS = {
  Enter: { key: "Enter", vk: 13, text: "\r" }, Escape: { key: "Escape", vk: 27 }, Tab: { key: "Tab", vk: 9 },
  Space: { key: " ", vk: 32, text: " " }, Backspace: { key: "Backspace", vk: 8 }, Delete: { key: "Delete", vk: 46 },
  ArrowUp: { key: "ArrowUp", vk: 38 }, ArrowDown: { key: "ArrowDown", vk: 40 }, ArrowLeft: { key: "ArrowLeft", vk: 37 },
  ArrowRight: { key: "ArrowRight", vk: 39 }, Home: { key: "Home", vk: 36 }, End: { key: "End", vk: 35 },
  ContextMenu: { key: "ContextMenu", vk: 93 }, Comma: { key: ",", vk: 188, text: "," }, Period: { key: ".", vk: 190, text: "." },
  Slash: { key: "/", vk: 191, text: "/" }, Minus: { key: "-", vk: 189, text: "-" }, Equal: { key: "=", vk: 187, text: "=" },
  NumpadAdd: { key: "+", vk: 107, text: "+" }, NumpadSubtract: { key: "-", vk: 109, text: "-" }, Numpad0: { key: "0", vk: 96, text: "0" },
};
const MODIFIER_BITS = { Alt: 1, Ctrl: 2, Meta: 4, Shift: 8 };

/** "Ctrl+Shift+KeyF", "F5", "Enter", "Ctrl+Comma": modifiers, then one KeyboardEvent.code. */
export function keySpec(combo) {
  const parts = combo.split("+");
  const code = parts.pop();
  let modifiers = 0;
  for (const p of parts) {
    if (!Object.hasOwn(MODIFIER_BITS, p)) throw new Error(`Unknown modifier "${p}" in "${combo}"`);
    modifiers |= MODIFIER_BITS[p];
  }
  const shift = (modifiers & 8) !== 0;
  let spec;
  if (Object.hasOwn(NAMED_KEYS, code)) spec = NAMED_KEYS[code];
  else if (/^Key[A-Z]$/.test(code)) { const ch = code[3]; const key = shift ? ch : ch.toLowerCase(); spec = { key, vk: ch.charCodeAt(0), text: key }; }
  else if (/^Digit\d$/.test(code)) spec = { key: code[5], vk: code.charCodeAt(5), text: code[5] };
  else if (/^F([1-9]|1\d|2[0-4])$/.test(code)) spec = { key: code, vk: 111 + Number(code.slice(1)) };
  else throw new Error(`Unknown key code "${code}" in "${combo}"`);
  const text = (modifiers & 7) === 0 ? spec.text : undefined; // Ctrl / Alt / Meta combos type nothing
  return { modifiers, code, key: spec.key, vk: spec.vk, text };
}

// ---------------------------------------------------------------- page driver

// Installed in every page this run drives. Locators handed to Page.click etc. run in the page and may use it.
const PAGE_LIB = `window.__e2e = {
  all(sel, root = document) { return [...root.querySelectorAll(sel)]; },
  treeRow(name) { return this.all("#tree .km-row[role=treeitem]").find((r) => r.getAttribute("aria-label") === name) ?? null; },
  sectionRow(section, name) {
    return this.all("#sections .km-row").find((r) => (r.dataset.key ?? "").startsWith("p:" + section + ":") && r.getAttribute("aria-label") === name) ?? null;
  },
  sectionHead(section) { return document.querySelector('#sections [data-key="s:' + section + '"]'); },
  byLabel(label, nth = 0) {
    const l = this.all("#settings-panel label").filter((x) => x.textContent === label)[nth];
    return l ? document.getElementById(l.htmlFor) : null;
  },
  button(text, nth = 0, scope = "#settings-panel") { return this.all(scope + " button").filter((b) => b.textContent === text)[nth] ?? null; },
  set(el, value, type) { el.value = value; el.dispatchEvent(new Event(type, { bubbles: true })); return el.value; },
  shown(el) { return !!el && !el.closest("[hidden]") && el.getClientRects().length > 0; },
  // Every user-visible string under root that holds Hangul: text, aria-label, title, placeholder, data-hint.
  hangul(rootSel, skipSel) {
    const found = new Set();
    const hangul = /[\\u1100-\\u11ff\\u3130-\\u318f\\uac00-\\ud7a3]/;
    for (const root of this.all(rootSel)) {
      const skip = (el) => !!skipSel && !!el.closest(skipSel);
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      for (let n = walker.nextNode(); n; n = walker.nextNode()) {
        if (hangul.test(n.nodeValue) && !skip(n.parentElement)) found.add(n.nodeValue.trim());
      }
      for (const el of [root, ...root.querySelectorAll("*")]) {
        if (skip(el)) continue;
        for (const a of ["aria-label", "title", "placeholder", "data-hint"]) {
          const v = el.getAttribute(a);
          if (v && hangul.test(v)) found.add(a + "=" + v);
        }
      }
    }
    return [...found];
  },
};`;

class Page {
  constructor(cdp, label, timeout) { this.cdp = cdp; this.label = label; this.timeout = timeout; }

  static async attach(o, pick, label, waitMs = o.timeout) {
    const deadline = Date.now() + waitMs;
    for (;;) {
      const target = (await listTargets(o).catch(() => [])).find(pick);
      if (target?.webSocketDebuggerUrl) {
        const url = new URL(target.webSocketDebuggerUrl);
        url.hostname = o.host; url.port = String(o.port); // works through an SSH port forward, as gui-cdp.mjs does
        const cdp = new Cdp(url.toString(), Math.max(o.timeout, 15000));
        await cdp.connect();
        const page = new Page(cdp, label, o.timeout);
        await cdp.send("Emulation.setFocusEmulationEnabled", { enabled: true }).catch(() => {}); // a background window still focuses
        await page.install();
        return page;
      }
      if (Date.now() > deadline) throw new Error(`No CDP page target for the ${label} window`);
      await sleep(200);
    }
  }

  /** Puts `window.__e2e` in the page. Call again once the page has loaded: a navigation drops it. */
  install() { return this.eval(`${PAGE_LIB}; true`); }

  /** Runs `fn(...args)` in the page (or a source string) and returns its JSON value; a returned Promise is awaited. */
  async eval(fn, ...args) {
    const expression = typeof fn === "string" ? fn : `(${fn})(...${JSON.stringify(args)})`;
    const res = await this.cdp.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true, userGesture: true });
    if (res.exceptionDetails) {
      throw new Error(`[${this.label}] ${res.exceptionDetails.exception?.description ?? res.exceptionDetails.text}`);
    }
    return res.result?.value;
  }

  /** Polls `fn(...args)` in the page until it returns something truthy. */
  async waitFor(desc, fn, ...args) { return this.waitUntil(desc, this.timeout, fn, ...args); }
  async waitUntil(desc, timeoutMs, fn, ...args) {
    const deadline = Date.now() + timeoutMs;
    let last;
    for (;;) {
      last = await this.eval(fn, ...args);
      if (last) return last;
      if (Date.now() > deadline) throw new Error(`[${this.label}] timed out after ${timeoutMs} ms waiting for: ${desc}`);
      await sleep(50);
    }
  }

  /** Centre of the element a locator finds (a CSS selector, or a function run in the page), scrolled into view. */
  async point(locator, ...args) {
    const find = typeof locator === "string" ? `(document.querySelector(${JSON.stringify(locator)}))` : `((${locator})(...${JSON.stringify(args)}))`;
    return this.eval(`(() => {
      const el = ${find};
      if (!el) return { missing: true };
      el.scrollIntoView({ block: "center", inline: "center" });
      const r = el.getBoundingClientRect();
      const x = r.left + r.width / 2, y = r.top + r.height / 2;
      const hit = document.elementFromPoint(x, y);
      return {
        x, y, w: r.width, h: r.height, disabled: el.disabled === true,
        hit: !!hit && (hit === el || el.contains(hit) || hit.contains(el)),
        over: hit ? hit.tagName.toLowerCase() + (hit.id ? "#" + hit.id : "") + (hit.className && typeof hit.className === "string" ? "." + hit.className.split(" ").join(".") : "") : "nothing",
      };
    })()`);
  }

  async #target(locator, args, what) {
    const name = typeof locator === "string" ? locator : `${locator}`.replace(/\s+/g, " ").slice(0, 90) + (args.length ? ` ${JSON.stringify(args)}` : "");
    const p = await this.point(locator, ...args);
    if (p.missing) throw new Error(`[${this.label}] ${what}: no element for ${name}`);
    if (!(p.w > 0 && p.h > 0)) throw new Error(`[${this.label}] ${what}: ${name} is not visible`);
    if (p.disabled) throw new Error(`[${this.label}] ${what}: ${name} is disabled`);
    if (!p.hit) throw new Error(`[${this.label}] ${what}: ${name} is covered by ${p.over}`);
    return p;
  }

  async #press(p, button, clickCount, modifiers = 0) {
    const buttons = button === "right" ? 2 : 1;
    await this.cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x: p.x, y: p.y, button, buttons, clickCount, modifiers });
    await this.cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: p.x, y: p.y, button, buttons: 0, clickCount, modifiers });
  }

  /** A real mouse click at the element's centre: it fails on a hidden, disabled or covered control. */
  async click(locator, ...args) {
    const p = await this.#target(locator, args, "click");
    await this.cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: p.x, y: p.y });
    await this.#press(p, "left", 1);
  }
  async doubleClick(locator, ...args) {
    const p = await this.#target(locator, args, "double-click");
    await this.cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: p.x, y: p.y });
    await this.#press(p, "left", 1);
    await this.#press(p, "left", 2);
  }
  async rightClick(locator, ...args) {
    const p = await this.#target(locator, args, "right-click");
    await this.cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: p.x, y: p.y });
    await this.#press(p, "right", 1);
  }
  async hover(locator, ...args) {
    const p = await this.#target(locator, args, "hover");
    await this.cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: p.x - 2, y: p.y - 2 });
    await this.cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: p.x, y: p.y });
  }
  async moveTo(x, y) { await this.cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y }); }
  /** Press on the element, move horizontally by `dx` in steps (or to the viewport x `toX`), release. */
  async dragBy(locator, dx, toX = null) {
    const p = await this.#target(locator, [], "drag");
    if (toX !== null) dx = toX - p.x;
    await this.cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: p.x, y: p.y });
    await this.cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x: p.x, y: p.y, button: "left", buttons: 1, clickCount: 1 });
    for (let i = 1; i <= 5; i++) {
      await this.cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: p.x + (dx * i) / 5, y: p.y, button: "left", buttons: 1 });
    }
    await this.cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: p.x + dx, y: p.y, button: "left", buttons: 0, clickCount: 1 });
  }

  /** One key press through the browser's input pipeline, to whatever has the focus (the editor frame included). */
  async press(combo) {
    const k = keySpec(combo);
    const base = { modifiers: k.modifiers, key: k.key, code: k.code, windowsVirtualKeyCode: k.vk, nativeVirtualKeyCode: k.vk };
    await this.cdp.send("Input.dispatchKeyEvent", { ...base, type: "rawKeyDown" });
    if (k.text) await this.cdp.send("Input.dispatchKeyEvent", { ...base, type: "char", text: k.text, unmodifiedText: k.text });
    await this.cdp.send("Input.dispatchKeyEvent", { ...base, type: "keyUp" });
  }

  /** Types into the focused field or editor (fires `input`, like a paste or an IME commit). */
  async type(text) { await this.cdp.send("Input.insertText", { text }); }

  async screenshot(file) {
    const res = await this.cdp.send("Page.captureScreenshot", { format: "png" });
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, Buffer.from(res.data, "base64"));
  }
}

// ---------------------------------------------------------------- strings, paths, fixtures

/** The app languages (ui/i18n.js) and the catalogs in ui/strings. */
const LANGUAGES = ["ko", "en", "ja", "zh-Hans"];
function loadStrings() {
  const read = (lang) => JSON.parse(fs.readFileSync(path.join(HERE, "..", "ui", "strings", `${lang}.json`), "utf8"));
  return Object.fromEntries(LANGUAGES.map((lang) => [lang, read(lang)]));
}
/** Same substitution as ui/i18n.js formatText for the catalog's %@ and %lld. */
function format(text, args) {
  let next = 0;
  return args.length ? text.replace(/%%|%(?:lld|d|@)/g, (tok) => (tok === "%%" ? "%" : String(args[next++] ?? tok))) : text;
}

const norm = (p) => String(p ?? "").replaceAll("/", "\\").replace(/^\\\\\?\\/, "").replace(/\\+$/, "").toLowerCase();
const samePath = (a, b) => norm(a) === norm(b);
const endsWithPath = (p, tail) => norm(p).endsWith(norm(tail));
const within = (p, root) => norm(p) === norm(root) || norm(p).startsWith(norm(root) + "\\");

const ALPHA_TEXT = "# Alpha\n\nalpha Alpha ALPHA word wording.\n\nSecond paragraph.\n";

function layout(root) {
  const fx = path.join(root, "fixtures");
  return {
    root, a: path.join(fx, "docs-a"), b: path.join(fx, "docs-b"), empty: path.join(fx, "docs-empty"),
    archive: path.join(fx, "archive"), archive2: path.join(fx, "archive-2"), mirror: path.join(fx, "mirror"),
    project: path.join(fx, "project"), missing: path.join(fx, "no-such-folder"),
    pickFile: path.join(root, "pick.txt"), stateFile: path.join(root, "state.json"), shots: path.join(root, "shots"),
    settingsFile: path.join(root, "profile", "config", "settings.json"), drafts: path.join(root, "profile", "local", "drafts"),
  };
}

function createFixtures(d) {
  const put = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
  if (fs.existsSync(path.join(d.root, "fixtures"))) throw new Error(`${d.root} already holds fixtures: phase "first" needs a fresh root`);
  put(path.join(d.a, "alpha.md"), ALPHA_TEXT);
  put(path.join(d.a, "beta.md"), "# Beta\n\nbeta body\n");
  put(path.join(d.a, "notes.markdown"), "# Notes\n\nnotes body\n");
  put(path.join(d.a, "rename-me.md"), "# Rename me\n\nrename body\n");
  put(path.join(d.a, "한글 문서.md"), "# 한글 문서\n\n본문입니다.\n");
  put(path.join(d.a, "ignore.txt"), "not a Markdown document\n");
  put(path.join(d.a, "big.md"), "# Big\n\n" + "A long line of filler text for the source-only limit.\n".repeat(42000)); // > 2 MiB
  put(path.join(d.a, "sub", "gamma.md"), "# Gamma\n\nunique-gamma-token lives here.\n");
  put(path.join(d.a, "sub", "deep", "delta.md"), "# Delta\n\ndelta body\n");
  put(path.join(d.b, "other.md"), "# Other\n\nother body\n");
  put(path.join(d.b, "second.md"), "# Second\n\nsecond body\n");
  for (const dir of [d.empty, d.archive, d.archive2, d.mirror, d.project]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(d.pickFile, "");
}

/** Every .md / .markdown under dir, as paths relative to it. */
function markdownFiles(dir) {
  const out = [];
  const walk = (at, rel) => {
    for (const e of fs.readdirSync(at, { withFileTypes: true })) {
      if (e.isDirectory()) walk(path.join(at, e.name), path.join(rel, e.name));
      else if (/\.(md|markdown)$/i.test(e.name)) out.push(path.join(rel, e.name));
    }
  };
  if (fs.existsSync(dir)) walk(dir, "");
  return out;
}

/**
 * The value the WebView2 profile under `webviewDir` holds on disk for localStorage `key`, as far as the newest LevelDB
 * log shows it: the bytes after the key's last write in the newest log that has it. Chromium commits localStorage
 * seconds after setItem (longer after many writes), and a killed app loses what was not committed yet.
 */
function storedLocalValueIs(webviewDir, key, value) {
  const logs = [];
  const walk = (at) => {
    for (const e of fs.readdirSync(at, { withFileTypes: true })) {
      const p = path.join(at, e.name);
      if (e.isDirectory()) walk(p);
      else if (/\.log$/i.test(e.name) && path.basename(at) === "leveldb" && path.basename(path.dirname(at)) === "Local Storage") logs.push(p);
    }
  };
  if (fs.existsSync(webviewDir)) walk(webviewDir);
  logs.sort((a, b) => Number.parseInt(path.basename(b), 10) - Number.parseInt(path.basename(a), 10));
  const k = Buffer.from(key, "latin1");
  for (const log of logs) {
    const bytes = fs.readFileSync(log);
    const at = bytes.lastIndexOf(k);
    if (at < 0) continue;
    // The value follows its length and a format byte: 1 for Latin-1, 0 for UTF-16. It ends where the record ends,
    // so a longer value that starts the same ("1" and "1.25") does not count.
    const after = bytes.subarray(at + k.length, at + k.length + 48);
    return [Buffer.concat([Buffer.from([1]), Buffer.from(value, "latin1")]), Buffer.concat([Buffer.from([0]), Buffer.from(value, "utf16le")])]
      .some((v) => { const i = after.indexOf(v); return i >= 0 && !/[0-9.]/.test(String.fromCharCode(after[i + v.length] ?? 32)); });
  }
  return false;
}

/** Polls a Node-side condition (a file on disk, usually). */
async function until(desc, fn, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    let value;
    try { value = await fn(); } catch { value = undefined; }
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out after ${timeoutMs} ms waiting for: ${desc}`);
    await sleep(100);
  }
}

class Skip extends Error {}
const skip = (why) => { throw new Skip(why); };

// Posts WM_CLOSE to the app's top-level window with this title: the title bar's X, which CDP cannot press.
function nativeClose(pid, title) {
  if (process.platform !== "win32") skip("the native close button needs Windows");
  if (!pid) skip("the native close button needs --app-pid");
  const script = `
$ErrorActionPreference = 'Stop'
Add-Type @'
using System; using System.Text; using System.Runtime.InteropServices;
public static class KmE2E {
  delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc cb, IntPtr l);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] static extern bool PostMessage(IntPtr h, uint m, IntPtr w, IntPtr l);
  public static int Close(uint pid, string title) {
    int n = 0;
    EnumWindows((h, l) => {
      uint p; GetWindowThreadProcessId(h, out p);
      if (p != pid || !IsWindowVisible(h)) return true;
      var s = new StringBuilder(512); GetWindowText(h, s, 512);
      if (s.ToString() == title) { PostMessage(h, 0x0010, IntPtr.Zero, IntPtr.Zero); n++; }
      return true;
    }, IntPtr.Zero);
    return n;
  }
}
'@
$title = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${Buffer.from(title, "utf8").toString("base64")}'))
exit [KmE2E]::Close(${Number(pid)}, $title)`;
  const r = spawnSync("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], { encoding: "utf8" });
  if (r.error) throw r.error;
  if (r.status !== 1) throw new Error(`expected exactly one visible "${title}" window of pid ${pid}, WM_CLOSE went to ${r.status}${r.stderr ? `: ${r.stderr.trim()}` : ""}`);
}

// ---------------------------------------------------------------- the run's shared state and helpers

/** Built once per run; every case receives it. */
function makeContext(o, main, strings) {
  const d = layout(o.root);
  const X = { o, d, main, settings: null, lang: "ko", strings };
  const sh = (fn, ...args) => main.eval(fn, ...args);

  X.tr = (key, ...args) => {
    const dict = strings[X.lang];
    if (!Object.hasOwn(dict, key)) throw new Error(`"${key}" is not in ui/strings/${X.lang}.json`);
    return format(dict[key], args);
  };
  X.pick = (folder) => fs.writeFileSync(d.pickFile, folder ?? "");
  X.disk = () => JSON.parse(fs.readFileSync(d.settingsFile, "utf8"));
  X.savedPrefs = (desc, test) => until(`settings.json: ${desc}`, () => test(X.disk()));

  X.snap = () => sh(() => {
    const k = window.__kmShell, s = k.session(), f = k.folder();
    return {
      folder: f?.root ?? null, folderName: f?.name ?? null, hasSession: !!s, path: s?.path ?? null, draft: !!s && s.path === null,
      mode: k.mode(), dirty: !!s?.isDirty, saveError: s?.saveError ?? null, title: s?.title ?? null, ready: k.bridge.isReady,
      dialog: k.dialog.isOpen, sheet: k.sheet.isOpen, find: k.find.isPresented, sidebar: k.sidebar(), zoom: k.zoom(),
      pinned: k.store().pinned.map((r) => r.path), recent: k.store().recent.map((r) => r.path),
    };
  });
  X.slot = (id) => sh((id) => {
    const b = document.querySelector(`#bar [data-slot="${id}"]`);
    return b && {
      disabled: b.disabled, hidden: b.hidden, pressed: b.getAttribute("aria-pressed"), label: b.getAttribute("aria-label"),
      hint: b.dataset.hint, glyph: b.firstChild?.dataset.glyph, active: b.classList.contains("active"),
    };
  }, id);
  /** Presses an action: its bar button when the bar holds it, else its row in the › popover. */
  X.act = async (id) => {
    const s = await X.slot(id);
    assert.ok(s, `no action bar slot "${id}"`);
    if (!s.hidden) return main.click(`#bar [data-slot="${id}"]`);
    if (!(await sh(() => !!document.getElementById("pop")))) await main.click('#bar [data-slot="more"]');
    await main.waitFor("the › popover", () => !!document.getElementById("pop"));
    await main.click(`#pop [data-slot="${id}"]`);
  };
  /** A new Draft focuses its title field: click into the editor body so typed text lands in the Document. */
  X.focusEditor = async () => {
    // Aim at the editable surface inside the editor frame (an empty Draft's body is short, so the frame's centre
    // can miss it); the frame is same-origin, so its rect plus the frame's offset is a point in the shell.
    await main.click(() => {
      const frame = document.getElementById("doc");
      const doc = frame.contentDocument;
      const target = doc?.querySelector(".ProseMirror, [contenteditable=true], .cm-content") ?? frame;
      if (target === frame) return frame;
      const f = frame.getBoundingClientRect(), r = target.getBoundingClientRect();
      // The frame's content can be zoomed (Ctrl+=): its CSS pixels are scale × the shell's.
      const scale = f.width / (frame.contentWindow.innerWidth || f.width);
      // A stand-in the point() helper can measure: the frame itself, but at the editable's first line.
      return { getBoundingClientRect: () => ({ left: f.left + (r.left + 4) * scale, top: f.top + (r.top + 4) * scale, width: 8, height: 8 }),
        scrollIntoView() {}, contains: (n) => n === frame, disabled: false };
    });
    await main.waitFor("the focus inside the editor", () => document.activeElement === document.getElementById("doc"));
  };
  /** Starts a Draft with `start()` (the 새 문서 button, Ctrl+N) and waits until its own editor is ready. The shell swaps in
   *  the Draft's session before it reloads the editor frame, so for a moment the session is a Draft while `bridge.isReady`
   *  still belongs to the previous Document's frame: a click then lands on the old editor and the reload and the title
   *  focus that follow take the focus away. The frame's document being a new one is what tells the two apart. */
  X.newDraft = async (start) => {
    await main.eval(() => { window.__e2eFrameDoc = document.getElementById("doc").contentDocument; return true; });
    await start();
    await main.waitUntil("the Draft", 15000, () => {
      const k = window.__kmShell;
      return k.session()?.path === null && k.mode() === "edit" && k.bridge.isReady && document.getElementById("doc").contentDocument !== window.__e2eFrameDoc;
    });
  };
  /** Types into the open Document's editor and waits until the session holds the text. The editor can still be
   *  mounting right after 새 문서 (text typed then is dropped), so a miss is retried twice and reported with what had
   *  the focus. */
  X.typeDraft = async (text) => {
    for (let attempt = 1; ; attempt++) {
      await X.focusEditor();
      await main.type(text);
      try {
        await main.waitUntil("the Draft text", 3000, (t) => window.__kmShell.session().text.includes(t), text);
        if (attempt > 1) console.log(`    note: the text reached the editor on attempt ${attempt}`);
        return;
      } catch (e) {
        const where = await main.eval(() => {
          const frame = document.getElementById("doc"), inner = frame.contentDocument?.activeElement;
          return { shell: document.activeElement?.id || document.activeElement?.tagName, frame: inner ? `${inner.tagName}.${inner.className}` : null,
            mode: window.__kmShell.mode(), text: (window.__kmShell.session()?.text ?? "").slice(0, 60), zoom: window.__kmShell.zoom?.() };
        });
        if (attempt === 3) throw new Error(`${e.message}; focus and state: ${JSON.stringify(where)}`);
        console.log(`    note: attempt ${attempt} missed: ${JSON.stringify(where)}`);
        await sleep(500);
      }
    }
  };
  X.editorText = () => sh(() => window.__kmShell.surface.editor?.getMarkdown() ?? null);
  X.waitDoc = (file, mode = null) => main.waitUntil(`${file} open and the editor ready`, 20000, (tail, mode) => {
    const k = window.__kmShell, s = k.session();
    return !!s && (s.path ?? "").toLowerCase().endsWith(tail.toLowerCase()) && k.bridge.isReady && (mode === null || k.mode() === mode);
  }, `\\${file}`, mode);
  X.waitMode = (mode) => main.waitFor(`${mode} mode`, (mode) => window.__kmShell.mode() === mode && window.__kmShell.session()?.mode === mode, mode);
  X.notice = () => sh(() => {
    const n = document.getElementById("notice");
    return n.hidden ? null : { text: n.firstElementChild.textContent, ok: n.classList.contains("ok"), role: n.getAttribute("role") };
  });
  X.waitNotice = (desc = "a notice") => main.waitFor(desc, () => {
    const n = document.getElementById("notice");
    return n.hidden ? null : { text: n.firstElementChild.textContent, ok: n.classList.contains("ok"), role: n.getAttribute("role") };
  });
  X.dismissNotice = async () => {
    await main.click("#notice > button");
    await main.waitFor("the notice to go", () => document.getElementById("notice").hidden);
  };
  X.dialog = () => sh(() => {
    const el = document.getElementById("dialog");
    const buttons = [...el.querySelectorAll(".km-dialog-actions button")];
    return {
      open: !el.hidden, title: document.getElementById("dialog-title").textContent, body: document.getElementById("dialog-body").textContent,
      buttons: buttons.map((b) => b.textContent), focus: buttons.indexOf(document.activeElement), inert: document.getElementById("app").inert,
    };
  });
  X.waitDialog = (title) => main.waitFor(`the dialog "${title}"`, (title) => {
    const el = document.getElementById("dialog");
    return !el.hidden && document.getElementById("dialog-title").textContent === title;
  }, title);
  X.dialogClick = async (index) => {
    await main.click(`#dialog .km-dialog-actions button:nth-child(${index + 1})`);
    await main.waitFor("the dialog to close", () => document.getElementById("dialog").hidden);
  };
  X.treeNames = () => sh(() => window.__e2e.all("#tree .km-row[role=treeitem]").map((r) => r.getAttribute("aria-label")));
  X.clickRow = (name) => main.click((name) => window.__e2e.treeRow(name), name);
  X.expandSub = async () => {
    if (await sh(() => window.__e2e.treeRow("sub")?.getAttribute("aria-expanded") === "false")) await X.clickRow("sub");
    await main.waitFor("sub to expand", () => !!window.__e2e.treeRow("gamma"));
  };
  X.openDoc = async (name, file = `${name}.md`) => {
    await X.clickRow(name);
    try {
      await main.waitUntil(`${file} to start opening`, 5000, (tail) => (window.__kmShell.session()?.path ?? "").toLowerCase().endsWith(tail.toLowerCase()), `\\${file}`);
    } catch {
      // Seen once on CI right after the Draft recovery dialog closed: the first row press opened nothing.
      console.log(`    note: the first press on the ${name} row opened nothing; pressing again`);
      await sh(() => window.__kmShell.idle().then(() => true));
      await X.clickRow(name);
    }
    await X.waitDoc(file, "read");
  };

  /** No modal, popover, find bar or notice left over from an earlier (failed) case. */
  X.calm = async () => {
    await main.cdp.send("Emulation.clearDeviceMetricsOverride").catch(() => {});
    for (let i = 0; i < 4 && (await X.dialog()).open; i++) {
      const n = (await X.dialog()).buttons.length;
      await main.click(`#dialog .km-dialog-actions button:nth-child(${n})`); // 취소, or 버리기 on the recovery offer
      await sleep(150);
    }
    const open = await sh(() => ({
      sheet: window.__kmShell.sheet.isOpen, pop: !!document.getElementById("pop"), find: window.__kmShell.find.isPresented,
      menu: !!document.querySelector(".km-row-menu"), notice: !document.getElementById("notice").hidden,
    }));
    if (open.menu) await sh(() => document.querySelector(".km-row-menu")?.hidePopover?.());
    if (open.pop || open.sheet) await main.press("Escape");
    if ((await X.snap()).find) await main.press("Escape");
    if (open.notice) await sh(() => { document.getElementById("notice").hidden = true; });
    if (X.settings && !X.settings.cdp.closed) await X.settings.eval(() => { document.querySelectorAll("dialog[open]").forEach((d) => d.close()); });
  };
  /** Read Mode on a saved Document, or no Document: a Draft is discarded, a pending edit is saved. */
  X.settleDocument = async () => {
    await X.calm();
    let s = await X.snap();
    if (s.draft || s.saveError) {
      await X.act("close");
      await main.waitUntil("the Document to close or ask", 10000, () => !window.__kmShell.session() || !document.getElementById("dialog").hidden);
      if ((await X.dialog()).open) await X.dialogClick(1); // 저장 안 함 / 변경 내용 버리고 닫기
      await main.waitFor("the Document to close", () => !window.__kmShell.session());
    } else if (s.hasSession && s.mode === "edit") {
      await main.press("Ctrl+KeyS");
      await X.waitMode("read");
    }
    await X.calm();
  };
  X.ensureFolder = async (folder) => {
    await X.settleDocument();
    if (samePath((await X.snap()).folder, fs.realpathSync.native(folder))) return;
    X.pick(folder);
    await main.press("Ctrl+KeyO");
    await main.waitUntil(`Folder ${path.basename(folder)}`, 10000, (name) => window.__kmShell.folder()?.name === name, path.basename(folder));
    await sh(() => window.__kmShell.idle().then(() => true));
  };
  X.ensureDoc = async (name, file = `${name}.md`) => {
    await X.ensureFolder(d.a);
    await sh(() => window.__kmShell.idle().then(() => true)); // a queued open from the last case must not land later
    const s = await X.snap();
    if (endsWithPath(s.path, `\\${file}`) && s.mode === "read") return;
    if (!(await sh((name) => !!window.__e2e.treeRow(name), name))) await X.expandSub();
    await X.openDoc(name, file);
    await sh(() => window.__kmShell.idle().then(() => true));
  };
  X.ensureSidebar = async () => {
    if (!(await X.snap()).sidebar.shown) await main.click('#bar [data-slot="sidebar"]');
    await main.waitFor("the sidebar", () => window.__kmShell.sidebar().shown);
  };

  /** The Settings window's page, opened from the shell when it is not there yet. */
  X.openSettings = async () => {
    if (X.settings && !X.settings.cdp.closed) return X.settings;
    if (!(await listTargets(o)).some(isSettingsTarget)) {
      await X.calm();
      await X.act("settings");
    }
    const sp = await Page.attach(o, isSettingsTarget, "settings", 20000);
    await sp.waitUntil("the Settings tabs", 20000, () => document.querySelectorAll(".settings .tabs [role=tab]").length === 6);
    await sp.install();
    X.settings = sp;
    return sp;
  };
  X.tab = async (id) => {
    const sp = await X.openSettings();
    if (await sp.eval((id) => document.getElementById(`tab-${id}`).getAttribute("aria-selected") !== "true", id)) await sp.click(`#tab-${id}`);
    await sp.waitFor(`the ${id} tab`, (id) => document.getElementById("settings-panel").getAttribute("aria-labelledby") === `tab-${id}`
      && document.getElementById(`tab-${id}`).getAttribute("aria-selected") === "true", id);
    return sp;
  };
  /** Outside Korean no chrome string may hold Hangul (the catalog keys are Korean, so Hangul means an untranslated or
   *  mixed-in string); in Korean there is nothing language-neutral to check. */
  X.noHangul = async (page, rootSel, skipSel = "") => {
    if (X.lang === "ko") return;
    // 한국어 is the language's own name in the 앱 언어 list, meant to stay in Hangul.
    const found = (await page.eval((r, s) => window.__e2e.hangul(r, s), rootSel, skipSel)).filter((text) => text.trim() !== "한국어");
    assert.deepEqual(found, [], `Korean text in the ${X.lang} ${page.label} window under ${rootSel}`);
  };
  return X;
}

// Fixture names and what the user typed are not chrome: skipped by the Hangul sweep.
const USER_TEXT = ".km-name, .km-hit, .km-title, .km-mirror-path, .km-archive-folder-path, .km-connection-value .val, code, kbd, .swatches, .themes .name";

// ---------------------------------------------------------------- cases

/** @type {{ id: string, phase: "first"|"relaunch", covers: string[], title: string, external?: boolean, run(X): Promise<void> }[]} */
export const CASES = [];
const test = (phase, id, title, covers, run, extra = {}) => CASES.push({ id, phase, title, covers, run, ...extra });

// ---- launch and the empty state ----

test("first", "launch.empty-state", "a fresh profile starts on the folder prompt with every Document action off", ["empty.open", "bar.new", "bar.search", "bar.title", "bar.folder"], async (X) => {
  const { main, tr } = X;
  await main.eval(() => window.__kmShell.idle().then(() => true)); // the launch itself is the first queued action
  const s = await X.snap();
  assert.equal(s.folder, null);
  assert.equal(s.hasSession, false);
  const empty = await main.eval(() => ({
    hidden: document.getElementById("empty").hidden, action: document.getElementById("empty").dataset.action,
    title: document.getElementById("empty-title").textContent, body: document.getElementById("empty-body").textContent,
    label: document.getElementById("empty-action").textContent, docGone: document.getElementById("doc").classList.contains("gone"),
    folder: document.querySelector("#bar .km-folder-ctl .km-name").textContent, titleDisabled: document.querySelector("#bar .km-title").disabled,
    placeholder: document.querySelector("#bar .km-title").placeholder,
  }));
  assert.deepEqual(empty, {
    hidden: false, action: "open", title: tr("폴더를 여세요"), body: tr("폴더를 고르면 그 안의 Markdown 문서를 볼 수 있습니다."),
    label: tr("열기"), docGone: true, folder: tr("폴더 선택"), titleDisabled: true, placeholder: tr("문서 없음"),
  });
  for (const id of ["new", "source", "changes", "find", "mode", "pin", "archive", "copyPath", "reveal", "close", "search"]) {
    assert.equal((await X.slot(id)).disabled, true, `${id} is off without a Folder`);
  }
  assert.equal((await X.slot("settings")).disabled, false);
  assert.equal((await X.slot("new")).label, tr("새 문서"));
  await X.noHangul(main, "#bar, #empty");
});

test("first", "folder.pick-cancel", "a cancelled folder dialog changes nothing", ["empty.open", "native.folder-dialog"], async (X) => {
  X.pick(null);
  await X.main.click("#empty-action");
  await X.main.eval(() => window.__kmShell.idle().then(() => true));
  assert.equal((await X.snap()).folder, null);
  assert.equal(await X.notice(), null);
});

test("first", "folder.pick-failure-notice", "a folder that cannot be opened raises a notice; 확인 dismisses it", ["notice.dismiss", "bar.folder"], async (X) => {
  X.pick(X.d.missing);
  await X.main.click("#bar .km-folder-ctl");
  const n = await X.waitNotice();
  assert.equal(n.text, X.tr("폴더를 선택하지 못했습니다"));
  assert.equal(n.role, "alert");
  assert.equal(await X.main.eval(() => document.querySelector("#notice > button").textContent), X.tr("확인"));
  await X.dismissNotice();
  assert.equal((await X.snap()).folder, null);
});

test("first", "folder.open-from-empty", "열기 on the empty state opens the picked Folder and lists it", ["empty.open", "tree.rows", "bar.folder"], async (X) => {
  const { main, d, tr } = X;
  X.pick(d.a);
  await main.click("#empty-action");
  await main.waitUntil("the Folder", 10000, () => window.__kmShell.folder()?.name === "docs-a");
  await main.waitFor("the tree", () => window.__e2e.all("#tree .km-row[role=treeitem]").length >= 7);
  assert.deepEqual(await X.treeNames(), ["sub", "alpha", "beta", "big", "notes", "rename-me", "한글 문서"], "Folders first, then Documents without their extension; ignore.txt is not listed");
  const ui = await main.eval(() => ({
    folder: document.querySelector("#bar .km-folder-ctl .km-name").textContent, rule: !!document.querySelector("#tree .km-rule"),
    action: document.getElementById("empty").dataset.action, title: document.getElementById("empty-title").textContent,
    label: document.getElementById("empty-action").textContent,
  }));
  assert.deepEqual(ui, { folder: "docs-a", rule: true, action: "new", title: tr("문서를 선택하세요"), label: tr("새 문서") });
  assert.equal((await X.slot("new")).disabled, false);
  assert.equal((await X.slot("search")).disabled, false);
  await X.savedPrefs("the Folder is saved", (s) => endsWithPath(s.folder, "\\docs-a"));
  assert.ok(within((await X.snap()).folder, fs.realpathSync.native(d.root)), "the Folder is inside the E2E root");
});

// ---- tree ----

test("first", "tree.folder-click", "clicking a Folder row expands and collapses it", ["tree.folder-row"], async (X) => {
  await X.ensureFolder(X.d.a);
  await X.clickRow("sub");
  await X.main.waitFor("sub expanded", () => window.__e2e.treeRow("sub").getAttribute("aria-expanded") === "true" && !!window.__e2e.treeRow("gamma"));
  assert.deepEqual((await X.treeNames()).slice(0, 3), ["sub", "deep", "gamma"]);
  assert.equal(await X.main.eval(() => window.__e2e.treeRow("gamma").dataset.depth), "1");
  await X.clickRow("sub");
  await X.main.waitFor("sub collapsed", () => window.__e2e.treeRow("sub").getAttribute("aria-expanded") === "false" && !window.__e2e.treeRow("gamma"));
});

test("first", "tree.keyboard", "arrow keys walk the tree, Right / Left open and close a Folder, Return opens a Document", ["tree.keys", "tree.doc-row"], async (X) => {
  const { main } = X;
  await X.ensureFolder(X.d.a);
  const focused = () => main.eval(() => document.activeElement?.getAttribute("aria-label") ?? null);
  await main.eval(() => window.__e2e.treeRow("sub").focus());
  await main.press("ArrowRight");
  await main.waitFor("sub expanded by →", () => window.__e2e.treeRow("sub").getAttribute("aria-expanded") === "true" && !!window.__e2e.treeRow("gamma"));
  await main.press("ArrowRight");
  assert.equal(await focused(), "deep", "→ on an open Folder enters it");
  await main.press("ArrowDown");
  assert.equal(await focused(), "gamma");
  await main.press("ArrowLeft");
  assert.equal(await focused(), "sub", "← on a child goes to its parent");
  await main.press("ArrowLeft");
  await main.waitFor("sub collapsed by ←", () => window.__e2e.treeRow("sub").getAttribute("aria-expanded") === "false");
  await main.press("ArrowDown");
  assert.equal(await focused(), "alpha");
  await main.press("ArrowDown");
  await main.press("ArrowUp");
  assert.equal(await focused(), "alpha");
  await main.press("Enter");
  await X.waitDoc("alpha.md", "read");
});

// ---- opening and the action bar ----

test("first", "doc.open-click", "clicking a Document row opens it in Read Mode and enables its actions", ["tree.doc-row", "bar.title", "sections.recents", "editor.surface"], async (X) => {
  const { main, tr } = X;
  await X.ensureFolder(X.d.a);
  await X.openDoc("beta");
  await X.openDoc("alpha");
  assert.equal(await main.eval(() => window.__kmShell.session().text), ALPHA_TEXT);
  assert.ok((await X.editorText()).includes("alpha Alpha ALPHA word wording."));
  await main.waitFor("최근 in the sidebar", () => !!window.__e2e.sectionHead("recents"));
  const ui = await main.eval(() => ({
    selected: window.__e2e.treeRow("alpha").getAttribute("aria-selected"), other: window.__e2e.treeRow("beta").getAttribute("aria-selected"),
    title: document.querySelector("#bar .km-title").value, readOnly: document.querySelector("#bar .km-title").readOnly,
    empty: document.getElementById("empty").hidden, gone: document.getElementById("doc").classList.contains("gone"),
    recents: window.__e2e.sectionHead("recents")?.textContent ?? null, editorMode: window.__kmShell.surface.editor.getMode(),
    editorLang: document.getElementById("doc").contentDocument.documentElement.lang,
  }));
  assert.deepEqual(ui, { selected: "true", other: "false", title: "alpha", readOnly: true, empty: true, gone: false, recents: tr("최근"), editorMode: "read", editorLang: X.lang });
  for (const id of ["source", "changes", "find", "mode", "pin", "archive", "copyPath", "reveal", "close"]) {
    assert.equal((await X.slot(id)).disabled, false, `${id} is on for a saved Document`);
  }
  const mode = await X.slot("mode");
  assert.deepEqual([mode.label, mode.glyph, mode.pressed], [tr("수정"), "pencil", "false"]);
  assert.ok((await X.snap()).recent.some((p) => endsWithPath(p, "\\alpha.md")), "opening adds the Document to 최근");
});

test("first", "doc.outside-change", "an outside write to the open Document shows without Ctrl+R in Read Mode; while editing the text stays and a notice says so", ["doc.disk-watch"], async (X) => {
  const { main, tr } = X;
  const file = path.join(X.d.a, "notes.markdown");
  const original = fs.readFileSync(file, "utf8");
  try {
    await X.ensureFolder(X.d.a);
    await X.openDoc("notes", "notes.markdown");
    // Read Mode, nothing unsaved: the poll (1 s) reloads the disk's text.
    fs.writeFileSync(file, "# Notes\n\nrewritten-by-agent-1\n");
    await main.waitUntil("the outside write in the editor", 10000, () => (window.__kmShell.surface.editor?.getMarkdown() ?? "").includes("rewritten-by-agent-1"));
    assert.equal(await X.notice(), null, "a Read Mode reload raises no notice");
    assert.equal(await main.eval(() => window.__kmShell.mode()), "read");
    // Edit Mode: the user's text stays and one notice explains why.
    await X.act("mode");
    await X.waitMode("edit");
    fs.writeFileSync(file, "# Notes\n\nrewritten-by-agent-2\n");
    const n = await main.waitUntil("the kept-edits notice", 10000, () => {
      const el = document.getElementById("notice");
      return el.hidden ? null : el.firstElementChild.textContent;
    });
    assert.equal(n, tr("다른 곳에서 이 문서가 바뀌었습니다. 수정 중이어서 화면을 새로고침하지 않았습니다."));
    assert.ok(!(await X.editorText()).includes("rewritten-by-agent-2"), "Edit Mode keeps the text on screen");
    await X.dismissNotice();
    await X.act("mode");
    await X.waitMode("read");
  } finally {
    fs.writeFileSync(file, original);
  }
});

test("first", "bar.hover-hint", "hovering an action shows its hint", ["bar.hint"], async (X) => {
  await X.ensureDoc("alpha");
  await X.main.moveTo(5, 400);
  await X.main.hover('#bar [data-slot="new"]');
  const hint = await X.main.waitFor("the hint", () => { const h = document.getElementById("hint"); return h.classList.contains("show") && h.textContent; });
  assert.equal(hint, X.tr("새 문서"));
  await X.main.moveTo(5, 400);
  await X.main.waitFor("the hint to hide", () => !document.getElementById("hint").classList.contains("show"));
});

test("first", "bar.more-popover", "› lists the actions the bar does not hold; arrows move, Escape and an outside press close it", ["bar.more", "pop.rows", "pop.keys"], async (X) => {
  const { main, tr } = X;
  await X.ensureDoc("alpha");
  assert.equal((await X.slot("more")).label, tr("더보기"));
  await main.click('#bar [data-slot="more"]');
  await main.waitFor("the popover", () => !!document.getElementById("pop"));
  const pop = await main.eval(() => ({
    rows: window.__e2e.all("#pop .km-pop-row").map((r) => [r.dataset.slot, r.getAttribute("role"), r.disabled]),
    barHidden: window.__e2e.all("#bar .km-cluster [data-slot]").filter((b) => b.hidden).map((b) => b.dataset.slot),
    expanded: document.querySelector('#bar [data-slot="more"]').getAttribute("aria-expanded"), focus: document.activeElement?.dataset.slot,
  }));
  assert.deepEqual(pop.rows.map((r) => r[0]), pop.barHidden, "the popover holds exactly what the bar hides, in slot order");
  assert.ok(pop.rows.length >= 5 && pop.rows.some((r) => r[0] === "settings"));
  assert.equal(pop.rows.find((r) => r[0] === "source")[1], "menuitemcheckbox");
  assert.equal(pop.rows.find((r) => r[0] === "settings")[1], "menuitem");
  assert.equal(pop.expanded, "true");
  assert.equal(pop.focus, pop.rows[0][0], "the first row has the focus");
  const focus = () => main.eval(() => document.activeElement?.dataset.slot ?? null);
  await main.press("ArrowDown");
  assert.equal(await focus(), pop.rows[1][0]);
  await main.press("End");
  assert.equal(await focus(), pop.rows.at(-1)[0]);
  await main.press("ArrowDown");
  assert.equal(await focus(), pop.rows[0][0], "↓ wraps");
  await main.press("Home");
  await main.press("ArrowUp");
  assert.equal(await focus(), pop.rows.at(-1)[0], "↑ wraps");
  await X.noHangul(main, "#pop");
  await main.press("Escape");
  await main.waitFor("the popover to close", () => !document.getElementById("pop"));
  assert.equal(await focus(), "more", "Escape returns the focus to ›");
  await main.click('#bar [data-slot="more"]');
  await main.waitFor("the popover", () => !!document.getElementById("pop"));
  await main.click("#bar .km-title"); // an outside press
  await main.waitFor("the popover to close on an outside press", () => !document.getElementById("pop"));
  await main.click('#bar [data-slot="more"]');
  await main.waitFor("the popover", () => !!document.getElementById("pop"));
  await main.click('#bar [data-slot="more"]');
  await main.waitFor("the popover to close on a second ›", () => !document.getElementById("pop"));
});

test("first", "bar.source-toggle", "코드 보기 switches the Document to source and back", ["bar.source"], async (X) => {
  const { tr } = X;
  await X.ensureDoc("alpha");
  assert.deepEqual([(await X.slot("source")).label, (await X.slot("source")).pressed], [tr("코드 보기"), "false"]);
  await X.act("source");
  await X.main.waitFor("source view", () => document.querySelector('#bar [data-slot="source"]').getAttribute("aria-pressed") === "true");
  assert.equal((await X.slot("source")).label, tr("렌더 보기"));
  assert.ok((await X.editorText()).includes("alpha Alpha ALPHA word wording."), "the source view holds the file text");
  await X.act("source");
  await X.main.waitFor("render view", () => document.querySelector('#bar [data-slot="source"]').getAttribute("aria-pressed") === "false");
});

test("first", "bar.changes-toggle", "변경 표시 toggles from the action and from Ctrl+Shift+D", ["bar.changes", "key.toggleChanges"], async (X) => {
  await X.ensureDoc("alpha");
  const pressed = () => X.main.eval(() => document.querySelector('#bar [data-slot="changes"]').getAttribute("aria-pressed"));
  assert.equal(await pressed(), "false");
  await X.act("changes");
  await X.main.waitFor("변경 표시 on", () => document.querySelector('#bar [data-slot="changes"]').getAttribute("aria-pressed") === "true");
  await X.main.press("Ctrl+Shift+KeyD");
  await X.main.waitFor("변경 표시 off", () => document.querySelector('#bar [data-slot="changes"]').getAttribute("aria-pressed") === "false");
  await X.main.press("Ctrl+Shift+KeyD");
  await X.main.waitFor("변경 표시 on again", () => document.querySelector('#bar [data-slot="changes"]').getAttribute("aria-pressed") === "true");
  await X.openDoc("beta");
  assert.equal(await pressed(), "false", "a newly opened Document starts with 변경 표시 off");
});

// ---- 문서 내 검색 ----

test("first", "find.bar", "the find bar: query, count, 다음 / 이전, Return, the three options, 닫기, Ctrl+F and Escape", ["bar.find", "find.query", "find.status", "find.next", "find.prev", "find.case", "find.word", "find.regex", "find.close", "key.find", "key.escape"], async (X) => {
  const { main, tr } = X;
  await X.ensureDoc("alpha");
  const state = () => main.eval(() => {
    const f = document.getElementById("findbar"), k = window.__kmShell.find;
    const [prev, next] = window.__e2e.all("#findbar .km-find-row:last-of-type .km-action");
    return {
      hidden: f.hidden, status: f.querySelector(".km-find-status").textContent, error: f.querySelector(".km-find-status").classList.contains("error"),
      total: k.total, active: k.active, prev: prev.disabled, next: next.disabled, focus: document.activeElement === f.querySelector(".km-find-query"),
      chips: window.__e2e.all("#findbar .km-chip").map((c) => c.getAttribute("aria-pressed")), value: f.querySelector(".km-find-query").value,
    };
  });
  const settled = (desc, fn, ...a) => main.waitFor(desc, fn, ...a);
  const chip = (n) => `#findbar .km-chip:nth-of-type(${n})`;
  const setQuery = async (q) => {
    await main.eval(() => { const i = document.querySelector("#findbar .km-find-query"); i.focus(); i.select(); });
    await main.type(q);
  };
  await main.click('#bar [data-slot="find"]');
  await settled("the find bar", () => !document.getElementById("findbar").hidden);
  let s = await state();
  assert.deepEqual([s.focus, s.status, s.prev, s.next], [true, "", true, true]);
  assert.equal((await X.slot("find")).pressed, "true");
  assert.equal(await main.eval(() => document.querySelector("#findbar .km-find-heading").textContent), tr("문서 내 검색"));
  await X.noHangul(main, "#findbar");

  await setQuery("alpha");
  await settled("4 matches", () => window.__kmShell.find.total === 4 && window.__kmShell.find.active === 0);
  s = await state();
  assert.deepEqual([s.status, s.prev, s.next], [tr("%lld/%lld", 1, 4), false, false]);
  await main.click("#findbar .km-find-row:last-of-type .km-action:last-of-type"); // 다음
  await settled("2/4", () => window.__kmShell.find.active === 1);
  assert.equal((await state()).status, tr("%lld/%lld", 2, 4));
  await main.click("#findbar .km-find-row:last-of-type .km-action:nth-last-of-type(2)"); // 이전
  await settled("1/4", () => window.__kmShell.find.active === 0);
  await main.click("#findbar .km-find-row:last-of-type .km-action:nth-last-of-type(2)");
  await settled("이전 wraps to 4/4", () => window.__kmShell.find.active === 3);
  await main.eval(() => document.querySelector("#findbar .km-find-query").focus());
  await main.press("Enter");
  await settled("Return wraps to 1/4", () => window.__kmShell.find.active === 0);
  await main.press("Shift+Enter");
  await settled("Shift+Return goes back", () => window.__kmShell.find.active === 3);

  await main.click(chip(1)); // Aa
  await settled("case-sensitive: 1 match", () => window.__kmShell.find.caseSensitive && window.__kmShell.find.total === 1);
  assert.deepEqual((await state()).chips, ["true", "false", "false"]);
  await main.click(chip(1));
  await settled("case-insensitive again", () => !window.__kmShell.find.caseSensitive && window.__kmShell.find.total === 4);
  await setQuery("word");
  await settled("word: 2 matches", () => window.__kmShell.find.total === 2);
  await main.click(chip(2)); // 단어
  await settled("whole word: 1 match", () => window.__kmShell.find.wholeWord && window.__kmShell.find.total === 1);
  await main.click(chip(2));
  await main.click(chip(3)); // .*
  await setQuery("wor(d|ding)\\.");
  await settled("regex: 1 match", () => window.__kmShell.find.regex && window.__kmShell.find.total === 1);
  await setQuery("(");
  await settled("the regex error", () => window.__kmShell.find.error === "invalid-regex");
  s = await state();
  assert.deepEqual([s.status, s.error, s.prev, s.next], [tr("올바르지 않은 정규식"), true, true, true]);
  await main.click(chip(3));
  await setQuery("no-such-text-anywhere");
  await settled("no result", () => window.__kmShell.find.query === "no-such-text-anywhere" && window.__kmShell.find.total === 0 && window.__kmShell.find.error === null);
  s = await state();
  assert.deepEqual([s.status, s.error, s.prev, s.next], [tr("결과 없음"), false, true, true]);
  await X.noHangul(main, "#findbar");

  await setQuery("alpha");
  await settled("4 matches again", () => window.__kmShell.find.total === 4);
  await main.click("#findbar .km-find-row:first-of-type .km-action"); // 닫기
  await settled("the bar hidden by 닫기", () => document.getElementById("findbar").hidden);
  assert.equal((await X.slot("find")).pressed, "false");
  await main.press("Ctrl+KeyF");
  await settled("Ctrl+F reopens with the remembered query", () => !document.getElementById("findbar").hidden && window.__kmShell.find.total === 4);
  assert.equal((await state()).value, "alpha");
  await main.press("Escape");
  await settled("Escape closes the bar", () => document.getElementById("findbar").hidden);
  await main.press("Ctrl+KeyF");
  await settled("the bar", () => !document.getElementById("findbar").hidden);
  await X.openDoc("beta");
  s = await state();
  assert.deepEqual([s.hidden, s.value], [true, ""], "another Document starts without the find bar or its query");
});

// ---- 수정 / 저장 ----

test("first", "mode.button", "수정 enters Edit Mode, typing reaches the Document, 저장 writes the file", ["bar.mode", "editor.surface", "bar.title"], async (X) => {
  const { main, tr, d } = X;
  await X.ensureDoc("beta");
  await main.click('#bar [data-slot="mode"]');
  await X.waitMode("edit");
  const mode = await X.slot("mode");
  assert.deepEqual([mode.label, mode.glyph, mode.pressed], [tr("저장"), "save", "true"]);
  assert.equal(await main.eval(() => document.querySelector("#bar .km-title").readOnly), false);
  assert.equal(await main.eval(() => window.__kmShell.surface.editor.getMode()), "edit");
  await main.waitFor("the focus inside the editor", () => document.activeElement === document.getElementById("doc"));
  await main.type("E2E-button ");
  await main.waitFor("the typed text in the session", () => window.__kmShell.session().text.includes("E2E-button"));
  await main.click('#bar [data-slot="mode"]');
  await X.waitMode("read");
  assert.equal((await X.slot("mode")).glyph, "pencil");
  await until("beta.md holds the typed text", () => fs.readFileSync(path.join(d.a, "beta.md"), "utf8").includes("E2E-button"));
  assert.equal(await X.notice(), null);
});

test("first", "mode.keys", "Ctrl+E edits, autosave writes while typing, Ctrl+S returns to Read Mode", ["key.edit", "key.save"], async (X) => {
  const { main, d } = X;
  await X.ensureDoc("beta");
  await main.press("Ctrl+KeyE");
  await X.waitMode("edit");
  await main.waitFor("the focus inside the editor", () => document.activeElement === document.getElementById("doc"));
  await main.type("E2E-keys ");
  await until("autosave wrote beta.md without leaving Edit Mode", () => fs.readFileSync(path.join(d.a, "beta.md"), "utf8").includes("E2E-keys"));
  assert.equal((await X.snap()).mode, "edit");
  await main.press("Ctrl+KeyE"); // inline code inside the editor, never a mode change
  await sleep(150);
  assert.equal((await X.snap()).mode, "edit", "Ctrl+E while editing stays in Edit Mode");
  await main.press("Ctrl+KeyS");
  await X.waitMode("read");
});

test("first", "key.clean-typography", "Ctrl+Shift+L cleans long dashes while editing and does nothing in Read Mode", ["key.cleanTypography"], async (X) => {
  const { main } = X;
  await X.ensureDoc("beta");
  await main.press("Ctrl+Shift+KeyL"); // Read Mode: not routed
  await main.press("Ctrl+KeyE");
  await X.waitMode("edit");
  await main.waitFor("the focus inside the editor", () => document.activeElement === document.getElementById("doc"));
  await main.type("left \u2014 right ");
  await main.waitFor("the long dash in the Document", () => window.__kmShell.session().text.includes("left \u2014 right"));
  await main.press("Ctrl+Shift+KeyL");
  await main.waitFor("the dash cleaned", () => { const t = window.__kmShell.session().text; return t.includes("left - right") && !t.includes("\u2014"); });
  await main.press("Ctrl+KeyS");
  await X.waitMode("read");
});

test("first", "title.rename", "the title field renames on Return, reverts on Escape, and says why a rename failed", ["bar.title"], async (X) => {
  const { main, tr, d } = X;
  await X.ensureDoc("rename-me");
  const retitle = async (text) => {
    await main.click("#bar .km-title");
    await main.eval(() => document.querySelector("#bar .km-title").select());
    await main.type(text);
  };
  const shown = (name) => main.waitFor(`the title "${name}"`, (n) => document.querySelector("#bar .km-title").value === n, name);
  assert.equal(await main.eval(() => document.querySelector("#bar .km-title").getAttribute("aria-label")), tr("파일 이름"));
  await main.press("Ctrl+KeyE");
  await X.waitMode("edit");
  await retitle("renamed-doc");
  await main.press("Enter");
  await X.waitDoc("renamed-doc.md");
  await main.waitFor("the tree row", () => !!window.__e2e.treeRow("renamed-doc") && !window.__e2e.treeRow("rename-me"));
  assert.ok(fs.existsSync(path.join(d.a, "renamed-doc.md")) && !fs.existsSync(path.join(d.a, "rename-me.md")));
  assert.equal(await main.eval(() => window.__e2e.treeRow("renamed-doc").getAttribute("aria-selected")), "true");
  await X.waitMode("edit"); // a rename puts the user back in Edit Mode

  await retitle("throw-away");
  await main.press("Escape");
  await shown("renamed-doc"); // Escape restores the title
  await main.eval(() => window.__kmShell.idle().then(() => true));
  assert.ok(endsWithPath((await X.snap()).path, "\\renamed-doc.md"));

  await retitle("beta"); // taken
  await main.press("Enter");
  let n = await X.waitNotice("the rename failure");
  assert.equal(n.text, tr("이름을 바꾸지 못했습니다. %@", tr("같은 이름의 문서가 이미 있습니다.")));
  await X.dismissNotice();
  await shown("renamed-doc");
  await retitle("bad:name?");
  await main.press("Enter");
  n = await X.waitNotice("the invalid-name failure");
  assert.equal(n.text, tr("이름을 바꾸지 못했습니다. %@", tr("문서 이름을 다시 확인하세요.")));
  await X.dismissNotice();
  await main.eval(() => window.__kmShell.idle().then(() => true));
  await X.settleDocument();
  assert.ok(fs.existsSync(path.join(d.a, "renamed-doc.md")) && fs.existsSync(path.join(d.a, "beta.md")));
});

// ---- pins, 고정됨 / 최근 ----

test("first", "pin.button-and-sections", "문서 고정 pins the Document; 고정됨 and 최근 expand, collapse and open rows", ["bar.pin", "tree.row-pin", "sections.pinned", "sections.recents", "sections.keys", "sections.row"], async (X) => {
  const { main, tr } = X;
  await X.ensureDoc("alpha");
  await X.ensureSidebar();
  assert.deepEqual([(await X.slot("pin")).label, (await X.slot("pin")).pressed], [tr("문서 고정"), "false"]);
  await main.click('#bar [data-slot="pin"]');
  await main.waitFor("the pin", () => window.__kmShell.store().pinned.length === 1 && !!window.__e2e.sectionHead("pinned"));
  assert.deepEqual([(await X.slot("pin")).label, (await X.slot("pin")).pressed], [tr("고정 해제"), "true"]);
  assert.equal(await main.eval(() => window.__e2e.sectionHead("pinned").textContent), tr("고정됨"));
  assert.equal(await main.eval(() => window.__e2e.treeRow("alpha").querySelector(".km-row-pin").getAttribute("aria-pressed")), "true");
  assert.equal(await main.eval(() => window.__e2e.sectionRow("recents", "alpha")), null, "a pinned Document leaves 최근");

  const expanded = (id) => main.eval((id) => window.__e2e.sectionHead(id).getAttribute("aria-expanded"), id);
  assert.equal(await expanded("pinned"), "false", "고정됨 starts collapsed");
  await main.click((id) => window.__e2e.sectionHead(id), "pinned");
  await main.waitFor("고정됨 open", () => !!window.__e2e.sectionRow("pinned", "alpha"));
  assert.equal(await main.eval(() => window.__e2e.sectionRow("pinned", "alpha").getAttribute("aria-selected")), "true");
  await X.savedPrefs("the pin and the open section", (s) => s.pinned?.length === 1 && s.sidebar?.pinnedExpanded === true);

  assert.equal(await expanded("recents"), "true");
  await main.eval(() => window.__e2e.sectionHead("recents").focus());
  await main.press("Enter");
  await main.waitFor("최근 collapsed by Return", () => window.__e2e.sectionHead("recents").getAttribute("aria-expanded") === "false");
  await main.press("Space");
  await main.waitFor("최근 open by Space", () => window.__e2e.sectionHead("recents").getAttribute("aria-expanded") === "true" && !!window.__e2e.sectionRow("recents", "beta"));
  await main.press("ArrowDown");
  const first = await main.eval(() => document.activeElement.getAttribute("aria-label"));
  await main.press("Enter");
  await main.waitFor("Return opens the focused 최근 row", (name) => (window.__kmShell.session()?.title ?? "") === name && window.__kmShell.bridge.isReady, first);

  await main.click((s, n) => window.__e2e.sectionRow(s, n), "pinned", "alpha");
  await X.waitDoc("alpha.md", "read");
  await main.hover((n) => window.__e2e.treeRow(n), "beta");
  await main.click((n) => window.__e2e.treeRow(n).querySelector(".km-row-pin"), "beta"); // the row's own pin
  await main.waitFor("two pins", () => window.__kmShell.store().pinned.length === 2 && !!window.__e2e.sectionRow("pinned", "beta"));
  assert.ok(endsWithPath((await X.snap()).path, "\\alpha.md"), "pinning a row does not open it");
  await main.hover((s, n) => window.__e2e.sectionRow(s, n), "pinned", "beta");
  await main.click((s, n) => window.__e2e.sectionRow(s, n).querySelector(".km-row-pin"), "pinned", "beta");
  await main.waitFor("one pin", () => window.__kmShell.store().pinned.length === 1 && !window.__e2e.sectionRow("pinned", "beta"));
  await main.click('#bar [data-slot="pin"]');
  await main.waitFor("no pin", () => window.__kmShell.store().pinned.length === 0 && !window.__e2e.sectionHead("pinned"));
  assert.equal((await X.slot("pin")).pressed, "false");
  await X.noHangul(main, "#sections", USER_TEXT);
});

// ---- row context menu ----

test("first", "row.menu-open-close", "right-click, Shift+F10 and the Menu key open the row menu; arrows move, Escape closes", ["row.menu", "row.menu-keys", "row.menu-toggle", "native.context-menu"], async (X) => {
  const { main, tr } = X;
  await X.ensureDoc("alpha");
  await X.ensureSidebar();
  const menu = () => main.eval(() => {
    const m = document.querySelector(".km-row-menu");
    return m && { open: m.matches(":popover-open"), items: [...m.querySelectorAll("button")].map((b) => b.textContent), focus: [...m.querySelectorAll("button")].indexOf(document.activeElement), label: m.getAttribute("aria-label") };
  });
  await main.rightClick((n) => window.__e2e.treeRow(n), "beta");
  await main.waitFor("the row menu", () => document.querySelector(".km-row-menu")?.matches(":popover-open"));
  let m = await menu();
  assert.deepEqual(m.items, [tr("문서 고정"), tr("문서 열기"), tr("보관"), tr("경로 복사"), tr("탐색기에서 열기"), tr("이름 바꾸기")]);
  assert.deepEqual([m.focus, m.label], [0, "beta"]);
  await X.noHangul(main, ".km-row-menu");
  await main.press("ArrowDown");
  assert.equal((await menu()).focus, 1);
  await main.press("End");
  assert.equal((await menu()).focus, 5);
  await main.press("ArrowDown");
  assert.equal((await menu()).focus, 0);
  await main.press("Escape");
  await main.waitFor("the menu to close", () => !document.querySelector(".km-row-menu"));
  assert.equal(await main.eval(() => document.activeElement.getAttribute("aria-label")), "beta", "Escape returns the focus to the row");
  assert.ok(endsWithPath((await X.snap()).path, "\\alpha.md"), "opening the menu does not open the Document");

  await main.press("Shift+F10");
  await main.waitFor("the menu from Shift+F10", () => document.querySelector(".km-row-menu")?.matches(":popover-open"));
  await main.press("Escape");
  await main.waitFor("the menu to close", () => !document.querySelector(".km-row-menu"));
  await main.press("ContextMenu");
  await main.waitFor("the menu from the Menu key", () => document.querySelector(".km-row-menu")?.matches(":popover-open"));
  await main.click("#bar .km-title");
  await main.waitFor("an outside press closes the menu", () => !document.querySelector(".km-row-menu"));

  await main.rightClick((n) => window.__e2e.treeRow(n), "sub");
  await main.waitFor("the Folder row menu", () => document.querySelector(".km-row-menu")?.matches(":popover-open"));
  m = await menu();
  const wasOpen = await main.eval(() => window.__e2e.treeRow("sub").getAttribute("aria-expanded") === "true");
  assert.deepEqual(m.items, [wasOpen ? tr("폴더 접기") : tr("폴더 펼치기")]);
  await main.click(".km-row-menu button");
  await main.waitFor("the Folder toggled", (was) => (window.__e2e.treeRow("sub").getAttribute("aria-expanded") === "true") !== was, wasOpen);
  // The shell has no default (browser) context menu anywhere.
  assert.equal(await main.eval(() => { const e = new MouseEvent("contextmenu", { bubbles: true, cancelable: true }); document.getElementById("main").dispatchEvent(e); return e.defaultPrevented; }), true);
});

test("first", "row.menu-actions", "each row menu item does its job: 열기, 고정, 경로 복사, 보관, 이름 바꾸기", ["row.menu-open", "row.menu-pin", "row.menu-copy", "row.menu-archive", "row.menu-rename", "native.archive-dialog", "notice.dismiss"], async (X) => {
  const { main, tr, d } = X;
  await X.ensureDoc("alpha");
  await X.ensureSidebar();
  const choose = async (row, index) => {
    await main.rightClick((n) => window.__e2e.treeRow(n), row);
    await main.waitFor("the row menu", () => document.querySelector(".km-row-menu")?.matches(":popover-open"));
    await main.click(`.km-row-menu button:nth-child(${index + 1})`);
    await main.waitFor("the menu to close", () => !document.querySelector(".km-row-menu"));
  };
  await choose("beta", 1); // 문서 열기
  await X.waitDoc("beta.md", "read");

  await choose("alpha", 0); // 문서 고정
  await main.waitFor("alpha pinned", () => window.__kmShell.store().pinned.length === 1);
  // The 고정 section enters the sidebar and the rows move down: aim only once the layout has settled.
  await main.waitFor("the 고정 section", () => !!window.__e2e.sectionHead("pinned"));
  await sleep(300);
  await main.rightClick((n) => window.__e2e.treeRow(n), "alpha");
  await main.waitFor("the row menu", () => document.querySelector(".km-row-menu")?.matches(":popover-open"));
  assert.equal(await main.eval(() => document.querySelector(".km-row-menu button").textContent), tr("고정 해제"));
  await main.click(".km-row-menu button:nth-child(1)");
  await main.waitFor("alpha unpinned", () => window.__kmShell.store().pinned.length === 0);
  // The 고정 section leaves the sidebar and the rows move up: aim only once the layout has settled.
  await main.waitFor("the 고정 section gone", () => !window.__e2e.sectionHead("pinned"));
  await sleep(300);

  await choose("alpha", 3); // 경로 복사
  let n = await X.waitNotice("the copy notice");
  const alpha = path.join(fs.realpathSync.native(d.a), "alpha.md");
  if (n.text === tr("경로를 복사하지 못했습니다.")) console.log("    note: the clipboard refused the write in this session; the failure notice was shown");
  else assert.ok(n.ok && n.text.toLowerCase().includes(alpha.toLowerCase()), `copy notice: ${n.text}`);
  await X.dismissNotice();

  X.pick(null); // no archive folder yet: the dialog opens, and cancelling it archives nothing
  await choose("alpha", 2);
  await main.eval(() => window.__kmShell.idle().then(() => true));
  assert.equal(await X.notice(), null);
  assert.deepEqual(markdownFiles(d.archive), []);
  X.pick(d.archive);
  await choose("alpha", 2); // 보관
  n = await X.waitNotice("the archive notice");
  assert.ok(n.ok && n.text.startsWith(tr("보관 폴더로 복사했습니다: %@", "")), `archive notice: ${n.text}`);
  assert.deepEqual(markdownFiles(d.archive).map((f) => path.basename(f)), ["alpha.md"]);
  assert.ok(fs.existsSync(path.join(d.a, "alpha.md")), "보관 copies; the original stays");
  await X.dismissNotice();

  await choose("alpha", 5); // 이름 바꾸기
  await X.waitDoc("alpha.md", "edit");
  await main.waitFor("the title field focused", () => document.activeElement === document.querySelector("#bar .km-title"));
  await main.press("Escape");
  await X.settleDocument();
});

test("first", "bar.copy-archive", "경로 복사 and 보관 from the action bar act on the open Document", ["bar.copyPath", "bar.archive", "notice.dismiss"], async (X) => {
  const { main, tr, d } = X;
  await X.ensureDoc("beta");
  await X.act("copyPath");
  let n = await X.waitNotice("the copy notice");
  assert.ok(n.text === tr("경로를 복사하지 못했습니다.") || (n.ok && n.text.toLowerCase().includes("\\beta.md")), `copy notice: ${n.text}`);
  await X.dismissNotice();
  X.pick(d.archive); // if no archive folder is set yet, the prompt must not answer with the open Folder
  await X.act("archive");
  n = await X.waitNotice("the archive notice");
  assert.ok(n.ok, `archive notice: ${n.text}`);
  assert.ok(markdownFiles(d.archive).map((f) => path.basename(f)).includes("beta.md"));
  await X.dismissNotice();
  await X.noHangul(main, "#notice", "span");
});

test("first", "bar.reveal", "탐색기에서 열기 opens Explorer without an error notice", ["bar.reveal", "row.menu-reveal", "native.explorer"], async (X) => {
  await X.ensureDoc("beta");
  await X.act("reveal");
  await sleep(800);
  assert.equal(await X.notice(), null);
  await X.main.rightClick((n) => window.__e2e.treeRow(n), "alpha");
  await X.main.waitFor("the row menu", () => document.querySelector(".km-row-menu")?.matches(":popover-open"));
  await X.main.click(".km-row-menu button:nth-child(5)");
  await sleep(800);
  assert.equal(await X.notice(), null);
}, { external: true });

// ---- 문서 검색 ----

test("first", "search.field", "the magnifier shows the sidebar field; Return and its button open the sheet with the query", ["bar.search", "search.field", "search.field-go", "sheet.open"], async (X) => {
  const { main, tr } = X;
  await X.ensureDoc("alpha");
  await X.ensureSidebar();
  await main.click('#bar [data-slot="search"]');
  await main.waitFor("the field", () => !document.getElementById("sfield").hidden && document.activeElement === document.querySelector("#sfield input"));
  assert.equal((await X.slot("search")).pressed, "true");
  assert.equal(await main.eval(() => document.querySelector("#sfield input").placeholder), tr("문서 검색…"));
  await main.type("unique-gamma-token");
  await main.press("Enter");
  await main.waitFor("the sheet", () => window.__kmShell.sheet.isOpen && document.getElementById("app").inert);
  assert.equal(await main.eval(() => document.querySelector("#search-sheet .km-sheet-query").value), "unique-gamma-token");
  await main.waitUntil("one result", 15000, () => document.querySelector("#search-sheet .km-sheet-status").dataset.kind === "results" && document.querySelectorAll("#search-sheet .km-hit").length === 1);
  const hit = await main.eval(() => { const h = document.querySelector("#search-sheet .km-hit"); return { title: h.querySelector(".km-hit-title").textContent, path: h.querySelector(".km-hit-path").textContent, selected: h.getAttribute("aria-selected") }; });
  assert.equal(hit.title, "gamma");
  assert.ok(endsWithPath(hit.path, "sub\\gamma.md") && !/docs-a/i.test(hit.path), "the path is shown relative to the Folder");
  assert.equal(hit.selected, "true");
  assert.equal(await main.eval(() => document.querySelector("#search-sheet .km-sheet-status").textContent), tr("%lld개 결과", 1));
  await main.press("Enter");
  await X.waitDoc("gamma.md", "read");
  assert.deepEqual(await main.eval(() => [window.__kmShell.sheet.isOpen, document.getElementById("app").inert]), [false, false]);

  await main.click("#sfield button"); // the field's magnifier submits what the field holds
  await main.waitFor("the sheet from the field button", () => window.__kmShell.sheet.isOpen);
  assert.equal(await main.eval(() => document.querySelector("#search-sheet .km-sheet-query").value), "unique-gamma-token");
  await main.press("Escape");
  await main.waitFor("the sheet closed", () => !window.__kmShell.sheet.isOpen);
  await main.click('#bar [data-slot="search"]');
  await main.waitFor("the field hidden", () => document.getElementById("sfield").hidden);
  assert.equal((await X.slot("search")).pressed, "false");
});

test("first", "search.sheet", "the sheet: Ctrl+Shift+F, states, arrows, a clicked result, 닫기 and Escape", ["key.searchFolder", "sheet.query", "sheet.results", "sheet.close", "sheet.keys", "key.escape"], async (X) => {
  const { main, tr } = X;
  await X.ensureDoc("alpha");
  const kind = () => main.eval(() => document.querySelector("#search-sheet .km-sheet-status").dataset.kind);
  const setQuery = async (q) => {
    await main.eval(() => { const i = document.querySelector("#search-sheet .km-sheet-query"); i.focus(); i.select(); });
    if (q) await main.type(q); else await main.eval(() => window.__e2e.set(document.querySelector("#search-sheet .km-sheet-query"), "", "input"));
  };
  await main.press("Ctrl+Shift+KeyF");
  await main.waitFor("the sheet", () => window.__kmShell.sheet.isOpen && document.activeElement === document.querySelector("#search-sheet .km-sheet-query"));
  await setQuery("");
  await main.waitFor("idle", () => document.querySelector("#search-sheet .km-sheet-status").dataset.kind === "idle");
  assert.equal(await main.eval(() => document.querySelector("#search-sheet .km-sheet-status").textContent), tr("검색어를 입력하세요."));
  await X.noHangul(main, "#search-sheet", USER_TEXT);
  await main.press("Ctrl+KeyF"); // modal: nothing behind the sheet reacts
  await main.press("Ctrl+KeyE");
  await sleep(150);
  assert.deepEqual([(await X.snap()).find, (await X.snap()).mode], [false, "read"], "shell shortcuts are off while the sheet is up");

  await setQuery("zz-no-such-text-zz");
  await main.waitUntil("no match", 15000, () => document.querySelector("#search-sheet .km-sheet-status").dataset.kind === "none");
  assert.equal(await main.eval(() => document.querySelector("#search-sheet .km-sheet-status").textContent), tr("일치하는 문서가 없습니다."));
  await X.noHangul(main, "#search-sheet", USER_TEXT);
  await setQuery("body");
  await main.waitUntil("several results", 15000, () => document.querySelector("#search-sheet .km-sheet-status").dataset.kind === "results" && document.querySelectorAll("#search-sheet .km-hit").length >= 3);
  assert.equal(await kind(), "results");
  const selected = () => main.eval(() => window.__e2e.all("#search-sheet .km-hit").findIndex((h) => h.getAttribute("aria-selected") === "true"));
  assert.equal(await selected(), 0);
  await main.press("ArrowDown");
  assert.equal(await selected(), 1);
  await main.press("ArrowDown");
  await main.press("ArrowUp");
  assert.equal(await selected(), 1);
  await main.press("ArrowUp");
  await main.press("ArrowUp");
  assert.equal(await selected(), 0, "the selection stops at the first result");
  await X.noHangul(main, "#search-sheet", USER_TEXT);

  await main.click("#search-sheet .km-sheet-head .km-action"); // 닫기
  await main.waitFor("the sheet closed by 닫기", () => !window.__kmShell.sheet.isOpen && !document.getElementById("app").inert);
  assert.ok(endsWithPath((await X.snap()).path, "\\alpha.md"));
  await main.press("Ctrl+Shift+KeyF");
  await main.waitUntil("the sheet again, searched at once", 15000, () => window.__kmShell.sheet.isOpen && document.querySelectorAll("#search-sheet .km-hit").length >= 3);
  assert.equal(await main.eval(() => document.querySelector("#search-sheet .km-sheet-query").value), "body", "the query is remembered");
  const target = await main.eval(() => window.__e2e.all("#search-sheet .km-hit .km-hit-title").map((t) => t.textContent).find((t) => t === "delta") ?? null);
  assert.equal(target, "delta", "a nested Document is found");
  await main.click(() => window.__e2e.all("#search-sheet .km-hit").find((h) => h.querySelector(".km-hit-title").textContent === "delta"));
  await X.waitDoc("delta.md", "read");
  assert.equal((await X.snap()).sheet, false);
});

// ---- sidebar ----

test("first", "sidebar.toggle", "the sidebar button hides and shows the sidebar; the magnifier reveals a hidden one", ["bar.sidebar", "bar.search"], async (X) => {
  const { main, tr } = X;
  await X.ensureDoc("alpha");
  await X.ensureSidebar();
  assert.deepEqual([(await X.slot("sidebar")).label, (await X.slot("sidebar")).pressed], [tr("사이드바 숨기기"), "true"]);
  await main.click('#bar [data-slot="sidebar"]');
  await main.waitFor("the sidebar hidden", () => document.getElementById("body").classList.contains("sidebar-hidden") && document.querySelector("#bar .km-folder-ctl").hidden);
  assert.deepEqual([(await X.slot("sidebar")).label, (await X.slot("sidebar")).pressed], [tr("사이드바 보기"), "false"]);
  assert.equal(await main.eval(() => getComputedStyle(document.documentElement).getPropertyValue("--km-sidebar-w").trim()), "0px");
  await main.click('#bar [data-slot="search"]');
  await main.waitFor("sidebar and field revealed", () => !document.getElementById("body").classList.contains("sidebar-hidden") && !document.getElementById("sfield").hidden);
  await main.click('#bar [data-slot="search"]');
  await main.waitFor("the field hidden", () => document.getElementById("sfield").hidden);
  assert.equal((await X.snap()).sidebar.shown, true);
});

test("first", "sidebar.divider", "dragging the divider resizes the sidebar within its limits; a double-click resets it", ["sidebar.divider"], async (X) => {
  const { main } = X;
  await X.ensureFolder(X.d.a);
  await X.ensureSidebar();
  const tokens = await main.eval(() => {
    const n = (v) => parseFloat(getComputedStyle(document.documentElement).getPropertyValue(v));
    return { min: n("--km-sidebar-min"), ideal: n("--km-sidebar-ideal"), max: n("--km-sidebar-max") };
  });
  const before = (await X.snap()).sidebar.width;
  await main.dragBy("#divider", 40);
  await main.waitFor("a wider sidebar", (w) => window.__kmShell.sidebar().width > w && !document.getElementById("divider").classList.contains("drag"), before);
  const wide = (await X.snap()).sidebar.width;
  assert.ok(wide <= tokens.max && Math.abs(wide - (before + 40)) <= 12, `width ${before} -> ${wide}`);
  assert.equal(await main.eval(() => getComputedStyle(document.documentElement).getPropertyValue("--km-sidebar-w").trim()), `${wide}px`);
  await X.savedPrefs("the dragged width", (s) => s.sidebarWidth === wide);
  await main.dragBy("#divider", 0, 2); // far past the minimum
  await main.waitFor("the minimum width", (min) => window.__kmShell.sidebar().width === min, tokens.min);
  await main.doubleClick("#divider");
  await main.waitFor("the default width", (w) => window.__kmShell.sidebar().width === w, tokens.ideal);
  await X.savedPrefs("the default width", (s) => s.sidebarWidth === tokens.ideal);
});

// ---- zoom ----

test("first", "zoom.keys", "Ctrl with = / + / - / 0 zooms the Document and remembers the level", ["key.zoomIn", "key.zoomOut", "key.actualSize"], async (X) => {
  const { main } = X;
  await X.ensureDoc("alpha");
  const zoom = () => main.eval(() => ({ level: window.__kmShell.zoom(), transform: document.getElementById("doc").style.transform, stored: localStorage.getItem("kissmark.documentZoom") }));
  await main.press("Ctrl+Digit0");
  await main.press("Ctrl+Equal");
  assert.deepEqual(await zoom(), { level: 1.15, transform: "scale(1.15)", stored: "1.15" });
  await main.press("Ctrl+NumpadAdd");
  assert.equal((await zoom()).level, 1.25);
  await main.press("Ctrl+Shift+Equal");
  assert.equal((await zoom()).level, 1.5);
  await main.press("Ctrl+Minus");
  assert.equal((await zoom()).level, 1.25);
  await main.press("Ctrl+NumpadSubtract");
  assert.equal((await zoom()).level, 1.15);
  await main.eval(() => document.getElementById("doc").contentWindow.focus()); // the same keys from inside the editor frame
  await main.press("Ctrl+Equal");
  assert.equal((await zoom()).level, 1.25, "zoom keys work while the editor has the focus");
  await main.press("Ctrl+Digit0");
  assert.deepEqual(await zoom(), { level: 1, transform: "none", stored: "1" });
  await main.press("Ctrl+Numpad0");
  assert.equal((await zoom()).level, 1);
});

// ---- new Document, Draft decisions ----

test("first", "new.button", "새 문서 starts a Draft in Edit Mode with the title selected; 저장 creates the file", ["bar.new", "key.save", "bar.title"], async (X) => {
  const { main, tr, d } = X;
  await X.ensureDoc("alpha");
  await main.eval(() => window.__kmShell.idle().then(() => true)); // nothing queued may land on the Draft
  await X.newDraft(() => main.click('#bar [data-slot="new"]'));
  const ui = await main.eval(() => ({ title: document.querySelector("#bar .km-title").value, focus: document.activeElement === document.querySelector("#bar .km-title"), readOnly: document.querySelector("#bar .km-title").readOnly }));
  assert.deepEqual(ui, { title: tr("제목 없음"), focus: true, readOnly: false });
  for (const [id, off] of [["copyPath", true], ["reveal", true], ["pin", true], ["archive", false], ["close", false], ["mode", false]]) {
    assert.equal((await X.slot(id)).disabled, off, `${id} on a Draft`);
  }
  await main.type("e2e-new");
  await main.press("Enter");
  await main.waitFor("the Draft title", () => window.__kmShell.session().title === "e2e-new");
  await X.typeDraft("draft body e2e");
  await main.press("Ctrl+KeyS");
  await X.waitDoc("e2e-new.md", "read");
  assert.ok(fs.readFileSync(path.join(d.a, "e2e-new.md"), "utf8").includes("draft body e2e"));
  await main.waitFor("the new row", () => window.__e2e.treeRow("e2e-new")?.getAttribute("aria-selected") === "true");
  assert.equal((await X.slot("copyPath")).disabled, false);
});

test("first", "new.shortcut-empty-draft", "Ctrl+N starts a Draft; an empty Draft is left without a question", ["key.newDocument", "bar.close"], async (X) => {
  const { main } = X;
  await X.ensureDoc("alpha");
  await X.newDraft(() => main.press("Ctrl+KeyN"));
  await X.act("close");
  await main.waitFor("no Document", () => !window.__kmShell.session());
  assert.equal((await X.dialog()).open, false);
  assert.equal(await main.eval(() => document.getElementById("empty").dataset.action), "new");
});

test("first", "new.typing-immediately", "typing right after Ctrl+N in a large Folder keeps the text in the new Draft title", ["key.newDocument", "bar.title"], async (X) => {
  const { main } = X;
  const bigDir = path.join(X.d.root, "fixtures", "big-new-draft");
  const sourceFile = path.join(bigDir, "source.md");
  fs.mkdirSync(bigDir, { recursive: true });
  fs.writeFileSync(sourceFile, "# Source\n\noriginal source body\n");
  for (let i = 0; i < 3000; i++) fs.writeFileSync(path.join(bigDir, `item-${String(i).padStart(4, "0")}.md`), `# ${i}\n`);
  try {
    await X.ensureFolder(bigDir);
    await X.openDoc("source");
    await main.eval(() => window.__kmShell.idle().then(() => true));
    const bytesBefore = fs.readFileSync(sourceFile);
    await main.eval(() => { window.__e2ePrevDoc = document.getElementById("doc").contentDocument; return true; });
    await main.press("Ctrl+KeyN");
    const atDraft = await main.eval(() => new Promise((resolve, reject) => {
      const start = performance.now(), ch = new MessageChannel();
      ch.port1.onmessage = () => {
        if (window.__kmShell.session()?.path === null) {
          resolve({ selected: document.querySelectorAll('#tree .km-row[aria-selected="true"]').length });
        } else if (performance.now() - start > 5000) {
          reject(new Error("timed out waiting for Draft session"));
        } else {
          ch.port2.postMessage(0);
        }
      };
      ch.port2.postMessage(0);
    }));
    await main.type("hello-draft");
    await main.waitUntil("the Draft editor", 15000, () => {
      const k = window.__kmShell;
      return k.session()?.path === null && k.mode() === "edit" && k.bridge.isReady && document.getElementById("doc").contentDocument !== window.__e2ePrevDoc;
    });
    await main.eval(() => window.__kmShell.idle().then(() => true));
    const after = await main.eval(() => {
      const title = document.querySelector("#bar .km-title");
      const k = window.__kmShell;
      return {
        title: title.value,
        focused: document.activeElement === title,
        readOnly: title.readOnly,
        text: k.session()?.text ?? "",
        editor: k.surface.editor?.getMarkdown() ?? "",
        selected: document.querySelectorAll('#tree .km-row[aria-selected="true"]').length,
      };
    });
    assert.equal(after.title, "hello-draft", "text typed right after Ctrl+N stays in the title field");
    assert.equal(after.focused, true, "the title field keeps focus after the tree finishes reloading");
    assert.equal(after.readOnly, false);
    assert.equal(atDraft.selected, 0, "the previous tree row is deselected immediately");
    assert.equal(after.selected, 0);
    assert.equal(Buffer.compare(bytesBefore, fs.readFileSync(sourceFile)), 0, "the previous Document file is unchanged byte for byte");
    assert.ok(!after.text.includes("original source body") && !after.editor.includes("original source body"), "previous Document text did not leak into the Draft");
  } finally {
    await X.settleDocument();
    await X.ensureFolder(X.d.a);
    fs.rmSync(bigDir, { recursive: true, force: true });
  }
});

test("first", "new.typing-list-fail", "Ctrl+N keeps the new Draft and typed text when reloading the Folder list fails", ["key.newDocument", "bar.title"], async (X) => {
  const { main, tr } = X;
  const dir = path.join(X.d.root, "fixtures", "list-fail-src");
  const moved = path.join(X.d.root, "fixtures", "list-fail-moved");
  fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(moved, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "doc.md"), "# Doc\n\nbody\n");
  try {
    await X.ensureFolder(dir);
    await X.openDoc("doc");
    await main.eval(() => window.__kmShell.idle().then(() => true));
    fs.renameSync(dir, moved);
    await main.eval(() => { window.__e2ePrevDoc = document.getElementById("doc").contentDocument; return true; });
    await main.press("Ctrl+KeyN");
    await main.eval(() => new Promise((resolve, reject) => {
      const start = performance.now(), ch = new MessageChannel();
      ch.port1.onmessage = () => {
        if (window.__kmShell.session()?.path === null) resolve(true);
        else if (performance.now() - start > 5000) reject(new Error("timed out waiting for Draft"));
        else ch.port2.postMessage(0);
      };
      ch.port2.postMessage(0);
    }));
    await main.type("survived-list-fail");
    await main.waitUntil("Draft editor after list failure", 15000, () => {
      const k = window.__kmShell;
      return k.session()?.path === null && k.mode() === "edit" && k.bridge.isReady && document.getElementById("doc").contentDocument !== window.__e2ePrevDoc;
    });
    await main.eval(() => window.__kmShell.idle().then(() => true));
    const after = await main.eval(() => {
      const title = document.querySelector("#bar .km-title");
      const errRow = document.querySelector("#tree .km-row.error .km-name");
      return {
        isDraft: window.__kmShell.session()?.path === null,
        title: title.value,
        focused: document.activeElement === title,
        errText: errRow?.textContent ?? null,
        emptyHidden: document.getElementById("empty").hidden,
        blocked: document.getElementById("doc").classList.contains("draft-loading"),
      };
    });
    assert.equal(after.isDraft, true, "new Draft stays open when listDir fails");
    assert.equal(after.title, "survived-list-fail", "typed text survives listDir failure");
    assert.equal(after.focused, true, "title field keeps focus after listDir failure");
    assert.equal(after.errText, tr("열 수 없는 위치입니다"), "sidebar shows the list error row");
    assert.equal(after.emptyHidden, true, "empty state stays hidden while Draft is open");
    assert.equal(after.blocked, false, "body click guard clears after editor is ready even when listDir fails");
  } finally {
    await X.settleDocument();
    await X.ensureFolder(X.d.a);
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(moved, { recursive: true, force: true });
  }
});

/** Wraps window.__kissmarkReceive in the shell to hold only the new frame's ready (and any signals from that new
 *  frame that follow it) until release() is called. Outgoing-frame signals and injected stale signals pass straight
 *  through to the real handler so the product's retiring-frame filter is still exercised. */
async function holdNewFrameReady(main) {
  await main.eval(() => {
    const f = document.getElementById("doc");
    const prevDoc = f.contentDocument;
    const orig = window.__kissmarkReceive;
    const held = [];
    let holding = false;
    window.__e2ePrevDoc = prevDoc;
    const wrapped = (m) => {
      const realmObject = f.contentWindow?.Object;
      const fromNewFrame = !!realmObject && (m instanceof realmObject) && f.contentDocument !== prevDoc;
      if (fromNewFrame && (holding || m?.type === "ready")) {
        holding = true;
        held.push(m);
        return;
      }
      return orig(m);
    };
    window.__e2eReleaseReady = () => {
      if (window.__kissmarkReceive === wrapped) window.__kissmarkReceive = orig;
      const queued = held.splice(0);
      for (const m of queued) orig(m);
      return queued.length;
    };
    window.__kissmarkReceive = wrapped;
    return true;
  });
  return () => main.eval(() => window.__e2eReleaseReady?.() ?? 0);
}

test("first", "new.typing-click-body", "clicking the body right after Ctrl+N keeps typing in the title until the editor is ready, then body clicks edit the body", ["key.newDocument", "bar.title"], async (X) => {
  const { main } = X;
  const bigDir = path.join(X.d.root, "fixtures", "big-new-draft-click");
  const sourceFile = path.join(bigDir, "source.md");
  fs.mkdirSync(bigDir, { recursive: true });
  fs.writeFileSync(sourceFile, "# Source\n\noriginal source body\n");
  for (let i = 0; i < 3000; i++) fs.writeFileSync(path.join(bigDir, `item-${String(i).padStart(4, "0")}.md`), `# ${i}\n`);
  let release = async () => {};
  try {
    await X.ensureFolder(bigDir);
    await X.openDoc("source");
    await main.eval(() => window.__kmShell.idle().then(() => true));
    release = await holdNewFrameReady(main);
    await main.press("Ctrl+KeyN");
    await main.eval(() => new Promise((resolve, reject) => {
      const start = performance.now(), ch = new MessageChannel();
      ch.port1.onmessage = () => {
        if (window.__kmShell.session()?.path === null) resolve(true);
        else if (performance.now() - start > 5000) reject(new Error("timed out waiting for Draft session"));
        else ch.port2.postMessage(0);
      };
      ch.port2.postMessage(0);
    }));
    await main.click("#doc");
    await main.type("title-kept");
    const beforeRelease = await main.eval(() => ({
      draftLoading: document.getElementById("doc").classList.contains("draft-loading"),
      ready: window.__kmShell.bridge.isReady,
      errorHidden: document.getElementById("doc-error").hidden,
    }));
    await release();
    await main.waitUntil("the Draft editor", 15000, () => {
      const k = window.__kmShell;
      return k.session()?.path === null && k.mode() === "edit" && k.bridge.isReady && document.getElementById("doc").contentDocument !== window.__e2ePrevDoc;
    });
    await main.eval(() => window.__kmShell.idle().then(() => true));
    const afterTitle = await main.eval(() => {
      const title = document.querySelector("#bar .km-title");
      return { title: title.value, focused: document.activeElement === title, blocked: document.getElementById("doc").classList.contains("draft-loading") };
    });
    assert.equal(beforeRelease.errorHidden, true, "ready timeout did not fire while holding ready");
    assert.equal(beforeRelease.ready, false, "the editor was still not ready right after click and typing");
    assert.equal(afterTitle.title, "title-kept", "clicking the body before the editor is ready keeps typed text in the title field");
    assert.equal(beforeRelease.draftLoading, true, "draft-loading remained active right after click and typing");
    assert.equal(afterTitle.focused, true, "the title field keeps focus after clicking the loading body");
    assert.equal(afterTitle.blocked, false, "the body click guard clears once the editor is ready");
    await X.focusEditor();
    await main.type("body-works");
    await main.waitUntil("the Draft body text", 5000, () => window.__kmShell.session()?.text.includes("body-works"));
    await main.eval(() => window.__kmShell.idle().then(() => true));
    await main.press("Ctrl+KeyS");
    await X.waitDoc("title-kept.md", "read");
    const savedFile = path.join(bigDir, "title-kept.md");
    assert.equal(fs.existsSync(savedFile), true, "saving the Draft creates the file with the typed title");
    assert.ok(fs.readFileSync(savedFile, "utf8").includes("body-works"), "saved file holds the body text");
  } finally {
    await release().catch(() => {});
    await X.settleDocument();
    await X.ensureFolder(X.d.a);
    fs.rmSync(bigDir, { recursive: true, force: true });
  }
});

test("first", "new.typing-after-error", "Ctrl+N hides a previous error or timeout overlay so clicking the loading body keeps title focus (injected error/timeout)", ["key.newDocument", "bar.title"], async (X) => {
  const { main } = X;
  const bigDir = path.join(X.d.root, "fixtures", "big-new-draft-err");
  fs.mkdirSync(bigDir, { recursive: true });
  fs.writeFileSync(path.join(bigDir, "source.md"), "# Source\n\noriginal source body\n");
  for (let i = 0; i < 3000; i++) fs.writeFileSync(path.join(bigDir, `item-${String(i).padStart(4, "0")}.md`), `# ${i}\n`);
  let release = async () => {};
  try {
    await X.ensureFolder(bigDir);
    for (const [kind, typed] of [["error", "after-err"], ["timeout", "after-timeout"]]) {
      await X.settleDocument();
      if (!endsWithPath((await X.snap()).path, "\\source.md")) await X.openDoc("source");
      await main.eval(() => window.__kmShell.idle().then(() => true));
      if (kind === "error") {
        // Injected editor error created in the current iframe's realm without eval (CSP script-src 'self').
        await main.eval(() => {
          const msg = document.getElementById("doc").contentWindow.JSON.parse('{"type":"error","message":"injected-prev-error"}');
          window.__kissmarkReceive(msg);
          return true;
        });
      } else {
        // Injected ready timeout on the previous Document.
        await main.eval(() => {
          window.__kmShell.bridge.didStartLoading();
          window.__kmShell.bridge.readyTimedOut();
          return true;
        });
      }
      await main.waitFor(`${kind} overlay shown`, () => !document.getElementById("doc-error").hidden);
      release = await holdNewFrameReady(main);
      await main.press("Ctrl+KeyN");
      await main.eval(() => new Promise((resolve, reject) => {
        const start = performance.now(), ch = new MessageChannel();
        ch.port1.onmessage = () => {
          if (window.__kmShell.session()?.path === null) resolve(true);
          else if (performance.now() - start > 5000) reject(new Error("timed out waiting for Draft session"));
          else ch.port2.postMessage(0);
        };
        ch.port2.postMessage(0);
      }));
      await main.click(() => {
        const r = document.getElementById("doc").getBoundingClientRect();
        return document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      });
      await main.type(typed);
      const beforeRelease = await main.eval(() => ({
        errorHidden: document.getElementById("doc-error").hidden,
        draftLoading: document.getElementById("doc").classList.contains("draft-loading"),
        ready: window.__kmShell.bridge.isReady,
      }));
      await release();
      await main.waitUntil(`${kind}: Draft editor ready`, 15000, () => {
        const k = window.__kmShell;
        return k.session()?.path === null && k.mode() === "edit" && k.bridge.isReady && document.getElementById("doc").contentDocument !== window.__e2ePrevDoc;
      });
      await main.eval(() => window.__kmShell.idle().then(() => true));
      const after = await main.eval(() => {
        const title = document.querySelector("#bar .km-title");
        return {
          title: title.value,
          focused: document.activeElement === title,
          errorHidden: document.getElementById("doc-error").hidden,
          blocked: document.getElementById("doc").classList.contains("draft-loading"),
        };
      });
      assert.equal(beforeRelease.ready, false, `${kind}: editor was still not ready right after click and typing`);
      assert.equal(beforeRelease.draftLoading, true, `${kind}: draft-loading remained active right after click and typing`);
      assert.equal(beforeRelease.errorHidden, true, `${kind}: error overlay was hidden and did not time out while holding ready`);
      assert.equal(after.title, typed, `${kind}: text typed after clicking loading body stays in the title field`);
      assert.equal(after.focused, true, `${kind}: title field keeps focus`);
      assert.equal(after.errorHidden, true, `${kind}: error overlay remains hidden`);
      assert.equal(after.blocked, false, `${kind}: draft-loading clears after ready`);
    }
  } finally {
    await release().catch(() => {});
    await X.settleDocument();
    await X.ensureFolder(X.d.a);
    fs.rmSync(bigDir, { recursive: true, force: true });
  }
});

test("first", "new.typing-stale-signals", "late error and change from the outgoing iframe do not unblock or corrupt the new Draft (injected signals)", ["key.newDocument", "bar.title"], async (X) => {
  const { main } = X;
  const bigDir = path.join(X.d.root, "fixtures", "big-new-draft-stale");
  fs.mkdirSync(bigDir, { recursive: true });
  fs.writeFileSync(path.join(bigDir, "source.md"), "# Source\n\noriginal source body\n");
  for (let i = 0; i < 3000; i++) fs.writeFileSync(path.join(bigDir, `item-${String(i).padStart(4, "0")}.md`), `# ${i}\n`);
  let release = async () => {};
  try {
    await X.ensureFolder(bigDir);
    await X.openDoc("source");
    await main.eval(() => window.__kmShell.idle().then(() => true));
    // Construct stale error and change objects in the outgoing iframe's realm without eval (CSP script-src 'self').
    await main.eval(() => {
      const f = document.getElementById("doc");
      window.__e2eStaleErr = f.contentWindow.JSON.parse('{"type":"error","message":"injected-stale-error"}');
      window.__e2eStaleChange = f.contentWindow.JSON.parse('{"type":"change","markdown":"STALE-OLD-BODY","final":false}');
      return true;
    });
    release = await holdNewFrameReady(main);
    await main.press("Ctrl+KeyN");
    const duringLoad = await main.eval(() => new Promise((resolve, reject) => {
      const start = performance.now(), ch = new MessageChannel();
      ch.port1.onmessage = () => {
        if (window.__kmShell.session()?.path === null) {
          window.__kissmarkReceive(window.__e2eStaleErr);
          window.__kissmarkReceive(window.__e2eStaleChange);
          resolve({
            draftLoading: document.getElementById("doc").classList.contains("draft-loading"),
            errorHidden: document.getElementById("doc-error").hidden,
            text: window.__kmShell.session()?.text ?? "",
            ready: window.__kmShell.bridge.isReady,
          });
        } else if (performance.now() - start > 5000) reject(new Error("timed out waiting for Draft session"));
        else ch.port2.postMessage(0);
      };
      ch.port2.postMessage(0);
    }));
    await main.click(() => {
      const r = document.getElementById("doc").getBoundingClientRect();
      return document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    });
    await main.type("stale-ignored");
    const beforeRelease = await main.eval(() => ({
      draftLoading: document.getElementById("doc").classList.contains("draft-loading"),
      ready: window.__kmShell.bridge.isReady,
      errorHidden: document.getElementById("doc-error").hidden,
    }));
    await release();
    await main.waitUntil("Draft editor ready", 15000, () => {
      const k = window.__kmShell;
      return k.session()?.path === null && k.mode() === "edit" && k.bridge.isReady && document.getElementById("doc").contentDocument !== window.__e2ePrevDoc;
    });
    await main.eval(() => window.__kmShell.idle().then(() => true));
    const after = await main.eval(() => {
      const title = document.querySelector("#bar .km-title");
      const k = window.__kmShell;
      return {
        title: title.value,
        focused: document.activeElement === title,
        text: k.session()?.text ?? "",
        editor: k.surface.editor?.getMarkdown() ?? "",
        errorHidden: document.getElementById("doc-error").hidden,
        blocked: document.getElementById("doc").classList.contains("draft-loading"),
      };
    });
    assert.equal(duringLoad.draftLoading, true, "stale error from outgoing frame does not clear draft-loading");
    assert.equal(duringLoad.errorHidden, true, "stale error from outgoing frame does not show #doc-error");
    assert.equal(duringLoad.text, "", "stale change from outgoing frame does not enter the new Draft body");
    assert.equal(duringLoad.ready, false);
    assert.equal(beforeRelease.ready, false, "editor was still not ready right after click and typing");
    assert.equal(beforeRelease.draftLoading, true, "draft-loading remained active right after click and typing");
    assert.equal(beforeRelease.errorHidden, true, "ready timeout did not fire while holding ready");
    assert.equal(after.title, "stale-ignored", "title keeps typed text after stale signals and body click");
    assert.equal(after.focused, true);
    assert.equal(after.errorHidden, true);
    assert.equal(after.blocked, false);
    assert.ok(!after.text.includes("STALE-OLD-BODY") && !after.editor.includes("STALE-OLD-BODY"), "stale body text never entered the Draft");
  } finally {
    await release().catch(() => {});
    await X.settleDocument();
    await X.ensureFolder(X.d.a);
    fs.rmSync(bigDir, { recursive: true, force: true });
  }
});

test("first", "new.early-typing-ctrln", "Ctrl+N accepts typing immediately while closeDocument is in flight, on close failure, and at 0ms", ["key.newDocument", "bar.title"], async (X) => {
  const { main } = X;
  const bigDir = path.join(X.d.root, "fixtures", "big-early-ctrln");
  const sourceFile = path.join(bigDir, "source.md");
  fs.mkdirSync(bigDir, { recursive: true });
  fs.writeFileSync(sourceFile, "# Source\n\noriginal source body\n");
  for (let i = 0; i < 3000; i++) fs.writeFileSync(path.join(bigDir, `item-${String(i).padStart(4, "0")}.md`), `# ${i}\n`);
  try {
    await X.ensureFolder(bigDir);
    await X.openDoc("source");
    await main.eval(() => window.__kmShell.idle().then(() => true));

    // 1) Deterministic gate: hold ipc.closeDocument() across Ctrl+N + typing + queued Ctrl+S.
    const bytesBeforeHeld = fs.readFileSync(sourceFile);
    await main.eval(() => {
      const ipc = window.__kmShell.ipc;
      window.__e2eOrigClose = ipc.closeDocument;
      window.__e2eOrigCreate = ipc.createDocument;
      window.__e2eOrder = [];
      let releaseClose;
      const closeGate = new Promise((r) => { releaseClose = r; });
      window.__e2eReleaseClose = releaseClose;
      ipc.closeDocument = async (...a) => {
        window.__e2eOrder.push("close-start");
        await closeGate;
        const res = await window.__e2eOrigClose(...a);
        window.__e2eOrder.push("close-done");
        return res;
      };
      ipc.createDocument = async (...a) => {
        window.__e2eOrder.push("create-start");
        return await window.__e2eOrigCreate(...a);
      };
      return true;
    });
    try {
      await main.press("Ctrl+KeyN");
      await main.type("held-close");
      const whileHeld = await main.eval(() => {
        const title = document.querySelector("#bar .km-title");
        return {
          title: title.value,
          focused: document.activeElement === title,
          order: [...(window.__e2eOrder ?? [])],
        };
      });
      assert.equal(whileHeld.title, "held-close", "typing immediately after Ctrl+N lands in the title while closeDocument is still pending");
      assert.equal(whileHeld.focused, true, "title field is already focused while closeDocument is pending");
      assert.deepEqual(whileHeld.order, ["close-start"], "closeDocument started and is still held");

      // Queue Ctrl+S while closeDocument is still held: createDocument must wait until closeDocument completes.
      await main.press("Ctrl+KeyS");
      await main.eval(() => { window.__e2eReleaseClose(); return true; });
      await X.waitDoc("held-close.md", "read");
      await main.eval(() => window.__kmShell.idle().then(() => true));
      const orderAfter = await main.eval(() => [...(window.__e2eOrder ?? [])]);
      assert.deepEqual(orderAfter, ["close-start", "close-done", "create-start"], "closeDocument finishes before queued createDocument");
      assert.equal(fs.existsSync(path.join(bigDir, "held-close.md")), true);
      assert.equal(Buffer.compare(bytesBeforeHeld, fs.readFileSync(sourceFile)), 0, "source.md bytes unchanged");
    } finally {
      await main.eval(() => {
        window.__e2eReleaseClose?.();
        if (window.__e2eOrigClose) window.__kmShell.ipc.closeDocument = window.__e2eOrigClose;
        if (window.__e2eOrigCreate) window.__kmShell.ipc.createDocument = window.__e2eOrigCreate;
        return true;
      }).catch(() => {});
    }

    // 2) closeDocument failure: Draft, typed text, save, and subsequent open still succeed.
    await X.openDoc("source");
    await main.eval(() => window.__kmShell.idle().then(() => true));
    await main.eval(() => {
      const ipc = window.__kmShell.ipc;
      window.__e2eOrigCloseFail = ipc.closeDocument;
      ipc.closeDocument = async () => { throw new Error("injected closeDocument failure"); };
      return true;
    });
    try {
      await main.eval(() => { window.__e2ePrevDoc = document.getElementById("doc").contentDocument; return true; });
      await main.press("Ctrl+KeyN");
      await main.type("after-close-fail");
      await main.waitUntil("Draft editor after close failure", 15000, () => {
        const k = window.__kmShell;
        return k.session()?.path === null && k.mode() === "edit" && k.bridge.isReady && document.getElementById("doc").contentDocument !== window.__e2ePrevDoc;
      });
      await main.eval(() => window.__kmShell.idle().then(() => true));
      const failTitle = await main.eval(() => document.querySelector("#bar .km-title").value);
      assert.equal(failTitle, "after-close-fail", "Draft keeps typed title even when closeDocument rejects");
      await main.press("Ctrl+KeyS");
      await X.waitDoc("after-close-fail.md", "read");
      await X.openDoc("source");
      await X.waitDoc("source.md", "read");
    } finally {
      await main.eval(() => {
        if (window.__e2eOrigCloseFail) window.__kmShell.ipc.closeDocument = window.__e2eOrigCloseFail;
        return true;
      }).catch(() => {});
    }

    // 3) Unheld 0ms typing right after Ctrl+N (10 runs from Read Mode, 5 runs from clean Edit Mode).
    for (const [modeName, count] of [["read", 10], ["editClean", 5]]) {
      const lost = []; // the titles that came out instead
      let oldChanged = 0;
      for (let i = 0; i < count; i++) {
        const token = `zero-${modeName}-${i}`;
        await X.settleDocument();
        if (!endsWithPath((await X.snap()).path, "\\source.md")) await X.openDoc("source");
        await main.eval(() => window.__kmShell.idle().then(() => true));
        if (modeName === "editClean") {
          await X.act("mode");
          await X.waitMode("edit");
          await X.focusEditor();
        }
        const bytesBefore = fs.readFileSync(sourceFile);
        await main.eval(() => { window.__e2ePrevDoc = document.getElementById("doc").contentDocument; return true; });
        await main.press("Ctrl+KeyN");
        await main.type(token);
        await main.waitUntil("Draft editor ready (0ms)", 15000, () => {
          const k = window.__kmShell;
          return k.session()?.path === null && k.mode() === "edit" && k.bridge.isReady && document.getElementById("doc").contentDocument !== window.__e2ePrevDoc;
        });
        await main.eval(() => window.__kmShell.idle().then(() => true));
        const r = await main.eval(() => ({ title: document.querySelector("#bar .km-title").value }));
        if (Buffer.compare(bytesBefore, fs.readFileSync(sourceFile)) !== 0) oldChanged++;
        if (r.title !== token) lost.push(r.title);
      }
      assert.deepEqual({ lost, oldChanged }, { lost: [], oldChanged: 0 }, `0ms Ctrl+N typing from ${modeName}: ${JSON.stringify({ lost, oldChanged })}`);
    }
  } finally {
    await X.settleDocument();
    await X.ensureFolder(X.d.a);
    fs.rmSync(bigDir, { recursive: true, force: true });
  }
});

test("first", "new.early-typing-refresh", "Ctrl+N accepts typing at once while the review poll waits for Rust", ["key.newDocument", "bar.title"], async (X) => {
  const { main } = X;
  await X.ensureDoc("alpha");
  const file = path.join(X.d.a, "alpha.md");
  const bytes = fs.readFileSync(file);
  await main.eval(() => {
    const tauri = window.__TAURI__, orig = tauri.core.invoke; // `core` is frozen, the global is not
    const poll = window.__e2ePoll = { hold: false, release: null, restore() { window.__TAURI__ = tauri; this.release?.(); } };
    window.__TAURI__ = { ...tauri, core: { ...tauri.core, invoke(cmd, ...rest) {
      if (cmd !== "review_refresh" || !poll.hold) return orig(cmd, ...rest);
      poll.hold = false;
      return new Promise((r) => { poll.release = r; }).then(() => orig(cmd, ...rest));
    } } };
    return true;
  });
  try {
    for (const mode of ["read", "edit"]) {
      await X.ensureDoc("alpha");
      if (mode === "edit") {
        await X.act("mode");
        await X.waitMode("edit");
        await X.focusEditor();
      }
      await main.eval(() => { Object.assign(window.__e2ePoll, { hold: true, release: null }); return true; });
      await main.waitFor("a review_refresh without its answer", () => !!window.__e2ePoll.release); // polled every second
      await main.press("Ctrl+KeyN");
      await main.type(`poll-${mode}`);
      const now = await main.eval(() => ({ draft: window.__kmShell.session()?.path === null, title: document.querySelector("#bar .km-title").value }));
      assert.deepEqual(now, { draft: true, title: `poll-${mode}` }, `${mode}: the Draft is there before the answer`);
      await main.eval(() => { window.__e2ePoll.release(); return window.__kmShell.idle().then(() => true); });
      assert.equal(await main.eval(() => document.querySelector("#bar .km-title").value), `poll-${mode}`, `${mode}: the answer changes nothing`);
      await X.settleDocument();
    }
    assert.equal(Buffer.compare(bytes, fs.readFileSync(file)), 0, "alpha.md bytes unchanged");
  } finally {
    await main.eval(() => { window.__e2ePoll.restore(); return true; });
    await X.settleDocument();
    if (Buffer.compare(bytes, fs.readFileSync(file)) !== 0) fs.writeFileSync(file, bytes); // a failure typed into alpha
  }
});

test("first", "new.early-typing-recovered", "clicking the loading body of a recovered Draft focuses the title at end without overwriting it, then unblocks after ready", ["dialog.recovery", "bar.title"], async (X) => {
  const { main, tr } = X;
  const bigDir = path.join(X.d.root, "fixtures", "big-early-recovered");
  const sourceFile = path.join(bigDir, "source.md");
  fs.mkdirSync(bigDir, { recursive: true });
  fs.writeFileSync(sourceFile, "# Source\n\noriginal source body\n");
  for (let i = 0; i < 3000; i++) fs.writeFileSync(path.join(bigDir, `item-${String(i).padStart(4, "0")}.md`), `# ${i}\n`);
  let release = async () => {};
  try {
    await X.ensureFolder(bigDir);

    // 1) Recovered Draft with originalPath (previous Document open): clicking loading body focuses title at end.
    await X.openDoc("source");
    await main.eval(() => window.__kmShell.idle().then(() => true));
    const bytesBefore = fs.readFileSync(sourceFile);
    const origPath = path.join(bigDir, "orig-report.md");
    await main.eval((p) => {
      window.__kmShell.leftovers().push({ id: "e2e-rec-orig", text: "recovered-body-orig", originalPath: p });
      void window.__kmShell.offerRecovery();
      return true;
    }, origPath);
    await X.waitDialog(tr("복구할 문서가 있습니다"));
    release = await holdNewFrameReady(main);
    await main.click("#dialog .km-dialog-actions button:nth-child(1)");
    await main.eval(() => new Promise((resolve, reject) => {
      const start = performance.now(), ch = new MessageChannel();
      ch.port1.onmessage = () => {
        if (window.__kmShell.session()?.path === null) resolve(true);
        else if (performance.now() - start > 5000) reject(new Error("timed out waiting for recovered session"));
        else ch.port2.postMessage(0);
      };
      ch.port2.postMessage(0);
    }));
    const beforeClick = await main.eval(() => {
      const title = document.querySelector("#bar .km-title");
      return { focused: document.activeElement === title, title: title.value, blocked: document.getElementById("doc").classList.contains("draft-loading") };
    });

    await main.click("#doc");
    const afterClick = await main.eval(() => {
      const title = document.querySelector("#bar .km-title");
      return { focused: document.activeElement === title, start: title.selectionStart, end: title.selectionEnd, len: title.value.length };
    });

    await main.type("-v2");
    // Clicking loading body again while title already has focus keeps custom selection untouched.
    const typedBeforeSecondClick = await main.eval(() => {
      const title = document.querySelector("#bar .km-title");
      const val = title.value;
      if (document.activeElement === title) title.setSelectionRange(2, 5);
      return val;
    });
    await main.click("#doc");
    const keptSel = await main.eval(() => {
      const title = document.querySelector("#bar .km-title");
      return { focused: document.activeElement === title, start: title.selectionStart, end: title.selectionEnd, title: title.value };
    });

    await release();
    release = async () => {};
    await main.waitUntil("recovered editor ready", 15000, () => {
      const k = window.__kmShell;
      return k.session()?.path === null && k.mode() === "edit" && k.bridge.isReady && document.getElementById("doc").contentDocument !== window.__e2ePrevDoc;
    });
    await main.eval(() => window.__kmShell.idle().then(() => true));
    const afterReady = await main.eval(() => {
      const title = document.querySelector("#bar .km-title");
      return {
        title: title.value,
        focused: document.activeElement === title,
        blocked: document.getElementById("doc").classList.contains("draft-loading"),
        text: window.__kmShell.session()?.text ?? "",
      };
    });
    // Assert typing preservation first so a regression fails directly on character loss.
    assert.equal(afterReady.title, "orig-report-v2", "typing after clicking a loading recovered body is kept at the end of the original title");
    assert.equal(typedBeforeSecondClick, "orig-report-v2");
    assert.equal(beforeClick.focused, false, "opening a recovered Draft does not focus the title until body click");
    assert.equal(beforeClick.title, "orig-report");
    assert.equal(beforeClick.blocked, true);
    assert.equal(afterClick.focused, true, "clicking loading body focuses title");
    assert.equal(afterClick.start, afterClick.len, "caret placed at end without selecting original title");
    assert.equal(afterClick.end, afterClick.len);
    assert.equal(keptSel.focused, true);
    assert.equal(keptSel.start, 2, "existing title selection start preserved on loading-body click");
    assert.equal(keptSel.end, 5, "existing title selection end preserved on loading-body click");
    assert.equal(keptSel.title, "orig-report-v2");
    assert.equal(afterReady.focused, true);
    assert.equal(afterReady.blocked, false, "body click guard clears on ready");
    assert.ok(afterReady.text.includes("recovered-body-orig"), "recovered body stays intact");
    assert.equal(Buffer.compare(bytesBefore, fs.readFileSync(sourceFile)), 0);

    // Clicking body after ready edits the body; Ctrl+S saves under orig-report-v2.md with recovered body.
    await X.focusEditor();
    await main.type(" body-added");
    await main.waitUntil("recovered body edit", 5000, () => window.__kmShell.session()?.text.includes("body-added"));
    await main.press("Ctrl+KeyS");
    await X.waitDoc("orig-report-v2.md", "read");
    const savedOrig = path.join(bigDir, "orig-report-v2.md");
    assert.equal(fs.existsSync(savedOrig), true);
    assert.equal(fs.existsSync(origPath), false, "originalPath is never written");
    const savedText = fs.readFileSync(savedOrig, "utf8");
    assert.ok(savedText.includes("recovered-body-orig") && savedText.includes("body-added"));

    // 2) Recovered Draft without originalPath (no previous Document open).
    await X.act("close");
    await main.waitFor("closed", () => !window.__kmShell.session());
    await main.eval(() => window.__kmShell.idle().then(() => true));
    await main.eval(() => {
      window.__kmShell.leftovers().push({ id: "e2e-rec-plain", text: "recovered-body-plain", originalPath: null });
      void window.__kmShell.offerRecovery();
      return true;
    });
    await X.waitDialog(tr("복구할 문서가 있습니다"));
    release = await holdNewFrameReady(main);
    await main.click("#dialog .km-dialog-actions button:nth-child(1)");
    await main.eval(() => new Promise((resolve, reject) => {
      const start = performance.now(), ch = new MessageChannel();
      ch.port1.onmessage = () => {
        if (window.__kmShell.session()?.path === null) resolve(true);
        else if (performance.now() - start > 5000) reject(new Error("timed out waiting for plain recovered session"));
        else ch.port2.postMessage(0);
      };
      ch.port2.postMessage(0);
    }));
    await main.click("#doc");
    await main.type("-plain");
    await release();
    release = async () => {};
    await main.waitUntil("plain recovered editor ready", 15000, () => {
      const k = window.__kmShell;
      const f = document.getElementById("doc");
      return k.session()?.path === null && k.mode() === "edit" && k.bridge.isReady && !f.classList.contains("gone");
    });
    await main.eval(() => window.__kmShell.idle().then(() => true));
    const plainAfter = await main.eval(() => ({
      title: document.querySelector("#bar .km-title").value,
      blocked: document.getElementById("doc").classList.contains("draft-loading"),
      text: window.__kmShell.session()?.text ?? "",
    }));
    assert.equal(plainAfter.title, `${tr("제목 없음")}-plain`, "default title kept with typed suffix at end");
    assert.equal(plainAfter.blocked, false);
    assert.ok(plainAfter.text.includes("recovered-body-plain"));
    await main.press("Ctrl+KeyS");
    await X.waitDoc(`${tr("제목 없음")}-plain.md`, "read");
    assert.ok(fs.readFileSync(path.join(bigDir, `${tr("제목 없음")}-plain.md`), "utf8").includes("recovered-body-plain"));
  } finally {
    await release().catch(() => {});
    await X.settleDocument();
    await X.ensureFolder(X.d.a);
    fs.rmSync(bigDir, { recursive: true, force: true });
  }
});

test("first", "new.early-typing-busy-queue", "typing after Ctrl+N while actionQueue is busy never leaks into the previous file, while pre-Ctrl+N edits are saved", ["key.newDocument"], async (X) => {
  const { main } = X;
  const bigDir = path.join(X.d.root, "fixtures", "big-early-busy-queue");
  const sourceFile = path.join(bigDir, "source.md");
  fs.mkdirSync(bigDir, { recursive: true });
  fs.writeFileSync(sourceFile, "# Source\n\noriginal source body\n");
  for (let i = 0; i < 3000; i++) fs.writeFileSync(path.join(bigDir, `item-${String(i).padStart(4, "0")}.md`), `# ${i}\n`);
  const runBusyCase = async ({ preEdit, afterToken }) => {
    await X.settleDocument();
    if (endsWithPath((await X.snap()).path, "\\source.md")) {
      await X.act("close");
      await main.waitFor("closed", () => !window.__kmShell.session());
    }
    fs.writeFileSync(sourceFile, "# Source\n\noriginal source body\n");
    await X.openDoc("source");
    await main.eval(() => window.__kmShell.idle().then(() => true));
    await X.act("mode");
    await X.waitMode("edit");
    await main.eval(() => window.__kmShell.idle().then(() => true));
    await X.focusEditor();
    if (preEdit) {
      await main.type(preEdit);
      await main.waitUntil("pre-Ctrl+N edit recorded", 3000, (t) => window.__kmShell.session()?.text.includes(t), preEdit);
    }
    const bytesBefore = fs.readFileSync(sourceFile);
    await main.eval(() => {
      let release;
      const gate = new Promise((r) => { release = r; });
      window.__e2eReleaseGate = release;
      window.__e2eGateHit = false;
      window.__kmShell.enqueue(async () => {
        window.__e2eGateHit = true;
        await gate;
      });
      return true;
    });
    try {
      await main.waitUntil("actionQueue gate hit", 5000, () => window.__e2eGateHit === true);
      await X.focusEditor();
      await main.eval(() => { window.__e2ePrevDoc = document.getElementById("doc").contentDocument; return true; });
      await main.press("Ctrl+KeyN");
      await main.type(afterToken);
      await main.eval(() => { window.__e2eReleaseGate(); return true; });
      await main.waitUntil("Draft editor ready after busy queue", 15000, () => {
        const k = window.__kmShell;
        return k.session()?.path === null && k.mode() === "edit" && k.bridge.isReady && document.getElementById("doc").contentDocument !== window.__e2ePrevDoc;
      });
      await main.eval(() => window.__kmShell.idle().then(() => true));
    } finally {
      await main.eval(() => { window.__e2eReleaseGate?.(); return true; }).catch(() => {});
    }
    const bytesAfter = fs.readFileSync(sourceFile);
    return { bytesChanged: Buffer.compare(bytesBefore, bytesAfter) !== 0, fileText: bytesAfter.toString("utf8") };
  };
  try {
    await X.ensureFolder(bigDir);
    // 1) Clean Edit Mode: typing after Ctrl+N while queue is busy must not leak into or modify source.md.
    const clean = await runBusyCase({ preEdit: null, afterToken: "QZXAFTERCLEAN" });
    assert.equal(clean.fileText.includes("QZXAFTERCLEAN"), false, "text typed after Ctrl+N while queue is busy must never leak into source.md");
    assert.equal(clean.bytesChanged, false, "clean source.md bytes must stay unchanged");

    // 2) Dirty Edit Mode: text typed before Ctrl+N is saved, while text typed after Ctrl+N never leaks into source.md.
    const dirty = await runBusyCase({ preEdit: "PRECTRLN-KEEP ", afterToken: "QZXAFTERDIRTY" });
    assert.equal(dirty.fileText.includes("PRECTRLN-KEEP"), true, "text typed before Ctrl+N must still be saved to source.md");
    assert.equal(dirty.fileText.includes("QZXAFTERDIRTY"), false, "text typed after Ctrl+N must never leak into dirty source.md");
  } finally {
    await X.settleDocument();
    await X.ensureFolder(X.d.a);
    fs.rmSync(bigDir, { recursive: true, force: true });
  }
});

test("first", "draft.decision-dialog", "leaving a Draft with text asks 저장 / 저장 안 함 / 취소; Tab cycles, Escape cancels", ["dialog.draft", "dialog.keys", "key.escape"], async (X) => {
  const { main, tr, d } = X;
  await X.ensureDoc("alpha");
  const draft = async (text) => {
    await X.newDraft(() => main.press("Ctrl+KeyN"));
    await X.typeDraft(text);
  };
  await draft("keep-or-drop");
  await until("the Draft's recovery file", () => markdownFiles(d.drafts).length >= 1, 3000);
  await X.clickRow("beta");
  await X.waitDialog(tr("새 문서를 저장할까요?"));
  let dlg = await X.dialog();
  assert.deepEqual(dlg.buttons, [tr("저장"), tr("저장 안 함"), tr("취소")]);
  assert.deepEqual([dlg.body, dlg.focus, dlg.inert], [tr("저장하지 않으면 새 문서의 내용이 사라집니다."), 0, true]);
  await X.noHangul(main, "#dialog");
  await main.press("Tab");
  assert.equal((await X.dialog()).focus, 1);
  await main.press("Tab");
  await main.press("Tab");
  assert.equal((await X.dialog()).focus, 0, "Tab cycles over the three buttons");
  await main.press("Shift+Tab");
  assert.equal((await X.dialog()).focus, 2);
  await main.press("Ctrl+KeyO"); // modal: no shell shortcut
  await sleep(150);
  assert.equal((await X.dialog()).open, true);
  await main.press("Escape");
  await main.waitFor("Escape answers 취소", () => document.getElementById("dialog").hidden);
  assert.deepEqual([(await X.snap()).draft, (await X.dialog()).inert], [true, false], "취소 keeps the Draft");

  await X.clickRow("beta");
  await X.waitDialog(tr("새 문서를 저장할까요?"));
  await X.dialogClick(2); // 취소
  assert.equal((await X.snap()).draft, true);
  await X.clickRow("beta");
  await X.waitDialog(tr("새 문서를 저장할까요?"));
  await X.dialogClick(1); // 저장 안 함
  await X.waitDoc("beta.md", "read");

  const before = markdownFiles(d.a).length;
  await draft("saved-by-dialog");
  await X.clickRow("alpha");
  await X.waitDialog(tr("새 문서를 저장할까요?"));
  await X.dialogClick(0); // 저장
  await X.waitDoc("alpha.md", "read");
  assert.equal(markdownFiles(d.a).length, before + 1, "저장 created the Draft's file before leaving");
  const created = `${tr("제목 없음")}.md`;
  assert.ok(fs.readFileSync(path.join(d.a, created), "utf8").includes("saved-by-dialog"));
});

test("first", "draft.title-save-shortcut", "Ctrl+S while typing a Draft title saves under the typed name; Escape reverts it", ["bar.title", "key.save", "key.escape"], async (X) => {
  const { main, tr } = X;
  const dir = path.join(X.d.root, "fixtures", "draft-title-save");
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  try {
    await X.ensureFolder(dir);
    await X.newDraft(() => main.press("Ctrl+KeyN"));
    await main.type("typed-draft-title");
    const beforeSave = await main.eval(() => {
      const title = document.querySelector("#bar .km-title");
      return { value: title.value, focused: document.activeElement === title };
    });
    assert.deepEqual(beforeSave, { value: "typed-draft-title", focused: true }, "title is typed and still focused");
    await main.press("Ctrl+KeyS");
    await X.waitMode("read");
    await main.eval(() => window.__kmShell.idle().then(() => true));
    const saved = await X.snap();
    assert.equal(path.basename(saved.path ?? ""), "typed-draft-title.md", "Ctrl+S saved under the typed title, not the default title");
    assert.equal(fs.existsSync(path.join(dir, "typed-draft-title.md")), true, "typed-draft-title.md exists on disk");
    assert.equal(fs.existsSync(path.join(dir, `${tr("제목 없음")}.md`)), false, "default untitled file was not created");

    // Escape reverts the typed title; closing then leaves without asking and creates no file.
    await X.newDraft(() => main.press("Ctrl+KeyN"));
    await main.type("escaped-draft-title");
    await main.press("Escape");
    const afterEscape = await main.eval(() => {
      const title = document.querySelector("#bar .km-title");
      return { value: title.value, focused: document.activeElement === title };
    });
    assert.deepEqual(afterEscape, { value: tr("제목 없음"), focused: false }, "Escape restored the default title");
    await X.act("close");
    await main.waitFor("the reverted Draft to close", () => !window.__kmShell.session());
    assert.equal((await X.dialog()).open, false, "closing an Escape-reverted Draft does not ask");
    assert.equal(fs.existsSync(path.join(dir, "escaped-draft-title.md")), false, "reverted title was not saved");
    assert.equal(fs.existsSync(path.join(dir, `${tr("제목 없음")}.md`)), false, "default untitled file was not created");
  } finally {
    await X.settleDocument();
    await X.ensureFolder(X.d.a);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("first", "draft.title-only-leave", "leaving a title-only Draft asks 저장 / 저장 안 함 / 취소; an untouched Draft closes without asking", ["bar.title", "dialog.draft", "key.newDocument"], async (X) => {
  const { main, tr } = X;
  const dir = path.join(X.d.root, "fixtures", "draft-title-leave");
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  try {
    await X.ensureFolder(dir);

    // Untouched Draft closes without asking and creates no file.
    await X.newDraft(() => main.press("Ctrl+KeyN"));
    await X.act("close");
    await main.waitFor("untouched Draft closed", () => !window.__kmShell.session());
    assert.equal((await X.dialog()).open, false, "untouched Draft does not ask");
    assert.deepEqual(markdownFiles(dir), [], "untouched Draft creates no file");

    // Title-only Draft (still focused, no blur/Enter): Ctrl+N asks; 취소 keeps title and Draft; 저장 안 함 discards; 저장 creates empty file.
    await X.newDraft(() => main.press("Ctrl+KeyN"));
    await main.type("title-only-keep");
    const firstId = await main.eval(() => {
      const title = document.querySelector("#bar .km-title");
      assertTitle: if (document.activeElement !== title) throw new Error("title lost focus");
      return window.__kmShell.session().id;
    });
    await main.press("Ctrl+KeyN");
    await main.waitUntil("dialog or Draft replacement", 10000, (prevId) => !document.getElementById("dialog").hidden || window.__kmShell.session()?.id !== prevId, firstId);
    let dlg = await X.dialog();
    assert.equal(dlg.open, true, "leaving a title-only Draft asks before discarding");
    assert.equal(dlg.title, tr("새 문서를 저장할까요?"));
    await X.dialogClick(2); // 취소
    assert.equal((await X.snap()).draft, true, "취소 keeps the Draft open");
    assert.equal(await main.eval(() => document.querySelector("#bar .km-title").value), "title-only-keep", "취소 keeps the typed title");
    assert.deepEqual(markdownFiles(dir), [], "취소 creates no file");

    // 저장 안 함 discards without creating a file.
    await main.press("Ctrl+KeyN");
    await X.waitDialog(tr("새 문서를 저장할까요?"));
    await main.eval(() => { window.__e2eFrameDoc = document.getElementById("doc").contentDocument; return true; });
    await X.dialogClick(1); // 저장 안 함
    await main.waitUntil("new Draft after discard", 15000, (prevId) => {
      const k = window.__kmShell;
      return k.session()?.path === null && k.session()?.id !== prevId && k.bridge.isReady && document.getElementById("doc").contentDocument !== window.__e2eFrameDoc;
    }, firstId);
    assert.equal(fs.existsSync(path.join(dir, "title-only-keep.md")), false, "저장 안 함 did not create the file");

    // 저장 from the dialog creates an empty file with the typed title (still focused, no blur/Enter).
    await main.type("title-only-saved");
    const focusedBeforeLeave = await main.eval(() => document.activeElement === document.querySelector("#bar .km-title"));
    assert.equal(focusedBeforeLeave, true, "title field is still focused before leaving");
    await main.press("Ctrl+KeyN");
    await X.waitDialog(tr("새 문서를 저장할까요?"));
    const secondId = await main.eval(() => window.__kmShell.session().id);
    await main.eval(() => { window.__e2eFrameDoc = document.getElementById("doc").contentDocument; return true; });
    await X.dialogClick(0); // 저장
    await main.waitUntil("new Draft after save", 15000, (prevId) => {
      const k = window.__kmShell;
      return k.session()?.path === null && k.session()?.id !== prevId && k.bridge.isReady && document.getElementById("doc").contentDocument !== window.__e2eFrameDoc;
    }, secondId);
    const savedFile = path.join(dir, "title-only-saved.md");
    assert.equal(fs.existsSync(savedFile), true, "저장 created title-only-saved.md on disk");
    assert.equal(fs.readFileSync(savedFile, "utf8"), "", "saved title-only Draft has empty body");
    assert.equal(fs.existsSync(path.join(dir, `${tr("제목 없음")}.md`)), false, "default untitled file was not created");
  } finally {
    await X.settleDocument();
    await X.ensureFolder(X.d.a);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("first", "draft.title-only-ctrln-refresh", "title-only Draft keeps title and asks on Ctrl+N even when refresh flips title readOnly before leave runs", ["bar.title", "dialog.draft", "key.newDocument"], async (X) => {
  const { main, tr } = X;
  const dir = path.join(X.d.root, "fixtures", "draft-title-ctrln-refresh");
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  try {
    await X.ensureFolder(dir);

    // 1) Fixed order via actionQueue gate + refresh (Ctrl+Shift+D) while Ctrl+N waits in queue.
    await X.newDraft(() => main.press("Ctrl+KeyN"));
    await main.type("ctrln-queued-keep");
    const firstId = await main.eval(() => {
      const title = document.querySelector("#bar .km-title");
      if (document.activeElement !== title) throw new Error("title lost focus");
      return window.__kmShell.session().id;
    });

    const runQueuedCtrlN = async (prevId) => {
      await main.eval(() => {
        let release;
        const gate = new Promise((r) => { release = r; });
        window.__e2eReleaseGate = release;
        window.__e2eGateHit = false;
        window.__kmShell.enqueue(async () => {
          window.__e2eGateHit = true;
          await gate;
        });
        return true;
      });
      try {
        await main.waitUntil("actionQueue gate hit", 5000, () => window.__e2eGateHit === true);
        await main.press("Ctrl+KeyN");
        await main.press("Ctrl+Shift+KeyD");
        await main.waitUntil("title became readOnly after refresh", 5000, () => document.querySelector("#bar .km-title").readOnly === true);
        await main.eval(() => { window.__e2eReleaseGate(); return true; });
        await main.waitUntil("dialog or Draft replacement", 10000, (id) => !document.getElementById("dialog").hidden || window.__kmShell.session()?.id !== id, prevId);
      } finally {
        await main.eval(() => { window.__e2eReleaseGate?.(); return true; }).catch(() => {});
      }
    };

    await runQueuedCtrlN(firstId);
    let dlg = await X.dialog();
    assert.equal(dlg.open, true, "queued Ctrl+N + refresh must ask instead of discarding title-only Draft");
    assert.equal(dlg.title, tr("새 문서를 저장할까요?"));

    // 취소 keeps the Draft, title, and Edit Mode so the user can keep editing and save.
    await X.dialogClick(2); // 취소
    const afterCancel = await main.eval(() => {
      const title = document.querySelector("#bar .km-title");
      return {
        id: window.__kmShell.session()?.id,
        mode: window.__kmShell.mode(),
        readOnly: title.readOnly,
        value: title.value,
      };
    });
    assert.deepEqual(afterCancel, { id: firstId, mode: "edit", readOnly: false, value: "ctrln-queued-keep" }, "취소 restores Draft, Edit Mode, and title");
    assert.deepEqual(markdownFiles(dir), [], "취소 creates no file");

    // Continue editing title and save via queued Ctrl+N + refresh -> 저장.
    await main.eval(() => {
      const title = document.querySelector("#bar .km-title");
      title.focus();
      title.setSelectionRange(title.value.length, title.value.length);
      return true;
    });
    await main.type("-edited");
    await runQueuedCtrlN(firstId);
    dlg = await X.dialog();
    assert.equal(dlg.open, true, "second queued Ctrl+N + refresh asks before leaving");
    assert.equal(dlg.title, tr("새 문서를 저장할까요?"));
    await main.eval(() => { window.__e2eFrameDoc = document.getElementById("doc").contentDocument; return true; });
    await X.dialogClick(0); // 저장
    await main.waitUntil("new Draft after save", 15000, (prevId) => {
      const k = window.__kmShell;
      return k.session()?.path === null && k.session()?.id !== prevId && k.bridge.isReady && document.getElementById("doc").contentDocument !== window.__e2eFrameDoc;
    }, firstId);
    const queuedSaved = path.join(dir, "ctrln-queued-keep-edited.md");
    assert.equal(fs.existsSync(queuedSaved), true, "저장 created ctrln-queued-keep-edited.md on disk");
    assert.equal(fs.readFileSync(queuedSaved, "utf8"), "", "saved title-only Draft has empty body");
    assert.equal(fs.existsSync(path.join(dir, `${tr("제목 없음")}.md`)), false, "default untitled file was not created");

    // 2) Body written then cleared, title typed, immediate Ctrl+N (late body change during freeze).
    await X.typeDraft("temp-body");
    await X.focusEditor();
    await main.press("Ctrl+KeyA");
    await main.press("Backspace");
    await main.eval(() => {
      const title = document.querySelector("#bar .km-title");
      title.focus();
      title.select();
      return true;
    });
    await main.type("ctrln-cleared-body-saved");
    const secondId = await main.eval(() => window.__kmShell.session().id);
    await main.press("Ctrl+KeyN");
    await main.waitUntil("dialog or Draft replacement after body clear", 10000, (id) => !document.getElementById("dialog").hidden || window.__kmShell.session()?.id !== id, secondId);
    dlg = await X.dialog();
    assert.equal(dlg.open, true, "Ctrl+N right after clearing body and typing title must ask");
    assert.equal(dlg.title, tr("새 문서를 저장할까요?"));
    await main.eval(() => { window.__e2eFrameDoc = document.getElementById("doc").contentDocument; return true; });
    await X.dialogClick(0); // 저장
    await main.waitUntil("new Draft after cleared-body save", 15000, (prevId) => {
      const k = window.__kmShell;
      return k.session()?.path === null && k.session()?.id !== prevId && k.bridge.isReady && document.getElementById("doc").contentDocument !== window.__e2eFrameDoc;
    }, secondId);
    const clearedSaved = path.join(dir, "ctrln-cleared-body-saved.md");
    assert.equal(fs.existsSync(clearedSaved), true, "저장 created ctrln-cleared-body-saved.md on disk");
    assert.equal(fs.readFileSync(clearedSaved, "utf8"), "", "saved cleared-body Draft has empty body");
  } finally {
    await X.settleDocument();
    await X.ensureFolder(X.d.a);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/** Gates the next `ipc.createDocument` call in the shell so a test can type deterministically while save is in flight.
 *  When `failCode` is set, the gated call rejects with `{ code: failCode }` once released instead of invoking Rust. */
async function gateCreateDocument(main, { failCode = null } = {}) {
  await main.eval((failCode) => {
    const ipc = window.__kmShell.ipc;
    const orig = ipc.createDocument.bind(ipc);
    let release = null;
    const held = new Promise((r) => { release = r; });
    window.__e2eCreateStarted = false;
    const wrapped = (...args) => {
      ipc.createDocument = orig;
      window.__e2eCreateStarted = true;
      return held.then(() => {
        if (failCode) throw { code: failCode };
        return orig(...args);
      });
    };
    window.__e2eReleaseCreate = () => {
      if (ipc.createDocument === wrapped) ipc.createDocument = orig;
      release?.();
      release = null;
      return true;
    };
    ipc.createDocument = wrapped;
    return true;
  }, failCode);
  return () => main.eval(() => window.__e2eReleaseCreate?.() ?? true);
}

test("first", "draft.title-save-inflight", "typing or IME composition during an in-flight Draft Ctrl+S stays in the title and renames on blur", ["bar.title", "key.save"], async (X) => {
  const { main } = X;
  const dir = path.join(X.d.root, "fixtures", "draft-title-inflight");
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  let release = async () => {};
  try {
    await X.ensureFolder(dir);

    // 1) Plain typing during in-flight create_document.
    await X.newDraft(() => main.press("Ctrl+KeyN"));
    await main.type("한");
    release = await gateCreateDocument(main);
    await main.press("Ctrl+KeyS");
    await main.waitFor("create_document in flight", () => window.__e2eCreateStarted === true);
    await main.type("글");
    await release();
    await main.eval(() => window.__kmShell.idle().then(() => true));
    const afterPlain = await main.eval(() => {
      const title = document.querySelector("#bar .km-title");
      return { value: title.value, dataset: title.dataset.value, focused: document.activeElement === title };
    });
    assert.equal(afterPlain.value, "한글", "text typed during in-flight Ctrl+S stays in the title field");
    assert.equal(afterPlain.focused, true);
    await main.press("Enter");
    await X.waitDoc("한글.md", "read");
    await main.eval(() => window.__kmShell.idle().then(() => true));
    assert.equal(fs.existsSync(path.join(dir, "한글.md")), true, "blur after in-flight typing renamed file to 한글.md");
    assert.equal(fs.existsSync(path.join(dir, "한.md")), false, "intermediate 한.md was renamed away");

    // 2) Simulated WebView2 composition via CDP Input.imeSetComposition (not real Microsoft IME).
    await X.newDraft(() => main.press("Ctrl+KeyN"));
    await main.cdp.send("Input.imeSetComposition", { text: "한그", selectionStart: 2, selectionEnd: 2 });
    release = await gateCreateDocument(main);
    await main.press("Ctrl+KeyS");
    await main.waitFor("create_document in flight (composition)", () => window.__e2eCreateStarted === true);
    await main.cdp.send("Input.insertText", { text: "한글2" });
    await release();
    await main.eval(() => window.__kmShell.idle().then(() => true));
    const afterComp = await main.eval(() => document.querySelector("#bar .km-title").value);
    assert.equal(afterComp, "한글2", "committed composition text stays in the title field after in-flight Ctrl+S");
    await main.press("Enter");
    await X.waitDoc("한글2.md", "read");
    await main.eval(() => window.__kmShell.idle().then(() => true));
    assert.equal(fs.existsSync(path.join(dir, "한글2.md")), true, "blur after composition commit renamed file to 한글2.md");
    assert.equal(fs.existsSync(path.join(dir, "한그.md")), false, "intermediate 한그.md was renamed away");
  } finally {
    await release().catch(() => {});
    await X.settleDocument();
    await X.ensureFolder(X.d.a);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("first", "draft.title-paths", "title-only Draft works across 저장 button, 보관, opening another Document, and cancelled 폴더 선택", ["bar.title", "bar.mode", "bar.archive", "dialog.draft"], async (X) => {
  const { main, tr, d } = X;
  const dir = path.join(X.d.root, "fixtures", "draft-title-paths");
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "existing.md"), "# Existing\n");
  try {
    await X.ensureFolder(dir);

    // 저장 button
    await X.newDraft(() => main.press("Ctrl+KeyN"));
    await main.type("btn-saved");
    await X.act("mode");
    await X.waitDoc("btn-saved.md", "read");
    assert.equal(fs.existsSync(path.join(dir, "btn-saved.md")), true, "저장 button created btn-saved.md");

    // 보관
    await X.newDraft(() => main.press("Ctrl+KeyN"));
    await main.type("archived-draft");
    X.pick(d.archive);
    await X.act("archive");
    const n = await X.waitNotice("the archive notice for title-only Draft");
    const prefix = tr("보관 폴더로 복사했습니다: %@", "");
    assert.ok(n.ok && n.text.startsWith(prefix), `archive notice: ${n.text}`);
    const copied = n.text.slice(prefix.length);
    assert.equal(path.basename(copied), "archived-draft.md", "보관 archived under the typed Draft title");
    assert.equal(fs.existsSync(copied), true, "archived copy exists on disk");
    assert.equal(fs.existsSync(path.join(dir, "archived-draft.md")), true, "Draft file exists in Folder");
    await X.dismissNotice();

    // 다른 문서 열기
    await X.newDraft(() => main.press("Ctrl+KeyN"));
    await main.type("open-other-draft");
    await X.clickRow("existing");
    await X.waitDialog(tr("새 문서를 저장할까요?"));
    await X.dialogClick(1); // 저장 안 함
    await X.waitDoc("existing.md", "read");
    assert.equal(fs.existsSync(path.join(dir, "open-other-draft.md")), false, "discarded title-only Draft created no file");

    // 폴더 선택 취소 after 저장 안 함
    await X.newDraft(() => main.press("Ctrl+KeyN"));
    await main.type("cancel-folder-draft");
    X.pick(null);
    await main.press("Ctrl+KeyO");
    await X.waitDialog(tr("새 문서를 저장할까요?"));
    await X.dialogClick(1); // 저장 안 함
    await main.eval(() => window.__kmShell.idle().then(() => true));
    const stayed = await main.eval(() => ({
      draft: window.__kmShell.session()?.path === null,
      title: window.__kmShell.session()?.title ?? null,
      field: document.querySelector("#bar .km-title").value,
    }));
    assert.deepEqual(stayed, { draft: true, title: tr("제목 없음"), field: tr("제목 없음") }, "cancelled folder pick leaves clean Draft with reset title");
    assert.equal(fs.existsSync(path.join(dir, "cancel-folder-draft.md")), false);
    await X.act("close");
    await main.waitFor("reset Draft closes without asking", () => !window.__kmShell.session());
    assert.equal((await X.dialog()).open, false, "closing the reset Draft does not ask again");
  } finally {
    await X.settleDocument();
    await X.ensureFolder(X.d.a);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("first", "draft.title-leave-other", "blurring a typed Draft title during in-flight save while opening other.md renames the Draft and never renames other.md", ["bar.title", "dialog.draft"], async (X) => {
  const { main, tr } = X;
  const dir = path.join(X.d.root, "fixtures", "draft-title-leave-other");
  const otherFile = path.join(dir, "other.md");
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(otherFile, "# Other\n\nkeep this body exact\n");
  const otherBytes = fs.readFileSync(otherFile);
  let release = async () => {};
  try {
    await X.ensureFolder(dir);

    // 1) Title-only Draft: "한" -> open other.md -> 저장 -> while in flight, focus title, add "글", Tab -> 한글.md created, other.md untouched.
    await X.newDraft(() => main.press("Ctrl+KeyN"));
    await main.type("한");
    await X.clickRow("other");
    await X.waitDialog(tr("새 문서를 저장할까요?"));
    release = await gateCreateDocument(main);
    await X.dialogClick(0); // 저장
    await main.waitFor("create_document in flight (title-only leave)", () => window.__e2eCreateStarted === true);
    await main.click("#bar .km-title");
    await main.press("End");
    await main.type("글");
    await main.press("Tab");
    await release();
    await X.waitDoc("other.md", "read");
    await main.eval(() => window.__kmShell.idle().then(() => true));
    assert.equal(path.basename((await X.snap()).path ?? ""), "other.md", "other.md stays open");
    assert.equal(fs.existsSync(otherFile), true, "other.md still exists on disk");
    assert.equal(Buffer.compare(fs.readFileSync(otherFile), otherBytes), 0, "other.md is unchanged byte for byte");
    assert.equal(fs.existsSync(path.join(dir, "한글.md")), true, "title-only Draft was saved as 한글.md");
    assert.equal(fs.existsSync(path.join(dir, "한.md")), false, "intermediate 한.md was renamed away");

    // 2) Draft with body: "메모" + body -> open other.md -> 저장 -> while in flight, focus title, add "장", Tab -> 메모장.md created, other.md untouched.
    await X.newDraft(() => main.press("Ctrl+KeyN"));
    await main.type("메모");
    await X.typeDraft("draft body kept");
    await X.clickRow("other");
    await X.waitDialog(tr("새 문서를 저장할까요?"));
    release = await gateCreateDocument(main);
    await X.dialogClick(0); // 저장
    await main.waitFor("create_document in flight (body Draft leave)", () => window.__e2eCreateStarted === true);
    await main.click("#bar .km-title");
    await main.press("End");
    await main.type("장");
    await main.press("Tab");
    await release();
    await X.waitDoc("other.md", "read");
    await main.eval(() => window.__kmShell.idle().then(() => true));
    assert.equal(path.basename((await X.snap()).path ?? ""), "other.md", "other.md stays open after body Draft");
    assert.equal(fs.existsSync(otherFile), true, "other.md still exists after body Draft");
    assert.equal(Buffer.compare(fs.readFileSync(otherFile), otherBytes), 0, "other.md is unchanged byte for byte after body Draft");
    assert.equal(fs.existsSync(path.join(dir, "메모장.md")), true, "body Draft was saved as 메모장.md");
    assert.ok(fs.readFileSync(path.join(dir, "메모장.md"), "utf8").includes("draft body kept"), "메모장.md holds the Draft body");
    assert.equal(fs.existsSync(path.join(dir, "메모.md")), false, "intermediate 메모.md was renamed away");
  } finally {
    await release().catch(() => {});
    await X.settleDocument();
    await X.ensureFolder(X.d.a);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("first", "draft.title-leave-noblur", "text typed during in-flight Ctrl+S is saved even when leaving with Ctrl+N without blurring", ["bar.title", "key.save", "key.newDocument"], async (X) => {
  const { main } = X;
  const dir = path.join(X.d.root, "fixtures", "draft-title-noblur");
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  let release = async () => {};
  try {
    await X.ensureFolder(dir);
    await X.newDraft(() => main.press("Ctrl+KeyN"));
    await main.type("한");
    release = await gateCreateDocument(main);
    await main.press("Ctrl+KeyS");
    await main.waitFor("create_document in flight (noblur)", () => window.__e2eCreateStarted === true);
    await main.type("글");
    await release();
    await main.eval(() => window.__kmShell.idle().then(() => true));
    const stillFocused = await main.eval(() => document.activeElement === document.querySelector("#bar .km-title"));
    assert.equal(stillFocused, true, "title field is still focused before Ctrl+N");
    await X.newDraft(() => main.press("Ctrl+KeyN"));
    await main.eval(() => window.__kmShell.idle().then(() => true));
    assert.equal(fs.existsSync(path.join(dir, "한글.md")), true, "한글.md exists on disk without blurring before Ctrl+N");
    assert.equal(fs.existsSync(path.join(dir, "한.md")), false, "intermediate 한.md was renamed away");
  } finally {
    await release().catch(() => {});
    await X.settleDocument();
    await X.ensureFolder(X.d.a);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("first", "draft.title-guard-retry", "typing and blurring during a failed Draft save keeps the new title on 다시 시도", ["bar.title", "dialog.draft", "dialog.failed-write"], async (X) => {
  const { main, tr } = X;
  const dir = path.join(X.d.root, "fixtures", "draft-title-guard-retry");
  const otherFile = path.join(dir, "other.md");
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(otherFile, "# Other\n\nretry body exact\n");
  const otherBytes = fs.readFileSync(otherFile);
  let release = async () => {};
  try {
    await X.ensureFolder(dir);
    await X.newDraft(() => main.press("Ctrl+KeyN"));
    await main.type("한");
    await X.clickRow("other");
    await X.waitDialog(tr("새 문서를 저장할까요?"));
    release = await gateCreateDocument(main, { failCode: "writeFailed" });
    await X.dialogClick(0); // 저장
    await main.waitFor("create_document in flight (retry)", () => window.__e2eCreateStarted === true);
    await main.click("#bar .km-title");
    await main.press("End");
    await main.type("글");
    await main.press("Tab");
    await release();
    await X.waitDialog(tr("문서를 저장하지 못했습니다"));
    await X.dialogClick(0); // 다시 시도
    await X.waitDoc("other.md", "read");
    await main.eval(() => window.__kmShell.idle().then(() => true));
    assert.equal(fs.existsSync(path.join(dir, "한글.md")), true, "다시 시도 saved under the title typed during the failed save");
    assert.equal(fs.existsSync(path.join(dir, "한.md")), false, "stale 한.md was not created");
    assert.equal(Buffer.compare(fs.readFileSync(otherFile), otherBytes), 0, "other.md is unchanged byte for byte");
  } finally {
    await release().catch(() => {});
    await X.settleDocument();
    await X.ensureFolder(X.d.a);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("first", "draft.title-guard-conflict", "a rename conflict after Ctrl+S blocks an already-queued Ctrl+N and allows a fresh Ctrl+N afterward", ["bar.title", "key.save", "key.newDocument", "notice.dismiss"], async (X) => {
  const { main } = X;
  const dir = path.join(X.d.root, "fixtures", "draft-title-guard-conflict");
  const conflictFile = path.join(dir, "충돌.md");
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(conflictFile, "# Existing\n\nkeep-conflict-body\n");
  const conflictBytes = fs.readFileSync(conflictFile);
  let release = async () => {};
  try {
    await X.ensureFolder(dir);
    await X.newDraft(() => main.press("Ctrl+KeyN"));
    await main.type("한");
    release = await gateCreateDocument(main);
    await main.press("Ctrl+KeyS");
    await main.waitFor("create_document in flight (conflict)", () => window.__e2eCreateStarted === true);
    await main.press("Ctrl+KeyA");
    await main.type("충돌");
    await main.press("Ctrl+KeyN"); // queued before rename fails
    await release();
    const n = await X.waitNotice("the rename conflict notice");
    await main.eval(() => window.__kmShell.idle().then(() => true));
    assert.equal(n.ok, false, "rename conflict raised an error notice");
    assert.equal(path.basename((await X.snap()).path ?? ""), "한.md", "queued Ctrl+N was blocked so the saved Document stayed open");
    assert.equal(fs.existsSync(path.join(dir, "한.md")), true, "saved 한.md remains on disk");
    assert.equal(Buffer.compare(fs.readFileSync(conflictFile), conflictBytes), 0, "existing 충돌.md was not overwritten");
    await X.dismissNotice();
    await X.newDraft(() => main.press("Ctrl+KeyN")); // fresh Ctrl+N after the failure succeeds
    assert.equal((await X.snap()).draft, true, "fresh Ctrl+N after the failure opens a new Draft");
  } finally {
    await release().catch(() => {});
    await X.settleDocument();
    await X.ensureFolder(X.d.a);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/** Gates the next `ipc.renameDocument` call in the shell so a test can interact while rename is in flight. */
async function gateRenameDocument(main) {
  await main.eval(() => {
    const ipc = window.__kmShell.ipc;
    const orig = ipc.renameDocument.bind(ipc);
    let release = null;
    const held = new Promise((r) => { release = r; });
    window.__e2eRenameStarted = false;
    const wrapped = (...args) => {
      ipc.renameDocument = orig;
      window.__e2eRenameStarted = true;
      return held.then(() => orig(...args));
    };
    window.__e2eReleaseRename = () => {
      if (ipc.renameDocument === wrapped) ipc.renameDocument = orig;
      release?.();
      release = null;
      return true;
    };
    ipc.renameDocument = wrapped;
    return true;
  });
  return () => main.eval(() => window.__e2eReleaseRename?.() ?? true);
}

test("first", "draft.title-refocus-readonly", "clicking and Tabbing the read-only title field during in-flight rename after Draft Ctrl+S keeps 한글.md", ["bar.title", "key.save"], async (X) => {
  const { main } = X;
  const dir = path.join(X.d.root, "fixtures", "draft-title-refocus-readonly");
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  let releaseCreate = async () => {};
  let releaseRename = async () => {};
  try {
    await X.ensureFolder(dir);
    await X.newDraft(() => main.press("Ctrl+KeyN"));
    await main.type("한");
    releaseCreate = await gateCreateDocument(main);
    releaseRename = await gateRenameDocument(main);
    await main.press("Ctrl+KeyS");
    await main.waitFor("create_document in flight (refocus)", () => window.__e2eCreateStarted === true);
    await main.type("글");
    await main.press("Tab");
    await releaseCreate();
    await main.waitFor("rename_document in flight (refocus)", () => window.__e2eRenameStarted === true);
    // Click the read-only title field and press Tab without editing while rename is in flight.
    await main.click("#bar .km-title");
    await main.press("Tab");
    await releaseRename();
    await main.eval(() => window.__kmShell.idle().then(() => true));
    assert.equal(fs.existsSync(path.join(dir, "한글.md")), true, "한글.md stays on disk after clicking and Tabbing read-only title during rename");
    assert.equal(fs.existsSync(path.join(dir, "한.md")), false, "file was not reverted back to 한.md");
    assert.equal(await main.eval(() => document.querySelector("#bar .km-title").value), "한글", "title field shows 한글");
  } finally {
    await releaseCreate().catch(() => {});
    await releaseRename().catch(() => {});
    await X.settleDocument();
    await X.ensureFolder(X.d.a);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("first", "draft.title-ime-post-save", "IME composition still open when Draft Ctrl+S finishes keeps the committed title and handles Ctrl+N without commit", ["bar.title", "key.save", "key.newDocument"], async (X) => {
  const { main } = X;
  const dir = path.join(X.d.root, "fixtures", "draft-title-ime-post-save");
  const otherFile = path.join(dir, "other.md");
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(otherFile, "# Other\n\nkeep-other-exact\n");
  const otherBytes = fs.readFileSync(otherFile);
  let release = async () => {};
  try {
    await X.ensureFolder(dir);

    // 1) Simulated WebView2 composition via CDP (not real Microsoft IME):
    //    start composing "한그", press Ctrl+S while create_document is gated,
    //    release create_document and wait for save to finish, then commit "한글".
    await X.newDraft(() => main.press("Ctrl+KeyN"));
    await X.typeDraft("ime post-save body");
    await main.click("#bar .km-title");
    await main.press("Ctrl+KeyA");
    await main.cdp.send("Input.imeSetComposition", { text: "한그", selectionStart: 2, selectionEnd: 2 });
    release = await gateCreateDocument(main);
    await main.press("Ctrl+KeyS");
    await main.waitFor("create_document in flight (ime post-save)", () => window.__e2eCreateStarted === true);
    await release();
    await X.waitDoc("한그.md", "read");
    await main.eval(() => window.__kmShell.idle().then(() => true));

    // Now commit composition after save has finished.
    await main.cdp.send("Input.insertText", { text: "한글" });
    await X.waitDoc("한글.md", "read");
    await main.eval(() => window.__kmShell.idle().then(() => true));
    const afterCommit = await main.eval(() => {
      const title = document.querySelector("#bar .km-title");
      return { value: title.value, dataset: title.dataset.value, readOnly: title.readOnly };
    });
    assert.deepEqual(afterCommit, { value: "한글", dataset: "한글", readOnly: true }, "post-save composition commit renamed the file and locked the title field");
    assert.equal(fs.existsSync(path.join(dir, "한글.md")), true, "한글.md exists on disk after post-save composition commit");
    assert.ok(fs.readFileSync(path.join(dir, "한글.md"), "utf8").includes("ime post-save body"), "한글.md keeps the Draft body");
    assert.equal(fs.existsSync(path.join(dir, "한그.md")), false, "intermediate 한그.md was renamed away");
    assert.equal(Buffer.compare(fs.readFileSync(otherFile), otherBytes), 0, "other.md is unchanged byte for byte");

    // 2) Leave with Ctrl+N without committing composition after save has finished.
    await X.newDraft(() => main.press("Ctrl+KeyN"));
    await X.typeDraft("ime leave-noblur body");
    await main.click("#bar .km-title");
    await main.press("Ctrl+KeyA");
    await main.cdp.send("Input.imeSetComposition", { text: "메", selectionStart: 1, selectionEnd: 1 });
    release = await gateCreateDocument(main);
    await main.press("Ctrl+KeyS");
    await main.waitFor("create_document in flight (ime leave-noblur)", () => window.__e2eCreateStarted === true);
    await release();
    await X.waitDoc("메.md", "read");
    await main.eval(() => window.__kmShell.idle().then(() => true));
    // Update composition after save finished, then leave with Ctrl+N without committing.
    await main.cdp.send("Input.imeSetComposition", { text: "메모", selectionStart: 2, selectionEnd: 2 });
    await X.newDraft(() => main.press("Ctrl+KeyN"));
    await main.eval(() => window.__kmShell.idle().then(() => true));
    assert.equal((await X.snap()).draft, true, "Ctrl+N opened a new Draft");
    assert.equal(fs.existsSync(path.join(dir, "메모.md")), true, "메모.md exists on disk when leaving with Ctrl+N before composition commit");
    assert.ok(fs.readFileSync(path.join(dir, "메모.md"), "utf8").includes("ime leave-noblur body"), "메모.md keeps the Draft body");
    assert.equal(fs.existsSync(path.join(dir, "메.md")), false, "intermediate 메.md was renamed away");
    assert.equal(Buffer.compare(fs.readFileSync(otherFile), otherBytes), 0, "other.md is unchanged byte for byte after Ctrl+N");

    // 3) Repeated Ctrl+S (2x) while composing, then commit "두번글" and leave with Ctrl+N.
    await X.newDraft(() => main.press("Ctrl+KeyN"));
    await X.typeDraft("ime double-save body");
    await main.click("#bar .km-title");
    await main.press("Ctrl+KeyA");
    await main.cdp.send("Input.imeSetComposition", { text: "두번그", selectionStart: 3, selectionEnd: 3 });
    await main.press("Ctrl+KeyS");
    await X.waitDoc("두번그.md", "read");
    await main.eval(() => window.__kmShell.idle().then(() => true));
    await main.press("Ctrl+KeyS");
    await main.eval(() => window.__kmShell.idle().then(() => true));
    await main.cdp.send("Input.insertText", { text: "두번글" });
    await X.waitDoc("두번글.md", "read");
    await main.eval(() => window.__kmShell.idle().then(() => true));
    await X.newDraft(() => main.press("Ctrl+KeyN"));
    await main.eval(() => window.__kmShell.idle().then(() => true));
    assert.equal(fs.existsSync(path.join(dir, "두번글.md")), true, "double Ctrl+S while composing still renames to 두번글.md on commit");
    assert.ok(fs.readFileSync(path.join(dir, "두번글.md"), "utf8").includes("ime double-save body"), "두번글.md keeps the Draft body after double Ctrl+S");
    assert.equal(fs.existsSync(path.join(dir, "두번그.md")), false, "intermediate 두번그.md was renamed away after double Ctrl+S");
    assert.equal(Buffer.compare(fs.readFileSync(otherFile), otherBytes), 0, "other.md is unchanged byte for byte after double Ctrl+S");

    // 4) Measure WebView2 title.blur() during active IME composition: compositionend must fire synchronously before blur.
    await X.newDraft(() => main.press("Ctrl+KeyN"));
    await main.click("#bar .km-title");
    await main.press("Ctrl+KeyA");
    await main.cdp.send("Input.imeSetComposition", { text: "측정", selectionStart: 2, selectionEnd: 2 });
    const blurTrace = await main.eval(() => {
      const title = document.querySelector("#bar .km-title");
      const events = [];
      const onEnd = (e) => events.push({ ev: "compositionend", data: e.data ?? null, value: title.value });
      const onBlur = () => events.push({ ev: "blur", value: title.value });
      title.addEventListener("compositionend", onEnd, { once: true });
      title.addEventListener("blur", onBlur, { once: true });
      events.push({ ev: "before", value: title.value });
      title.blur();
      events.push({ ev: "afterSync", value: title.value });
      return events;
    });
    assert.deepEqual(
      blurTrace.map((e) => [e.ev, e.value]),
      [["before", "측정"], ["compositionend", "측정"], ["blur", "측정"], ["afterSync", "측정"]],
      `WebView2 blur must fire compositionend synchronously with visible text: ${JSON.stringify(blurTrace)}`,
    );
  } finally {
    await release().catch(() => {});
    await X.settleDocument();
    await X.ensureFolder(X.d.a);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("first", "draft.title-ime-queued-leave", "a title committed while Ctrl+N or a second Ctrl+S already waits behind a busy action still names the file", ["bar.title", "key.save", "key.newDocument"], async (X) => {
  const { main } = X;
  const dir = path.join(X.d.root, "fixtures", "draft-title-ime-queued-leave");
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  const release = () => main.eval(() => { window.__e2eReleaseQueue?.(); return true; });
  try {
    await X.ensureFolder(dir);
    for (const [keys, open, done] of [["Ctrl+KeyN", "이동그", "이동글"], ["Ctrl+KeyS", "저장그", "저장글"]]) {
      // Simulated WebView2 composition via CDP (not real Microsoft IME): saved while composing, then the queue is held.
      await X.newDraft(() => main.press("Ctrl+KeyN"));
      await X.typeDraft(`queued body ${done}`);
      await main.click("#bar .km-title");
      await main.press("Ctrl+KeyA");
      await main.cdp.send("Input.imeSetComposition", { text: open, selectionStart: 3, selectionEnd: 3 });
      await main.press("Ctrl+KeyS");
      await X.waitDoc(`${open}.md`, "read");
      await main.eval(() => window.__kmShell.idle().then(() => true));
      await main.eval(() => { void window.__kmShell.enqueue(() => new Promise((r) => { window.__e2eReleaseQueue = r; })); return true; });
      await main.press(keys);
      await main.cdp.send("Input.insertText", { text: done });
      assert.equal(fs.existsSync(path.join(dir, `${open}.md`)), true, `${keys}: nothing is renamed while the queue is held`);
      await release();
      await main.eval(() => window.__kmShell.idle().then(() => true));
      assert.deepEqual(fs.readdirSync(dir).filter((n) => n.startsWith(open.slice(0, 2))), [`${done}.md`], `${keys}: the file has the committed title`);
      assert.ok(fs.readFileSync(path.join(dir, `${done}.md`), "utf8").includes(`queued body ${done}`), `${keys}: the body is kept`);
      if (keys === "Ctrl+KeyN") assert.equal((await X.snap()).draft, true, "Ctrl+N opened a new Draft");
      else await X.waitDoc(`${done}.md`, "read");
    }
  } finally {
    await release().catch(() => {});
    await X.settleDocument();
    await X.ensureFolder(X.d.a);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("first", "draft.title-failed-save-ime", "a title committed during a failed Draft save survives re-composition of the same text", ["bar.title", "bar.archive", "key.save"], async (X) => {
  const { main } = X;
  const dir = path.join(X.d.root, "fixtures", "draft-title-failed-save-ime");
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  let release = async () => {};
  const titleState = () => main.eval(() => {
    const t = document.querySelector("#bar .km-title");
    return { value: t.value, dataset: t.dataset.value, readOnly: t.readOnly, focused: document.activeElement === t };
  });
  try {
    await X.ensureFolder(dir);
    // Simulated WebView2 composition via CDP (not real Microsoft IME): first save fails while re-composing the committed title.
    await X.newDraft(() => main.press("Ctrl+KeyN"));
    await main.type("한");
    release = await gateCreateDocument(main, { failCode: "writeFailed" });
    await X.act("archive");
    await main.waitFor("create_document in flight (failed-save-ime)", () => window.__e2eCreateStarted === true);
    await main.click("#bar .km-title");
    await main.press("Ctrl+KeyA");
    await main.type("한나");
    await main.press("Enter");
    const afterCommit = await titleState();
    assert.equal(afterCommit.value, "한나", `committed title during in-flight save: ${JSON.stringify(afterCommit)}`);
    await main.click("#bar .km-title");
    await main.press("Ctrl+KeyA");
    await main.cdp.send("Input.imeSetComposition", { text: "한나", selectionStart: 2, selectionEnd: 2 });
    const beforeFail = await titleState();
    assert.equal(beforeFail.value, "한나", `re-composing before failure finishes: ${JSON.stringify(beforeFail)}`);
    await release();
    await main.eval(() => window.__kmShell.idle().then(() => true));
    const afterFail = await titleState();
    assert.equal(fs.existsSync(path.join(dir, "한.md")), false, "failed save created no file");
    assert.equal(afterFail.value, "한나", `composing text stayed in the title field: ${JSON.stringify(afterFail)}`);
    if (!afterFail.focused) {
      await main.click("#bar .km-title");
      await main.press("Ctrl+KeyA");
    }
    await main.cdp.send("Input.insertText", { text: "한나" });
    await main.press("Ctrl+KeyS");
    await X.waitDoc("한나.md", "read");
    await main.eval(() => window.__kmShell.idle().then(() => true));
    assert.equal(fs.existsSync(path.join(dir, "한나.md")), true, "saved under committed title 한나.md");
    assert.equal(fs.existsSync(path.join(dir, "한.md")), false, "previous title 한.md was not created");
    assert.equal(await main.eval(() => document.querySelector("#bar .km-title").value), "한나", "title field shows 한나");
  } finally {
    await release().catch(() => {});
    await X.settleDocument();
    await X.ensureFolder(X.d.a);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("first", "reload.keys", "F5 and Ctrl+R reload the open Document from disk", ["key.reloadDocument"], async (X) => {
  const { main, d } = X;
  await X.ensureDoc("beta");
  const file = path.join(d.a, "beta.md");
  fs.appendFileSync(file, "\nreloaded-by-f5\n");
  await main.press("F5");
  await main.waitUntil("the F5 text", 15000, () => (window.__kmShell.surface.editor?.getMarkdown() ?? "").includes("reloaded-by-f5") && window.__kmShell.bridge.isReady);
  fs.appendFileSync(file, "\nreloaded-by-ctrl-r\n");
  await main.eval(() => document.getElementById("doc").contentWindow.focus());
  await main.press("Ctrl+KeyR");
  await main.waitUntil("the Ctrl+R text", 15000, () => (window.__kmShell.surface.editor?.getMarkdown() ?? "").includes("reloaded-by-ctrl-r") && window.__kmShell.bridge.isReady);
  assert.equal(await main.eval(() => !!window.__kmShell && !!document.getElementById("bar")), true, "the shell itself did not reload");
  assert.ok(endsWithPath((await X.snap()).path, "\\beta.md"));
});

test("first", "save.conflict-dialog", "a file changed outside Kissmark fails the save and leaving asks 다시 시도 / 버리고 닫기 / 취소", ["dialog.failed-write", "notice.dismiss"], async (X) => {
  const { main, tr, d } = X;
  await X.ensureDoc("beta");
  await main.press("Ctrl+KeyE");
  await X.waitMode("edit");
  await sleep(1100); // the outside write needs a later timestamp than the open one
  fs.appendFileSync(path.join(d.a, "beta.md"), "\nchanged outside\n");
  // Since #74 the open file is polled: in Edit Mode the outside write first raises the kept-edits notice.
  const watched = await X.waitNotice("the kept-edits notice");
  assert.equal(watched.text, tr("다른 곳에서 이 문서가 바뀌었습니다. 수정 중이어서 화면을 새로고침하지 않았습니다."));
  await X.dismissNotice(); // the press moved the focus to the notice's button
  await X.focusEditor();
  await main.type("conflict ");
  await main.waitUntil("the failed autosave", 10000, () => window.__kmShell.session().saveError === "changedExternally");
  await main.press("Ctrl+KeyS");
  const n = await X.waitNotice("the save failure");
  assert.equal(n.text, [tr("문서가 Kissmark 밖에서 바뀌었습니다."), tr("문서를 다시 열거나, 편집 내용을 다른 곳에 복사해 두세요.")].join(" "));
  assert.equal((await X.snap()).mode, "edit");
  await X.dismissNotice();
  await X.clickRow("alpha");
  await X.waitDialog(tr("문서를 저장하지 못했습니다"));
  const dlg = await X.dialog();
  assert.deepEqual(dlg.buttons, [tr("다시 시도"), tr("변경 내용 버리고 닫기"), tr("취소")]);
  await X.noHangul(main, "#dialog");
  await X.dialogClick(2); // 취소
  assert.ok(endsWithPath((await X.snap()).path, "\\beta.md"));
  await X.clickRow("alpha");
  await X.waitDialog(tr("문서를 저장하지 못했습니다"));
  await main.click("#dialog .km-dialog-actions button:nth-child(1)"); // 다시 시도: still changed outside, so it asks again
  await sleep(400);
  await X.waitDialog(tr("문서를 저장하지 못했습니다"));
  await X.dialogClick(1); // 변경 내용 버리고 닫기
  await X.waitDoc("alpha.md", "read");
  assert.ok(!fs.readFileSync(path.join(d.a, "beta.md"), "utf8").includes("conflict "), "the discarded edit never reached the file");
});

test("first", "close.button", "닫기 closes the Document and shows the Folder prompt; its 새 문서 starts a Draft", ["bar.close", "empty.new"], async (X) => {
  const { main, tr } = X;
  await X.ensureDoc("alpha");
  await X.act("close");
  await main.waitFor("no Document", () => !window.__kmShell.session() && document.getElementById("doc").classList.contains("gone"));
  await main.eval(() => window.__kmShell.idle().then(() => true));
  await sleep(500); // the closed state must hold, not flip back to a Document
  const ui = await main.eval(() => ({ hidden: document.getElementById("empty").hidden, action: document.getElementById("empty").dataset.action, title: document.getElementById("empty-title").textContent, bar: document.querySelector("#bar .km-title").value }));
  assert.deepEqual(ui, { hidden: false, action: "new", title: tr("문서를 선택하세요"), bar: "" });
  assert.equal((await X.slot("close")).disabled, true);
  await X.noHangul(main, "#empty");
  await X.newDraft(() => main.click("#empty-action"));
  await X.settleDocument();
});

test("first", "source-only.large-document", "a Document over 2 MB opens in 코드 보기 with the toggle on and disabled", ["bar.source"], async (X) => {
  const { main, tr } = X;
  await X.ensureFolder(X.d.a);
  await X.clickRow("big");
  await main.waitUntil("big.md", 60000, () => (window.__kmShell.session()?.path ?? "").toLowerCase().endsWith("\\big.md") && window.__kmShell.bridge.isReady);
  const s = await X.slot("source");
  assert.deepEqual([s.disabled, s.pressed, s.label], [true, "true", tr("큰 문서는 코드 보기로만 열 수 있습니다")]);
  await X.openDoc("alpha");
  assert.deepEqual([(await X.slot("source")).disabled, (await X.slot("source")).pressed], [false, "false"]);
});

test("first", "editor.info-card", "the 문서 정보 card in the Document expands and collapses, and the choice is saved", ["editor.info"], async (X) => {
  const { main } = X;
  await X.ensureDoc("alpha");
  const head = () => main.eval(() => document.getElementById("doc").contentDocument.querySelector(".km-di-head")?.getAttribute("aria-expanded") ?? null);
  const was = await main.waitFor("the info card", () => document.getElementById("doc").contentDocument.querySelector(".km-di-head")?.getAttribute("aria-expanded"));
  await main.eval(() => document.getElementById("doc").contentDocument.querySelector(".km-di-head").click());
  await main.waitFor("the card toggled", (was) => document.getElementById("doc").contentDocument.querySelector(".km-di-head").getAttribute("aria-expanded") !== was, was);
  await X.savedPrefs("infoExpanded", (s) => s.infoExpanded === (was !== "true"));
  await main.eval(() => document.getElementById("doc").contentDocument.querySelector(".km-di-head").click());
  await main.waitFor("the card back", (was) => document.getElementById("doc").contentDocument.querySelector(".km-di-head").getAttribute("aria-expanded") === was, was);
  assert.equal(await head(), was);
  if (X.lang === "en") {
    const found = await main.eval(() => { const doc = document.getElementById("doc").contentDocument; const t = doc.querySelector(".km-di-card")?.textContent ?? ""; return /[\uac00-\ud7a3]/.test(t.replace(/docs-a.*$/s, "")) ? t : ""; });
    assert.equal(found, "", "the info card is in English");
  }
});

// ---- Folder switching, layout ----

test("first", "folder.switch", "the Folder control and Ctrl+O switch Folders; an empty Folder says so", ["bar.folder", "key.openFolder", "empty.no-documents", "native.folder-dialog"], async (X) => {
  const { main, tr, d } = X;
  await X.ensureDoc("alpha");
  X.pick(d.b);
  await main.click("#bar .km-folder-ctl");
  await main.waitUntil("docs-b", 10000, () => window.__kmShell.folder()?.name === "docs-b" && !window.__kmShell.session());
  await main.waitFor("its tree", () => window.__e2e.all("#tree .km-row[role=treeitem]").length === 2);
  assert.deepEqual(await X.treeNames(), ["other", "second"]);
  assert.equal(await main.eval(() => document.querySelector("#bar .km-folder-ctl").getAttribute("aria-label")), tr("폴더 %@, 다른 폴더 열기", "docs-b"));
  assert.equal(await main.eval(() => !!document.querySelector("#tree .km-rule")), false, "no rule without root Folders");
  X.pick(null);
  await main.press("Ctrl+KeyO");
  await main.eval(() => window.__kmShell.idle().then(() => true));
  assert.equal((await X.snap()).folderName, "docs-b", "a cancelled dialog keeps the Folder");
  X.pick(d.empty);
  await main.press("Ctrl+KeyO");
  await main.waitUntil("docs-empty", 10000, () => window.__kmShell.folder()?.name === "docs-empty");
  const ui = await main.eval(() => ({ action: document.getElementById("empty").dataset.action, title: document.getElementById("empty-title").textContent, body: document.getElementById("empty-body").textContent }));
  assert.deepEqual(ui, { action: "new", title: tr("문서가 없습니다"), body: tr("이 폴더에는 Markdown 문서가 없습니다. 새로 만드세요.") });
  await X.noHangul(main, "#bar, #empty, #sidebar", USER_TEXT);
  await X.ensureFolder(d.a);
  assert.deepEqual((await X.treeNames()).slice(0, 2), ["sub", "alpha"]);
});

test("first", "layout.compact", "a narrow window collapses the sidebar and moves every action into ›", ["bar.more", "pop.rows", "bar.sidebar"], async (X) => {
  const { main } = X;
  await X.ensureDoc("alpha");
  await X.ensureSidebar();
  await main.cdp.send("Emulation.setDeviceMetricsOverride", { width: 480, height: 700, deviceScaleFactor: 0, mobile: false });
  try {
    await main.waitFor("the compact bar", () => window.innerWidth <= 480 && document.getElementById("bar").classList.contains("compact") && document.getElementById("body").classList.contains("sidebar-hidden"));
    assert.equal(await main.eval(() => window.__e2e.all("#bar .km-cluster [data-slot]").filter((b) => b.dataset.slot !== "more").every((b) => b.hidden)), true);
    await main.click('#bar [data-slot="more"]');
    await main.waitFor("the popover", () => !!document.getElementById("pop"));
    const rows = await main.eval(() => window.__e2e.all("#pop .km-pop-row").map((r) => r.dataset.slot));
    assert.deepEqual(rows, ["new", "source", "changes", "find", "mode", "pin", "archive", "export", "copyPath", "reveal", "settings", "close"]);
    await main.click('#pop [data-slot="find"]');
    await main.waitFor("the find bar from the popover", () => !document.getElementById("findbar").hidden && !document.getElementById("pop"));
    assert.equal(await main.eval(() => document.getElementById("findbar").getBoundingClientRect().right <= window.innerWidth + 1), true, "the find bar fits the narrow window");
    await main.press("Escape");
  } finally {
    await main.cdp.send("Emulation.clearDeviceMetricsOverride");
  }
  await main.waitFor("the wide bar back, the sidebar restored", () => !document.getElementById("bar").classList.contains("compact") && !document.getElementById("body").classList.contains("sidebar-hidden"));
});

// ---- Settings window ----

test("first", "settings.open", "설정 opens one Settings window, from the action and from Ctrl+,", ["bar.settings", "key.openSettings", "settings.window", "settings.status"], async (X) => {
  const { main, tr, o } = X;
  await X.ensureDoc("alpha");
  const sp = await X.openSettings();
  assert.equal(await sp.eval(() => document.title), tr("설정"));
  assert.equal(await sp.eval(() => document.documentElement.lang), X.lang);
  assert.equal(await sp.waitUntil("the window shown", 10000, () => window.__TAURI__.window.getCurrentWindow().isVisible()), true);
  await main.press("Ctrl+Comma");
  await sleep(500);
  assert.equal((await listTargets(o)).filter(isSettingsTarget).length, 1, "there is never a second Settings window");
  const tabs = await sp.eval(() => window.__e2e.all(".settings .tabs [role=tab]").map((b) => [b.dataset.tab, b.textContent, b.getAttribute("aria-selected")]));
  assert.deepEqual(tabs, [["general", tr("일반"), "true"], ["typography", tr("타이포그래피"), "false"], ["theme", tr("테마"), "false"], ["connections", tr("연결"), "false"], ["shortcuts", tr("단축키"), "false"], ["mirror", tr("미러"), "false"]]);
  assert.equal(await sp.eval(() => document.querySelector(".settings .status").textContent), tr("변경 사항은 자동으로 저장됩니다."));
  assert.equal(await sp.eval(() => { const e = new MouseEvent("contextmenu", { bubbles: true, cancelable: true }); document.body.dispatchEvent(e); return e.defaultPrevented; }), true);
});

test("first", "settings.tabs", "the six tabs switch by click and by the arrow, Home and End keys", ["settings.tabs"], async (X) => {
  const sp = await X.openSettings();
  const selected = () => sp.eval(() => document.querySelector(".settings .tabs [aria-selected=true]").dataset.tab);
  for (const id of ["typography", "theme", "connections", "shortcuts", "mirror", "general"]) {
    await X.tab(id);
    assert.equal(await sp.eval(() => document.getElementById("settings-panel").children.length > 0), true, `${id} renders`);
    await X.noHangul(sp, ".settings", USER_TEXT);
  }
  await sp.eval(() => document.getElementById("tab-general").focus());
  await sp.press("ArrowRight");
  assert.equal(await selected(), "typography");
  await sp.press("End");
  assert.equal(await selected(), "mirror");
  await sp.press("ArrowRight");
  assert.equal(await selected(), "general", "→ wraps");
  await sp.press("ArrowLeft");
  assert.equal(await selected(), "mirror", "← wraps");
  await sp.press("Home");
  assert.equal(await selected(), "general");
  assert.equal(await sp.eval(() => document.activeElement.id), "tab-general", "the focus follows the selected tab");
});

test("first", "settings.general", "일반: 슬롭 제거, 최근 문서 개수, 언어, 보관 폴더, 기본 앱, 업데이트 확인", ["settings.textLint", "settings.recentCount", "settings.language", "settings.archiveFolder", "settings.defaultApp", "settings.updatesEnabled", "native.archive-dialog"], async (X) => {
  const { main, tr, d } = X;
  await X.ensureDoc("alpha");
  const sp = await X.tab("general");
  const checked = (label) => sp.eval((l) => window.__e2e.byLabel(l).checked, label);

  assert.equal(await checked(tr("슬롭 제거")), true);
  await sp.click((l) => window.__e2e.byLabel(l), tr("슬롭 제거"));
  await X.savedPrefs("textLintEnabled off", (s) => s.textLintEnabled === false);
  await main.waitFor("the shell hears it", () => window.__kmShell.preferences().textLintEnabled === false);
  await sp.click((l) => window.__e2e.byLabel(l), tr("슬롭 제거"));
  await X.savedPrefs("textLintEnabled on", (s) => s.textLintEnabled === true);
  await sp.waitFor("the status line settles", (t) => document.querySelector(".settings .status").textContent === t, tr("변경 사항은 자동으로 저장됩니다."));

  const count = tr("최근 문서 개수");
  const setCount = async (text) => { await sp.eval((l) => { const e = window.__e2e.byLabel(l); e.focus(); e.select(); }, count); await sp.type(text); };
  assert.equal(await sp.eval((l) => window.__e2e.byLabel(l).value, count), "8");
  assert.ok(await main.eval(() => !!window.__e2e.sectionHead("recents")), "최근 is listed before the change");
  await setCount("0");
  await X.savedPrefs("recentCount 0", (s) => s.recentCount === 0);
  await main.waitFor("최근 disappears from the sidebar", () => !window.__e2e.sectionHead("recents"));
  await setCount("2");
  await X.savedPrefs("recentCount 2", (s) => s.recentCount === 2);
  await main.waitFor("two 최근 rows", () => window.__e2e.all("#sections .km-row").filter((r) => (r.dataset.key ?? "").startsWith("p:recents:")).length === 2);
  await setCount("99"); // out of range: not saved while typing, clamped when the field is left
  await sp.eval((l) => window.__e2e.byLabel(l).blur(), count);
  await X.savedPrefs("recentCount clamps to 30", (s) => s.recentCount === 30);
  assert.equal(await sp.eval((l) => window.__e2e.byLabel(l).value, count), "30");
  await sp.eval((l) => { const e = window.__e2e.byLabel(l); e.focus(); window.__e2e.set(e, "", "input"); e.dispatchEvent(new Event("change", { bubbles: true })); }, count);
  await X.savedPrefs("an empty field returns to 8", (s) => s.recentCount === 8);
  assert.equal(await sp.eval((l) => window.__e2e.byLabel(l).value, count), "8");

  const language = await sp.eval((l) => { const e = window.__e2e.byLabel(l); return { value: e.value, options: [...e.options].map((o) => o.value) }; }, tr("앱 언어"));
  assert.deepEqual(language, { value: "system", options: ["system", "ko", "en", "ja", "zh-Hans"] });

  const folderPath = () => sp.eval(() => document.querySelector(".km-archive-folder-path").textContent);
  const archiveBefore = await sp.waitFor("the archive folder line", () => document.querySelector(".km-archive-folder-path").textContent);
  X.pick(null);
  await sp.click((t) => window.__e2e.button(t), tr("보관 폴더 선택"));
  await sp.waitFor("the button back", (t) => !window.__e2e.button(t).disabled, tr("보관 폴더 선택"));
  assert.equal(await folderPath(), archiveBefore, "a cancelled dialog keeps the folder");
  X.pick(d.archive2);
  await sp.click((t) => window.__e2e.button(t), tr("보관 폴더 선택"));
  await sp.waitFor("the new archive folder", () => /archive-2$/i.test(document.querySelector(".km-archive-folder-path").textContent));

  const app = await sp.waitUntil("the default-app row", 10000, (open, isDefault) => {
    const b = window.__e2e.button(open) ?? window.__e2e.button(isDefault);
    const status = b?.closest(".group").querySelector("[role=status]").textContent;
    return b && status ? { status, disabled: b.disabled } : null;
  }, tr("Windows 기본 앱 설정 열기"), tr("Kissmark가 기본 앱입니다"));
  assert.ok(app.status.length > 0);

  const update = tr("업데이트 확인");
  const updateButton = () => sp.eval(() => { const b = window.__e2e.all("#settings-panel .group").at(-1).querySelector("button"); return { label: b.textContent, disabled: b.disabled }; });
  assert.equal(await checked(update), true);
  assert.ok([update, tr("업데이트")].includes((await updateButton()).label));
  await sp.waitUntil("the launch update check to end", 15000, () => !window.__e2e.all("#settings-panel .group").at(-1).querySelector("button").disabled);
  await sp.click((l) => window.__e2e.byLabel(l), update);
  await X.savedPrefs("updates off", (s) => s.updates?.enabled === false);
  assert.equal((await updateButton()).disabled, true, "the manual check is off with the setting");
  await sp.click((l) => window.__e2e.byLabel(l), update);
  await X.savedPrefs("updates on", (s) => s.updates?.enabled === true);
  assert.equal(await sp.eval(() => /^\d+\.\d+\.\d+/.test(window.__e2e.all("#settings-panel .group").at(-1).querySelector(".val").textContent)), true, "the app version is shown");
  await X.noHangul(sp, ".settings", USER_TEXT);
});

test("first", "settings.general-external", "일반: 업데이트 확인 asks GitHub once; Windows 기본 앱 설정 열기 opens Windows Settings", ["settings.updateCheck", "settings.defaultApp", "native.default-apps"], async (X) => {
  const { tr } = X;
  const sp = await X.tab("general");
  const update = tr("업데이트 확인");
  if (!(await sp.eval((t) => !!window.__e2e.button(t), update))) skip("a newer release is already known: the button now opens the release page in a browser");
  await sp.click((t) => window.__e2e.button(t), update);
  const after = await sp.waitUntil("the check to finish", 20000, (check, open) => {
    const b = window.__e2e.button(check) ?? window.__e2e.button(open);
    return b && !b.disabled ? { label: b.textContent, status: b.closest(".row").querySelector("[role=status]").textContent } : null;
  }, update, tr("업데이트"));
  const quiet = ["", tr("게시된 버전이 없습니다."), tr("업데이트를 확인하지 못했습니다.")];
  assert.ok(quiet.includes(after.status) || after.status.startsWith(tr("새 버전 %@", "")), `update status: ${after.status}`);
  const open = tr("Windows 기본 앱 설정 열기");
  if (await sp.eval((t) => !!window.__e2e.button(t) && !window.__e2e.button(t).disabled, open)) {
    await sp.click((t) => window.__e2e.button(t), open);
    await sleep(800);
    assert.equal(await sp.eval((t) => window.__e2e.button(t).closest(".row").querySelector("[role=alert]").textContent, open), "");
  }
}, { external: true });

test("first", "settings.typography", "타이포그래피: every select, slider, switch, font field and reset saves and reaches the Document", ["settings.textSize", "settings.textAlign", "settings.englishFont", "settings.spacing", "settings.spacingReset", "settings.codeFont", "settings.codeSpacing", "settings.codeWrap", "settings.codeReset", "settings.elementSize", "settings.elementWeight", "settings.elementReset", "settings.typographyReset"], async (X) => {
  const { main, tr } = X;
  await X.ensureDoc("alpha");
  const sp = await X.tab("typography");
  const setSelect = (label, value, nth = 0) => sp.eval((l, v, n) => window.__e2e.set(window.__e2e.byLabel(l, n), v, "change"), label, value, nth);
  const setRange = (label, value, nth = 0) => sp.eval((l, v, n) => window.__e2e.set(window.__e2e.byLabel(l, n), v, "input"), label, value, nth);
  const docVar = (name) => main.eval((n) => document.getElementById("doc").contentDocument.documentElement.style.getPropertyValue(n), name);
  const typo = (desc, test) => X.savedPrefs(desc, (s) => test(s.typography ?? {}));

  assert.equal(await setSelect(tr("글자 크기"), "large"), "large");
  await typo("textSize large", (t) => t.textSize === "large");
  await main.waitFor("the Document font scale", () => document.getElementById("doc").contentDocument.documentElement.style.getPropertyValue("--km-font-scale") === "1");
  await setSelect(tr("정렬"), "justify");
  await typo("textAlign justify", (t) => t.textAlign === "justify");
  await main.waitFor("the Document alignment", () => document.getElementById("doc").contentDocument.documentElement.style.getPropertyValue("--km-text-align") === "justify");
  await setSelect(tr("영문 글꼴"), "inter");
  await typo("englishFont inter", (t) => t.englishFont === "inter");

  const body = [["행간", "lineHeight"], ["자간", "letterSpacingEm"], ["장폭", "measureCh"], ["문단 간격", "paragraphSpacingEm"], ["들여쓰기", "indentEm"]];
  const reset = tr("간격 기본값으로");
  assert.equal(await sp.eval((t) => window.__e2e.button(t).disabled, reset), true, "nothing to reset yet");
  for (const [key, field] of body) {
    const max = Number(await sp.eval((l) => window.__e2e.byLabel(l).max, tr(key)));
    await setRange(tr(key), max);
    await typo(`${field} at its maximum`, (t) => t.spacing?.[field] === max);
    assert.equal(await sp.eval((l) => { const e = window.__e2e.byLabel(l); return e.getAttribute("aria-valuetext") === e.closest(".row").querySelector(".val").textContent; }, tr(key)), true);
  }
  assert.notEqual(await docVar("--km-user-line-height"), "");
  await sp.click((t) => window.__e2e.button(t), reset);
  await typo("body spacing cleared", (t) => body.every(([, f]) => t.spacing?.[f] == null));
  assert.equal(await sp.eval((t) => window.__e2e.button(t).disabled, reset), true);
  await main.waitFor("the Document spacing override gone", () => document.getElementById("doc").contentDocument.documentElement.style.getPropertyValue("--km-user-line-height") === "");

  const codeReset = tr("코드 기본값으로");
  await sp.eval((l) => { const e = window.__e2e.byLabel(l); e.focus(); window.__e2e.set(e, "Consolas", "input"); e.dispatchEvent(new Event("change", { bubbles: true })); }, tr("코드 글꼴"));
  await typo("code font", (t) => t.code?.fontFamily === "Consolas");
  for (const [key, field] of [["행간", "codeLineHeight"], ["자간", "codeLetterSpacingEm"], ["장폭", "codeMeasureCh"]]) {
    const min = Number(await sp.eval((l) => window.__e2e.byLabel(l, 1).min, tr(key)));
    await setRange(tr(key), min, 1);
    await typo(`${field} at its minimum`, (t) => t.spacing?.[field] === min);
  }
  const wrap = tr("긴 줄 자동 줄바꿈");
  assert.equal(await sp.eval((l) => window.__e2e.byLabel(l).checked, wrap), true);
  await sp.click((l) => window.__e2e.byLabel(l), wrap);
  await typo("wrapsLines off", (t) => t.code?.wrapsLines === false);
  await sp.click((t) => window.__e2e.button(t), codeReset);
  await typo("code settings cleared", (t) => !t.code?.fontFamily && t.code?.wrapsLines == null && t.spacing?.codeLineHeight == null);
  assert.equal(await sp.eval((l) => window.__e2e.byLabel(l).value, tr("코드 글꼴")), "");
  assert.equal(await sp.eval((t) => window.__e2e.button(t).disabled, codeReset), true);

  await sp.click("#settings-panel details.acc summary"); // 본문
  await sp.waitFor("the element rows", () => document.querySelector("#settings-panel details.acc").open);
  await setRange(tr("크기"), 1.5);
  await typo("body size ×1.5", (t) => t.elements?.body?.sizeScale === 1.5);
  await setSelect(tr("굵기"), "700");
  await typo("body weight 700", (t) => t.elements?.body?.weight === 700);
  await sp.click((t) => window.__e2e.button(t), tr("기본값으로"));
  await typo("body element cleared", (t) => t.elements?.body == null);
  assert.equal(await sp.eval((l) => window.__e2e.byLabel(l).closest(".row").querySelector(".val").textContent, tr("크기")), tr("자동"));

  const all = tr("모두 초기화");
  assert.equal(await sp.eval((t) => window.__e2e.button(t).disabled, all), true);
  await setRange(tr("행간"), 2);
  await setRange(tr("크기"), 1.2);
  await typo("two overrides", (t) => t.spacing?.lineHeight === 2 && t.elements?.body?.sizeScale === 1.2);
  await sp.click((t) => window.__e2e.button(t), all);
  await typo("everything cleared", (t) => Object.keys(t.spacing ?? {}).length === 0 && t.elements?.body == null);
  assert.equal(await sp.eval((t) => window.__e2e.button(t).disabled, all), true);

  await setSelect(tr("글자 크기"), "medium");
  await setSelect(tr("정렬"), "start");
  await setSelect(tr("영문 글꼴"), "system");
  await typo("the defaults back", (t) => t.textSize === "medium" && t.textAlign === "start" && t.englishFont === "system");
  await X.noHangul(sp, ".settings", USER_TEXT);
});

test("first", "settings.theme", "테마: 화면 모드, the theme list, 포인트 컬러 and 요소 색 save and repaint both windows", ["settings.appearance", "settings.themeList", "settings.accent", "settings.accentReset", "settings.colorTarget", "settings.elementColor", "settings.elementColorReset"], async (X) => {
  const { main, tr } = X;
  await X.ensureDoc("alpha");
  const sp = await X.tab("theme");
  const mode = tr("화면 모드");
  for (const scheme of ["dark", "light"]) {
    await sp.eval((l, v) => window.__e2e.set(window.__e2e.byLabel(l), v, "change"), mode, scheme);
    await X.savedPrefs(`appearance ${scheme}`, (s) => s.appearance === scheme);
    await sp.waitFor(`Settings in ${scheme}`, (v) => document.documentElement.style.colorScheme === v, scheme);
    await main.waitFor(`the shell in ${scheme}`, (v) => document.documentElement.style.colorScheme === v, scheme);
    await main.waitFor(`the Document in ${scheme}`, (v) => document.getElementById("doc").contentDocument.documentElement.dataset.kmScheme === v, scheme);
  }

  const themes = () => sp.eval(() => window.__e2e.all(".themes [role=radio]").map((b) => [b.dataset.id, b.getAttribute("aria-checked")]));
  let list = await themes();
  assert.ok(list.length >= 5 && list[0][0] === "system" && list[0][1] === "true", "the system theme is selected first");
  const bg = await main.eval(() => document.documentElement.style.getPropertyValue("--km-bg"));
  await sp.click(".themes [role=radio]:nth-child(2)");
  await X.savedPrefs("the second theme", (s) => s.theme === list[1][0]);
  await main.waitFor("the shell repainted", (was) => document.documentElement.style.getPropertyValue("--km-bg") !== was, bg);
  assert.equal((await themes())[1][1], "true");
  await sp.eval(() => document.querySelector('.themes [aria-checked="true"]').focus());
  await sp.press("ArrowRight");
  await X.savedPrefs("→ selects the third theme", (s) => s.theme === list[2][0]);
  await sp.press("ArrowLeft");
  await sp.press("ArrowUp");
  await X.savedPrefs("← and ↑ go back to the first theme", (s) => s.theme === "system");
  assert.equal(await sp.eval(() => document.activeElement.dataset.id), "system", "the focus stays on the selected theme");

  const accent = tr("포인트 컬러");
  const themeColor = tr("테마 색으로");
  assert.equal(await sp.eval((t) => window.__e2e.button(t, 0).disabled, themeColor), true);
  await sp.eval((l) => window.__e2e.set(window.__e2e.byLabel(l), "#ff0000", "input"), accent);
  await X.savedPrefs("the accent", (s) => s.themeAccents?.["system.light"] === "#FF0000");
  await main.waitFor("the shell accent", () => document.documentElement.style.getPropertyValue("--km-accent").toUpperCase() === "#FF0000");
  await sp.click((t) => window.__e2e.button(t, 0), themeColor);
  await X.savedPrefs("the accent reset", (s) => s.themeAccents?.["system.light"] == null);

  const seg = () => sp.eval(() => window.__e2e.all(".seg [role=radio]").map((b) => [b.dataset.v, b.getAttribute("aria-checked")]));
  assert.deepEqual(await seg(), [["light", "true"], ["dark", "false"]]);
  await sp.click('.seg [data-v="dark"]');
  assert.deepEqual(await seg(), [["light", "false"], ["dark", "true"]]);
  await sp.eval((l) => window.__e2e.set(window.__e2e.byLabel(l), "#00ff00", "input"), tr("본문"));
  await X.savedPrefs("the dark body color", (s) => s.typography?.elements?.body?.color?.dark === "#00FF00" && s.typography.elements.body.color.light == null);
  await sp.eval(() => document.querySelector('.seg [aria-checked="true"]').focus());
  await sp.press("ArrowLeft");
  assert.deepEqual(await seg(), [["light", "true"], ["dark", "false"]]);
  assert.equal(await sp.eval((t) => window.__e2e.button(t, 1).disabled, themeColor), true, "light has no body color of its own");
  await sp.click('.seg [data-v="dark"]');
  await sp.click((t) => window.__e2e.button(t, 1), themeColor);
  await X.savedPrefs("the body color reset", (s) => s.typography?.elements?.body == null);

  await sp.eval((l) => window.__e2e.set(window.__e2e.byLabel(l), "system", "change"), mode);
  await X.savedPrefs("appearance system", (s) => s.appearance === "system");
  await X.noHangul(sp, ".settings", USER_TEXT);
});

test("first", "settings.shortcuts", "단축키: the list, and a sidebar shortcut that is captured, rejected when taken, used by the shell and cleared", ["settings.shortcutList", "settings.sidebarShortcut", "settings.sidebarShortcutClear", "key.toggleSidebar"], async (X) => {
  const { main, tr } = X;
  await X.ensureDoc("alpha");
  await X.ensureSidebar();
  const sp = await X.tab("shortcuts");
  const keys = await sp.eval(() => window.__e2e.all("#settings-panel kbd").map((k) => k.textContent));
  for (const k of ["Ctrl+O", "Ctrl+R / F5", "Ctrl+N", "Ctrl+E", "Ctrl+S", "Ctrl+F", "Ctrl+Shift+F", "Ctrl+Shift+D", "Ctrl+0", "Ctrl+-", "Ctrl+Shift+L", "Ctrl+,"]) assert.ok(keys.includes(k), `${k} is listed`);
  const field = () => sp.eval(() => { const f = document.querySelector("#settings-panel .shortcut"); return { value: f.value, placeholder: f.placeholder, error: document.getElementById("shortcut-error").textContent, focus: document.activeElement === f }; });
  assert.deepEqual(await field(), { value: "", placeholder: tr("지정 안 됨"), error: "", focus: false });
  assert.equal(await sp.eval((t) => window.__e2e.button(t).disabled, tr("지우기")), true);
  await sp.click("#settings-panel .shortcut");
  assert.deepEqual([(await field()).focus, (await field()).placeholder], [true, tr("키 조합 누르기")]);
  await sp.press("Ctrl+KeyS");
  assert.equal((await field()).error, tr("이미 사용 중인 단축키입니다."));
  await sp.press("KeyA");
  assert.deepEqual([(await field()).error, (await field()).value], [tr("Ctrl, Alt 또는 기능 키를 사용하세요."), ""]);
  await sp.press("Ctrl+Alt+KeyK");
  await sp.waitFor("the captured shortcut", () => document.querySelector("#settings-panel .shortcut").value === "Ctrl+Alt+K");
  assert.equal((await field()).error, "");
  await X.savedPrefs("the sidebar shortcut", (s) => s.sidebarShortcut === "Ctrl+Alt+KeyK");
  await main.waitFor("the shell hears it", () => window.__kmShell.preferences().sidebarShortcut === "Ctrl+Alt+KeyK");
  await main.press("Ctrl+Alt+KeyK");
  await main.waitFor("the shortcut hides the sidebar", () => !window.__kmShell.sidebar().shown);
  await main.eval(() => document.getElementById("doc").contentWindow.focus());
  await main.press("Ctrl+Alt+KeyK");
  await main.waitFor("and shows it again from inside the editor", () => window.__kmShell.sidebar().shown);

  await sp.eval(() => document.querySelector("#settings-panel .shortcut").focus());
  await sp.press("Escape");
  assert.equal((await field()).focus, false, "Escape leaves the field");
  await sp.click((t) => window.__e2e.button(t), tr("지우기"));
  await X.savedPrefs("the shortcut cleared", (s) => s.sidebarShortcut == null);
  assert.deepEqual([(await field()).value, (await field()).focus], ["", true]);
  await main.waitFor("the shell hears it", () => !window.__kmShell.preferences().sidebarShortcut);
  await main.press("Ctrl+Alt+KeyK");
  await sleep(200);
  assert.equal((await X.snap()).sidebar.shown, true, "a cleared shortcut does nothing");
  await X.noHangul(sp, ".settings", USER_TEXT);
});

test("first", "settings.mirror", "미러: add a folder, reject it twice, send everything, remove it", ["settings.mirrorAdd", "settings.mirrorSend", "settings.mirrorRemove", "native.mirror-dialog"], async (X) => {
  const { tr, d } = X;
  await X.ensureFolder(d.a);
  const sp = await X.tab("mirror");
  const view = () => sp.eval((add, send) => ({
    status: document.querySelector("#settings-panel [role=status]").textContent, rows: window.__e2e.all("#settings-panel .km-mirror-path").map((p) => p.textContent),
    message: window.__e2e.all("#settings-panel [role=status]").at(-1).textContent, add: window.__e2e.button(add).disabled, send: window.__e2e.button(send).disabled,
  }), tr("폴더 추가…"), tr("지금 모두 보내기"));
  await sp.waitFor("the empty list", (t) => document.querySelector("#settings-panel [role=status]").textContent === t, tr("아직 미러 폴더가 없습니다."));
  assert.deepEqual([(await view()).add, (await view()).send], [false, true]);
  X.pick(null);
  await sp.click((t) => window.__e2e.button(t), tr("폴더 추가…"));
  await sp.waitFor("the button back", (t) => !window.__e2e.button(t).disabled, tr("폴더 추가…"));
  assert.deepEqual((await view()).rows, []);
  X.pick(d.mirror);
  await sp.click((t) => window.__e2e.button(t), tr("폴더 추가…"));
  await sp.waitFor("the target row", () => document.querySelectorAll("#settings-panel .km-mirror-path").length === 1);
  let v = await view();
  assert.ok(endsWithPath(v.rows[0], "\\mirror"));
  assert.deepEqual([v.status, v.send], ["", false]);
  await sp.click((t) => window.__e2e.button(t), tr("폴더 추가…"));
  await sp.waitFor("the duplicate refusal", (t) => window.__e2e.all("#settings-panel [role=status]").at(-1).textContent === t, tr("이미 추가한 미러 폴더입니다."));
  X.pick(d.a);
  await sp.click((t) => window.__e2e.button(t), tr("폴더 추가…"));
  await sp.waitFor("the overlap refusal", (t) => window.__e2e.all("#settings-panel [role=status]").at(-1).textContent === t, tr("미러 폴더가 Folder와 겹칩니다."));
  assert.equal((await view()).rows.length, 1);

  await sp.click((t) => window.__e2e.button(t), tr("지금 모두 보내기"));
  await sp.waitUntil("everything sent", 30000, (t) => window.__e2e.all("#settings-panel [role=status]").at(-1).textContent === t, tr("모든 미러 폴더에 보냈습니다."));
  const copies = markdownFiles(d.mirror).map((f) => path.basename(f));
  for (const name of ["alpha.md", "beta.md", "gamma.md", "delta.md"]) assert.ok(copies.includes(name), `${name} was mirrored (${copies.join(", ")})`);
  await X.noHangul(sp, ".settings", USER_TEXT);

  assert.equal(await sp.eval(() => document.querySelector(".km-mirror-remove").getAttribute("aria-label")), tr("미러 폴더 제거: %@", "mirror"));
  await sp.click(".km-mirror-remove");
  await sp.waitFor("the list empty again", (t) => !document.querySelector(".km-mirror-path") && document.querySelector("#settings-panel [role=status]").textContent === t, tr("아직 미러 폴더가 없습니다."));
  assert.ok(markdownFiles(d.mirror).length >= 4, "removing a target deletes no copies");
});

test("first", "settings.connections", "연결: the search and install sheets open, react to their fields and close", ["settings.connectionsSearch", "settings.connectionsInstall", "settings.connectionsDiagnostics", "native.project-dialog"], async (X) => {
  const { tr, d } = X;
  const sp = await X.tab("connections");
  await sp.waitFor("the tab", () => !!document.querySelector("[data-connections-search]"));
  assert.equal(await sp.eval(() => document.querySelector(".km-connections-empty strong").textContent), tr("추가한 연결이 없습니다."));
  const open = (name) => sp.eval((n) => document.querySelector(`dialog[data-connections-dialog="${n}"]`).open, name);
  await sp.click("[data-connections-search]");
  await sp.waitFor("the search sheet", () => document.querySelector('dialog[data-connections-dialog="search"]').open);
  await sp.waitUntil("the search to finish", 45000, (again) => !window.__e2e.button(again, 0, 'dialog[data-connections-dialog="search"]').disabled, tr("다시 검색"));
  await X.noHangul(sp, 'dialog[data-connections-dialog="search"]', USER_TEXT);
  await sp.click('dialog[data-connections-dialog="search"] [data-connections-close]');
  assert.equal(await open("search"), false);

  await sp.click("[data-connections-install]");
  await sp.waitFor("the install sheet", () => document.querySelector('dialog[data-connections-dialog="install"]').open);
  const rows = () => sp.eval((project, profile) => {
    const sheet = document.querySelector('dialog[data-connections-dialog="install"]');
    const label = (text) => [...sheet.querySelectorAll(".row")].find((r) => r.firstElementChild.textContent === text);
    return { project: !label(project).hidden, profile: !label(profile).hidden, value: label(project).querySelector(".val").textContent };
  }, tr("프로젝트"), tr("OMP 프로필 (선택)"));
  assert.deepEqual([(await rows()).project, (await rows()).profile], [false, false]);
  await sp.eval(() => window.__e2e.set(document.querySelector("[data-connection-install-scope]"), "project", "change"));
  assert.deepEqual([(await rows()).project, (await rows()).value], [true, tr("선택 필요")]);
  X.pick(d.project);
  await sp.click((t) => window.__e2e.button(t, 0, 'dialog[data-connections-dialog="install"]'), tr("프로젝트 선택…"));
  await sp.waitFor("the picked project", () => window.__e2e.all('dialog[data-connections-dialog="install"] .row .val').some((v) => /[\\/]project$/i.test(v.textContent)));
  await sp.eval(() => { window.__e2e.set(document.querySelector("[data-connection-install-scope]"), "user", "change"); window.__e2e.set(document.querySelector("[data-connection-install-client]"), "omp", "change"); });
  assert.deepEqual([(await rows()).project, (await rows()).profile], [false, true], "OMP at user scope offers a profile");
  if (await sp.eval(() => !document.querySelector("[data-connection-copy]").disabled)) {
    const command = await sp.eval(() => document.querySelector("[data-connection-command]").textContent);
    assert.ok(/kissmark-mcp/i.test(command) && /install/.test(command), `install command: ${command}`);
    await sp.click("[data-connection-copy]");
    await sp.waitFor("the copy feedback", (copied, failed) => document.querySelector("[data-connection-copy]").textContent === copied
      || document.querySelector('dialog[data-connections-dialog="install"] [role=status]').textContent === failed, tr("복사됨"), tr("명령을 복사하지 못했습니다."));
  } else {
    console.log("    note: no MCP helper beside this build, so the install command is empty and 명령 복사 is off");
  }
  await X.noHangul(sp, 'dialog[data-connections-dialog="install"]', USER_TEXT);
  await sp.click('dialog[data-connections-dialog="install"] [data-connections-close]');
  assert.equal(await open("install"), false);
  await sp.click("#settings-panel details.acc summary"); // 진단
  assert.equal(await sp.eval(() => document.querySelector("#settings-panel details.acc").open), true);
});

test("first", "settings.native-close", "the Settings title bar's X hides the window; 설정 shows the same window again", ["settings.window", "native.settings-close"], async (X) => {
  const { tr, o } = X;
  const sp = await X.tab("theme");
  nativeClose(o.appPid, tr("설정"));
  await sp.waitUntil("the window hidden", 10000, () => window.__TAURI__.window.getCurrentWindow().isVisible().then((v) => !v));
  await X.act("settings");
  await sp.waitUntil("the window shown again", 10000, () => window.__TAURI__.window.getCurrentWindow().isVisible());
  assert.equal(await sp.eval(() => document.querySelector(".settings .tabs [aria-selected=true]").dataset.tab), "theme", "the same page, on the tab it was left on");
  assert.equal((await listTargets(o)).filter(isSettingsTarget).length, 1);
});

// ---- what the relaunch phase checks ----

test("first", "persist.prepare", "leave a pin, a sidebar width, a zoom level, the other language and a Draft with text for the relaunch", ["settings.language", "relaunch.state"], async (X) => {
  const { main, tr, d } = X;
  await X.ensureDoc("beta");
  await X.ensureSidebar();
  await main.click('#bar [data-slot="pin"]');
  await main.waitFor("beta pinned", () => window.__kmShell.store().pinned.length === 1);
  await main.dragBy("#divider", 30);
  await main.waitFor("the drag to end", () => !document.getElementById("divider").classList.contains("drag"));
  const width = (await X.snap()).sidebar.width;
  await main.press("Ctrl+Digit0");
  await main.press("Ctrl+Equal");
  await main.press("Ctrl+Equal");
  const other = X.lang === "ko" ? "en" : "ko";
  const sp = await X.tab("general");
  await sp.eval((l, v) => window.__e2e.set(window.__e2e.byLabel(l), v, "change"), tr("앱 언어"), other);
  await X.savedPrefs("the language override", (s) => s.language === other && s.sidebarWidth === width && s.pinned?.length === 1);
  assert.equal(await sp.eval(() => document.documentElement.lang), X.lang, "the language changes at the next launch, not now");
  assert.equal(await main.eval(() => document.documentElement.lang), X.lang);
  // Typed text reaches only the active window: hide Settings (its title bar's X) so the main window takes the focus back.
  if (process.platform === "win32" && X.o.appPid) {
    nativeClose(X.o.appPid, tr("설정"));
    await sp.waitUntil("Settings hidden", 10000, () => window.__TAURI__.window.getCurrentWindow().isVisible().then((v) => !v));
    await sleep(300);
  }

  await X.newDraft(() => main.press("Ctrl+KeyN"));
  await X.typeDraft("recovery-e2e-text");
  await until("the Draft's recovery file", () => markdownFiles(d.drafts).some((f) => fs.readFileSync(path.join(d.drafts, f), "utf8").includes("recovery-e2e-text")), 5000);
  // WebView2 commits localStorage (the zoom level) seconds behind, and e2e.ps1 kills the app next: wait for it on disk.
  const committed = await until("the zoom level in the WebView2 profile", () => storedLocalValueIs(path.join(d.root, "webview"), "kissmark.documentZoom", "1.25"), 30000).catch(() => false);
  if (!committed) console.log("     note: the zoom level was not seen on disk; the relaunch may not restore it");
  await sleep(500);
  fs.writeFileSync(d.stateFile, JSON.stringify({ lang: other, width, zoom: 1.25, pinned: "beta", recovery: "recovery-e2e-text" }, null, 2));
});

// ---- relaunch ----

const relaunchState = (X) => {
  if (!fs.existsSync(X.d.stateFile)) throw new Error("state.json is missing: run phase \"first\" to the end before the relaunch phase");
  return JSON.parse(fs.readFileSync(X.d.stateFile, "utf8"));
};

test("relaunch", "relaunch.recovery-offer", "the launch offers the leftover Draft; Escape does not answer it; 열기 restores the text", ["dialog.recovery", "notice.dismiss", "relaunch.state"], async (X) => {
  const { main, tr } = X;
  const st = relaunchState(X);
  await X.waitDialog(tr("복구할 문서가 있습니다"));
  const dlg = await X.dialog();
  assert.deepEqual(dlg.buttons, [tr("열기"), tr("버리기")]);
  assert.equal(dlg.body, tr("저장되지 않은 채 남은 새 문서의 내용입니다."));
  await X.noHangul(main, "#dialog");
  await main.press("Escape");
  await sleep(200);
  assert.equal((await X.dialog()).open, true, "the offer has no Escape answer");
  await X.dialogClick(0); // 열기
  await main.waitUntil("the recovered Draft", 15000, () => { const k = window.__kmShell; return k.session()?.path === null && k.mode() === "edit" && k.bridge.isReady; });
  assert.ok((await X.editorText()).includes(st.recovery));
  const n = await X.waitNotice("the recovery notice");
  assert.equal(n.text, tr("복구한 내용입니다. 저장하면 폴더에 새 문서로 만들어집니다."));
  await X.dismissNotice();
  await main.press("Ctrl+KeyS");
  await main.waitUntil("the recovered text saved as a Document", 15000, () => { const k = window.__kmShell; return !!k.session()?.path && k.mode() === "read"; });
  assert.ok(fs.readFileSync((await X.snap()).path, "utf8").includes(st.recovery));
  assert.equal((await X.dialog()).open, false, "one leftover, one offer");
});

test("relaunch", "relaunch.persistence", "the Folder, the pin, the sidebar width, the zoom level and the language survive a relaunch", ["relaunch.state", "settings.language", "sections.pinned", "sidebar.divider", "key.zoomIn"], async (X) => {
  const { main, tr } = X;
  const st = relaunchState(X);
  await X.settleDocument();
  const s = await X.snap();
  assert.equal(s.folderName, "docs-a");
  assert.equal(X.lang, st.lang, "the saved language override is the launch language");
  assert.equal(s.sidebar.width, st.width);
  assert.equal(s.zoom, st.zoom);
  assert.ok(s.pinned.length === 1 && endsWithPath(s.pinned[0], `\\${st.pinned}.md`));
  assert.equal(await main.eval(() => window.__e2e.sectionHead("pinned").getAttribute("aria-expanded")), "true", "고정됨 stays open");
  assert.ok(await main.eval((n) => !!window.__e2e.sectionRow("pinned", n), st.pinned));
  assert.equal((await X.slot("new")).label, X.strings[st.lang]["새 문서"]);
  assert.equal(await main.eval(() => document.querySelector("#notice > button").textContent), tr("확인"));
  await X.openDoc("alpha");
  assert.equal(await main.eval(() => document.getElementById("doc").style.transform), `scale(${st.zoom})`);
  assert.equal(await main.eval(() => document.getElementById("doc").contentDocument.documentElement.lang), st.lang, "the editor frame follows the app language");
  await main.press("Ctrl+Digit0");
});

/** Every surface in the launch language: labels compared with ui/strings/<lang>.json, and no Hangul outside Korean. */
async function languageSweep(X) {
  const { main, tr } = X;
  await X.ensureFolder(X.d.b); // ASCII names only: any Hangul left in English is an untranslated string
  await main.eval(() => window.__kmShell.idle().then(() => true));
  const at = await X.snap();
  if (!(endsWithPath(at.path, "\\other.md") && at.mode === "read")) {
    try { await X.openDoc("other"); }
    catch (e) { throw new Error(`${e.message}; state: ${JSON.stringify({ ...(await X.snap()), dialog: await X.dialog(), notice: await X.notice() })}`); }
  }
  await main.press("Ctrl+KeyF");
  await main.waitFor("the find bar", () => !document.getElementById("findbar").hidden);
  await main.click('#bar [data-slot="more"]');
  await main.waitFor("the popover", () => !!document.getElementById("pop"));
  assert.equal(await main.eval(() => document.querySelector('#pop [data-slot="settings"] .km-name').textContent), tr("설정"));
  await X.noHangul(main, "#bar, #findbar, #pop, #sidebar, #notice, #hint", USER_TEXT);
  await main.press("Escape");
  await main.press("Escape");
  await main.press("Ctrl+Shift+KeyF");
  await main.waitFor("the sheet", () => window.__kmShell.sheet.isOpen);
  assert.equal(await main.eval(() => document.querySelector("#search-sheet h2").textContent), tr("문서 검색"));
  await X.noHangul(main, "#search-sheet", USER_TEXT);
  await main.press("Escape");
  await main.rightClick((n) => window.__e2e.treeRow(n), "second");
  await main.waitFor("the row menu", () => document.querySelector(".km-row-menu")?.matches(":popover-open"));
  assert.equal(await main.eval(() => document.querySelector(".km-row-menu button:last-child").textContent), tr("이름 바꾸기"));
  await X.noHangul(main, ".km-row-menu");
  await main.press("Escape");
  const sp = await X.openSettings();
  assert.equal(await sp.eval(() => document.title), tr("설정"));
  for (const id of ["general", "typography", "theme", "connections", "shortcuts", "mirror"]) {
    await X.tab(id);
    await X.noHangul(sp, ".settings", USER_TEXT);
  }
  await X.tab("general");
  assert.equal(await sp.eval((l) => window.__e2e.byLabel(l).value, tr("앱 언어")), X.lang, "the override is selected in 앱 언어");
  if (X.lang === "ko") console.log("    note: Korean launch, so labels were compared with ui/strings/ko.json and the Hangul sweep did not apply");
}

test("relaunch", "relaunch.language-sweep", "after the language switch every surface is in the new language", ["settings.language", "i18n.sweep"], languageSweep);

test("language", "language.sweep", "launched in ja or zh-Hans (e2e.ps1 sets the override): every surface in that language, no Korean or mixed strings", ["settings.language", "i18n.sweep"], async (X) => {
  if (!["ja", "zh-Hans"].includes(X.lang)) throw new Error(`phase "language" expects a ja or zh-Hans launch, got ${X.lang}`);
  await languageSweep(X);
});

test("relaunch", "close.native", "the main window's X asks about a Draft with text; 취소 keeps the window, 저장 안 함 closes the app", ["native.main-close", "dialog.draft"], async (X) => {
  const { main, tr, o } = X;
  if (process.platform !== "win32" || !o.appPid) skip("the native close button needs Windows and --app-pid");
  await X.ensureFolder(X.d.a);
  await X.newDraft(() => main.press("Ctrl+KeyN"));
  await X.typeDraft("close-me");
  nativeClose(o.appPid, "Kissmark");
  await X.waitDialog(tr("새 문서를 저장할까요?"));
  nativeClose(o.appPid, "Kissmark"); // a second X while the question is up changes nothing
  await sleep(300);
  assert.equal((await X.dialog()).open, true);
  await X.dialogClick(2); // 취소
  await sleep(500);
  assert.equal(await main.eval(() => window.__kmShell.session()?.path === null), true, "취소 keeps the window and the Draft");
  nativeClose(o.appPid, "Kissmark");
  await X.waitDialog(tr("새 문서를 저장할까요?"));
  await main.click("#dialog .km-dialog-actions button:nth-child(2)"); // 저장 안 함
  await until("the app to exit", async () => main.cdp.closed || !(await listTargets(o).catch(() => [])).some(isMainTarget), 15000);
  assert.deepEqual(markdownFiles(X.d.drafts), [], "the discarded Draft leaves no recovery file");
}, { last: true });

// ---------------------------------------------------------------- runner

function selectCases(o) {
  return CASES.filter((c) => c.phase === o.phase && (!o.only || c.id.includes(o.only)) && !(o.skipExternal && c.external));
}

async function run(o) {
  if (!o.root) throw new Error(`--root is required\n${USAGE}`);
  if (!fs.existsSync(path.join(o.root, MARKER))) throw new Error(`${o.root} is not an E2E root: the marker file ${MARKER} is missing (scripts/e2e.ps1 creates it)`);
  o.root = fs.realpathSync.native(o.root);
  const strings = loadStrings();
  const d = layout(o.root);
  if (o.phase === "first") createFixtures(d);

  const main = await Page.attach(o, isMainTarget, "main", 30000);
  await main.waitUntil("the debug test hook window.__kmShell (build with src-tauri/tauri.debug.conf.json)", 30000, () => !!window.__kmShell && !!window.__kissmarkLocalization);
  // WebView2 drops input sent before the first paint, and a fast launch gets here earlier than that.
  await main.waitUntil("the first paint", 30000, () => performance.getEntriesByName("first-contentful-paint").length > 0);
  await main.install();
  const X = makeContext(o, main, strings);
  X.lang = await main.eval(() => document.documentElement.lang);
  if (!LANGUAGES.includes(X.lang)) throw new Error(`unexpected app language "${X.lang}"`);

  // Never drive an app that runs on the user's own profile: everything it knows must live under the E2E root.
  const known = await main.eval(() => { const s = window.__kmShell.store(); return [s.folder, ...s.pinned.map((r) => r.path), ...s.recent.map((r) => r.path)].filter(Boolean); });
  const foreign = known.filter((p) => !within(p, o.root));
  if (foreign.length) throw new Error(`the app is not running on the E2E profile (KISSMARK_TEST_PROFILE_DIR): it knows ${foreign[0]}`);
  if (o.phase === "first" && known.length) throw new Error("phase \"first\" needs a fresh profile, but the app already has a Folder or recents");

  // The launch asks GitHub for a newer release and may raise its notice up to 8 s later: wait for the answer first.
  const update = await main.eval(() => new Promise((resolve) => {
    const channel = new BroadcastChannel("kissmark-updates");
    const done = (value) => { clearTimeout(timer); channel.close(); resolve(value); };
    const timer = setTimeout(() => done("no answer"), 12000);
    channel.onmessage = ({ data }) => { if (data !== "status" && !data.checking) done(data.latest ? `newer release ${data.latest}` : "nothing newer"); };
    channel.postMessage("status");
  }));
  await main.eval(() => { document.getElementById("notice").hidden = true; });

  const cases = selectCases(o);
  console.log(`update check at launch: ${update}`);
  console.log(`Kissmark E2E: phase ${o.phase}, language ${X.lang}, ${cases.length} cases, root ${o.root}`);
  const results = [];
  for (const c of cases) {
    const started = Date.now();
    let status = "pass", detail = "";
    try {
      if (!c.last && !(c.id.startsWith("launch.") || c.id.startsWith("folder.pick") || c.id === "relaunch.recovery-offer")) await X.calm();
      await c.run(X);
    } catch (e) {
      if (e instanceof Skip) { status = "skip"; detail = e.message; }
      else {
        status = "fail"; detail = e?.stack ?? String(e);
        for (const page of [main, X.settings]) {
          if (page && !page.cdp.closed) await page.screenshot(path.join(d.shots, `${c.id}.${page.label}.png`)).catch(() => {});
        }
      }
    }
    const ms = Date.now() - started;
    results.push({ id: c.id, status, ms });
    console.log(`${status === "pass" ? "ok  " : status === "skip" ? "skip" : "FAIL"} ${c.id} (${ms} ms) ${status === "pass" ? c.title : ""}`.trimEnd());
    if (detail) console.log(detail.split("\n").map((l) => `     ${l}`).join("\n"));
    if (main.cdp.closed && !c.last) { console.log("     the app is gone; stopping"); break; }
  }
  main.cdp.close();
  X.settings?.cdp.close();
  const count = (s) => results.filter((r) => r.status === s).length;
  const notRun = cases.length - results.length;
  console.log(`\n${count("pass")} passed, ${count("fail")} failed, ${count("skip")} skipped${notRun ? `, ${notRun} not run` : ""}`);
  fs.writeFileSync(path.join(o.root, `results-${o.phase}.json`), JSON.stringify(results, null, 2));
  return count("fail") === 0 && notRun === 0;
}

function list(o) {
  for (const phase of ["first", "relaunch", "language"]) {
    const cases = CASES.filter((c) => c.phase === phase && (!o.only || c.id.includes(o.only)));
    console.log(`phase ${phase} (${cases.length} cases)`);
    for (const c of cases) console.log(`  ${c.id.padEnd(28)} ${c.title}${c.external ? "  [external: --skip-external leaves it out]" : ""}`);
  }
  console.log(`\n${CASES.length} cases, ${new Set(CASES.flatMap((c) => c.covers)).size} controls covered`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let o;
  try { o = parseArgs(process.argv.slice(2)); } catch (e) { console.error(e.message); process.exit(2); }
  if (o.list) { list(o); process.exit(0); }
  run(o).then((ok) => process.exit(ok ? 0 : 1), (e) => { console.error(e?.stack ?? String(e)); process.exit(1); });
}
