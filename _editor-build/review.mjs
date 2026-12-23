/**
 * Review card (round 3): the in-flow 검토 card under 문서 정보, and the pure
 * helpers the body highlights use. Every string is untrusted (agent text), so
 * the DOM is built with textContent only. Idempotent in place, like docinfo.
 */

import { setCardOpen } from "./docinfo.mjs";
import { uiText } from "./ui-text.mjs";

export const REVIEW_TITLE = uiText("검토");
export const REVIEW_DONE_HEAD = uiText("검토 완료됨");
export const REVIEW_EMPTY = uiText("검토할 포인트가 없습니다.");
export const REVIEW_COMPLETE = uiText("검토 완료");
export const REVIEW_COMMENT_PLACEHOLDER = uiText("코멘트 (선택)");
const REVIEW_COMPLETE_REMAINING = uiText("남은 %lld개 포함 검토 완료");
const REVIEW_INTRO_AGENT = uiText("에이전트가 확인을 요청한 곳입니다.");
const REVIEW_INTRO_MIXED = uiText("에이전트가 확인을 요청한 곳과, 지난 검토 완료 뒤 바뀐 문단입니다.");
const REVIEW_INTRO_RULES = uiText("Kissmark가 고른 확인할 곳입니다.");
const REVIEW_INTRO_CHECK = uiText("확인한 항목을 체크하면 에이전트가 체크와 코멘트를 읽을 수 있습니다.");
const REVIEW_INTRO_COMPLETE = uiText("검토 완료는 남은 항목까지 모두 체크하고, 지금 내용을 다음 비교의 기준으로 저장합니다.");
const REVIEW_INTRO_USER = uiText("본문을 골라 코멘트를 남길 수 있습니다.");
export const REVIEW_REMOVE = uiText("삭제");
export const REVIEW_RESOLVE = uiText("해결로 표시");
export const REVIEW_RESOLVED = uiText("해결됨");
export const REVIEW_REOPEN = uiText("다시 열기");
const REVIEW_WAITING = uiText("에이전트가 기다리는 중");
export const REVIEW_ALL_CHECKED = uiText("모두 확인했습니다. 검토 완료를 누르면 지금 내용이 다음 비교의 기준이 됩니다.");

export const REVIEW_KIND_LABELS = {
  agent: uiText("에이전트"),
  decision: uiText("결정"),
  warning: uiText("경고"),
  failure: uiText("실패"),
  next: uiText("다음"),
  task: uiText("할 일"),
  changed: uiText("검토 후 변경"),
  user: uiText("내 코멘트"),
};

/** The reader's own comments (kind `user`) arrive checked and are never part of the checking flow. */
const isUser = (p) => p?.kind === "user";

/** A point's quote is washed in the body while unchecked; the reader's own comments keep theirs until resolved. */
export function reviewShowsMark(point) {
  return Boolean(point?.quote) && (isUser(point) ? !point.resolved : !point.checked);
}

/** A point with a comment, or one the reader added: the stores answer, resolve and reopen only these. */
export function reviewAnswerable(point) {
  return isUser(point) || (typeof point?.comment === "string" && point.comment !== "");
}

/** The answers a row shows, oldest first. An entry without text only resolved or reopened the comment. */
export function reviewReplies(point) {
  if (!reviewAnswerable(point)) return [];
  return (Array.isArray(point?.replies) ? point.replies : [])
    .filter((r) => typeof r?.body === "string" && r.body !== "")
    .map((r) => ({
      // An agent chooses its own name; the reader's label stays the reader's.
      name: r.author === "user" ? REVIEW_KIND_LABELS.user
        : typeof r.agent === "string" && r.agent && r.agent !== REVIEW_KIND_LABELS.user ? r.agent : REVIEW_KIND_LABELS.agent,
      body: r.body,
    }));
}

/** Unchecked points first, then checked ones; each group keeps its created order. */
export function reviewRows(points) {
  const list = Array.isArray(points) ? points : [];
  return [...list.filter((p) => !p.checked), ...list.filter((p) => p.checked)];
}

/** `검토 3` while points are unchecked; `검토 완료됨` once none are, a completion exists and no all-checked notice is waiting on 검토 완료. */
export function reviewHeadLabel(points, completedLabel, completedAt) {
  const open = (Array.isArray(points) ? points : []).filter((p) => !p.checked).length;
  if (open > 0) return `${REVIEW_TITLE} ${open}`;
  return completedLabel && !reviewAwaitsCompletion(points, completedAt) ? REVIEW_DONE_HEAD : REVIEW_TITLE;
}

/** The footer button: `검토 완료`, or `남은 3개 포함 검토 완료` while points are unchecked. */
export function reviewCompleteLabel(points) {
  const open = (Array.isArray(points) ? points : []).filter((p) => !p.checked).length;
  return open > 0 ? REVIEW_COMPLETE_REMAINING.replace("%lld", String(open)) : REVIEW_COMPLETE;
}

/**
 * First sentence of the card's description: agent only, Kissmark's rules only,
 * or agent points plus 검토 후 변경 points. The reader's own comments do not
 * count; a card holding nothing else has no source sentence.
 */
export function reviewIntroSource(points) {
  const all = Array.isArray(points) ? points : [];
  const list = all.filter((p) => !isUser(p));
  if (list.length === 0 && all.length > 0) return "";
  const agent = list.some((p) => p.source === "agent");
  if (!agent) return REVIEW_INTRO_RULES;
  return list.some((p) => p.kind === "changed") ? REVIEW_INTRO_MIXED : REVIEW_INTRO_AGENT;
}

/**
 * True while every point is checked and no 검토 완료 followed the last check.
 * Points 검토 완료 checked share its time, so they never count as a later check;
 * unchecking a point or pressing 검토 완료 ends it. Times are seconds since 1970.
 */
export function reviewAwaitsCompletion(points, completedAt) {
  const all = Array.isArray(points) ? points : [];
  if (all.some((p) => !p.checked)) return false;
  // Leaving a comment is not checking a point.
  const list = all.filter((p) => !isUser(p));
  if (list.length === 0) return false;
  const lastCheck = Math.max(...list.map((p) => Number(p.checkedAt) || 0));
  return typeof completedAt !== "number" || lastCheck > completedAt;
}

export function reviewKindLabel(kind) {
  return REVIEW_KIND_LABELS[kind] ?? REVIEW_KIND_LABELS.agent;
}

/**
 * A quote as plain text: inline Markdown markers stripped, whitespace
 * collapsed. Leading list and quote markers go per line, so a multi-line
 * quote joins into one run of words.
 */
export function normalizeQuote(quote) {
  return String(quote ?? "")
    .split("\n")
    .map((line) => line.replace(/^\s*(?:>\s*)*(?:(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?)?/, ""))
    .join(" ")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/`+/g, "")
    .replace(/\*+/g, "")
    // Emphasis underscores only; `snake_case` keeps its own.
    .replace(/(^|[^\p{L}\p{N}])_+|_+(?=[^\p{L}\p{N}]|$)/gu, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * A quote the reader selected, as plain text: it is rendered text already, so
 * only whitespace is collapsed (`5 * 3`, `[a](b)` and `2024. 12. 20` stay).
 */
export function plainQuote(quote) {
  return String(quote ?? "").replace(/\s+/g, " ").trim();
}

/** The quote a card row shows: the reader's own as selected, any other without its Markdown markers. */
export function reviewQuoteText(point) {
  return isUser(point) ? plainQuote(point?.quote) : normalizeQuote(point?.quote);
}

/** Finds the ready `needle` in `text` with whitespace collapsed; offsets are into the ORIGINAL `text`. */
function findCollapsed(text, needle) {
  if (!needle) return null;
  let hay = "";
  const map = [];
  let inSpace = false;
  for (let i = 0; i < text.length; i++) {
    if (/\s/.test(text[i])) {
      if (inSpace) continue;
      inSpace = true;
      hay += " ";
    } else {
      inSpace = false;
      hay += text[i];
    }
    map.push(i);
  }
  const at = hay.indexOf(needle);
  if (at < 0) return null;
  return { from: map[at], to: map[at + needle.length - 1] + 1 };
}

/**
 * Finds `quote` (normalized here) inside `text` with whitespace collapsed the
 * same way. Returns `{ from, to }` as offsets into the ORIGINAL `text`
 * (`to` exclusive), or null. First match wins.
 */
export function matchQuote(text, quote) {
  return findCollapsed(text, normalizeQuote(quote));
}

/**
 * Like `matchQuote` for a quote the reader selected: matched as it is
 * (`plainQuote`) against rendered text that keeps its inline code.
 */
export function matchPlainQuote(text, quote) {
  return findCollapsed(text, plainQuote(quote));
}

/** Where a point's quote sits in a block, given its text for agent quotes (`text`) and as rendered (`plain`). */
export function matchPointQuote(block, point) {
  return isUser(point) ? matchPlainQuote(block.plain, point.quote) : matchQuote(block.text, point.quote);
}

const CHEVRON_SVG =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m6 9 6 6 6-6"/></svg>';
const CHECK_SVG =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>';

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

function setText(node, text) {
  if (node.textContent !== text) node.textContent = text;
}

function buildCard(container) {
  const card = el("div", "km-di-card");
  const head = el("button", "km-di-head");
  head.type = "button";
  head.setAttribute("aria-controls", "km-rv-details");
  const summary = el("span", "km-di-summary");
  const waiting = el("span", "km-rv-waiting", REVIEW_WAITING);
  const chevron = el("span", "km-di-chevron");
  chevron.setAttribute("aria-hidden", "true");
  chevron.innerHTML = CHEVRON_SVG;
  head.append(summary, waiting, chevron);

  const panel = el("div", "km-di-panel");
  panel.id = "km-rv-details";
  const inner = el("div", "km-rv-inner");
  const intro = el("div", "km-rv-note km-rv-intro");
  const introSource = el("div");
  const introComplete = el("div", null, REVIEW_INTRO_COMPLETE);
  const introUser = el("div", null, REVIEW_INTRO_USER);
  intro.append(introSource, introComplete, introUser);
  const list = el("div", "km-rv-list");
  const empty = el("div", "km-rv-empty", REVIEW_EMPTY);
  const notice = el("div", "km-rv-note km-rv-notice", REVIEW_ALL_CHECKED);
  notice.setAttribute("role", "status");
  notice.hidden = true;
  const foot = el("div", "km-rv-foot");
  const complete = el("button", "km-rv-complete", REVIEW_COMPLETE);
  complete.type = "button";
  const done = el("span", "km-rv-done");
  foot.append(complete, done);
  inner.append(intro, list, empty, notice, foot);
  panel.appendChild(inner);

  card.append(head, panel);
  container.appendChild(card);
  return { card, head, summary, waiting, panel, introSource, list, empty, notice, complete, done, rows: new Map(), cb: {} };
}


function buildRow(parts) {
  const row = el("div", "km-rv-row");
  const check = el("button", "km-rv-check");
  check.type = "button";
  check.innerHTML = CHECK_SVG;
  const body = el("div", "km-rv-body");
  const kind = el("span", "km-rv-kind");
  const quote = el("button", "km-rv-quote");
  quote.type = "button";
  const note = el("div", "km-rv-note");
  const comment = el("input", "km-rv-comment");
  comment.type = "text";
  comment.placeholder = REVIEW_COMMENT_PLACEHOLDER;
  comment.setAttribute("aria-label", REVIEW_COMMENT_PLACEHOLDER);
  // Only the reader's own comments can be removed.
  const remove = el("button", "km-rv-remove", REVIEW_REMOVE);
  remove.type = "button";
  remove.hidden = true;
  const top = el("div", "km-rv-top");
  top.append(kind, remove);
  // Answers under the comment, and the one button that closes or reopens it.
  const replies = el("div", "km-rv-replies");
  const thread = el("div", "km-rv-thread");
  const state = el("span", "km-rv-state", REVIEW_RESOLVED);
  const resolve = el("button", "km-rv-resolve");
  resolve.type = "button";
  thread.append(state, resolve);
  body.append(top, quote, note, comment, replies, thread);
  row.append(check, body);

  const r = { row, check, kind, quote, note, comment, remove, replies, thread, state, resolve, id: 0, checked: false, resolved: false, known: "", shown: "" };
  resolve.addEventListener("click", () => parts.cb.onResolve?.(r.id, !r.resolved));
  remove.addEventListener("click", () => parts.cb.onRemove?.(r.id));
  check.addEventListener("click", () => (r.checked ? parts.cb.onUncheck : parts.cb.onCheck)?.(r.id));
  quote.addEventListener("click", () => parts.cb.onReveal?.(r.id));
  comment.addEventListener("keydown", (event) => {
    if (event.key === "Enter") comment.blur();
  });
  comment.addEventListener("blur", () => {
    if (!r.checked || comment.value === r.known) return;
    r.known = comment.value;
    parts.cb.onComment?.(r.id, comment.value);
  });
  return r;
}

function updateRow(r, p) {
  r.id = p.id;
  r.checked = Boolean(p.checked);
  const kind = REVIEW_KIND_LABELS[p.kind] ? p.kind : "agent";
  r.row.dataset.kind = kind;
  r.row.toggleAttribute("data-checked", r.checked);
  r.check.setAttribute("aria-pressed", r.checked ? "true" : "false");
  r.check.setAttribute("aria-label", reviewKindLabel(kind));
  setText(r.kind, reviewKindLabel(kind));
  r.remove.hidden = kind !== "user";
  setText(r.quote, reviewQuoteText(p));
  const note = typeof p.note === "string" ? p.note : "";
  setText(r.note, note);
  r.note.hidden = note === "";
  r.comment.hidden = !r.checked;
  const comment = typeof p.comment === "string" ? p.comment : "";
  r.known = comment;
  // Never overwrite what the reader is typing.
  if (document.activeElement !== r.comment && r.comment.value !== comment) r.comment.value = comment;

  const replies = reviewReplies(p);
  r.resolved = reviewAnswerable(p) && Boolean(p.resolved);
  r.row.toggleAttribute("data-replied", replies.length > 0);
  r.row.toggleAttribute("data-resolved", r.resolved);
  const shown = JSON.stringify(replies);
  if (r.shown !== shown) {
    r.shown = shown;
    r.replies.replaceChildren(...replies.map(({ name, body }) => {
      const reply = el("div", "km-rv-reply");
      reply.append(el("div", "km-rv-kind", name), el("div", "km-rv-reply-body", body));
      return reply;
    }));
  }
  r.replies.hidden = replies.length === 0;
  r.thread.hidden = replies.length === 0 && !r.resolved;
  r.state.hidden = !r.resolved;
  setText(r.resolve, r.resolved ? REVIEW_REOPEN : REVIEW_RESOLVE);
}

/**
 * Renders `container` (#review) from `review` (null hides it). Rows are keyed
 * by point id and updated in place, so a typed comment and the accordion
 * spring survive the push that follows every action.
 *
 * @param {HTMLElement} container
 * @param {{ points: object[], completedLabel: string|null, completedAt: number|null, expanded: boolean, waiting?: boolean } | null} review
 * @param {{ onCheck?, onUncheck?, onComment?, onRemove?, onResolve?, onComplete?, onToggle?, onReveal? }} callbacks
 */
export function renderReview(container, review, callbacks = {}) {
  if (!review) {
    container.hidden = true;
    return;
  }
  container.hidden = false;

  let parts = container._kmReview;
  if (!parts || !container.contains(parts.card)) {
    container.textContent = "";
    parts = container._kmReview = buildCard(container);
    parts.head.addEventListener("click", () => {
      const next = parts.head.getAttribute("aria-expanded") !== "true";
      setCardOpen(parts, next);
      parts.cb.onToggle?.(next);
    });
    parts.complete.addEventListener("click", () => parts.cb.onComplete?.());
  }
  parts.cb = callbacks;
  setCardOpen(parts, Boolean(review.expanded));

  const points = Array.isArray(review.points) ? review.points : [];
  const completedLabel = typeof review.completedLabel === "string" ? review.completedLabel : "";
  setText(parts.summary, reviewHeadLabel(points, completedLabel, review.completedAt));
  setText(parts.done, completedLabel ? `${REVIEW_COMPLETE}: ${completedLabel}` : "");
  parts.done.hidden = completedLabel === "";
  parts.waiting.hidden = review.waiting !== true;
  parts.empty.hidden = points.length > 0;
  setText(parts.introSource, [reviewIntroSource(points), REVIEW_INTRO_CHECK].filter(Boolean).join(" "));
  setText(parts.complete, reviewCompleteLabel(points));
  parts.notice.hidden = !reviewAwaitsCompletion(points, review.completedAt);

  const ordered = reviewRows(points);
  const live = new Set(ordered.map((p) => p.id));
  for (const [id, r] of parts.rows) {
    if (!live.has(id)) {
      r.row.remove();
      parts.rows.delete(id);
    }
  }
  ordered.forEach((p, i) => {
    let r = parts.rows.get(p.id);
    if (!r) parts.rows.set(p.id, (r = buildRow(parts)));
    updateRow(r, p);
    if (parts.list.children[i] !== r.row) parts.list.insertBefore(r.row, parts.list.children[i] ?? null);
  });
}
