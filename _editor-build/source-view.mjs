/**
 * Source view (spec item 6): CodeMirror 6 over the raw Markdown file, frontmatter
 * included, inside the same WKWebView as Crepe.
 *
 * The surface keeps one view for the lifetime of the page; entering source view
 * hides Crepe and shows this one, leaving it hands the text back so Crepe mounts
 * from it. Edits are reported through the same debounced `change` message as
 * Crepe's, so Swift sees no difference between the two views.
 *
 * Theming is `reader.css` (the surface's CSS SSOT): this module only wires the
 * extensions, the Markdown language and the syntax colours, which have to be
 * inline styles because they are generated per token class.
 */

import { EditorState, Compartment } from "@codemirror/state";
import { EditorView, keymap } from "@codemirror/view";
import { defaultKeymap, history, historyKeymap } from "@codemirror/commands";
import { markdown } from "@codemirror/lang-markdown";
import { HighlightStyle, syntaxHighlighting } from "@codemirror/language";
import { tags } from "@lezer/highlight";
import { findSourceExtension, sourceFindSpec } from "./find.mjs";
import { changeSourceExtension, sourceChangesSpec } from "./changes.mjs";

const highlight = HighlightStyle.define([
  { tag: tags.heading, color: "var(--km-text)", fontWeight: "650" },
  { tag: tags.strong, fontWeight: "650" },
  { tag: tags.emphasis, fontStyle: "italic" },
  { tag: tags.strikethrough, textDecoration: "line-through" },
  { tag: tags.link, color: "var(--km-accent)", textDecoration: "underline" },
  { tag: tags.url, color: "var(--km-muted)" },
  { tag: tags.monospace, color: "var(--km-code-fg)" },
  { tag: tags.quote, color: "var(--km-muted)" },
  { tag: tags.processingInstruction, color: "var(--km-muted)" },
  { tag: tags.meta, color: "var(--km-muted)" },
]);

/** The Mac's DocumentSession.sourceOnlyByteLimit and Windows' SOURCE_ONLY_BYTES. */
const LARGE_BYTES = 2 * 1024 * 1024;

/**
 * Whether `text` is over LARGE_BYTES of UTF-8, counted without encoding it.
 * @param {string} text
 */
export function isLargeText(text) {
  if (text.length > LARGE_BYTES) return true;
  if (text.length * 3 <= LARGE_BYTES) return false;
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    // A surrogate pair is 4 bytes: 2 per half.
    bytes += c < 0x80 ? 1 : c < 0x800 || (c >= 0xd800 && c < 0xe000) ? 2 : 3;
    if (bytes > LARGE_BYTES) return true;
  }
  return false;
}

/**
 * Markdown highlighting, off for a Document over the source-only limit: the
 * Markdown parser's link-end scan is quadratic in one paragraph's inline parts
 * and cannot yield, so a 3 MB paragraph of `\[!note]` lines blocked boot for
 * seconds (every keystroke reparses that paragraph too).
 * @param {string} text
 */
const language = (text) => (isLargeText(text) ? [] : markdown());

/**
 * @param {{ parent: HTMLElement, onDocChanged: () => void }} options  `onDocChanged` takes no argument: read the text with `getText()`.
 */
export function createSourceView({ parent, onDocChanged }) {
  const editable = new Compartment();
  const lang = new Compartment();
  /** @type {EditorView | null} */
  let view = null;
  /** Set while the surface replaces the document itself (no user edit). */
  let applying = false;

  /** Extensions that differ between read and edit mode. */
  function access(isEditable) {
    return [EditorView.editable.of(isEditable), EditorState.readOnly.of(!isEditable)];
  }

  function extensions(isEditable, text) {
    return [
      EditorView.lineWrapping,
      history(),
      keymap.of([...defaultKeymap, ...historyKeymap]),
      lang.of(language(text)),
      syntaxHighlighting(highlight),
      findSourceExtension,
      changeSourceExtension,
      editable.of(access(isEditable)),
      EditorView.updateListener.of((update) => {
        if (update.docChanged && !applying) onDocChanged();
      }),
    ];
  }

  function doc() {
    return view ? view.state.doc.toString() : "";
  }

  /** Replaces the whole document without reporting it as a user edit. */
  function setText(markdown) {
    if (!view) return;
    const next = markdown ?? "";
    if (view.state.doc.toString() === next) return;
    applying = true;
    try {
      view.dispatch({
        changes: { from: 0, to: view.state.doc.length, insert: next },
        effects: lang.reconfigure(language(next)),
      });
    } finally {
      applying = false;
    }
  }

  /** Shows `markdown` in the source view, creating the editor on first use. */
  function attach(markdown, isEditable) {
    if (!view) {
      view = new EditorView({
        parent,
        state: EditorState.create({ doc: markdown ?? "", extensions: extensions(isEditable, markdown ?? "") }),
      });
      return;
    }
    view.dispatch({ effects: editable.reconfigure(access(isEditable)) });
    setText(markdown);
  }

  function setEditable(isEditable) {
    if (!view) return;
    view.dispatch({ effects: editable.reconfigure(access(isEditable)) });
  }

  return {
    attach,
    setText,
    setEditable,
    /** Highlights `matches` (active one marked); effects only, the text is untouched. */
    setFind(matches, active, reveal = false) {
      view?.dispatch(sourceFindSpec(matches, active, reveal));
    },
    /** 변경 표시 decorations (`null` clears); effects only, the text is untouched. */
    setChanges(changes) {
      view?.dispatch(sourceChangesSpec(changes));
    },
    getText: doc,
    focus: () => view?.focus(),
  };
}
