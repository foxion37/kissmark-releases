import { test } from "node:test";
import assert from "node:assert/strict";
import { SettingsStore, buildSections, clampRecentCount, movePath } from "./sidebar.js";
import { describeSlots, isSourceOnly, syncTitleField, SOURCE_ONLY_BYTES, SOURCE_ONLY_HINT } from "./actionbar.js";

const base = () => ({
  version: 1, folder: null, sidebarWidth: 260, sidebar: { pinnedExpanded: false, recentsExpanded: true },
  recentCount: 8, infoExpanded: true, pinned: [], recent: [],
});
const gate = () => { let go; const p = new Promise((r) => (go = r)); return { p, go }; };

test("clampRecentCount: integer 0..30, default for anything else", () => {
  assert.equal(clampRecentCount(8.7), 8);
  assert.equal(clampRecentCount(-3), 0);
  assert.equal(clampRecentCount(99), 30);
  assert.equal(clampRecentCount(NaN), 8);
  assert.equal(clampRecentCount(undefined), 8);
});

test("SettingsStore: a failed load keeps the defaults", async () => {
  const s = new SettingsStore({ load: async () => { throw { code: "writeFailed" }; }, save: async (x) => x, defaults: base() });
  assert.deepEqual(await s.init(), base());
});

test("SettingsStore: saves run one at a time, in order, and each sends an integer recentCount", async () => {
  const calls = []; const gates = [gate(), gate()];
  let running = 0, maxRunning = 0;
  const save = async (x) => {
    const i = calls.push(x) - 1;
    maxRunning = Math.max(maxRunning, ++running);
    await gates[i].p;
    running--;
    return x;
  };
  const s = new SettingsStore({ load: async () => base(), save, defaults: base() });
  await s.init();
  const a = s.update((v) => ({ ...v, recentCount: 8.5, infoExpanded: false }));
  await new Promise((r) => setImmediate(r));
  assert.equal(calls.length, 1, "the first save is in flight");
  const b = s.update((v) => ({ ...v, sidebarWidth: 300 }));
  await new Promise((r) => setImmediate(r));
  assert.equal(calls.length, 1, "the second save waits for the first");
  gates[0].go();
  await a;
  await new Promise((r) => setImmediate(r));
  assert.equal(calls.length, 2);
  gates[1].go();
  await b;
  assert.equal(maxRunning, 1);
  assert.equal(calls[0].recentCount, 8);
  assert.equal(Number.isInteger(calls[1].recentCount), true);
  assert.deepEqual([calls[1].infoExpanded, calls[1].sidebarWidth], [false, 300]);
});

test("SettingsStore: updates made before a save runs go out as one save", async () => {
  let n = 0;
  const s = new SettingsStore({ load: async () => base(), save: async (x) => (n++, x), defaults: base() });
  await s.init();
  s.update((v) => ({ ...v, infoExpanded: false }));
  await s.update((v) => ({ ...v, sidebarWidth: 300 }));
  assert.equal(n, 1);
  assert.deepEqual([s.value.infoExpanded, s.value.sidebarWidth], [false, 300]);
});

test("SettingsStore: Rust's written result replaces the copy, but never an older snapshot over a newer change", async () => {
  const pin = { path: "C:\\x.md", pinnedAt: 1 };
  const gates = [gate()];
  let n = 0;
  const save = async (x) => {
    const i = n++;
    if (gates[i]) await gates[i].p;
    return { ...x, pinned: [] }; // Rust dropped the pin
  };
  const s = new SettingsStore({ load: async () => base(), save, defaults: base() });
  await s.init();
  const first = s.update((v) => ({ ...v, pinned: [pin] }));
  const second = s.update((v) => ({ ...v, infoExpanded: false }));
  assert.deepEqual(s.value.pinned, [pin], "local value until Rust answers");
  gates[0].go();
  await first;
  assert.equal(s.value.infoExpanded, false, "the first result did not overwrite the newer change");
  await second;
  assert.deepEqual(s.value.pinned, [], "the last written result is authoritative");
});

test("SettingsStore: a failed save keeps the value and the queue going", async () => {
  let fail = true; const seen = [];
  const save = async (x) => { seen.push(x.infoExpanded); if (fail) { fail = false; throw { code: "writeFailed" }; } return x; };
  const s = new SettingsStore({ load: async () => base(), save, defaults: base() });
  await s.init();
  await s.update((v) => ({ ...v, infoExpanded: false }));
  assert.equal(s.value.infoExpanded, false);
  await s.update((v) => ({ ...v, sidebarWidth: 280 }));
  assert.deepEqual(seen, [false, false]);
});

test("buildSections: one existing() call per rebuild, a synchronous exists, the open Document included", async () => {
  const settings = {
    ...base(),
    pinned: [{ path: "C:\\n\\gone.md", pinnedAt: 5 }, { path: "C:\\n\\a.md", pinnedAt: 4 }],
    recent: [{ path: "c:/n/A.md", openedAt: 9 }, { path: "C:\\n\\b.md", openedAt: 8 }, { path: "C:\\n\\open.md", openedAt: 7 }],
  };
  const calls = [];
  const existing = async (paths) => { calls.push(paths); return paths.map((p) => !p.includes("gone")); };
  const m = await buildSections(settings, existing, ["C:\\n\\open.md", "C:\\n\\missing-open.md"]);
  assert.equal(calls.length, 1);
  assert.deepEqual(m.pinned.map((r) => r.title), ["a"]);
  assert.deepEqual(m.recents.map((r) => r.title), ["b", "open"]); // a is pinned, gone is not listed
  assert.equal(m.known.get("c:\\n\\open.md"), true);
});

test("buildSections: a failing existing() lists nothing and claims nothing about files", async () => {
  const settings = { ...base(), pinned: [{ path: "C:\\a.md", pinnedAt: 1 }], recent: [{ path: "C:\\b.md", openedAt: 1 }] };
  const m = await buildSections(settings, async () => { throw { code: "x" }; }, ["C:\\a.md"]);
  assert.deepEqual([m.pinned, m.recents, m.known.size], [[], [], 0]);
});

test("movePath keeps a pin and a 최근 row under the new name", () => {
  const s = { ...base(), pinned: [{ path: "C:\\n\\a.md", pinnedAt: 1 }], recent: [{ path: "c:/N/A.md", openedAt: 2 }, { path: "C:\\n\\z.md", openedAt: 1 }] };
  const m = movePath(s, "C:\\N\\a.md", "C:\\n\\b.md");
  assert.deepEqual(m.pinned, [{ path: "C:\\n\\b.md", pinnedAt: 1 }]);
  assert.deepEqual(m.recent.map((r) => r.path), ["C:\\n\\b.md", "C:\\n\\z.md"]);
});

test("pin slot: disabled without a saved Document, pressed and relabelled while pinned", () => {
  const s = { hasFolder: true, hasDocument: true, mode: "read", viewMode: "render" };
  assert.equal(describeSlots({ ...s, canPin: false }).pin.disabled, true);
  assert.deepEqual(
    [describeSlots({ ...s, canPin: true }).pin.disabled, describeSlots({ ...s, canPin: true }).pin.on, describeSlots({ ...s, canPin: true }).pin.title],
    [false, false, "문서 고정"],
  );
  const p = describeSlots({ ...s, canPin: true, pinned: true }).pin;
  assert.deepEqual([p.on, p.title], [true, "고정 해제"]);
});

test("source-only: the limit is 2 MB of UTF-8 bytes, and the 코드 보기 slot stays on and disabled", () => {
  assert.equal(SOURCE_ONLY_BYTES, 2 * 1024 * 1024); // the Mac's DocumentSession.sourceOnlyByteLimit
  assert.equal(isSourceOnly("a".repeat(SOURCE_ONLY_BYTES)), false);
  assert.equal(isSourceOnly("a".repeat(SOURCE_ONLY_BYTES + 1)), true);
  const korean = "가".repeat(Math.floor(SOURCE_ONLY_BYTES / 3) + 1); // under the limit in characters, over it in bytes
  assert.ok(korean.length < SOURCE_ONLY_BYTES);
  assert.equal(isSourceOnly(korean), true);

  const s = { hasFolder: true, hasDocument: true, mode: "read", viewMode: "source" };
  assert.deepEqual(
    [describeSlots(s).source.disabled, describeSlots(s).source.title],
    [false, "렌더 보기"],
  );
  const large = describeSlots({ ...s, sourceOnly: true }).source;
  assert.deepEqual([large.disabled, large.on, large.title], [true, true, SOURCE_ONLY_HINT]);
  assert.equal(SOURCE_ONLY_HINT, "큰 문서는 코드 보기로만 열 수 있습니다"); // same Korean as the Mac string catalogue
});

test("title field: a Document switch while focused overwrites the field, so the later blur renames nothing", () => {
  const field = { value: "", dataset: {} };
  syncTitleField(field, "old", false, 1);
  field.value = "old edited"; // typing in the field, then a synthetic click switches the Document without a blur
  syncTitleField(field, "new", true, 2);
  assert.equal(field.value, "new");
  assert.equal(field.value, field.dataset.value, "blur compares these two: equal means no rename");

  // Two Documents with the same title: the switch is still seen.
  field.value = "x edited";
  syncTitleField(field, "new", true, 3);
  assert.equal(field.value, "new");
});

test("title field: while the same Document stays open, a focused field keeps what is being typed", () => {
  const field = { value: "", dataset: {} };
  syncTitleField(field, "doc", false, 1);
  field.value = "do";
  syncTitleField(field, "doc", true, 1); // a refresh while typing
  assert.equal(field.value, "do");
  assert.equal(field.dataset.value, "doc");

  // A Draft saved under a deduplicated name, or a rename finishing while the user types again: the title changes,
  // the Document does not. The typed text stays, and the blur that follows renames to it.
  field.value = "Plan";
  syncTitleField(field, "제목 없음 2", true, 1);
  assert.equal(field.value, "Plan");
  assert.equal(field.dataset.value, "제목 없음 2");

  syncTitleField(field, "other", false, 2); // unfocused: always follows
  assert.equal(field.value, "other");
});
