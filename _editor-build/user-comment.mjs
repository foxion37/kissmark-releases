/**
 * 내 코멘트: the reader selects text in Read Mode and leaves a comment on it.
 * The pure part turns a selection into the quote and heading the host stores;
 * the DOM part is the floating 코멘트 button and its one-line popover, local
 * like the block menu and built with textContent only.
 */

import { uiText } from "./ui-text.mjs";

export const QUOTE_LIMIT = 500;
export const COMMENT_LIMIT = 2000;

const COMMENT_BUTTON = uiText("코멘트");
const COMMENT_SUBMIT = uiText("코멘트 남기기");
const COMMENT_PLACEHOLDER = uiText("코멘트 (선택)");

/** Gap (px) between the selection and the floating control, and to the viewport edge. */
const GAP = 6;
const EDGE = 8;

/** Trimmed text of at most `limit` UTF-16 units, never ending inside a surrogate pair. */
export function clampText(text, limit) {
  const value = String(text ?? "").trim();
  if (value.length <= limit) return value;
  let out = "";
  for (const ch of value) {
    if (out.length + ch.length > limit) break;
    out += ch;
  }
  return out.trimEnd();
}

/**
 * The quote and heading for a selection `from`..`to` in a ProseMirror `doc`,
 * or null when there is nothing to comment on: an empty selection, one that
 * starts outside a textblock, or one inside code. A selection running past
 * its first textblock is cut at that block's end. Non-text inlines read as a
 * space. `heading` is the text of the last heading at or above the selection.
 * @returns {{ quote: string, heading: string | null } | null}
 */
export function selectionQuote(doc, from, to) {
  if (!doc || !Number.isFinite(from) || !Number.isFinite(to)) return null;
  const size = doc.content.size;
  let start = Math.max(0, Math.min(from, to));
  const stop = Math.min(size, Math.max(from, to));
  if (start >= stop) return null;
  let $start = doc.resolve(start);
  // A selection that begins on a block boundary starts in the next textblock.
  if (!$start.parent.isTextblock) {
    let inside = null;
    doc.nodesBetween(start, stop, (node, pos) => {
      if (inside !== null) return false;
      if (node.isTextblock) inside = pos + 1;
      return inside === null;
    });
    if (inside === null || inside >= stop) return null;
    start = Math.max(start, inside);
    $start = doc.resolve(start);
  }
  const block = $start.parent;
  if (!block.isTextblock || block.type.spec.code || block.type.name === "code_block") return null;
  const end = Math.min(stop, $start.end());
  const quote = clampText(doc.textBetween(start, end, " ", " ").replace(/\s+/g, " "), QUOTE_LIMIT);
  if (!quote) return null;
  let heading = null;
  doc.nodesBetween(0, start, (node) => {
    if (node.type.name !== "heading") return true;
    heading = node.textContent.replace(/\s+/g, " ").trim() || heading;
    return false;
  });
  return { quote, heading };
}

/** Where a floating box of `size` goes for a selection `rect`: above it, or below when there is no room. */
export function floatingPosition(rect, size, viewport) {
  const above = rect.top - size.height - GAP;
  const top = above >= EDGE ? above : Math.min(rect.bottom + GAP, Math.max(EDGE, viewport.height - size.height - EDGE));
  const left = Math.max(EDGE, Math.min(rect.left, viewport.width - size.width - EDGE));
  return { top, left };
}

/**
 * @param {{ onSubmit: (point: { quote: string, comment: string, heading: string | null }) => void }} options
 */
export function createCommenter({ onSubmit }) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "km-comment-button";
  button.textContent = COMMENT_BUTTON;
  button.hidden = true;

  const popover = document.createElement("div");
  popover.className = "km-comment-popover";
  popover.hidden = true;
  popover.setAttribute("role", "dialog");
  popover.setAttribute("aria-label", COMMENT_SUBMIT);
  const input = document.createElement("input");
  input.type = "text";
  input.className = "km-comment-input";
  input.placeholder = COMMENT_PLACEHOLDER;
  input.maxLength = COMMENT_LIMIT;
  input.setAttribute("aria-label", COMMENT_PLACEHOLDER);
  input.setAttribute("autocomplete", "off");
  const submit = document.createElement("button");
  submit.type = "button";
  submit.className = "km-comment-submit";
  submit.textContent = COMMENT_SUBMIT;
  popover.append(input, submit);
  document.body.append(button, popover);

  /** The selection the button stands for, and the one the open popover comments on. */
  let offered = null;
  let target = null;

  function place(box, rect) {
    const { top, left } = floatingPosition(rect, box.getBoundingClientRect(), {
      width: window.innerWidth,
      height: window.innerHeight,
    });
    box.style.top = `${Math.round(top)}px`;
    box.style.left = `${Math.round(left)}px`;
  }

  /** Shows the button for a selection; `null` takes it away. An open popover stays as it is. */
  function offer(next) {
    if (target) return;
    offered = next;
    button.hidden = !next;
    if (next) place(button, next.rect);
  }

  function close() {
    offered = null;
    target = null;
    button.hidden = true;
    popover.hidden = true;
    input.value = "";
  }

  function open() {
    if (!offered) return;
    target = offered;
    button.hidden = true;
    popover.hidden = false;
    place(popover, target.rect);
    input.focus();
  }

  function send() {
    if (!target) return;
    const point = { quote: target.quote, comment: clampText(input.value, COMMENT_LIMIT), heading: target.heading };
    close();
    onSubmit(point);
  }

  // Keep the selection while the button is pressed.
  button.addEventListener("mousedown", (event) => event.preventDefault());
  button.addEventListener("click", open);
  submit.addEventListener("click", send);
  input.addEventListener("keydown", (event) => {
    // Enter that ends an IME composition (Hangul, kana) is not a submit.
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === "Enter") {
      event.preventDefault();
      send();
    } else if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      close();
    }
  });
  window.addEventListener(
    "pointerdown",
    (event) => {
      if (target && !popover.contains(event.target)) close();
    },
    true
  );

  return { offer, close, isOpen: () => target !== null, contains: (node) => button.contains(node) || popover.contains(node) };
}
