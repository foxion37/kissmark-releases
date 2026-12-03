import assert from "node:assert/strict";
import { test } from "node:test";
import {
  REVIEW_DONE_HEAD,
  REVIEW_TITLE,
  matchQuote,
  normalizeQuote,
  reviewAwaitsCompletion,
  reviewCompleteLabel,
  reviewHeadLabel,
  reviewIntroSource,
  reviewRows,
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
