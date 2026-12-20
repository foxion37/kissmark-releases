import { t } from "./i18n.js";

const MAP = {
  "Ctrl+KeyO": "openFolder", "Ctrl+KeyN": "newDocument", "Ctrl+KeyE": "edit",
  "Ctrl+KeyS": "save", "Ctrl+KeyF": "find", "Ctrl+Shift+KeyF": "searchFolder",
  F3: "findNext", "Ctrl+KeyG": "findNext", "Shift+F3": "findPrevious", "Ctrl+Shift+KeyG": "findPrevious",
  "Ctrl+Shift+KeyD": "toggleChanges", "Ctrl+Comma": "openSettings",
  "Ctrl+KeyR": "reloadDocument", F5: "reloadDocument",
  "Ctrl+Shift+KeyL": "cleanTypography",
};

const KEY_LABELS = {
  Backquote: "`", Minus: "-", Equal: "=", BracketLeft: "[", BracketRight: "]", Backslash: "\\",
  Semicolon: ";", Quote: "'", Comma: ",", Period: ".", Slash: "/", Space: "Space",
  NumpadAdd: "+", NumpadSubtract: "-", NumpadMultiply: "*", // Numpad keys: the symbol only; shortcutLabel adds the localized prefix
  NumpadDivide: "/", NumpadDecimal: ".",
  ArrowUp: "↑", ArrowDown: "↓", ArrowLeft: "←", ArrowRight: "→",
  Enter: "Enter", Tab: "Tab", Escape: "Esc", Home: "Home", End: "End", Insert: "Insert",
  Backspace: "Backspace", Delete: "Delete", PageUp: "Page Up", PageDown: "Page Down",
};
const FUNCTION_KEY = /^F(?:[1-9]|1\d|2[0-4])$/;

// Match physical codes so a combo works even when the IME changes the character.
export function shortcutFromEvent(event) {
  const { code, ctrlKey, altKey, shiftKey, metaKey } = event;
  if (!code || metaKey) return null;
  return `${ctrlKey ? "Ctrl+" : ""}${altKey ? "Alt+" : ""}${shiftKey ? "Shift+" : ""}${code}`;
}

export function sidebarShortcutProblem(value) {
  if (typeof value !== "string" || value !== value.trim()) return "invalid";
  const match = /^(Ctrl\+)?(Alt\+)?(Shift\+)?([A-Za-z0-9]+)$/.exec(value);
  if (!match) return "invalid";
  const [, ctrl, alt, shift, code] = match;
  const fn = FUNCTION_KEY.test(code);
  if (!fn && !Object.hasOwn(KEY_LABELS, code) && !/^(Key[A-Z]|Digit\d|Numpad\d)$/.test(code)) return "invalid";
  if (!ctrl && !alt && (!fn || shift)) return "invalid";
  // Markup bindings also accept Shift. Preserve standard editing and zoom keys.
  const markup = ctrl && (alt
    ? /^(Digit[0-6]|Period|Minus|NumpadSubtract|KeyC)$/.test(code)
    : /^(Slash|NumpadDivide)$/.test(code));
  const editingOrZoom = ctrl && !alt && (
    /^(Arrow(Up|Down|Left|Right)|Home|End|Backspace|Delete|Equal)$/.test(code)
    || (shift ? /^(KeyB|KeyV|KeyZ|Insert|NumpadAdd)$/.test(code)
      : /^(Key[ABCIVXYZ]|BracketLeft|BracketRight|Enter|Insert|Minus|Digit0|NumpadAdd|NumpadSubtract|Numpad0)$/.test(code)));
  const editorBlocks = ctrl && alt && !shift && /^(Digit[78]|KeyX)$/.test(code);
  if (Object.hasOwn(MAP, value) || markup || editingOrZoom || editorBlocks || value === "Alt+F4") return "reserved";
  return null;
}

export function shortcutLabel(value) {
  if (!value) return "";
  const parts = value.split("+");
  const code = parts.pop();
  const key = code.startsWith("Numpad")
    ? t("숫자 패드 %@", KEY_LABELS[code] ?? code.slice(6))
    : KEY_LABELS[code] ?? code.replace(/^(Key|Digit)/, "");
  return [...parts, key].join("+");
}

export function routeKey(event, mode, sidebarShortcut = null) {
  if (event.ctrlKey && !event.altKey && !event.metaKey) {
    if (event.code === "Equal" || event.code === "NumpadAdd" || event.key === "+") return "zoomIn";
    if (!event.shiftKey && (event.code === "Minus" || event.code === "NumpadSubtract")) return "zoomOut";
    if (!event.shiftKey && (event.code === "Digit0" || (event.code === "Numpad0" && event.key === "0"))) return "actualSize";
  }
  const value = shortcutFromEvent(event);
  const action = Object.hasOwn(MAP, value) ? MAP[value] : null;
  if (action === "cleanTypography") return mode === "edit" && !event.isComposing ? action : null;
  if (action) return action === "edit" && mode !== "read" ? null : action;
  return value && value === sidebarShortcut && !sidebarShortcutProblem(value) ? "toggleSidebar" : null;
}

// The Settings tab displays this list, including shortcuts handled inside the editor.
// `group` and `label` are getters so the text is translated when read, after the startup language is known.
const doc = () => t("문서");
const view = () => t("보기");
const editMode = () => t("편집 모드");
export const SHORTCUTS = [
  { get group() { return doc(); }, action: "openFolder", get label() { return t("폴더 열기"); }, keys: "Ctrl+O" },
  { get group() { return doc(); }, action: "reloadDocument", get label() { return t("새로고침"); }, keys: "Ctrl+R / F5" },
  { get group() { return doc(); }, action: "newDocument", get label() { return t("새 문서"); }, keys: "Ctrl+N" },
  { get group() { return doc(); }, action: "edit", get label() { return t("수정"); }, keys: "Ctrl+E" },
  { get group() { return doc(); }, action: "save", get label() { return t("저장"); }, keys: "Ctrl+S" },
  { get group() { return doc(); }, action: "find", get label() { return t("문서 내 검색"); }, keys: "Ctrl+F" },
  { get group() { return doc(); }, action: "findNext", get label() { return t("다음 찾기"); }, keys: "F3 / Ctrl+G" },
  { get group() { return doc(); }, action: "findPrevious", get label() { return t("이전 찾기"); }, keys: "Shift+F3 / Ctrl+Shift+G" },
  { get group() { return doc(); }, action: "searchFolder", get label() { return t("문서 검색"); }, keys: "Ctrl+Shift+F" },
  { get group() { return doc(); }, action: "toggleChanges", get label() { return t("변경 표시"); }, keys: "Ctrl+Shift+D" },
  { get group() { return view(); }, action: "actualSize", get label() { return t("실제 크기"); }, keys: "Ctrl+0" },
  { get group() { return view(); }, action: "zoomIn", get label() { return t("확대"); }, keys: "Ctrl+= / Ctrl++" },
  { get group() { return view(); }, action: "zoomOut", get label() { return t("축소"); }, keys: "Ctrl+-" },
  { get group() { return view(); }, action: "toggleSidebar", get label() { return t("사이드바 보기/숨기기"); }, keys: null },
  { get group() { return editMode(); }, action: "cleanTypography", get label() { return t("텍스트 정리"); }, keys: "Ctrl+Shift+L" },
  { get group() { return editMode(); }, action: "blockMenu", get label() { return t("블록 메뉴"); }, keys: "Ctrl+/" },
  { get group() { return editMode(); }, action: "blockType", get label() { return t("텍스트, 제목 1–3, 할 일, 글머리 기호, 번호 목록"); }, keys: "Ctrl+Alt+0~6" },
  { get group() { return editMode(); }, action: "quote", get label() { return t("인용"); }, keys: "Ctrl+Alt+." },
  { get group() { return editMode(); }, action: "rule", get label() { return t("구분선"); }, keys: "Ctrl+Alt+-" },
  { get group() { return editMode(); }, action: "callout", get label() { return t("콜아웃"); }, keys: "Ctrl+Alt+C" },
  { get group() { return editMode(); }, action: "bold", get label() { return t("굵게"); }, keys: "Ctrl+B" },
  { get group() { return editMode(); }, action: "italic", get label() { return t("기울임"); }, keys: "Ctrl+I" },
  { get group() { return editMode(); }, action: "inlineCode", get label() { return t("인라인 코드"); }, get keys() { return t("Ctrl+E (편집 중)"); } },
  { get group() { return t("앱"); }, action: "openSettings", get label() { return t("설정"); }, keys: "Ctrl+," },
];
