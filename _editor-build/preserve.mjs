/**
 * Byte-preserving merge for the rendered editor's save path.
 *
 * Milkdown serializes the whole ProseMirror document on every change, and the
 * remark round trip normalizes Markdown it never touched: a hard break before
 * a block boundary comes back as `\\`, continuation lines inside a numbered
 * list gain the marker's indentation, and a blank line appears before a list
 * that interrupts a paragraph. Editing one character anywhere in the document
 * rewrites all of it on disk.
 *
 * The editor cannot control remark's serializer, but it does know the bytes
 * the document started from. This module re-parses both the original text and
 * the serialized output and restores, block by block:
 *
 * - a top-level block whose tree is unchanged — the original slice replaces
 *   the serializer's spelling, keeping escapes, hard breaks, list
 *   indentation and blank-line quirks;
 * - the whitespace between two adjacent restored blocks — the original gap
 *   replaces the serializer's normalized spacing;
 * - anything that actually changed — the serializer's output stands.
 *
 * Both sides go through the same parser, so the comparison never depends on
 * which plugins Crepe loaded. Positions come from micromark and are UTF-16
 * offsets, which is how JavaScript strings slice, so no conversion is needed.
 */

import { unified } from "unified";
import remarkParse from "remark-parse";
import remarkGfm from "remark-gfm";

const parser = unified().use(remarkParse).use(remarkGfm);

/** Deep-copies `node` without its `position` fields. */
function stripPositions(node) {
  if (Array.isArray(node)) return node.map(stripPositions);
  if (node === null || typeof node !== "object") return node;
  const out = {};
  for (const [key, value] of Object.entries(node)) {
    if (key === "position") continue;
    out[key] = stripPositions(value);
  }
  return out;
}

/**
 * Top-level blocks of `text` as `{ start, end, key }` source ranges. The key
 * is the node's mdast with every `position` stripped: two spellings of the
 * same content (`x\` before a blank line vs `x\\`, `-` vs `*` bullets, two
 * spaces vs backslash for a hard break) parse to the same tree, so the tree —
 * never the bytes — decides whether a block is unchanged. Nodes without
 * positions cannot be restored safely and are dropped.
 * @param {string} text
 */
function blocks(text) {
  let tree;
  try {
    tree = parser.parse(text);
  } catch {
    return [];
  }
  return (tree.children ?? [])
    .map((node) => {
      const position = node.position;
      if (!position || typeof position.start?.offset !== "number" || typeof position.end?.offset !== "number") {
        return null;
      }
      return {
        start: position.start.offset,
        end: position.end.offset,
        key: JSON.stringify(stripPositions(node)),
      };
    })
    .filter(Boolean);
}

/**
 * Aligns the serialized blocks onto the original ones by tree, in order.
 * `matches[i]` is the original block index for serialized block `i`, or `-1`
 * when the block is new or changed. A duplicate block can match either copy —
 * identical trees serialize identically, so the choice never corrupts the
 * output.
 * @param {{key: string}[]} original
 * @param {{key: string}[]} serialized
 * @returns {number[]}
 */
function align(original, serialized) {
  const matches = [];
  let cursor = 0;
  for (const node of serialized) {
    let match = -1;
    for (let oi = cursor; oi < original.length; oi++) {
      if (original[oi].key === node.key) {
        match = oi;
        break;
      }
    }
    // No remaining original block carries this tree. Keep scanning from the
    // same cursor so a later block can still match; an edited block usually
    // keeps its siblings in order.
    matches.push(match);
    if (match !== -1) cursor = match + 1;
  }
  return matches;
}

/**
 * Rebuilds the serialized document, restoring original bytes wherever the
 * round trip did not actually change anything.
 *
 * @param {string} originalText the file text as mounted or last posted
 * @param {string} serializedText the serializer's full output
 * @returns {string} text to save; equal to `serializedText` apart from
 *   restored byte ranges, and equal to `originalText` when nothing changed
 */
export function mergePreservingOriginal(originalText, serializedText) {
  const original = typeof originalText === "string" ? originalText : "";
  const serialized = typeof serializedText === "string" ? serializedText : "";
  if (serialized === original || original === "") return serialized;

  const o = blocks(original);
  const s = blocks(serialized);
  if (o.length === 0 || s.length === 0) return serialized;

  const matches = align(o, s);

  let out = "";
  let cursor = 0;
  // First line of a slice, up to `\n` or `\r`: a block's opening line keeps
  // its bytes unless its own start was edited — list content edits land on
  // later lines, so a matching first line proves the line was untouched even
  // when the block around it changed and no longer tree-matches.
  const firstLine = (text, start, end) => {
    let stop = start;
    while (stop < end && text[stop] !== "\n" && text[stop] !== "\r") stop++;
    return text.slice(start, stop);
  };

  /** The original block that `out` currently continues from, or `-1`. */
  let chain = -1;
  /** Serialized nodes inserted since `chain` that have no original home. */
  let extra = 0;
  for (let i = 0; i < s.length; i++) {
    const node = s[i];
    const match = matches[i];
    let gapRestored = false;
    if (match !== -1 && chain !== -1 && match === chain + 1) {
      // Adjacent in both documents, in the same order: the whitespace between
      // them cannot be edited in the rendered view, so the original gap
      // (blank lines, their count, CRLF) replaces the serializer's spacing.
      out += original.slice(o[chain].end, o[match].start);
      gapRestored = true;
    } else if (match === -1 && chain !== -1 && chain + 1 + extra < o.length) {
      // An unmatched block. When nothing was inserted since the chain it is
      // presumably original block `chain + 1` with a small edit inside: the
      // serializer can still normalize its start (a list re-indents around
      // the edited line, blank lines appear at its borders), but the opening
      // line's own bytes were never typed over. The same line in both —
      // verified against the original slice, not the serializer's spelling —
      // means the gap before the block was untouched too. This never crosses
      // an insertion: `extra` counts nodes with no original home, and after
      // one the alignment guess is unreliable, so the serializer's spacing
      // stands there.
      const home = chain + 1;
      if (
        extra === 0 &&
        firstLine(original, o[home].start, o[home].end) === firstLine(serialized, node.start, node.end)
      ) {
        out += original.slice(o[chain].end, o[home].start);
        gapRestored = true;
      }
    }
    if (!gapRestored) out += serialized.slice(cursor, node.start);
    if (match !== -1) {
      out += original.slice(o[match].start, o[match].end);
      chain = match;
      extra = 0;
    } else {
      out += serialized.slice(node.start, node.end);
      // The block keeps the chain for gap inference — it is where the chain
      // would continue — but an insertion can no longer be told apart from an
      // edit, so only the next node may use the inference.
      extra++;
    }
    cursor = node.end;
  }
  const last = matches.length - 1;
  if (chain === o.length - 1 && matches[last] === chain) {
    // Both documents end on the same block: the trailing whitespace (final
    // newline, its LF/CRLF spelling) was never edited either.
    out += original.slice(o[chain].end);
    return out;
  }
  out += serialized.slice(cursor);
  return out;
}
