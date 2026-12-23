import assert from "node:assert/strict";
import { test } from "node:test";
import {
  REVIEW_DONE_HEAD,
  REVIEW_KIND_LABELS,
  REVIEW_TITLE,
  matchPlainQuote,
  matchPointQuote,
  matchQuote,
  normalizeQuote,
  plainQuote,
  reviewAwaitsCompletion,
  reviewCompleteLabel,
  reviewHeadLabel,
  reviewIntroSource,
  reviewKindLabel,
  reviewQuoteText,
  reviewReplies,
  reviewRows,
  reviewShowsMark,
} from "./review.mjs";

const pt = (id, checked) => ({ id, checked });

test("unchecked rows come first, each group keeps its order", () => {
  const rows = reviewRows([pt(1, true), pt(2, false), pt(3, true), pt(4, false)]);
  assert.deepEqual(rows.map((p) => p.id), [2, 4, 1, 3]);
});

test("head label counts only unchecked points and drops the count when none remain", () => {
  const pending = reviewHeadLabel([pt(1, false), pt(2, false), pt(3, true)], "2026-09-30");
  assert.equal(Number(pending.match(/\d+$/)?.[0]), 2);
  assert.equal(/\d/.test(reviewHeadLabel([pt(1, true)], "2026-09-30")), false);
  assert.equal(/\d/.test(reviewHeadLabel([], null)), false);
});

test("the head reads 검토 완료됨 only when no all-checked notice waits on 검토 완료", () => {
  const at = (id, checkedAt) => ({ id, checked: true, checkedAt });
  // Completed at 200, then a later point checked at 250: the notice shows, so the head is plain 검토.
  assert.equal(reviewHeadLabel([at(1, 100), at(2, 250)], "2026-09-30", 200), REVIEW_TITLE);
  // Nothing checked after the completion: done.
  assert.equal(reviewHeadLabel([at(1, 100), at(2, 200)], "2026-09-30", 200), REVIEW_DONE_HEAD);
  // Never completed: plain.
  assert.equal(reviewHeadLabel([at(1, 100)], "", undefined), REVIEW_TITLE);
});

test("the completion button counts the unchecked points it will include", () => {
  const none = reviewCompleteLabel([pt(1, true)]);
  assert.equal(none, reviewCompleteLabel([]));
  assert.equal(/\d/.test(none), false);
  const some = reviewCompleteLabel([pt(1, false), pt(2, true), pt(3, false)]);
  assert.equal(Number(some.match(/\d+/)?.[0]), 2);
  assert.equal(some.includes("%"), false);
  assert.notEqual(some, none);
});

test("the description's first sentence follows who named the points", () => {
  const rules = reviewIntroSource([{ source: "rule", kind: "task" }, { source: "rule", kind: "task", checked: true }]);
  const agent = reviewIntroSource([{ source: "agent", kind: "agent" }, { source: "agent", kind: "agent", checked: true }]);
  const mixed = reviewIntroSource([{ source: "agent", kind: "agent" }, { source: "rule", kind: "changed", checked: true }]);
  assert.equal(reviewIntroSource([]), rules);
  assert.equal(reviewIntroSource([{ source: "rule", kind: "task" }, { source: "agent", kind: "agent" }]), agent);
  // 검토 후 변경 points, not just any rule point, make the sentence mixed.
  assert.equal(reviewIntroSource([{ source: "agent", kind: "agent" }, { source: "rule", kind: "decision" }]), agent);
  assert.equal(new Set([rules, agent, mixed]).size, 3);
});

test("the all-checked notice shows until a 검토 완료 follows the last check", () => {
  const at = (id, checkedAt) => ({ id, checked: true, checkedAt });
  // Last point checked, never completed: shown.
  assert.equal(reviewAwaitsCompletion([at(1, 100), at(2, 150)], null), true);
  // Checked after an earlier completion: shown.
  assert.equal(reviewAwaitsCompletion([at(1, 100), at(2, 150)], 120), true);
  // 검토 완료 pressed after the last check: gone.
  assert.equal(reviewAwaitsCompletion([at(1, 100), at(2, 150)], 200), false);
  // Points the completion checked carry its own time: not a later check.
  assert.equal(reviewAwaitsCompletion([at(1, 100), at(2, 200)], 200), false);
  // One point unchecked again, or nothing to check: gone.
  assert.equal(reviewAwaitsCompletion([at(1, 100), pt(2, false)], null), false);
  assert.equal(reviewAwaitsCompletion([], null), false);
});


test("quotes normalize to plain collapsed text", () => {
  assert.equal(normalizeQuote("**중요한**  결정"), "중요한 결정");
  assert.equal(normalizeQuote("see [the docs](https://x.y/z) now"), "see the docs now");
  assert.equal(normalizeQuote("- [ ] 할 일\n  이어서"), "할 일 이어서");
  assert.equal(normalizeQuote("> 1. 첫째\n> 2. 둘째"), "첫째 둘째");
  assert.equal(normalizeQuote("`code` and _em_ and my_var"), "code and em and my_var");
});

test("matcher returns offsets into the original text", () => {
  const text = "앞  문장 입니다.   **결정**은 이렇다.";
  const m = matchQuote(text, "문장   입니다.");
  assert.equal(text.slice(m.from, m.to), "문장 입니다.");
  const b = matchQuote("a b c b c", "b c");
  assert.deepEqual(b, { from: 2, to: 5 });
});

test("no match, or an empty quote, gives null", () => {
  assert.equal(matchQuote("hello world", "goodbye"), null);
  assert.equal(matchQuote("hello", "  ** "), null);
});

test("the card's display form drops list markers and link syntax", () => {
  assert.equal(normalizeQuote("- 데이터 마이그레이션이 실패할 수 있으며"), "데이터 마이그레이션이 실패할 수 있으며");
  assert.equal(
    normalizeQuote("외부 API 의 [모니터링 문서](https://example.com) 기준"),
    "외부 API 의 모니터링 문서 기준",
  );
  assert.equal(normalizeQuote(null), "");
});

test("내 코멘트 is its own kind; unknown kinds still read as the agent's", () => {
  assert.equal(reviewKindLabel("user"), REVIEW_KIND_LABELS.user);
  assert.notEqual(REVIEW_KIND_LABELS.user, REVIEW_KIND_LABELS.agent);
  assert.equal(reviewKindLabel("nonsense"), REVIEW_KIND_LABELS.agent);
});

test("body highlights: unchecked points, and the reader's own comments even when checked", () => {
  assert.equal(reviewShowsMark({ kind: "agent", quote: "q", checked: false }), true);
  assert.equal(reviewShowsMark({ kind: "agent", quote: "q", checked: true }), false);
  assert.equal(reviewShowsMark({ kind: "changed", quote: "q", checked: true }), false);
  assert.equal(reviewShowsMark({ kind: "user", quote: "q", checked: true }), true);
  assert.equal(reviewShowsMark({ kind: "user", quote: "q", checked: false }), true);
  assert.equal(reviewShowsMark({ kind: "user", quote: "", checked: true }), false);
  assert.equal(reviewShowsMark({ kind: "user", quote: "q", checked: true, resolved: true }), false);
  assert.equal(reviewShowsMark(null), false);
});

test("the reader's own comments change neither the source sentence nor the all-checked notice", () => {
  const user = { id: 9, source: "user", kind: "user", checked: true, checkedAt: 500 };
  const agent = [{ source: "agent", kind: "agent" }];
  assert.equal(reviewIntroSource([...agent, user]), reviewIntroSource(agent));
  // A card holding only comments names no source.
  assert.equal(reviewIntroSource([user]), "");
  const at = (id, checkedAt) => ({ id, checked: true, checkedAt });
  // A comment left after 검토 완료 is not a later check.
  assert.equal(reviewAwaitsCompletion([at(1, 100), user], 200), false);
  assert.equal(reviewAwaitsCompletion([at(1, 100), user], null), true);
  assert.equal(reviewAwaitsCompletion([user], null), false);
  // An unchecked comment still keeps the notice away.
  assert.equal(reviewAwaitsCompletion([at(1, 100), { ...user, checked: false }], null), false);
});

test("the reader's own quote is matched as rendered text, markers and all", () => {
  const cut = (text, hit) => hit && text.slice(hit.from, hit.to);
  for (const [text, quote] of [
    ["계산은 5 * 3 = 15 입니다", "5 * 3 = 15"],
    ["보기: [a](b) text 그대로", "[a](b) text"],
    ["회의 2024. 12. 20 일정 확정", "2024. 12. 20 일정"],
    ["- 항목 그대로", "- 항목"],
    ["snake_case 와 _밑줄_", "_밑줄_"],
  ]) {
    assert.equal(cut(text, matchPlainQuote(text, quote)), quote);
  }
  // Whitespace still collapses on both sides.
  const spaced = "run  npm\ttest now";
  assert.equal(cut(spaced, matchPlainQuote(spaced, " npm test ")), "npm\ttest");
  assert.equal(matchPlainQuote("abc", "   "), null);
  assert.equal(matchPlainQuote("abc", "abd"), null);
});

test("a user point matches the block with its inline code kept; other kinds keep the placeholder text", () => {
  // `npm test` is inline code: placeholders in `text`, the code itself in `plain`.
  const block = { text: "run \uFFFC\uFFFC\uFFFC\uFFFC\uFFFC\uFFFC\uFFFC\uFFFC now", plain: "run npm test now" };
  assert.deepEqual(matchPointQuote(block, { kind: "user", quote: "run npm test" }), { from: 0, to: 12 });
  assert.equal(matchPointQuote(block, { kind: "agent", quote: "run `npm test`" }), null);
  assert.deepEqual(matchPointQuote(block, { kind: "agent", quote: "**run**" }), { from: 0, to: 3 });
  // A quote with literal asterisks only matches as the reader's own.
  const math = { text: "5 * 3 = 15", plain: "5 * 3 = 15" };
  assert.deepEqual(matchPointQuote(math, { kind: "user", quote: "5 * 3 = 15" }), { from: 0, to: 10 });
  assert.equal(matchPointQuote(math, { kind: "warning", quote: "5 * 3 = 15" }), null);
});

test("the card shows the reader's own quote as selected and other quotes without markers", () => {
  assert.equal(plainQuote("  2024. 12. 20\n 일정 "), "2024. 12. 20 일정");
  assert.equal(reviewQuoteText({ kind: "user", quote: "2024. 12. 20 일정" }), "2024. 12. 20 일정");
  assert.equal(reviewQuoteText({ kind: "user", quote: "5 * 3 = 15" }), "5 * 3 = 15");
  assert.equal(reviewQuoteText({ kind: "user", quote: "[a](b) text" }), "[a](b) text");
  assert.equal(reviewQuoteText({ kind: "agent", quote: "**굵게** [a](b)" }), normalizeQuote("**굵게** [a](b)"));
  assert.equal(reviewQuoteText({ kind: "agent", quote: "2024. 12. 20 일정" }), normalizeQuote("2024. 12. 20 일정"));
});

test("a row shows the answers with text, named by their writer", () => {
  const rows = reviewReplies({ kind: "user", replies: [
    { author: "agent", agent: "omp", body: "고쳤습니다" },
    { author: "user", agent: null, body: null },
    { author: "agent", agent: null, body: "확인했습니다" },
    // A name never comes from an entry that is not the agent's.
    { author: "user", agent: "omp", body: "다시 봐 주세요" },
    { author: "agent", agent: REVIEW_KIND_LABELS.user, body: "사칭" },
  ] });
  assert.deepEqual(rows, [
    { name: "omp", body: "고쳤습니다" },
    { name: REVIEW_KIND_LABELS.agent, body: "확인했습니다" },
    { name: REVIEW_KIND_LABELS.user, body: "다시 봐 주세요" },
    { name: REVIEW_KIND_LABELS.agent, body: "사칭" },
  ]);
  // The reader cleared the comment on an agent's point: nothing is left to resolve.
  const replies = [{ author: "agent", agent: null, body: "답" }];
  assert.equal(reviewReplies({ kind: "agent", comment: "왜?", replies }).length, 1);
  assert.equal(reviewReplies({ kind: "agent", comment: null, replies }).length, 0);
  assert.deepEqual(reviewReplies({}), []);
});
