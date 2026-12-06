import { test } from "node:test";
import assert from "node:assert/strict";
import { FolderTree } from "./sidebar.js";

const f = (p, n) => ({ name: n, path: `${p}/${n}`, kind: "folder" });
const d = (p, n) => ({ name: n, path: `${p}/${n}`, kind: "document" });
const TREE = {
  "/r": [f("/r", "a"), d("/r", "x.md"), d("/r", "Y.MARKDOWN"), d("/r", "z.txt")],
  "/r/a": [f("/r/a", "b"), d("/r/a", "p.md")],
  "/r/a/b": [d("/r/a/b", "q.md")],
};

function fake() {
  const calls = [];
  let fail = null, gate = null;
  const listDir = async (p) => {
    calls.push(p);
    if (gate) await gate;
    if (fail) throw { code: fail };
    return TREE[p];
  };
  return {
    calls, listDir,
    setFail: (c) => (fail = c),
    hold: () => { let r; gate = new Promise((res) => (r = res)); return () => { gate = null; r(); }; },
  };
}

test("lazy load on first expand only; reuse cached children", async () => {
  const k = fake(); const t = new FolderTree("/r", k.listDir);
  assert.deepEqual(t.rows(), []);
  await t.toggle("/r");
  assert.deepEqual(k.calls, ["/r"]);
  await t.toggle("/r/a");
  assert.deepEqual(k.calls, ["/r", "/r/a"]);
  await t.toggle("/r/a"); await t.toggle("/r/a");
  assert.deepEqual(k.calls, ["/r", "/r/a"]);
});

test("document names drop .md/.markdown case-insensitively; others kept", async () => {
  const k = fake(); const t = new FolderTree("/r", k.listDir);
  await t.toggle("/r");
  assert.deepEqual(t.rows().map((r) => r.name), ["a", "x", "Y", "z.txt"]);
});

test("rows flatten depth-first with depth for 3 levels; collapse hides children", async () => {
  const k = fake(); const t = new FolderTree("/r", k.listDir);
  await t.toggle("/r"); await t.toggle("/r/a"); await t.toggle("/r/a/b");
  const rows = t.rows();
  assert.deepEqual(rows.map((r) => [r.name, r.depth, r.expanded]).slice(0, 5),
    [["a", 0, true], ["b", 1, true], ["q", 2, false], ["p", 1, false], ["x", 0, false]]);
  await t.toggle("/r/a");
  assert.deepEqual(t.rows().map((r) => r.name), ["a", "x", "Y", "z.txt"]);
});

test("failure leaves collapsed with one error row; retry clears it", async () => {
  const k = fake(); const t = new FolderTree("/r", k.listDir);
  await t.toggle("/r");
  k.setFail("denied");
  await t.toggle("/r/a");
  let rows = t.rows();
  assert.equal(rows[0].expanded, false);
  assert.deepEqual(rows[1], { path: "/r/a/error", name: "denied", kind: "error", depth: 1, expanded: false, selected: false });
  assert.equal(rows.filter((r) => r.kind === "error").length, 1);
  k.setFail(null);
  await t.toggle("/r/a");
  rows = t.rows();
  assert.equal(rows.some((r) => r.kind === "error"), false);
  assert.equal(rows[0].expanded, true);
  assert.deepEqual(rows.map((r) => r.name).slice(0, 3), ["a", "b", "p"]);
});

test("select: one selected path, unknown ignored", async () => {
  const k = fake(); const t = new FolderTree("/r", k.listDir);
  await t.toggle("/r");
  t.select("/r/x.md");
  assert.equal(t.selected, "/r/x.md");
  t.select("/nope");
  assert.equal(t.selected, "/r/x.md");
  assert.deepEqual(t.rows().filter((r) => r.selected).map((r) => r.name), ["x"]);
  t.select("/r/a");
  assert.deepEqual(t.rows().filter((r) => r.selected).map((r) => r.name), ["a"]);
});

test("concurrent toggles of one path share one listDir call", async () => {
  const k = fake(); const t = new FolderTree("/r", k.listDir);
  await t.toggle("/r");
  const go = k.hold();
  const p1 = t.toggle("/r/a"), p2 = t.toggle("/r/a");
  go();
  await Promise.all([p1, p2]);
  assert.deepEqual(k.calls, ["/r", "/r/a"]);
  assert.equal(t.rows()[0].expanded, true);
});
