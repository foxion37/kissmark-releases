import ko from "./strings/ko.json" with { type: "json" };
import en from "./strings/en.json" with { type: "json" };
import { languageOverride } from "./settings.js";

const dictionaries = { ko, en };
let language;

export function resolveLanguage(setting, systemLanguage) {
  return languageOverride(setting) ?? (systemLanguage?.toLowerCase().startsWith("en") ? "en" : "ko");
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
