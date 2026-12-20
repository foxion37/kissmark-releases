import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { checkCatalog, specifiers } from "../scripts/check-localization.mjs";

const catalog = JSON.parse(readFileSync(new URL("../../Kissmark/Localizable.xcstrings", import.meta.url), "utf8"));

test("every catalogue key is translated into ko, en, ja and zh-Hans without mixed scripts", () => {
  assert.deepEqual(checkCatalog(catalog), []);
});

test("the localization check reports missing values, argument changes and mixed scripts", () => {
  const unit = (value) => ({ stringUnit: { state: "translated", value } });
  const strings = {
    "%@ 열기": { localizations: { ko: unit("%@ 열기"), en: unit("Open"), ja: unit("%@を開く"), "zh-Hans": unit("打開 %@") } },
    "설정…": { localizations: { ko: unit("설정…"), en: unit("설정…"), ja: unit("设置。"), "zh-Hans": unit("设置—…") } },
    "저장": { localizations: { ko: unit("저장"), en: unit("Save"), ja: unit("保存") } },
    "한국어": { localizations: { ko: unit("한국어"), en: unit("한국어"), ja: unit("한국어"), "zh-Hans": unit("한국어") } },
  };
  assert.deepEqual(checkCatalog({ strings }), [
    'en: "%@ 열기": format arguments  differ from Korean 1:@',
    'zh-Hans: "%@ 열기": contains Traditional characters 開',
    'en: "설정…": contains Korean (Hangul)',
    'ja: "설정…": lost the ellipsis (…) of the Korean',
    'ja: "설정…": sentence has no kana and may be Chinese',
    'zh-Hans: "설정…": contains an em dash or a middle dot',
    'zh-Hans: "저장": missing',
  ]);
  assert.deepEqual(specifiers("%2$lld - %1$@ (%%)"), ["1:@", "2:lld"]);
});
