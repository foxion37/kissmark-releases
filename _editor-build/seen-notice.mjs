/**
 * 지난번 본 뒤 바뀐 곳: a small card in the info column, shown while the host
 * says the Change Highlight compares against what the reader last saw. Plain
 * app copy only; built with textContent and updated in place.
 */

import { uiText } from "./ui-text.mjs";

const SEEN_TITLE = uiText("지난번 본 뒤 바뀐 곳 %lld개");
const SEEN_NOTE = uiText("바뀐 부분을 표시했습니다. 본 것으로 표시하면 다음부터 지금 내용과 비교합니다.");
const SEEN_MARK = uiText("본 것으로 표시");

/** The card shows only for a pending notice with something to point at. */
export function seenNoticeCount({ enabled, notice } = {}, count) {
  const n = Number.isFinite(count) ? Math.floor(count) : 0;
  return enabled && notice && n > 0 ? n : 0;
}

/** Texts compare the way the hosts compare them: no BOM, LF only, no white space at the end of the file. */
const normalizeSeenText = (text) => String(text ?? "").replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").trimEnd();

/**
 * A pending notice whose diff shows nothing (the text differs only in
 * frontmatter or Markdown markers) has no card to press, so the editor
 * acknowledges it for the reader: `post` runs once per notice. `update` takes
 * every host push; `ran` each diff that was really computed, with its count
 * and the text on screen (`current`: null while a new text is still loading).
 * A screen that still shows the baseline is not a diff of the new text.
 */
export function createSeenAutoAck(post) {
  let done = false;
  const pending = (view) => Boolean(view?.enabled && view?.notice);
  return {
    update(view) {
      if (!pending(view)) done = false;
    },
    ran(view, count, current) {
      if (done || !pending(view) || count !== 0 || typeof current !== "string") return false;
      if (normalizeSeenText(current) === normalizeSeenText(view.baseline)) return false;
      done = true;
      post();
      return true;
    },
  };
}

export function seenNoticeTitle(count) {
  return SEEN_TITLE.replace("%lld", String(count));
}

/**
 * Renders `container` (#seen) for `count` changed places; 0 hides it.
 * @param {HTMLElement} container
 * @param {number} count
 * @param {{ onSeen?: () => void }} callbacks
 */
export function renderSeenNotice(container, count, callbacks = {}) {
  if (!(count > 0)) {
    container.hidden = true;
    return;
  }
  let parts = container._kmSeen;
  if (!parts || !container.contains(parts.card)) {
    container.textContent = "";
    const card = document.createElement("div");
    card.className = "km-di-card km-seen-card";
    card.setAttribute("role", "status");
    const text = document.createElement("div");
    text.className = "km-seen-text";
    const title = document.createElement("div");
    title.className = "km-seen-title";
    const note = document.createElement("div");
    note.className = "km-seen-note";
    note.textContent = SEEN_NOTE;
    text.append(title, note);
    const mark = document.createElement("button");
    mark.type = "button";
    mark.className = "km-seen-mark";
    mark.textContent = SEEN_MARK;
    card.append(text, mark);
    container.appendChild(card);
    parts = container._kmSeen = { card, title, cb: {} };
    mark.addEventListener("click", () => parts.cb.onSeen?.());
  }
  parts.cb = callbacks;
  const label = seenNoticeTitle(count);
  if (parts.title.textContent !== label) parts.title.textContent = label;
  container.hidden = false;
}
