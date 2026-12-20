import { test } from "node:test";
import assert from "node:assert/strict";
import ko from "./strings/ko.json" with { type: "json" };
import en from "./strings/en.json" with { type: "json" };
import ja from "./strings/ja.json" with { type: "json" };
import zhHans from "./strings/zh-Hans.json" with { type: "json" };

// The catalog keys are Korean, and a missing translation falls back to the Korean source, so Hangul in another
// language's value is an untranslated or mixed-in string. 한국어 is the language's own name in the picker.
const HANGUL = /[\uac00-\ud7a3\u3131-\u318e]/;
const ENDONYMS = new Set(["한국어"]);
const packs = { en, ja, "zh-Hans": zhHans };

for (const [lang, dict] of Object.entries(packs)) {
  test(`${lang}: every Korean key has a value`, () => {
    assert.deepEqual(Object.keys(ko).filter((k) => !Object.hasOwn(dict, k) || dict[k] === ""), []);
  });
  test(`${lang}: no Korean left in any value`, () => {
    const mixed = Object.entries(dict).filter(([, v]) => HANGUL.test(v) && !ENDONYMS.has(v)).map(([k]) => k);
    assert.deepEqual(mixed, []);
  });
}

test("zh-Hans holds no Japanese kana and ja is not a copy of zh-Hans", () => {
  assert.deepEqual(Object.entries(zhHans).filter(([, v]) => /[\u3040-\u30ff]/.test(v)).map(([k]) => k), []);
  const copies = Object.keys(ja).filter((k) => /[\u4e00-\u9fff]{4,}/.test(ja[k]) && ja[k] === zhHans[k]);
  assert.ok(copies.length < 10, `ja and zh-Hans share ${copies.length} long identical values: ${copies.slice(0, 5).join(" | ")}`);
});

test("ja and zh-Hans sentences are not left in English", () => {
  for (const [lang, dict] of [["ja", ja], ["zh-Hans", zhHans]]) {
    const english = Object.keys(dict).filter((k) => dict[k] === en[k] && /[a-z]{3,} [a-z]{3,} [a-z]{3,}/i.test(dict[k]));
    assert.deepEqual(english, [], `${lang} values identical to the English sentence`);
  }
});
