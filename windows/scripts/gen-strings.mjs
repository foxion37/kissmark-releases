import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { LANGUAGES } from "./check-localization.mjs";

const catalogURL = new URL("../../Kissmark/Localizable.xcstrings", import.meta.url);
const output = new URL("../ui/strings/", import.meta.url);

function usableValue(entry, language) {
  const value = entry.localizations?.[language]?.stringUnit?.value;
  return typeof value === "string" && value.trim() ? value : undefined;
}

export function generateStrings({ strings }) {
  const keys = Object.keys(strings).sort();
  return Object.fromEntries(LANGUAGES.map((language) => {
    const rows = [];
    for (const key of keys) {
      const value = usableValue(strings[key], language) ?? (language === "ko" ? key : undefined);
      if (value !== undefined) rows.push(`  ${JSON.stringify(key)}: ${JSON.stringify(value)}`);
    }
    const json = rows.length ? `{\n${rows.join(",\n")}\n}\n` : "{}\n";
    return [language, json];
  }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const catalog = JSON.parse(readFileSync(catalogURL, "utf8"));
  mkdirSync(output, { recursive: true });
  for (const [language, json] of Object.entries(generateStrings(catalog))) {
    writeFileSync(new URL(`${language}.json`, output), json);
  }
}
