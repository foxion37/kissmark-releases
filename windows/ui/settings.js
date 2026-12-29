// Pure pins / recents logic. Settings shape: `Settings` in src-tauri/src/settings.rs.
// Every function returns new objects; inputs are never mutated.
import { sidebarShortcutProblem } from "./keys.js";

export function sanitizeSidebarShortcut(value) {
  return sidebarShortcutProblem(value) ? null : value;
}

export const APP_LANGUAGES = ["ko", "en", "ja", "zh-Hans"];

export function languageOverride(value) {
  return APP_LANGUAGES.includes(value) ? value : undefined;
}

export const textLintEnabled = (preferences) => preferences.textLintEnabled !== false;

const MAX_RECENT = 30;
const DEFAULT_RECENT = 8;
/** Rust rejects a non-integer `recentCount`: an integer in 0..30, the default for anything else. */
export const clampRecentCount = (n) => (Number.isFinite(n) ? Math.min(MAX_RECENT, Math.max(0, Math.trunc(n))) : DEFAULT_RECENT);

// Matching key only; stored paths keep the caller's spelling.
export function normalizePath(p) {
  let s = p.normalize("NFC").replaceAll("/", "\\");
  if (/^\\\\\?\\unc\\/i.test(s)) s = "\\\\" + s.slice(8);
  else if (s.startsWith("\\\\?\\")) s = s.slice(4);
  return s.toLowerCase();
}

export const stripExt = (name) => name.replace(/\.(md|markdown)$/i, "");
const titleOf = (path) => stripExt(path.normalize("NFC").split(/[\\/]/).pop());

export function togglePin(settings, path, now) {
  const key = normalizePath(path);
  const pinned = settings.pinned ?? [];
  const rest = pinned.filter((r) => normalizePath(r.path) !== key);
  return { ...settings, pinned: rest.length < pinned.length ? rest : [...pinned, { path, pinnedAt: now }] };
}

export function touchRecent(settings, path, now) {
  const key = normalizePath(path);
  const rest = (settings.recent ?? []).filter((r) => normalizePath(r.path) !== key);
  return { ...settings, recent: [{ path, openedAt: now }, ...rest].slice(0, MAX_RECENT) };
}

// Newest first by `at`, unique normalized paths, not in `skip`, existing only.
function rows(list, at, exists, skip = new Set()) {
  const seen = new Set(skip);
  const out = [];
  for (const r of [...(list ?? [])].sort((a, b) => b[at] - a[at])) {
    const key = normalizePath(r.path);
    if (seen.has(key)) continue;
    seen.add(key);
    if (exists(r.path)) out.push({ path: r.path, title: titleOf(r.path) });
  }
  return out;
}

export const pinnedRows = (settings, exists) => rows(settings.pinned, "pinnedAt", exists);

export function recentRows(settings, exists) {
  const count = clampRecentCount(settings.recentCount);
  const pinned = new Set((settings.pinned ?? []).map((r) => normalizePath(r.path)));
  return rows(settings.recent, "openedAt", exists, pinned).slice(0, count);
}
