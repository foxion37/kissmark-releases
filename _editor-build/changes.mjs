/**
 * 변경 표시 (Change Highlight): word-level differences between the Document as
 * it was opened (the baseline) and what it holds now.
 *
 * The rendered view diffs ProseMirror documents with Milkdown's own
 * `computeDocDiff` (the diff plugin's pure function, not its review UI); the
 * source view and fenced code diff plain text through the same function over a
 * one-paragraph document, so both views agree on what counts as a change.
 * `simplifyChanges` widens edits to whole words, which for Hangul means whole
 * 어절. Everything here is pure; the surface turns the result into decorations.
 */

import { StateEffect, StateField } from "@codemirror/state";
import { Decoration as CMDecoration, EditorView, ViewPlugin, WidgetType } from "@codemirror/view";
import { computeDocDiff } from "@milkdown/kit/plugin/diff";
import { simplifyChanges } from "@milkdown/kit/prose/changeset";
import { Schema } from "@milkdown/kit/prose/model";
import { Plugin, PluginKey } from "@milkdown/kit/prose/state";
import { Decoration, DecorationSet } from "@milkdown/kit/prose/view";

/**
 * @typedef {{ from: number, to: number }} InsertedRange
 * @typedef {{ at: number, text: string }} DeletedText
 * @typedef {{ inserted: InsertedRange[], deleted: DeletedText[] }} Changes
 */

const NONE = Object.freeze({ inserted: [], deleted: [] });

/**
 * Changes from `oldDoc` to `newDoc`: inserted ranges are positions in `newDoc`,
 * deleted text is anchored at the `newDoc` position where it used to be.
 * @param {import("@milkdown/kit/prose/model").Node} oldDoc
 * @param {import("@milkdown/kit/prose/model").Node} newDoc
 * @returns {Changes}
 */
export function docChanges(oldDoc, newDoc) {
  if (oldDoc.eq(newDoc)) return NONE;
  const inserted = [];
  const deleted = [];
  // Heading ids follow the heading text; an edited heading is a word change,
  // not a new node (same default as the diff plugin's own config).
  const diff = computeDocDiff(oldDoc, newDoc, { ignoreAttrs: { heading: ["id"] } });
  for (const change of simplifyChanges(diff, newDoc)) {
    if (change.toB > change.fromB) inserted.push({ from: change.fromB, to: change.toB });
    if (change.toA > change.fromA) {
      const text = oldDoc.textBetween(change.fromA, change.toA, " ", " ");
      // A removed paragraph break or blank line is structure, not words.
      if (/\S/.test(text)) deleted.push({ at: change.fromB, text });
    }
  }
  return { inserted, deleted };
}

/** One paragraph of raw text: enough structure for `computeDocDiff`. */
const textSchema = new Schema({
  nodes: { doc: { content: "paragraph" }, paragraph: { content: "text*" }, text: {} },
});

function textDoc(text) {
  return textSchema.node("doc", null, [textSchema.node("paragraph", null, text ? [textSchema.text(text)] : [])]);
}

/**
 * Changes between two plain strings, as string offsets into `newText`.
 * @param {string} oldText
 * @param {string} newText
 * @returns {Changes}
 */
export function textChanges(oldText, newText) {
  const before = typeof oldText === "string" ? oldText : "";
  const after = typeof newText === "string" ? newText : "";
  if (before === after) return NONE;
  const { inserted, deleted } = docChanges(textDoc(before), textDoc(after));
  // Position 1 is the paragraph's first character.
  return {
    inserted: inserted.map(({ from, to }) => ({ from: from - 1, to: to - 1 })),
    deleted: deleted.map(({ at, text }) => ({ at: at - 1, text })),
  };
}

/**
 * How many places changed: inserted ranges and deleted texts, where ones that
 * touch or overlap (a replaced word is a deletion at the start of an
 * insertion) count once.
 * @param {Changes | null | undefined} changes
 * @returns {number}
 */
export function countChanges(changes) {
  const spans = [
    ...(changes?.inserted ?? []).map((r) => [r.from, r.to]),
    ...(changes?.deleted ?? []).map((d) => [d.at, d.at]),
  ]
    .filter(([from, to]) => Number.isFinite(from) && Number.isFinite(to) && from <= to)
    .sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  let count = 0;
  let end = -Infinity;
  for (const [from, to] of spans) {
    if (from > end) count += 1;
    end = Math.max(end, to);
  }
  return count;
}

/* ---------------------------------------------------------------- display */

/** Removed words as struck text; never part of the document or its selection. */
function deletedElement(text) {
  const element = document.createElement("del");
  element.className = "km-change-del";
  element.contentEditable = "false";
  element.textContent = text;
  return element;
}

export const changesKey = new PluginKey("kmChanges");

function proseDecorations(doc, { inserted, deleted }) {
  const size = doc.content.size;
  return DecorationSet.create(doc, [
    ...inserted
      .filter((r) => r.from >= 0 && r.from < r.to && r.to <= size)
      .map((r) => Decoration.inline(r.from, r.to, { nodeName: "ins", class: "km-change-ins" })),
    ...deleted
      .filter((d) => d.at >= 0 && d.at <= size)
      .map((d) =>
        Decoration.widget(d.at, () => deletedElement(d.text), {
          side: -1,
          ignoreSelection: true,
          key: `km-del:${d.text}`,
        })
      ),
  ]);
}

/**
 * Highlight-only plugin, like find's: decorations are replaced through
 * `proseChangesTransaction` and mapped across edits until the host recomputes.
 */
export function changesProsePlugin({ onDocChanged } = {}) {
  return new Plugin({
    key: changesKey,
    state: {
      init: () => DecorationSet.empty,
      apply(tr, set) {
        const meta = tr.getMeta(changesKey);
        if (meta) return proseDecorations(tr.doc, meta);
        return tr.docChanged ? set.map(tr.mapping, tr.doc) : set;
      },
    },
    props: {
      decorations: (state) => changesKey.getState(state),
    },
    view: () => ({
      update(view, prev) {
        if (!prev.doc.eq(view.state.doc)) onDocChanged?.();
      },
    }),
  });
}

/** Meta-only transaction (`null` clears): no steps, no history entry. */
export function proseChangesTransaction(state, changes) {
  return state.tr.setMeta(changesKey, changes ?? NONE).setMeta("addToHistory", false);
}

class DeletedWidget extends WidgetType {
  constructor(text) {
    super();
    this.text = text;
  }
  eq(other) {
    return other.text === this.text;
  }
  toDOM() {
    return deletedElement(this.text);
  }
}

const setChangesEffect = StateEffect.define();

function sourceDecorations(length, { inserted, deleted }) {
  return CMDecoration.set(
    [
      ...inserted
        .filter((r) => r.from >= 0 && r.from < r.to && r.to <= length)
        .map((r) => CMDecoration.mark({ class: "km-change-ins", tagName: "ins" }).range(r.from, r.to)),
      ...deleted
        .filter((d) => d.at >= 0 && d.at <= length)
        .map((d) => CMDecoration.widget({ widget: new DeletedWidget(d.text), side: -1 }).range(d.at)),
    ],
    true
  );
}

/** Highlight field for the source view and fenced code; never touches the text. */
export const changeSourceExtension = StateField.define({
  create: () => CMDecoration.none,
  update(set, tr) {
    for (const effect of tr.effects) {
      if (effect.is(setChangesEffect)) return sourceDecorations(tr.state.doc.length, effect.value);
    }
    return tr.docChanged ? set.map(tr.changes) : set;
  },
  provide: (field) => EditorView.decorations.from(field),
});

/** Effects-only transaction spec for a CodeMirror view (`null` clears). */
export function sourceChangesSpec(changes) {
  return { effects: setChangesEffect.of(changes ?? NONE) };
}

/** For Crepe's code blocks, which create their CodeMirror lazily. */
export function changeCodeExtension(onReady) {
  return [
    changeSourceExtension,
    ViewPlugin.define((view) => {
      requestAnimationFrame(() => {
        if (view.dom.isConnected) onReady();
      });
      return {};
    }),
  ];
}

/**
 * Hands each fenced code block its share of `changes`: Crepe's code node views
 * own CodeMirror DOM, outside ProseMirror decorations. Code text maps 1:1 to
 * the block's content positions.
 */
export function applyCodeChanges(view, changes) {
  const { inserted, deleted } = changes ?? NONE;
  view.state.doc.descendants((node, pos) => {
    if (node.type.name !== "code_block") return true;
    const start = pos + 1;
    const end = start + node.content.size;
    const local = {
      inserted: inserted
        .filter((r) => r.from < end && r.to > start)
        .map((r) => ({ from: Math.max(r.from, start) - start, to: Math.min(r.to, end) - start })),
      deleted: deleted.filter((d) => d.at >= start && d.at <= end).map((d) => ({ at: d.at - start, text: d.text })),
    };
    const element = view.nodeDOM(pos)?.querySelector?.(".cm-editor");
    const code = element && EditorView.findFromDOM(element);
    code?.dispatch(sourceChangesSpec(local));
    return false;
  });
}
