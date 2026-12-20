// Settings window: four tabs over one complete Preferences object. Mac counterparts: SettingsView panes,
// DesignSettingsView + CodeSettingsSection (타이포그래피), ThemeSettingsView + ThemeElementColorsSection (테마),
// ShortcutsSettingsView (단축키). Pure DOM, no framework; style values come from style.js, shortcuts from keys.js.
import "./settings-window.css";
import {
  TEXT_SIZES, ELEMENTS, SPACING, WEIGHTS, supportsSize, supportsWeight, effectiveScheme, themeVariant, themeChoices, themeName,
  themePalette, themeSwatchColors, resolveSystemPalette, accentKey, applyChrome, watchSystemAppearance,
} from "./style.js";
import { SHORTCUTS, shortcutFromEvent, shortcutLabel, sidebarShortcutProblem } from "./keys.js";
import { languageOverride, sanitizeSidebarShortcut, textLintEnabled } from "./settings.js";
import { createUpdateChecker, newVersionText, openReleaseFailedText, openReleasePage } from "./update.js";
import { formatNumber, initI18n, resolveLanguage, t } from "./i18n.js";
import { archiveFolder, loadMirror, markdownDefaultApps, openDefaultApps, pickArchiveFolder, pickMirrorTarget, removeMirrorTarget, sendMirrorAll } from "./ipc.js";
import { createConnectionsTab } from "./connections.js";
import { createMirror, describeMirror } from "./mirror.js";

const call = (cmd, args) => window.__TAURI__.core.invoke(cmd, args);
const DEFAULT_PREFS = () => ({
  recentCount: 8, updates: { enabled: true }, appearance: "system", theme: "system", themeAccents: {},
  typography: { textSize: "medium", textAlign: "start", englishFont: "system", spacing: {}, code: {}, elements: {} },
  sidebarShortcut: null,
  textLintEnabled: true,
});
const BODY_SPACING = ["lineHeight", "letterSpacingEm", "measureCh", "paragraphSpacingEm", "indentEm"];
const CODE_SPACING = ["codeLineHeight", "codeLetterSpacingEm", "codeMeasureCh"];
const checkpointLabels = () => [t("매우 좁게"), t("좁게"), t("기본"), t("넓게"), t("매우 넓게")];
// Suggestions only: a webview cannot list installed fonts, so any name can be typed.
const CODE_FONTS = ["Cascadia Mono", "Cascadia Code", "Consolas", "D2Coding", "JetBrains Mono", "Courier New"];
const SIZE_RANGE = { min: 0.7, max: 2, step: 0.05 };
const TAB_IDS = ["general", "typography", "theme", "connections", "shortcuts", "mirror"];

const h = (tag, props = {}, ...kids) => {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v == null) continue;
    if (k === "class") e.className = v;
    else if (k.startsWith("on")) e.addEventListener(k.slice(2), v);
    else if (k in e && k !== "list") e[k] = v;
    else if (v !== false) e.setAttribute(k, v === true ? "" : v);
  }
  e.append(...kids.flat().filter((c) => c != null && c !== false));
  return e;
};

let prefs = null;
let version = 0; // bumps on every local change; a save response is adopted only if nothing changed since it left
let dirty = false;
let pumping = false;
let failure = null;
let tab = "general";
let colorScheme = null; // 요소 색 editing target; null follows the current scheme
let ctx = null; // { scheme, sys, palette } of the applied theme
let connectionsTab;
let syncs = [];
let statusEl;
let panel;
let tabButtons;
let uid = 0;
const mq = window.matchMedia("(prefers-color-scheme: dark)");

const put = (o, k, v) => { if (v == null) delete o[k]; else o[k] = v; };
const T = () => prefs.typography;
const clamp = (v, lo, hi) => Math.min(Math.max(v, lo), hi);

function mutate(fn) {
  const next = structuredClone(prefs);
  fn(next);
  const els = next.typography.elements;
  for (const [k, e] of Object.entries(els)) if (!Object.keys(e).length) delete els[k];
  prefs = next;
  version++;
  dirty = true;
  applyTheme();
  syncAll();
  pump();
}

// One serialized, coalesced queue: at most one save in flight, always sending the newest complete Preferences.
async function pump() {
  if (pumping) return;
  pumping = true;
  try {
    while (dirty) {
      dirty = false;
      const sent = version;
      renderStatus("saving");
      try {
        const saved = await call("save_preferences", { preferences: prefs });
        failure = null;
        if (sent === version && !dirty && saved) { prefs = saved; applyTheme(); syncAll(); }
      } catch {
        failure = true;
        if (!dirty) break; // newer edits retry on their own; otherwise wait for the retry button
      }
    }
  } finally {
    pumping = false;
    renderStatus();
  }
}

function renderStatus(state) {
  if (!statusEl) return;
  statusEl.replaceChildren();
  if (state === "saving" || pumping) statusEl.append(t("저장 중…"));
  else if (failure) {
    statusEl.append(h("span", { class: "err" }, t("설정을 저장하지 못했습니다.")),
      h("button", { type: "button", onclick: () => { dirty = true; pump(); } }, t("다시 시도")));
  } else statusEl.append(t("변경 사항은 자동으로 저장됩니다."));
}

function applyTheme(current = prefs) {
  const root = document.documentElement;
  const scheme = effectiveScheme(current.appearance, mq.matches);
  root.style.colorScheme = scheme;
  const sys = resolveSystemPalette(root, scheme);
  ctx = { scheme, sys, palette: applyChrome(root, current, scheme, sys) };
}

function syncAll() {
  for (const fn of syncs) fn();
}
const reg = (fn) => { syncs.push(fn); fn(); };

/* ---- row building blocks ---- */
function row(label, control, ...extra) {
  const id = `s${uid++}`;
  control.id = id;
  return h("div", { class: "row" }, h("label", { for: id }, label), h("div", { class: "ctl" }, control, ...extra));
}
function group(title, rows, footer) {
  const id = `g${uid++}`;
  return h("section", { class: "group" },
    title && h("h2", { id }, title),
    h("div", { class: "rows", role: "group", "aria-labelledby": title ? id : null }, ...rows),
    footer && h("p", { class: "foot" }, footer));
}
function resetButton(label, isDefault, run, accessibleLabel) {
  const b = h("button", { type: "button", onclick: run, "aria-label": accessibleLabel }, label);
  reg(() => { b.disabled = isDefault(); });
  return b;
}
function select(label, options, get, set) {
  const el = h("select", { onchange: () => set(el.value) }, options.map(([v, l]) => h("option", { value: v }, l)));
  reg(() => { el.value = get(); });
  return row(label, el);
}
function check(label, get, set) {
  const el = h("input", { type: "checkbox", role: "switch", onchange: () => set(el.checked) });
  reg(() => { el.checked = get(); });
  return row(label, el);
}

function slider(label, value, { min, max, step }, fmt, set, legend) {
  const id = `s${uid++}`;
  const val = h("span", { class: "val" });
  const el = h("input", {
    id, type: "range", min, max, step,
    oninput: () => set(Number(el.value)),
  });
  reg(() => {
    const v = value();
    el.value = v.shown;
    val.textContent = v.set ? fmt(v.shown) : t("자동");
    el.setAttribute("aria-valuetext", val.textContent);
  });
  return h("div", { class: "row slider" },
    h("div", { class: "head" }, h("label", { for: id }, label), val),
    el,
    legend && h("div", { class: "legend", "aria-hidden": "true" }, legend.map((mark) =>
      h("span", { title: mark.title, style: `inset-inline-start:${(mark.value - min) / (max - min) * 100}%` }, mark.text))));
}

function spacingRow(f) {
  const s = SPACING[f];
  const grid = (v) => {
    const r = Math.round(clamp(s.min + Math.round((clamp(v, s.min, s.max) - s.min) / s.step) * s.step, s.min, s.max) * 1000) / 1000;
    return Math.abs(r - s.baseline) < 1e-9 ? null : r;
  };
  const fmt = (v) => `${formatNumber(v, { maximumFractionDigits: 3 })}${s.unit}`;
  return slider(s.label, () => { const v = T().spacing[f]; return { set: true, shown: v ?? s.baseline }; }, s, fmt,
    (v) => mutate((p) => put(p.typography.spacing, f, grid(v))),
    s.checkpoints.map((c, i) => ({ text: checkpointLabels()[i], title: fmt(c), value: c })));
}

/* ---- tabs ---- */
let settingsAppVersion;
let runUpdateCheck;
let updateState = {};
let refreshMarkdownDefaultApps;
let refreshArchiveFolder;

function appSection() {
  settingsAppVersion ??= watchSystemAppearance(() => { applyTheme(); syncAll(); });
  runUpdateCheck ??= createUpdateChecker((status) => { updateState = status; syncAll(); });
  const versionText = h("span", { class: "val" });
  void settingsAppVersion.then((appVersion) => { versionText.textContent = appVersion; });
  const status = h("span", { class: "val", role: "status" });
  const button = h("button", { type: "button", onclick: async () => {
    if (!updateState.latest) {
      await runUpdateCheck(await settingsAppVersion, prefs.updates?.enabled);
      return;
    }
    try {
      await openReleasePage();
    } catch {
      updateState = { ...updateState, message: openReleaseFailedText() };
      syncAll();
    }
  } });
  reg(() => {
    status.textContent = updateState.message ?? (updateState.latest ? newVersionText(updateState.latest) : "");
    button.textContent = updateState.latest ? t("업데이트") : t("업데이트 확인");
    button.disabled = updateState.checking === true || prefs.updates?.enabled === false;
  });
  return group(t("앱"), [
    h("div", { class: "row" }, h("span", {}, t("버전")), versionText),
    check(t("업데이트 확인"), () => prefs.updates?.enabled !== false,
      (on) => mutate((p) => { p.updates = { ...p.updates, enabled: on }; })),
    h("div", { class: "row" }, status, button),
  ]);
}

function markdownDefaultAppSection() {
  const current = h("span", { class: "val", role: "status" });
  const error = h("span", { class: "val", role: "alert" });
  const openLabel = () => t("Windows 기본 앱 설정 열기");
  const button = h("button", { type: "button", onclick: async () => {
    error.textContent = "";
    try { await openDefaultApps(); }
    catch { error.textContent = t("Windows 기본 앱 설정을 열지 못했습니다."); }
  } }, openLabel());
  let sequence = 0;
  refreshMarkdownDefaultApps = async () => {
    const request = ++sequence;
    try {
      const { md, markdown, isDefault } = await markdownDefaultApps();
      if (request !== sequence) return;
      const none = t("지정된 앱 없음");
      current.textContent = md === markdown ? md ?? none : `.md: ${md ?? none}, .markdown: ${markdown ?? none}`;
      button.disabled = isDefault;
      button.textContent = isDefault ? t("Kissmark가 기본 앱입니다") : openLabel();
    } catch {
      if (request !== sequence) return;
      current.textContent = t("현재 기본 앱을 확인하지 못했습니다.");
      button.disabled = false;
      button.textContent = openLabel();
    }
  };
  void refreshMarkdownDefaultApps();
  return group(t("Markdown 기본 앱"), [
    h("div", { class: "row" }, h("span", {}, t("현재 기본 앱")), current),
    h("div", { class: "row" }, error, button),
  ]);
}

function archiveFolderSection() {
  const path = h("span", { class: "val km-archive-folder-path", role: "status" });
  let choosing = false;
  let sequence = 0;
  const button = h("button", { type: "button", onclick: async () => {
    choosing = button.disabled = true;
    ++sequence;
    try {
      const chosen = await pickArchiveFolder(t("보관 폴더 선택"));
      if (chosen) path.textContent = chosen;
    } catch {
      path.textContent = t("폴더를 저장하지 못했습니다. 다시 선택해 주세요.");
    } finally { choosing = button.disabled = false; }
  } }, t("보관 폴더 선택"));
  refreshArchiveFolder = async () => {
    if (choosing) return;
    const request = ++sequence;
    try {
      const folder = await archiveFolder();
      if (request === sequence) path.textContent = folder ?? t("아직 없음");
    } catch {
      if (request === sequence) path.textContent = t("보관 폴더를 불러오지 못했습니다.");
    }
  };
  void refreshArchiveFolder();
  return group(t("보관 폴더"), [h("div", { class: "row" }, path, button)], t("보관은 문서를 보관 폴더로 복사하고 원본은 남깁니다."));
}

function generalTab() {
  const count = h("input", { type: "number", min: 0, max: 30, step: 1 });
  count.addEventListener("input", () => {
    const n = Number(count.value);
    if (count.value !== "" && Number.isInteger(n) && n >= 0 && n <= 30) mutate((p) => { p.recentCount = n; });
  });
  count.addEventListener("change", () => {
    const n = Number(count.value);
    const value = count.value === "" || !Number.isFinite(n) ? 8 : clamp(Math.round(n), 0, 30);
    if (value !== prefs.recentCount) mutate((p) => { p.recentCount = value; });
    count.value = value;
  });
  reg(() => { if (document.activeElement !== count) count.value = prefs.recentCount; });
  const language = select(t("앱 언어"), [["system", t("시스템")], ["ko", t("한국어")], ["en", t("English")], ["ja", t("日本語")], ["zh-Hans", t("简体中文")]],
    () => languageOverride(prefs.language) ?? "system",
    (value) => mutate((p) => put(p, "language", languageOverride(value))));
  return [
    group(t("AI 슬롭 검사"), [check(t("슬롭 제거"), () => textLintEnabled(prefs),
      (enabled) => mutate((p) => { p.textLintEnabled = enabled; }))],
    t("수정 중 Ctrl+Shift+L을 누르면 본문의 긴 대시를 하이픈으로, 가운뎃점을 쉼표로 바꿉니다. 코드는 그대로 유지되며 Ctrl+Z로 실행을 취소할 수 있습니다.")),
    group(t("최근 문서"), [row(t("최근 문서 개수"), count)], t("0이면 사이드바에 최근 문서가 표시되지 않습니다.")),
    group(t("언어"), [language], t("선택한 언어는 앱을 다시 열면 적용됩니다. 글꼴은 타이포그래피에서 고릅니다.")),
    archiveFolderSection(),
    markdownDefaultAppSection(),
    appSection(),
  ];
}

function codeFontRow() {
  const list = h("datalist", { id: "code-fonts" }, CODE_FONTS.map((f) => h("option", { value: f })));
  const el = h("input", { type: "text", list: null, placeholder: t("기본 (Jetendard)"), autocomplete: "off", spellcheck: false });
  el.setAttribute("list", "code-fonts");
  el.addEventListener("change", () => {
    const name = el.value.trim();
    mutate((p) => put(p.typography.code, "fontFamily", name || null));
  });
  el.addEventListener("keydown", (e) => { if (e.key === "Enter" && !e.isComposing) el.blur(); });
  reg(() => { if (document.activeElement !== el) el.value = T().code?.fontFamily ?? ""; });
  return row(t("코드 글꼴"), el, list);
}

function typographyTab() {
  const T0 = () => T();
  const bodyDefault = () => BODY_SPACING.every((f) => T0().spacing[f] == null);
  const codeDefault = () => !T0().code?.fontFamily && T0().code?.wrapsLines == null && CODE_SPACING.every((f) => T0().spacing[f] == null);
  const elKeys = Object.keys(ELEMENTS).filter((key) => supportsSize(key) || supportsWeight(key));
  const elementRows = elKeys.map((key) => {
    const rows = [];
    const sz = () => T0().elements[key]?.sizeScale;
    const wt = () => T0().elements[key]?.weight;
    const setEl = (field, v) => mutate((p) => { const e = (p.typography.elements[key] ??= {}); put(e, field, v); });
    if (supportsSize(key)) {
      rows.push(slider(t("크기"), () => ({ set: sz() != null, shown: sz() ?? 1 }), SIZE_RANGE,
        (v) => `×${formatNumber(v, { maximumFractionDigits: 2 })}`, (v) => setEl("sizeScale", Math.round(v * 100) / 100)));
    }
    if (supportsWeight(key)) {
      rows.push(select(t("굵기"), [["", t("자동")], ...WEIGHTS.map((w) => [String(w), String(w)])],
        () => (WEIGHTS.includes(wt()) ? String(wt()) : ""), (v) => setEl("weight", v ? Number(v) : null)));
    }
    rows.push(h("div", { class: "row end" }, resetButton(t("기본값으로"), () => sz() == null && wt() == null,
      () => mutate((p) => { const e = p.typography.elements[key]; if (e) { delete e.sizeScale; delete e.weight; } }),
      t("%@ 기본값으로", ELEMENTS[key]))));
    const det = h("details", { class: "acc" }, h("summary", {}, ELEMENTS[key]), h("div", { class: "rows inner" }, ...rows));
    return det;
  });
  return [
    group(t("본문"), [
      select(t("글자 크기"), Object.entries(TEXT_SIZES), () => T0().textSize ?? "medium", (v) => mutate((p) => { p.typography.textSize = v; })),
      select(t("정렬"), [["start", t("좌측 정렬")], ["justify", t("양끝 맞춤")]], () => T0().textAlign ?? "start", (v) => mutate((p) => { p.typography.textAlign = v; })),
    ], t("글자 크기는 읽기와 편집 모두에 적용됩니다. 정렬은 문서 전체에 적용되고, 어절 단위로 줄이 바뀝니다.")),
    group(t("글꼴"), [
      select(t("영문 글꼴"), [["system", t("기본 (Pretendard)")], ["inter", "Inter"]], () => T0().englishFont ?? "system",
        (v) => mutate((p) => { p.typography.englishFont = v; })),
    ], t("한글은 Pretendard로 표시됩니다. 영문 글꼴은 열린 문서에 바로 적용됩니다.")),
    group(t("간격"), [
      ...BODY_SPACING.map(spacingRow),
      h("div", { class: "row end" }, resetButton(t("간격 기본값으로"), bodyDefault,
        () => mutate((p) => BODY_SPACING.forEach((f) => delete p.typography.spacing[f])))),
    ], t("바를 움직여 일정한 단위로 조절합니다. 다섯 표시는 참고 체크포인트이며 그 사이 값도 선택할 수 있습니다. 행간은 배수, 장폭은 ch, 나머지는 em입니다.")),
    group(t("코드"), [
      codeFontRow(),
      ...CODE_SPACING.map(spacingRow),
      check(t("긴 줄 자동 줄바꿈"), () => T0().code?.wrapsLines !== false,
        (on) => mutate((p) => { p.typography.code ??= {}; put(p.typography.code, "wrapsLines", on ? null : false); })),
      h("div", { class: "row end" }, resetButton(t("코드 기본값으로"), codeDefault, () => mutate((p) => {
        p.typography.code = {};
        CODE_SPACING.forEach((f) => delete p.typography.spacing[f]);
      }))),
    ], t("글꼴 이름은 설치된 글꼴을 직접 입력하며, 비워 두면 기본 Jetendard를 씁니다. 없는 글자는 Jetendard로 표시됩니다. 행간, 장폭, 자동 줄바꿈은 코드 블록에, 글꼴과 자간은 인라인 코드와 코드 보기에도 적용됩니다. 자동 줄바꿈을 끄면 긴 줄은 가로로 스크롤합니다.")),
    group(t("요소"), elementRows, t("요소의 크기와 굵기는 타이포그래피에 저장됩니다. 요소 색은 테마에서 라이트와 다크에 따로 저장합니다.")),
    group(null, [h("div", { class: "row end" }, resetButton(t("모두 초기화"),
      () => bodyDefault() && codeDefault()
        && Object.values(T0().elements).every((e) => e.sizeScale == null && e.weight == null),
      () => mutate((p) => {
        p.typography.spacing = {};
        p.typography.code = {};
        for (const e of Object.values(p.typography.elements)) { delete e.sizeScale; delete e.weight; }
      })))], t("테마에서 고른 요소 색은 유지합니다.")),
  ];
}

const colorInput = (get, set) => {
  const el = h("input", { type: "color", oninput: () => set(el.value.toUpperCase()) });
  reg(() => { el.value = (get() || "#000000").slice(0, 7).toLowerCase(); });
  return el;
};

function swatches(pal, accent) {
  const chips = themeSwatchColors(pal, accent).map((color) => {
    const chip = h("i");
    if (color) chip.style.backgroundColor = color;
    return chip;
  });
  return h("span", { class: "swatches", "aria-hidden": "true" }, chips);
}

function radioKeys(e) {
  const direction = { ArrowLeft: -1, ArrowUp: -1, ArrowRight: 1, ArrowDown: 1 }[e.key];
  if (!direction) return;
  const radios = [...e.currentTarget.querySelectorAll('[role="radio"]')];
  const i = radios.indexOf(document.activeElement);
  if (i < 0) return;
  e.preventDefault();
  const next = radios[(i + direction + radios.length) % radios.length];
  next.focus();
  next.click();
}

function themeTab() {
  const list = h("div", { class: "themes", role: "radiogroup", "aria-label": t("화면 테마"), onkeydown: radioKeys });
  reg(() => {
    const { scheme, sys } = ctx;
    const focusId = document.activeElement?.closest?.(".themes") ? document.activeElement.dataset.id : null;
    const cur = themeVariant(prefs.theme, scheme);
    list.replaceChildren(...themeChoices(scheme).map((id) => {
      const selected = themeVariant(id, scheme) === cur;
      return h("button", {
        type: "button", role: "radio", "aria-checked": String(selected), class: selected ? "on" : "", "data-id": id,
        tabIndex: selected ? 0 : -1,
        onclick: () => { if (!selected) mutate((p) => { p.theme = id; }); },
      }, h("span", { class: "name" }, themeName(id, scheme)),
        swatches(themePalette(id, scheme, sys), prefs.themeAccents?.[accentKey(id, scheme)]),
        h("span", { class: "mark", "aria-hidden": "true" }, selected ? "✓" : ""));
    }));
    if (focusId) list.querySelector(`[data-id="${focusId}"]`)?.focus();
  });

  const scope = h("span", { class: "val" });
  reg(() => { scope.textContent = `${themeName(prefs.theme, ctx.scheme)} ${ctx.scheme === "dark" ? t("다크") : t("라이트")}`; });
  const accentVal = () => prefs.themeAccents?.[accentKey(prefs.theme, ctx.scheme)];
  const accentPick = colorInput(() => accentVal() ?? ctx.palette.accent,
    (hex) => mutate((p) => { p.themeAccents ??= {}; p.themeAccents[accentKey(p.theme, ctx.scheme)] = hex; }));

  const target = () => colorScheme ?? ctx.scheme;
  const seg = h("div", { class: "seg", role: "radiogroup", "aria-label": t("색상 편집 대상"), onkeydown: radioKeys },
    [["light", t("라이트")], ["dark", t("다크")]].map(([v, l]) => h("button", {
      type: "button", role: "radio", "data-v": v, onclick: () => { colorScheme = v; syncAll(); },
    }, l)));
  reg(() => seg.querySelectorAll("button").forEach((b) => {
    const selected = b.dataset.v === target();
    b.setAttribute("aria-checked", String(selected));
    b.tabIndex = selected ? 0 : -1;
  }));
  const elRows = Object.keys(ELEMENTS).map((key) => {
    const cur = () => T().elements[key]?.color?.[target()];
    const placeholder = () => (key === "link" ? ctx.palette.accent
      : ["blockquote", "h5", "h6", "rule"].includes(key) ? ctx.palette.muted ?? ctx.palette.text : ctx.palette.text);
    const setC = (hex) => mutate((p) => {
      const e = (p.typography.elements[key] ??= {});
      const c = { ...(e.color ?? {}) };
      put(c, target(), hex);
      put(e, "color", Object.keys(c).length ? c : null);
    });
    return row(ELEMENTS[key], colorInput(() => cur() ?? placeholder(), setC),
      resetButton(t("테마 색으로"), () => cur() == null, () => setC(null), t("%@ 테마 색으로", ELEMENTS[key])));
  });
  return [
    group(t("화면 모드"), [select(t("화면 모드"), [["system", t("시스템")], ["light", t("라이트")], ["dark", t("다크")]],
      () => prefs.appearance ?? "system", (v) => mutate((p) => { p.appearance = v; }))],
      t("화면 모드는 창과 문서 화면에 함께 적용됩니다.")),
    group(t("화면 테마"), [list], t("선택한 테마는 문서와 창, 사이드바, 설정 창에 적용됩니다. 모든 테마가 위의 화면 모드에 맞춰 라이트와 다크 색상으로 바뀝니다.")),
    group(t("포인트 컬러"), [
      h("div", { class: "row" }, h("span", {}, t("적용 대상")), scope),
      row(t("포인트 컬러"), accentPick, resetButton(t("테마 색으로"), () => accentVal() == null,
        () => mutate((p) => { delete p.themeAccents?.[accentKey(p.theme, ctx.scheme)]; }), t("%@ 테마 색으로", t("포인트 컬러")))),
    ], t("현재 테마의 현재 화면 모드에만 저장합니다. 선택한 색을 그대로 사용하며 다른 테마와 다른 화면 모드의 색은 바꾸지 않습니다. 테마 색으로 되돌리면 이 설정만 초기화합니다.")),
    group(t("요소 색"), [h("div", { class: "row" }, h("span", {}, t("색상 편집 대상")), seg), ...elRows],
      t("라이트와 다크에 따로 저장하며 모든 테마에 공통으로 적용됩니다. 테마 색으로 되돌리면 선택한 화면 모드의 그 요소 색만 초기화합니다.")),
  ];
}

function sidebarShortcutRow(label) {
  const error = h("span", { id: "shortcut-error", class: "err shortcut-error", role: "status" });
  const set = (value) => {
    error.textContent = "";
    if (value !== prefs.sidebarShortcut) mutate((p) => { p.sidebarShortcut = value; });
  };
  const field = h("input", {
    type: "text", readOnly: true, class: "shortcut", placeholder: t("지정 안 됨"), "aria-describedby": error.id,
    onfocus: () => { field.placeholder = t("키 조합 누르기"); },
    onblur: () => { field.placeholder = t("지정 안 됨"); },
    onkeydown: (e) => {
      if (e.key === "Tab" && !e.ctrlKey && !e.altKey && !e.metaKey) return;
      e.preventDefault();
      if (e.key === "Escape" && !e.ctrlKey && !e.altKey && !e.metaKey) { field.blur(); return; }
      if (e.repeat || e.isComposing || /^(Control|Alt|Shift|Meta|AltGraph)$/.test(e.key)) return;
      const value = shortcutFromEvent(e);
      const problem = sidebarShortcutProblem(value);
      if (problem) {
        error.textContent = problem === "reserved" ? t("이미 사용 중인 단축키입니다.") : t("Ctrl, Alt 또는 기능 키를 사용하세요.");
        return;
      }
      set(value);
    },
  });
  reg(() => { field.value = shortcutLabel(prefs.sidebarShortcut); });
  const clear = resetButton(t("지우기"), () => !prefs.sidebarShortcut, () => { set(null); field.focus(); }, t("사이드바 단축키 지우기"));
  return row(label, field, clear, error);
}

function shortcutsTab() {
  const groups = new Map();
  for (const s of SHORTCUTS) (groups.get(s.group) ?? groups.set(s.group, []).get(s.group)).push(s);
  return [...groups].map(([name, items]) => group(name,
    items.map((s) => s.action === "toggleSidebar" ? sidebarShortcutRow(s.label)
      : h("div", { class: "row" }, h("span", {}, s.label), h("kbd", {}, s.keys)))));
}

/* ---- 미러 ---- */
let mirror; // one per Settings window: a running send outlives a tab switch
let mirrorView; // repaints the open 미러 tab; the tab of an earlier visit is detached and ignores it

function mirrorRow(x, onRemove) {
  const r = x.result;
  return h("div", { class: "row" },
    h("div", { class: "km-mirror-info" },
      h("span", {}, x.name),
      h("span", { class: "val km-mirror-path" }, x.path),
      r && h("span", { class: r.failed ? "val err" : "val" }, r.status),
      r && h("span", { class: "val" }, r.counts),
      r?.failures.length ? h("ul", { class: "km-mirror-failures" },
        r.failures.map((f) => h("li", {}, `${f.path}: ${f.reason}`))) : null,
      r?.omitted ? h("span", { class: "val err" }, r.omitted) : null),
    h("button", { type: "button", class: "km-mirror-remove", "aria-label": x.removeLabel, onclick: () => onRemove(x.path) }, t("제거")));
}

function mirrorTab() {
  mirror ??= createMirror({
    api: { load: loadMirror, pick: () => pickMirrorTarget(t("미러 폴더 선택")), remove: removeMirrorTarget, sendAll: sendMirrorAll },
    changed: () => mirrorView?.(),
  });
  const status = h("span", { class: "val", role: "status" });
  const reload = h("button", { type: "button", onclick: () => void mirror.refresh() }, t("다시 불러오기"));
  const add = h("button", { type: "button", onclick: () => void mirror.add() }, t("폴더 추가…"));
  const message = h("span", { class: "val", role: "status" });
  const send = h("button", { type: "button", onclick: () => void mirror.sendAll() }, t("지금 모두 보내기"));
  const targets = group(t("미러"), [h("div", { class: "row" }, status, h("div", { class: "ctl" }, reload, add))],
    t("문서를 저장하거나 닫거나 바꾸거나 보관할 때 선택한 폴더에 사본을 씁니다. 삭제는 따라가지 않습니다."));
  const rows = targets.querySelector(".rows");
  let shown = null; // the target rows on screen, so a refresh that changes nothing keeps keyboard focus
  const remove = async (path) => {
    await mirror.remove(path);
    if (add.isConnected && !add.disabled && document.activeElement === document.body) add.focus();
  };
  const render = () => {
    const view = describeMirror(mirror.model);
    status.textContent = view.loading ? t("설정을 불러오는 중…") : view.loadError ?? (view.empty ? t("아직 미러 폴더가 없습니다.") : "");
    status.classList.toggle("err", view.loadError != null);
    reload.hidden = view.loadError == null;
    add.disabled = !view.canAdd;
    send.disabled = !view.canSend;
    message.textContent = view.message?.text ?? "";
    message.classList.toggle("err", view.message?.error === true);
    const next = JSON.stringify(view.targets);
    if (next !== shown) {
      shown = next;
      [...rows.children].slice(1).forEach((row) => row.remove());
      rows.append(...view.targets.map((x) => mirrorRow(x, remove)));
    }
    rows.querySelectorAll(".km-mirror-remove").forEach((b) => { b.disabled = add.disabled; });
  };
  render();
  mirrorView = () => { if (rows.isConnected) render(); };
  void mirror.refresh();
  return [targets, group(null, [h("div", { class: "row" }, message, send)], t("현재 Folder의 모든 Markdown 문서를 미러 폴더에 다시 씁니다."))];
}

const BUILD = {
  general: generalTab, typography: typographyTab, theme: themeTab, shortcuts: shortcutsTab, mirror: mirrorTab,
  connections: () => {
    connectionsTab = createConnectionsTab({ h, group, row, call });
    return [connectionsTab.element];
  },
};

function showTab(id, focus) {
  if (!prefs) return;
  connectionsTab?.dispose();
  connectionsTab = null;
  tab = id;
  syncs = [];
  tabButtons.forEach((b) => {
    const on = b.dataset.tab === id;
    b.setAttribute("aria-selected", String(on));
    b.tabIndex = on ? 0 : -1;
    if (on && focus) b.focus();
  });
  panel.setAttribute("aria-labelledby", `tab-${id}`);
  panel.replaceChildren(...BUILD[id]());
  panel.scrollTop = 0;
}

function onTabKey(e) {
  const i = TAB_IDS.indexOf(tab);
  const j = { ArrowRight: i + 1, ArrowLeft: i - 1, Home: 0, End: TAB_IDS.length - 1 }[e.key];
  if (j == null) return;
  e.preventDefault();
  showTab(TAB_IDS[(j + TAB_IDS.length) % TAB_IDS.length], true);
}

function buildShell() {
  const labels = { general: t("일반"), typography: t("타이포그래피"), theme: t("테마"), connections: t("연결"), shortcuts: t("단축키"), mirror: t("미러") };
  tabButtons = TAB_IDS.map((id) => h("button", {
    type: "button", role: "tab", id: `tab-${id}`, "data-tab": id, "aria-controls": "settings-panel",
    onclick: () => showTab(id), onkeydown: onTabKey,
  }, labels[id]));
  panel = h("main", { id: "settings-panel", class: "panel", role: "tabpanel", tabindex: -1 });
  statusEl = h("footer", { class: "status", role: "status", "aria-live": "polite" });
  return h("div", { class: "settings" },
    h("nav", { class: "tabs", role: "tablist", "aria-label": t("설정") }, tabButtons), panel, statusEl);
}

function withDefaults(p) {
  const d = DEFAULT_PREFS();
  const t = p?.typography ?? {};
  return {
    ...d, ...p, updates: { ...d.updates, ...p?.updates }, themeAccents: p?.themeAccents ?? {},
    sidebarShortcut: sanitizeSidebarShortcut(p?.sidebarShortcut),
    typography: { ...d.typography, ...t, spacing: t.spacing ?? {}, code: t.code ?? {}, elements: t.elements ?? {} },
  };
}

export async function mountSettings() {
  const app = document.getElementById("app");
  window.addEventListener("contextmenu", (event) => event.preventDefault(), true);
  document.body.classList.add("km-settings-page");
  const load = async () => {
    app.replaceChildren(h("p", { class: "note" }, t("설정을 불러오는 중…")));
    try {
      prefs = withDefaults(await call("load_preferences"));
    } catch {
      document.documentElement.lang = resolveLanguage(undefined, navigator.language);
      applyTheme(DEFAULT_PREFS());
      document.title = t("설정");
      app.replaceChildren(buildShell());
      tabButtons.forEach((b) => { b.disabled = true; }); // nothing to show: showTab needs the preferences
      panel.replaceChildren(h("p", { class: "note err", role: "alert" }, t("설정을 불러오지 못했습니다.")),
        h("button", { type: "button", onclick: load }, t("다시 불러오기")));
      await call("show_localized_settings", { title: document.title });
      return;
    }
    initI18n(prefs.language);
    document.title = t("설정");
    app.replaceChildren(buildShell());
    renderStatus();
    applyTheme();
    showTab(tab);
    await call("show_localized_settings", { title: document.title });
  };
  mq.addEventListener("change", () => { if (prefs) { applyTheme(); syncAll(); } });
  window.addEventListener("focus", () => { if (prefs) { applyTheme(); syncAll(); } });
  window.addEventListener("focus", () => { if (tab === "general") void refreshMarkdownDefaultApps?.(); });
  window.addEventListener("focus", () => { if (tab === "general") void refreshArchiveFolder?.(); });
  window.addEventListener("focus", () => { if (tab === "mirror") void mirror?.refresh(); });
  await load();
}
