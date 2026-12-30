import { LIGHT_PALETTES, THEME_PALETTES } from "./theme-palettes.js";
import { t } from "./i18n.js";

const THEMES = {
  get system() { return t("시스템"); }, catppuccinLatte: "Catppuccin Latte", catppuccinFrappe: "Catppuccin Frappé",
  catppuccinMacchiato: "Catppuccin Macchiato", catppuccinMocha: "Catppuccin Mocha", dracula: "Dracula",
  nord: "Nord", gruvboxLight: "Gruvbox Light", gruvboxDark: "Gruvbox Dark", solarizedLight: "Solarized Light",
  solarizedDark: "Solarized Dark", oneDark: "One Dark", tokyoNight: "Tokyo Night", rosePine: "Rosé Pine", monokai: "Monokai",
};
const LIGHT_NAMES = {
  dracula: "Dracula Alucard", nord: "Nord Snow Storm", oneDark: "One Light", tokyoNight: "Tokyo Night Day",
  rosePine: "Rosé Pine Dawn", get monokai() { return t("Monokai Light (Kissmark 조정)"); },
};
const TO_LIGHT = {
  catppuccinFrappe: "catppuccinLatte", catppuccinMacchiato: "catppuccinLatte", catppuccinMocha: "catppuccinLatte",
  gruvboxDark: "gruvboxLight", solarizedDark: "solarizedLight",
};
const TO_DARK = { catppuccinLatte: "catppuccinMocha", gruvboxLight: "gruvboxDark", solarizedLight: "solarizedDark" };

// Labels are getters: the language is set after module load, and callers keep reading plain properties.
export const TEXT_SIZES = {
  get xSmall() { return t("아주 작게"); }, get small() { return t("작게"); }, get medium() { return t("중간 (기본)"); },
  get large() { return t("크게"); }, get xLarge() { return t("아주 크게"); },
};
const SCALE = { xSmall: 12 / 18, small: 13 / 18, medium: 14 / 18, large: 1, xLarge: 21 / 18 };
export const ELEMENTS = {
  get body() { return t("본문"); }, get h1() { return t("제목 1"); }, get h2() { return t("제목 2"); },
  get h3() { return t("제목 3"); }, get h4() { return t("제목 4"); }, get h5() { return t("제목 5"); },
  get h6() { return t("제목 6"); }, get codeBlock() { return t("코드 블록"); }, get inlineCode() { return t("인라인 코드"); },
  get blockquote() { return t("인용"); }, get table() { return t("표"); }, get link() { return t("링크"); },
  get rule() { return t("구분선"); },
};
export const WEIGHTS = [300, 400, 500, 550, 600, 700];
export const supportsSize = (key) => key !== "link" && key !== "rule";
export const supportsWeight = (key) => /^(body|h[1-6]|link)$/.test(key);

function spacing(label, css, unit, step, checkpoints) {
  const [min, , baseline, , max] = checkpoints;
  return { get label() { return label(); }, css: `--km-user-${css}`, unit, step, min, max, baseline, checkpoints };
}

export const SPACING = {
  lineHeight: spacing(() => t("행간"), "line-height", "", 0.05, [1.2, 1.4, 1.7, 2, 2.2]),
  letterSpacingEm: spacing(() => t("자간"), "letter-spacing", "em", 0.005, [-0.05, -0.02, 0, 0.02, 0.05]),
  measureCh: spacing(() => t("장폭"), "measure", "ch", 2, [40, 50, 66, 90, 120]),
  paragraphSpacingEm: spacing(() => t("문단 간격"), "paragraph-spacing", "em", 0.05, [0, 0.5, 1.05, 1.5, 2]),
  indentEm: spacing(() => t("들여쓰기"), "indent", "em", 0.1, [0.5, 1, 1.4, 1.7, 2]),
  codeLineHeight: spacing(() => t("행간"), "code-line-height", "", 0.05, [1.2, 1.4, 1.55, 1.8, 2.2]),
  codeLetterSpacingEm: spacing(() => t("자간"), "code-letter-spacing", "em", 0.005, [-0.05, -0.02, 0, 0.02, 0.05]),
  codeMeasureCh: spacing(() => t("장폭"), "code-measure", "ch", 2, [40, 60, 80, 100, 120]),
};
const PALETTE_KEYS = {
  bg: "bg", bgElevated: "bg-elevated", codeBg: "code-bg", codeFg: "code-fg", text: "text", muted: "muted",
  border: "border", accent: "accent", danger: "danger", success: "success", warn: "warn",
};
const CHROME_KEYS = ["bg", "bgElevated", "text", "muted", "accent", "danger", "success", "warn"];
const BODY_STACK = '"Pretendard Hangul", "Segoe UI Variable Text", "Segoe UI", sans-serif';
const MONO_STACK = '"Jetendard", ui-monospace, Consolas, monospace';

export function effectiveScheme(appearance, systemDark) {
  return appearance === "light" || appearance === "dark" ? appearance : systemDark ? "dark" : "light";
}

export function themeVariant(theme, scheme) {
  if (!Object.hasOwn(THEMES, theme)) return "system";
  const variants = scheme === "dark" ? TO_DARK : TO_LIGHT;
  return variants[theme] ?? theme;
}

export function themeChoices(scheme) {
  return Object.keys(THEMES).filter((theme) => themeVariant(theme, scheme) === theme);
}

export function themeName(theme, scheme) {
  const variant = themeVariant(theme, scheme);
  return (scheme === "light" ? LIGHT_NAMES[variant] : null) ?? THEMES[variant];
}

export function themePalette(theme, scheme, systemPalette) {
  const variant = themeVariant(theme, scheme);
  return (scheme === "light" ? LIGHT_PALETTES[variant] : null) ?? THEME_PALETTES[variant] ?? systemPalette;
}

export const accentKey = (theme, scheme) => `${themeVariant(theme, scheme)}.${scheme}`;
const hexColor = (value) => typeof value === "string" && /^#[\da-f]{6}$/i.test(value) ? value.toUpperCase() : null;

export function themeSwatchColors(palette, accent) {
  return [palette.bg, palette.bgElevated, palette.text, hexColor(accent) ?? palette.accent, palette.border].map(hexColor);
}

const hex = (channels) => `#${channels.map((n) => Math.round(n).toString(16).padStart(2, "0")).join("").toUpperCase()}`;
const channels = (color) => [1, 3, 5].map((i) => parseInt(color.slice(i, i + 2), 16));
const blend = (fg, bg, ratio) => {
  const base = channels(bg);
  return hex(channels(fg).map((n, i) => n * ratio + base[i] * (1 - ratio)));
};

function accentInk(accent) {
  const [red, green, blue] = channels(accent).map((byte) => {
    const s = byte / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  const luminance = 0.2126 * red + 0.7152 * green + 0.0722 * blue;
  return luminance > 0.179 ? "#000000" : "#FFFFFF";
}

let systemAccent = null;

/** `nativeWindow` is for a window with the editor frame: with focus inside the frame the shell never gets "focus" on
 *  reactivation, and only the native event tells. Settings has no frame, and no permission to listen for that event. */
export function watchSystemAppearance(onAccentChange, nativeWindow) {
  const refresh = async () => {
    const info = await window.__TAURI__.core.invoke("system_appearance").catch(() => null);
    const accent = hexColor(info?.accent);
    if (accent !== systemAccent) {
      systemAccent = accent;
      onAccentChange();
    }
    return info?.version ?? null;
  };
  window.addEventListener("focus", refresh);
  nativeWindow?.onFocusChanged(({ payload }) => { if (payload) refresh(); }).catch(() => {});
  return refresh();
}

export function resolveSystemPalette(root, scheme) {
  const probe = root.ownerDocument.createElement("span");
  probe.hidden = true;
  probe.style.colorScheme = scheme;
  root.ownerDocument.body.append(probe);
  // WebView2 supplies the background and ink. Its accent is the fallback if the native read fails.
  const color = (keyword) => {
    probe.style.color = keyword;
    const rgb = getComputedStyle(probe).color.match(/[\d.]+/g).slice(0, 3).map(Number);
    return hex(rgb);
  };
  const bg = color("Canvas");
  const text = color("CanvasText");
  const bgElevated = blend(text, bg, 0.055);
  const muted = color("GrayText");
  const hasAccent = CSS.supports("color", "AccentColor");
  const accent = systemAccent ?? color(hasAccent ? "AccentColor" : "Highlight");
  const accentText = systemAccent ? accentInk(accent) : color(hasAccent ? "AccentColorText" : "HighlightText");
  probe.remove();
  return {
    bg, bgElevated, codeBg: bgElevated, codeFg: text, text, muted, accent, accentText, border: blend(muted, bg, 0.55),
    ...(scheme === "dark" ? { danger: "#D14D41", success: "#879A39", warn: "#D0A215" }
      : { danger: "#AF3029", success: "#66800B", warn: "#AD8301" }),
  };
}

export function applyChrome(root, preferences, scheme, systemPalette) {
  const theme = preferences.theme;
  const base = themePalette(theme, scheme, systemPalette);
  const customAccent = hexColor(preferences.themeAccents?.[accentKey(theme, scheme)]);
  const accent = customAccent ?? base.accent;
  const palette = { ...base, accent };
  root.style.colorScheme = scheme;
  for (const key of CHROME_KEYS) root.style.setProperty(`--km-${PALETTE_KEYS[key]}`, palette[key]);
  if (themeVariant(theme, scheme) === "system") root.style.removeProperty("--km-border");
  else root.style.setProperty("--km-border", palette.border);
  root.style.setProperty("--km-accent-text", (!customAccent && base.accentText) || accentInk(accent));
  return palette;
}

const number = (value, min, max) => String(Math.round(Math.max(min, Math.min(max, value)) * 1000) / 1000);
const cssName = (key) => key.replace(/[A-Z]/g, (ch) => `-${ch.toLowerCase()}`);

export function documentStyle(typography = {}, scheme, palette) {
  const variables = {
    "--km-theme-scheme": scheme,
    "--km-theme-accent-soft": blend(palette.accent, palette.bg, 0.14),
    "--km-font-scale": String(Object.hasOwn(SCALE, typography.textSize) ? SCALE[typography.textSize] : SCALE.medium),
    "--km-text-align": typography.textAlign === "justify" ? "justify" : "start",
  };
  if (typography.englishFont === "inter") variables["--km-font-body"] = `"Inter Variable", ${BODY_STACK}`;
  for (const [key, suffix] of Object.entries(PALETTE_KEYS)) variables[`--km-theme-${suffix}`] = palette[key];
  for (const [key, field] of Object.entries(SPACING)) {
    const value = typography.spacing?.[key];
    if (Number.isFinite(value)) variables[field.css] = number(value, field.min, field.max) + (field.unit === "ch" ? "ch" : "");
  }
  const family = typography.code?.fontFamily?.replace(/[\p{Cc}]/gu, "").trim();
  if (family) variables["--km-font-mono"] = `"${family.replace(/["\\]/g, "\\$&")}", ${MONO_STACK}`;
  if (typography.code?.wrapsLines === false) variables["--km-code-white-space"] = "pre";
  for (const key of Object.keys(ELEMENTS)) {
    const element = typography.elements?.[key];
    if (!element) continue;
    const prefix = `--km-user-${cssName(key)}`;
    if (supportsSize(key) && Number.isFinite(element.sizeScale)) variables[`${prefix}-size`] = number(element.sizeScale, 0.7, 2);
    if (supportsWeight(key) && WEIGHTS.includes(element.weight)) variables[`${prefix}-weight`] = String(element.weight);
    const color = hexColor(element.color?.[scheme]);
    if (color) variables[`${prefix}-color`] = color;
  }
  return variables;
}

// The editor owns the queue and the optional color crossfade. Every entry applies a full style diff.
export function setEditorStyle(frame, variables, removed, crossfade) {
  const editorWindow = frame.contentWindow;
  const root = frame.contentDocument?.documentElement;
  if (!root) return;
  editorWindow?.KissmarkEditor?.applyStyle(() => {
    const initial = !root.dataset.kmScheme;
    if (initial) root.style.setProperty("transition-property", "none");
    root.dataset.kmScheme = variables["--km-theme-scheme"];
    for (const key of removed) root.style.removeProperty(key);
    for (const [key, value] of Object.entries(variables)) root.style.setProperty(key, value);
    if (initial) {
      // Establish the page's initial values before re-enabling typography motion.
      editorWindow.getComputedStyle(root).getPropertyValue("--km-font-scale");
      root.style.removeProperty("transition-property");
    }
  }, crossfade);
}
