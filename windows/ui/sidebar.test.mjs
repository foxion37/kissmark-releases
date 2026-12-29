import { test } from "node:test";
import assert from "node:assert/strict";
import { buildSections, createTreeReloader, FolderTree, rowMenuItems } from "./sidebar.js";
import { togglePin } from "./settings.js";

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

test("select: one selected path, unknown ignored, null clears selection", async () => {
  const k = fake(); const t = new FolderTree("/r", k.listDir);
  await t.toggle("/r");
  t.select("/r/x.md");
  assert.equal(t.selected, "/r/x.md");
  t.select("/nope");
  assert.equal(t.selected, "/r/x.md");
  assert.deepEqual(t.rows().filter((r) => r.selected).map((r) => r.name), ["x"]);
  t.select("/r/a");
  assert.deepEqual(t.rows().filter((r) => r.selected).map((r) => r.name), ["a"]);
  t.select(null);
  assert.equal(t.selected, null);
  assert.deepEqual(t.rows().filter((r) => r.selected), []);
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

test("Document and Folder rows offer their own actions in order", () => {
  const ids = (row) => rowMenuItems(row).map(({ id }) => id);
  assert.deepEqual(ids({ kind: "document" }), ["pin", "open", "archive", "copyPath", "reveal", "rename"]);
  assert.deepEqual(ids({ kind: "folder" }), ["toggle"]);
  assert.deepEqual(ids({ kind: "error" }), []);
  assert.equal(rowMenuItems({ kind: "folder", expanded: false })[0].label, "폴더 펼치기");
  assert.equal(rowMenuItems({ kind: "folder", expanded: true })[0].label, "폴더 접기");
});

test("toggling a recent Document moves it into Pinned and changes its row action", async () => {
  const path = "C:\\Notes\\Report.md";
  const settings = { pinned: [], recent: [{ path, openedAt: 1 }] };
  const existing = async (paths) => paths.map((p) => p === path);
  const pinLabel = (pinned) => rowMenuItems({ kind: "document", pinned })[0].label;
  assert.equal(pinLabel(false), "문서 고정");

  const pinned = togglePin(settings, path, 2);
  const on = await buildSections(pinned, existing);
  assert.deepEqual(on.pinned.map((row) => row.path), [path]);
  assert.deepEqual(on.recents, []);
  assert.equal(pinLabel(on.pinned.some((row) => row.path === path)), "고정 해제");

  const off = await buildSections(togglePin(pinned, path, 3), existing);
  assert.deepEqual(off.pinned, []);
  assert.deepEqual(off.recents.map((row) => row.path), [path]);
  assert.equal(pinLabel(false), "문서 고정");
});

test("createTreeReloader: a stale reload finishing late does not revive an old filename or selection", async () => {
  const gates = [];
  const snapshots = [
    [d("/r", "한.md")],
    [d("/r", "한글.md")],
  ];
  let call = 0;
  const listDir = async () => {
    const i = call++;
    return new Promise((resolve) => gates.push(() => resolve(snapshots[i])));
  };
  const initialTree = new FolderTree("/r", async () => []);
  await initialTree.toggle("/r");
  let folder = { root: "/r", tree: initialTree };
  let renders = 0;
  const reloadTree = createTreeReloader({
    getFolder: () => folder,
    listDir,
    onReloaded: () => { renders++; },
  });

  const pOld = reloadTree("/r/한.md");
  const pNew = reloadTree("/r/한글.md");
  // Newer reload finishes first, older reload finishes second.
  gates[1]();
  await pNew;
  assert.deepEqual(folder.tree.rows().map((r) => [r.name, r.selected]), [["한글", true]]);
  assert.equal(renders, 1);

  gates[0]();
  await pOld;
  assert.deepEqual(folder.tree.rows().map((r) => [r.name, r.selected]), [["한글", true]], "stale reload was ignored");
  assert.equal(renders, 1);
});
