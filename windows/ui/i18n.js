import ko from "./strings/ko.json" with { type: "json" };
import en from "./strings/en.json" with { type: "json" };
import ja from "./strings/ja.json" with { type: "json" };
import zhHans from "./strings/zh-Hans.json" with { type: "json" };
import { languageOverride } from "./settings.js";

const dictionaries = { ko, en, ja, "zh-Hans": zhHans };
let language;

// A system locale (`en-US`, `ja-JP`, `zh-CN`, `zh-Hans-SG`) to an app language. Traditional Chinese
// (`zh-TW`, `zh-HK`, `zh-MO`, `zh-Hant`) has no catalogue and falls back to Korean like any other language.
export function systemAppLanguage(systemLanguage) {
  const parts = (systemLanguage ?? "").toLowerCase().split(/[-_]/);
  switch (parts[0]) {
    case "en": return "en";
    case "ja": return "ja";
    case "zh": return parts.slice(1).some((part) => ["hant", "tw", "hk", "mo"].includes(part)) ? "ko" : "zh-Hans";
    default: return "ko";
  }
}

export function resolveLanguage(setting, systemLanguage) {
  return languageOverride(setting) ?? systemAppLanguage(systemLanguage);
}

export function initI18n(setting, systemLanguage = globalThis.navigator?.language) {
  if (language === undefined) {
    language = resolveLanguage(setting, systemLanguage);
    document.documentElement.lang = language;
  }
  return language;
}

// The current catalog uses %@ and %lld. Also accept %d, positional arguments and %%.
// With no arguments, return the raw format for the editor's own interpolation.
export function formatText(text, ...args) {
  if (!args.length) return text;
  let next = 0;
  return text.replace(/%%|%(?:(\d+)\$)?(?:lld|d|@)/g, (token, position) => {
    if (token === "%%") return "%";
    const index = position ? Number(position) - 1 : next++;
    return index >= 0 && index < args.length ? String(args[index]) : token;
  });
}

export function t(key, ...args) {
  const locale = language ?? resolveLanguage(undefined, globalThis.document && globalThis.navigator?.language);
  const messages = dictionaries[locale];
  return formatText(Object.hasOwn(messages, key) ? messages[key] : key, ...args);
}

export function formatNumber(value, options) {
  return new Intl.NumberFormat(language ?? "ko", options).format(value);
}
