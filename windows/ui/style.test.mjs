import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { LIGHT_PALETTES, THEME_PALETTES } from "./theme-palettes.js";
import { accentKey, applyChrome, documentStyle, effectiveScheme, setEditorStyle, themeChoices, themeName, themePalette, themeSwatchColors } from "./style.js";
import { SurfaceBridge } from "./surface-bridge.js";
import { routeKey, SHORTCUTS } from "./keys.js";

const swift = readFileSync(new URL("../../Kissmark/Features/Theme/DocumentTheme.swift", import.meta.url), "utf8");
function swiftPalettes(source) {
  return Object.fromEntries(Array.from(source.matchAll(/case \.(\w+):\s*ThemePalette\(([^)]+)\)/g), ([, theme, fields]) => [
    theme, Object.fromEntries(Array.from(fields.matchAll(/(\w+):\s*"(#[\dA-Fa-f]{6})"/g), ([, key, value]) => [key, value])),
  ]));
}

test("all native and adaptive palettes match DocumentTheme.swift", () => {
  const native = swift.split("private var nativePalette:")[1].split("private var adaptiveLightPalette:")[0];
  const light = swift.split("private var adaptiveLightPalette:")[1].split("func variant(for scheme:")[0];
  assert.deepEqual(THEME_PALETTES, swiftPalettes(native));
  assert.deepEqual(LIGHT_PALETTES, swiftPalettes(light));
  const cases = swift.split("enum DocumentTheme:")[1].split("static let storageKey")[0];
  assert.deepEqual(new Set([...themeChoices("light"), ...themeChoices("dark")]), new Set(Array.from(cases.matchAll(/case (\w+)/g), (m) => m[1])));
});

test("appearance adapts variants and keeps accents scoped to displayed theme and mode", () => {
  const props = new Map();
  const root = { style: { setProperty: (k, v) => props.set(k, v), removeProperty: (k) => props.delete(k) } };
  const preferences = { theme: "catppuccinFrappe", themeAccents: { "catppuccinLatte.light": "#ABCDEF" } };
  assert.equal(effectiveScheme("light", true), "light");
  assert.equal(effectiveScheme("system", true), "dark");
  assert.equal(accentKey(preferences.theme, "light"), "catppuccinLatte.light");
  assert.equal(themeName("oneDark", "light"), "One Light");
  assert.equal(applyChrome(root, preferences, "light").accent, "#ABCDEF");
  assert.equal(props.get("--km-bg"), THEME_PALETTES.catppuccinLatte.bg);
  assert.equal(props.get("--km-accent-text"), "#000000");
  assert.equal(applyChrome(root, preferences, "dark").accent, THEME_PALETTES.catppuccinFrappe.accent);
  assert.equal(props.get("--km-accent"), THEME_PALETTES.catppuccinFrappe.accent);
  assert.equal(props.get("--km-border"), THEME_PALETTES.catppuccinFrappe.border);
  const system = { ...THEME_PALETTES.nord, accent: "#005FB8", accentText: "#FFFFFF" };
  assert.equal(themePalette("system", "light", system), system);
  assert.equal(applyChrome(root, { theme: "system" }, "light", system).accent, system.accent);
  assert.equal(props.get("--km-bg"), system.bg);
  assert.equal(props.has("--km-border"), false);
  assert.equal(documentStyle(undefined, "light", system)["--km-theme-border"], system.border);
  assert.equal(props.get("--km-accent-text"), system.accentText);
  assert.equal(root.style.colorScheme, "light");
});

test("theme swatches fall back to the palette accent when a saved color is invalid", () => {
  const palette = LIGHT_PALETTES.dracula;
  assert.equal(themeSwatchColors(palette, "#abcdef")[3], "#ABCDEF");
  assert.deepEqual(themeSwatchColors(palette, "#abcdef; background: url(x)"),
    [palette.bg, palette.bgElevated, palette.text, palette.accent, palette.border]);
});

test("style sends Mac scale and alignment and scoped overrides to the editor", () => {
  const defaults = documentStyle(undefined, "light", LIGHT_PALETTES.dracula);
  assert.equal(defaults["--km-font-scale"], String(14 / 18));
  assert.equal(defaults["--km-text-align"], "start");
  assert.equal(defaults["--km-font-body"], undefined);
  const typography = {
    textSize: "xLarge", textAlign: "justify", englishFont: "inter",
    spacing: { lineHeight: 99, letterSpacingEm: -0.025, measureCh: 80, codeMeasureCh: 40 },
    code: { fontFamily: 'Code"\\Family\u0000', wrapsLines: false },
    elements: { h1: { sizeScale: 1.2, weight: 550, color: { light: "#ＡBCDEF", dark: "#123abc" } }, rule: { sizeScale: 2 } },
  };
  const vars = documentStyle(typography, "dark", THEME_PALETTES.dracula);
  assert.equal(vars["--km-font-scale"], String(21 / 18));
  assert.equal(vars["--km-text-align"], "justify");
  assert.match(vars["--km-font-body"], /Inter Variable/);
  assert.equal(vars["--km-user-line-height"], "2.2");
  assert.equal(vars["--km-user-letter-spacing"], "-0.025");
  assert.equal(vars["--km-user-measure"], "80ch");
  assert.equal(vars["--km-user-code-measure"], "40ch");
  assert.match(vars["--km-font-mono"], /^"Code\\"\\\\Family", "Jetendard"/);
  assert.equal(vars["--km-code-white-space"], "pre");
  assert.equal(vars["--km-user-h1-size"], "1.2");
  assert.equal(vars["--km-user-h1-weight"], "550");
  assert.equal(vars["--km-user-h1-color"], "#123ABC");
  assert.equal(vars["--km-user-rule-size"], undefined);
  assert.equal(documentStyle(typography, "light", LIGHT_PALETTES.dracula)["--km-user-h1-color"], undefined);
});

test("the editor receives current style on ready, clears overrides on reset and reapplies after load", () => {
  const writes = new Map(), transitions = [];
  let initialStyleFlushes = 0;
  let root;
  const newPage = () => (root = { dataset: {}, style: { setProperty: (k, v) => writes.set(k, v), removeProperty: (k) => writes.delete(k) } });
  newPage();
  const frame = {
    get contentDocument() { return { documentElement: root }; },
    contentWindow: {
      KissmarkEditor: { applyStyle: (fn, crossfade) => { transitions.push(crossfade); fn(); } },
      getComputedStyle: () => ({ getPropertyValue: (key) => {
        assert.equal(writes.get("transition-property"), "none");
        initialStyleFlushes++;
        return writes.get(key);
      } }),
    },
  };
  const bridge = new SurfaceBridge({
    commands: { setMode() {}, setMarkdown() {}, setStyle: (...args) => setEditorStyle(frame, ...args) },
    onError() {},
  });
  bridge.updateStyle({ "--km-theme-scheme": "light" });
  bridge.updateStyle({ "--km-theme-scheme": "dark", "--km-user-body-color": "#999999" });
  assert.equal(writes.size, 0);
  bridge.receive({ type: "ready", markdown: "", mode: "read" });
  assert.equal(root.dataset.kmScheme, "dark");
  assert.equal(writes.get("--km-user-body-color"), "#999999");
  bridge.updateStyle({ "--km-theme-scheme": "dark" });
  bridge.updateStyle({ "--km-theme-scheme": "dark" });
  assert.equal(writes.has("--km-user-body-color"), false);
  bridge.updateStyle({ "--km-theme-scheme": "dark", "--km-font-scale": "1" });
  bridge.didStartLoading();
  writes.clear();
  newPage();
  bridge.receive({ type: "ready", markdown: "", mode: "read" });
  assert.equal(writes.get("--km-font-scale"), "1");
  assert.deepEqual(transitions, [false, true, false, false]);
  assert.equal(initialStyleFlushes, 2);
  assert.equal(writes.has("transition-property"), false);
});

test("Ctrl+, opens settings in read and edit, ignoring otherwise modified comma", () => {
  const ctrlComma = { code: "Comma", key: ",", ctrlKey: true };
  assert.equal(routeKey(ctrlComma, "read"), "openSettings");
  assert.equal(routeKey(ctrlComma, "edit"), "openSettings");
  assert.equal(routeKey({ ...ctrlComma, shiftKey: true }, "edit"), null);
  assert.equal(routeKey({ ...ctrlComma, ctrlKey: false }, "read"), null);
  assert.equal(SHORTCUTS.find((s) => s.action === "openSettings").keys, "Ctrl+,");
});
