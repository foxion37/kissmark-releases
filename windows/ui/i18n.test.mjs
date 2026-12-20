import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { generateStrings } from "../scripts/gen-strings.mjs";
import { formatNumber, formatText, initI18n, resolveLanguage, t } from "./i18n.js";
import { languageOverride } from "./settings.js";
import { SettingsStore } from "./sidebar.js";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
const catalog = JSON.parse(read("../../Kissmark/Localizable.xcstrings"));
const languages = ["ko", "en", "ja", "zh-Hans"];
const maps = Object.fromEntries(languages.map((language) => [language, JSON.parse(read(`strings/${language}.json`))]));
const uiFiles = readdirSync(new URL("./", import.meta.url));
const swift = read("../../Kissmark/Features/Document/DocumentUILocalization.swift");
const sourceKeys = [...swift.match(/static let keys = \[([\s\S]*?)\]/)[1].matchAll(/"([^"]+)"/g)].map(([, key]) => key);

function visitLiterals(source, visit) {
  const tokens = /\/\/[^\n]*|\/\*[\s\S]*?\*\/|\/\[(?:\\.|[^\]\\])+\]\/[a-z]*|("(?:\\[\s\S]|[^"\\\r\n])*"|'(?:\\[\s\S]|[^'\\\r\n])*')|([`{}])/g;
  const template = /((?:\\[\s\S]|\$(?!\{)|[^`\\$])*)(`|\$\{)/y;
  const isKey = (start, end) => /(?:^|[^\w$])t\s*\(\s*$/.test(source.slice(0, start)) && /^\s*[,)]/.test(source.slice(end));

  function scan(expression = false) {
    let braces = 0;
    let token;
    while ((token = tokens.exec(source))) {
      const [, quoted, boundary] = token;
      if (quoted) visit(quoted, isKey(token.index, tokens.lastIndex));
      if (boundary === "`") {
        let part;
        do {
          template.lastIndex = tokens.lastIndex;
          part = template.exec(source);
          tokens.lastIndex = template.lastIndex;
          if (part === null) throw new Error("Unterminated template literal");
          visit(part[1], false);
          if (part[2] === "${") scan(true);
        } while (part[2] === "${");
      } else if (expression && boundary === "{") braces++;
      else if (expression && boundary === "}" && braces-- === 0) return;
    }
  }
  scan();
}

function assertBilingual(key, source) {
  for (const language of languages) {
    assert.ok(Object.hasOwn(maps[language], key), `${source}: ${language} is missing ${JSON.stringify(key)}`);
  }
}

test("committed dictionaries match the catalog byte for byte", () => {
  for (const [language, text] of Object.entries(generateStrings(catalog))) {
    assert.equal(read(`strings/${language}.json`), text, `${language}.json needs regeneration`);
  }
});

test("generation sorts keys and uses the Korean source when a value is missing", () => {
  const unit = (value) => ({ stringUnit: { value } });
  const strings = {
    "하나": {},
    "가나다": { localizations: { ko: unit(" "), en: unit("ABC") } },
    "번역": { localizations: { ko: unit("번역됨"), en: unit("") } },
  };
  const generated = generateStrings({ strings });
  assert.equal(generated.ko, '{\n  "가나다": "가나다",\n  "번역": "번역됨",\n  "하나": "하나"\n}\n');
  assert.equal(generated.en, '{\n  "가나다": "ABC"\n}\n');
});

test("Windows UI literals use bilingual catalog keys", () => {
  const untranslated = [];
  for (const name of uiFiles.filter((name) => name.endsWith(".js"))) {
    visitLiterals(read(name), (token, key) => {
      const literal = token.startsWith('"') || token.startsWith("'") ? token.slice(1, -1) : token;
      if (key) assertBilingual(runInNewContext(token), name);
      // The shared editor addresses these entries by their Korean protocol keys; the shim translates each value.
      const editorKey = name === "bridge-shim.js" && sourceKeys.includes(literal);
      if (!key && !editorKey && /\p{Script=Hangul}/u.test(literal)) untranslated.push(`${name}: ${literal}`);
    });
  }
  const html = read("index.html").replace(/<!--[\s\S]*?-->/g, "");
  if (/\p{Script=Hangul}/u.test(html)) untranslated.push("index.html contains a Korean UI literal");
  for (const name of uiFiles.filter((name) => name.endsWith(".css"))) {
    const css = read(name).replace(/\/\*[\s\S]*?\*\//g, "");
    if (/\bcontent\s*:[^;{}]*\p{Script=Hangul}/u.test(css)) untranslated.push(`${name} contains Korean generated content`);
  }
  assert.deepEqual(untranslated, []);
});

test("literal scan distinguishes template text, expressions and comments", () => {
  const seen = [];
  visitLiterals('/* "주석" */ t("번역"); `문구 ${t("제목")} ${`안쪽 ${"오류"}`} 끝`', (token, key) => {
    if (/\p{Script=Hangul}/u.test(token)) seen.push([token, key]);
  });
  assert.deepEqual(seen, [['"번역"', true], ["문구 ", false], ['"제목"', true], ["안쪽 ", false], ['"오류"', false], [" 끝", false]]);
});

function specifiers(text) {
  let next = 1;
  return [...text.matchAll(/%%|%(?:(\d+)\$)?(@|lld|d)/g)]
    .filter(([, , type]) => type)
    .map(([, position, type]) => `${position ?? next++}:${type}`)
    .sort();
}

test("every language keeps the Korean format argument types and positions", () => {
  for (const language of languages.filter((language) => language !== "ko")) {
    for (const [key, text] of Object.entries(maps[language])) {
      assert.deepEqual(specifiers(text), specifiers(maps.ko[key]), `${language}: ${key}`);
    }
  }
});

test("string formatting supports sequential and positional arguments", () => {
  assert.equal(formatText("%@: %lld / %d", "Files", 3n, 2), "Files: 3 / 2");
  assert.equal(formatText("%2$lld - %1$@ (%2$lld%%)", "Files", 25), "25 - Files (25%)");
  assert.equal(formatText("%lld / %@", 3), "3 / %@");
  assert.equal(formatText("%lld remaining"), "%lld remaining");
});

test("system follows English, Japanese and Simplified Chinese UI locales and otherwise uses Korean", () => {
  for (const locale of ["en", "en-US", "en-GB", "EN-US"]) assert.equal(resolveLanguage(undefined, locale), "en");
  for (const locale of ["ja", "ja-JP", "JA-jp"]) assert.equal(resolveLanguage(undefined, locale), "ja");
  for (const locale of ["zh", "zh-CN", "zh-SG", "zh-Hans", "zh-Hans-CN", "zh_CN"]) assert.equal(resolveLanguage(undefined, locale), "zh-Hans");
  for (const locale of ["ko-KR", "zh-TW", "zh-HK", "zh-Hant-TW", "fr-FR", "", undefined]) assert.equal(resolveLanguage("system", locale), "ko");
  assert.equal(resolveLanguage("en", "ko-KR"), "en");
  assert.equal(resolveLanguage("ko", "en-US"), "ko");
  assert.equal(resolveLanguage("ja", "en-US"), "ja");
  assert.equal(resolveLanguage("zh-Hans", "en-US"), "zh-Hans");
  assert.equal(resolveLanguage("fr", "en-US"), "en");
});

test("launch language sets document lang and stays fixed after a preference change", (context) => {
  const documentElement = { lang: "ko" };
  Object.defineProperty(globalThis, "document", { value: { documentElement }, configurable: true });
  context.after(() => { delete globalThis.document; });
  assert.equal(initI18n("en", "ko-KR"), "en");
  assert.equal(initI18n("ko", "ko-KR"), "en");
  assert.equal(documentElement.lang, "en");
  assert.equal(t("문서 읽기"), maps.en["문서 읽기"]);
  assert.equal(t("없는 테스트 키"), "없는 테스트 키");
  assert.equal(t("toString"), "toString");
  assert.equal(formatNumber(12500.5, { minimumFractionDigits: 2 }), "12,500.50");
});

test("settings round-trip an override and omit the system choice", async () => {
  let disk = '{"version":1}';
  const store = new SettingsStore({
    load: async () => JSON.parse(disk),
    save: async (value) => JSON.parse(disk = JSON.stringify(value)),
    defaults: { version: 1 },
  });
  await store.init();
  assert.equal(languageOverride(store.value.language), undefined);
  await store.update((settings) => ({ ...settings, language: languageOverride("en") }));
  await store.update((settings) => ({ ...settings, recentCount: 9 }));
  assert.equal((await store.init()).language, "en");
  assert.equal(languageOverride("ko"), "ko");
  assert.equal(languageOverride("ja"), "ja");
  assert.equal(languageOverride("zh-Hans"), "zh-Hans");
  assert.equal(languageOverride("zh-Hant"), undefined);
  assert.equal(languageOverride("fr"), undefined);
  await store.update((settings) => ({ ...settings, language: languageOverride("system") }));
  assert.equal(Object.hasOwn(await store.init(), "language"), false);
});

test("the editor shim provides the Mac's entire message set at document start", () => {
  for (const key of sourceKeys) assertBilingual(key, "DocumentUILocalization");
  const shim = read("bridge-shim.js");
  for (const language of languages) {
    const window = {};
    const document = { documentElement: {} };
    const parent = { __kissmarkLocalization: { language, t: (key) => maps[language][key] } };
    runInNewContext(shim, { window, document, parent, addEventListener() {} });
    const ui = window.__KISSMARK_UI__;
    assert.equal(document.documentElement.lang, language);
    assert.equal(ui.language, language);
    assert.deepEqual(Object.keys(ui.messages).sort(), [...sourceKeys].sort());
    for (const key of sourceKeys) assert.equal(ui.messages[key], maps[language][key]);
  }
});

test("Korean values never mix in the English word Folder", () => {
  const mixed = Object.entries(catalog.strings)
    .map(([key, entry]) => [key, entry.localizations?.ko?.stringUnit?.value ?? key])
    .filter(([, value]) => /[가-힣]/.test(value) && /\bFolders?\b/.test(value));
  assert.deepEqual(mixed, []);
});
