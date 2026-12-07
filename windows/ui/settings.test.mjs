import { test } from "node:test";
import assert from "node:assert/strict";
import { normalizePath, togglePin, touchRecent, pinnedRows, recentRows, sanitizeSidebarShortcut, textLintEnabled } from "./settings.js";

const all = () => true;
const nfd = (s) => s.normalize("NFD");

test("the sidebar shortcut defaults to empty and keeps only valid, unused combinations", () => {
  for (const value of [undefined, null, "", 7, {}, "KeyK", "Ctrl+Alt+", "Ctrl+KeyQ\n", "F25", "F5", "Ctrl+KeyS"]) {
    assert.equal(sanitizeSidebarShortcut(value), null);
  }
  assert.equal(sanitizeSidebarShortcut("Ctrl+Alt+Shift+KeyK"), "Ctrl+Alt+Shift+KeyK");
  assert.equal(sanitizeSidebarShortcut("F8"), "F8");
});

test("text cleanup defaults on and honors a saved opt-out", () => {
  assert.equal(textLintEnabled(JSON.parse('{}')), true);
  assert.equal(textLintEnabled(JSON.parse('{"textLintEnabled":false}')), false);
  assert.equal(textLintEnabled(JSON.parse('{"textLintEnabled":true}')), true);
});

test("normalizePath: case and separators", () => {
  assert.equal(normalizePath("c:\\A\\b.md"), normalizePath("C:/a/B.md"));
});

test("normalizePath: \\\\?\\ prefix stripped, UNC kept as \\\\", () => {
  assert.equal(normalizePath("\\\\?\\C:\\a\\b.md"), normalizePath("C:\\a\\b.md"));
  assert.equal(normalizePath("\\\\?\\UNC\\srv\\share\\a.md"), normalizePath("\\\\srv\\share\\a.md"));
});

test("normalizePath: NFD Hangul equals NFC", () => {
  const p = "C:\\노트\\문서.md";
  assert.notEqual(nfd(p), p);
  assert.equal(normalizePath(nfd(p)), normalizePath(p));
});

test("pinning a recent removes it from recentRows; toggling twice unpins", () => {
  let s = touchRecent({}, "C:\\a\\x.md", 1);
  s = touchRecent(s, "C:\\a\\y.md", 2);
  const pinned = togglePin(s, "c:/A/X.md", 3);
  assert.deepEqual(recentRows(pinned, all).map((r) => r.path), ["C:\\a\\y.md"]);
  assert.deepEqual(pinnedRows(pinned, all), [{ path: "c:/A/X.md", title: "X" }]);
  const unpinned = togglePin(pinned, "C:\\a\\x.md", 4);
  assert.deepEqual(unpinned.pinned, []);
  assert.deepEqual(recentRows(unpinned, all).map((r) => r.path), ["C:\\a\\y.md", "C:\\a\\x.md"]);
});

test("pinnedRows: newest first, drops missing and duplicates", () => {
  const s = { pinned: [
    { path: "C:\\a\\old.md", pinnedAt: 1 },
    { path: "C:\\a\\new.md", pinnedAt: 3 },
    { path: "C:\\a\\gone.md", pinnedAt: 2 },
    { path: "c:/a/NEW.md", pinnedAt: 0 },
  ] };
  const rows = pinnedRows(s, (p) => !p.includes("gone"));
  assert.deepEqual(rows.map((r) => r.path), ["C:\\a\\new.md", "C:\\a\\old.md"]);
});

const many = (n) => ({ recent: Array.from({ length: n }, (_, i) => ({ path: `C:\\d\\${i}.md`, openedAt: i })) });

test("recentRows: count 0, 30, clamps and default", () => {
  const s = many(40);
  const len = (recentCount) => recentRows({ ...s, recentCount }, all).length;
  assert.equal(len(0), 0);
  assert.equal(len(30), 30);
  assert.equal(len(99), 30);
  assert.equal(len(-1), 0);
  assert.equal(len(undefined), 8);
  assert.equal(len("x"), 8);
  assert.equal(recentRows({ ...s, recentCount: 3 }, all)[0].path, "C:\\d\\39.md");
});

test("recentRows: drops missing files, newest first", () => {
  const s = many(5);
  const rows = recentRows(s, (p) => p !== "C:\\d\\3.md");
  assert.deepEqual(rows.map((r) => r.title), ["4", "2", "1", "0"]);
});

test("touchRecent: duplicate open with another spelling moves to top, no second row", () => {
  let s = touchRecent({}, "C:\\a\\x.md", 1);
  s = touchRecent(s, "C:\\a\\y.md", 2);
  s = touchRecent(s, "c:/A/X.MD", 3);
  assert.deepEqual(s.recent, [
    { path: "c:/A/X.MD", openedAt: 3 },
    { path: "C:\\a\\y.md", openedAt: 2 },
  ]);
});

test("touchRecent: stored list bounded at 30", () => {
  let s = many(30);
  s = touchRecent(s, "C:\\new.md", 100);
  assert.equal(s.recent.length, 30);
  assert.equal(s.recent[0].path, "C:\\new.md");
});

test("title: last segment without .md/.markdown, NFC", () => {
  const rows = pinnedRows({ pinned: [
    { path: "C:\\a\\문서.markdown", pinnedAt: 3 },
    { path: nfd("C:/a/한글.MD"), pinnedAt: 2 },
    { path: "C:\\a\\notes.txt", pinnedAt: 1 },
  ] }, all);
  assert.deepEqual(rows.map((r) => r.title), ["문서", "한글", "notes.txt"]);
  assert.equal(rows[1].title, rows[1].title.normalize("NFC"));
});

test("missing arrays tolerated", () => {
  assert.deepEqual(pinnedRows({}, all), []);
  assert.deepEqual(recentRows({}, all), []);
  assert.equal(togglePin({}, "C:\\a.md", 1).pinned.length, 1);
});

test("inputs are not mutated", () => {
  const s = { recentCount: 2, other: { k: 1 },
    pinned: [{ path: "C:\\p.md", pinnedAt: 1 }],
    recent: [{ path: "C:\\r.md", openedAt: 1 }, { path: "C:\\p.md", openedAt: 2 }] };
  const before = structuredClone(s);
  const out1 = togglePin(s, "C:\\r.md", 5);
  const out2 = togglePin(s, "C:\\P.md", 5);
  const out3 = touchRecent(s, "C:\\R.md", 6);
  pinnedRows(s, all);
  recentRows(s, all);
  assert.deepEqual(s, before);
  for (const o of [out1, out2, out3]) {
    assert.notEqual(o, s);
    assert.deepEqual(o.other, { k: 1 });
  }
});
