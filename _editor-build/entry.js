import { Crepe, CrepeFeature } from "@milkdown/crepe";
import { editorViewCtx, parserCtx, remarkStringifyOptionsCtx } from "@milkdown/kit/core";
import { Plugin, TextSelection } from "@milkdown/kit/prose/state";
import { Decoration, DecorationSet } from "@milkdown/kit/prose/view";
import { $prose } from "@milkdown/kit/utils";
import "@milkdown/crepe/theme/common/style.css";
import "@milkdown/crepe/theme/frame.css";
import { HighlightStyle, syntaxHighlighting } from "@codemirror/language";
import { Compartment, EditorState, Prec } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { tags } from "@lezer/highlight";

import { applyBlockOps, runCalloutMenuItem } from "./block-ops.mjs";
import { createBlockMenu } from "./block-menu.mjs";
import { blockquoteCalloutType, unescapeCalloutMarkers } from "./callout.mjs";
import { renderDocInfo } from "./docinfo.mjs";
import { landDropsNearby } from "./drop-landing.mjs";
import { matchPointQuote, renderReview, reviewShowsMark } from "./review.mjs";
import { createSeenAutoAck, renderSeenNotice, seenNoticeCount } from "./seen-notice.mjs";
import { createCommenter, selectionQuote } from "./user-comment.mjs";
import { frontmatterRows, joinFrontmatter, splitFrontmatter } from "./frontmatter.mjs";
import { bulletIcon, checkBoxCheckedIcon, checkBoxUncheckedIcon } from "./icons.mjs";
import { playEntrance, prefersReducedMotion, suspendTransitionsWhileResizing, withViewTransition } from "./motion.mjs";
import { notInputRulePlugin } from "./input-rules.mjs";
import { BANNED_TYPOGRAPHY, isStrongHeading, lintTypographyText } from "./typography.mjs";
import { createSourceView } from "./source-view.mjs";
import { applyCodeFind, findCodeExtension, findMatches, findProsePlugin, proseFindTransaction, stepIndex, textblockSegments } from "./find.mjs";
import { currentKindKey, turnIntoOps } from "./turn-into.mjs";
import { applyCodeChanges, changeCodeExtension, changesProsePlugin, countChanges, docChanges, proseChangesTransaction, textChanges } from "./changes.mjs";
import { mergePreservingOriginal, matchLineEndings, spliceSourceEdit } from "./preserve.mjs";
import { uiLanguage, uiText } from "./ui-text.mjs";

/** Debounce for `change`, matching Crepe's own markdown listener. */
const CHANGE_DEBOUNCE = 200;
/** Blocks (after the info card and properties box) that join the opening entrance. */
const ENTRANCE_LIMIT = 12;
/** Plays the entrance anyway if no document info follows ready this soon: Swift
 * sends it in the same turn, and the surface is still near-transparent then. */
const ENTRANCE_FALLBACK_MS = 40;
/** Movement (px) above which a press on the block handle counts as a drag. */
const CLICK_SLOP = 4;

/** One token role → its `--km-syntax-*` ink in reader.css. */
const ink = (role) => `var(--km-syntax-${role})`;

/**
 * Crepe gives each code block's CodeMirror the read-only state of the moment
 * it is created and refreshes it only when ProseMirror updates that node, so
 * `crepe.setReadonly` alone leaves existing blocks locked after Read → Edit.
 * `syncCodeBlockReadOnly` sets this compartment on every mode change; it wins
 * over Crepe's own setting (`Prec.highest`, first `readOnly` value).
 */
const codeBlockReadOnly = new Compartment();

/**
 * Code block theme, replacing Crepe's default One Dark (which painted the
 * active-line gutter dark and the tokens in dark-only inks on light themes).
 * Token roles follow VS Code's Dark+ / Light+ (keywords, control flow,
 * functions, types, variables, constants, strings, numbers, tags, attributes,
 * comments); the inks are `--km-syntax-*` in reader.css, which picks the
 * Light+ or Dark+ set by color scheme. Operators and punctuation keep the code
 * text color, as in VS Code. Surfaces, gutter and selection also come from
 * reader.css. `lineWrapping` stays on: `--km-code-white-space` decides whether
 * long lines actually wrap (Settings › 타이포그래피 › 코드).
 */
const codeBlockTheme = [
  EditorView.lineWrapping,
  syntaxHighlighting(
    HighlightStyle.define([
      { tag: [tags.keyword, tags.definitionKeyword, tags.modifier, tags.operatorKeyword, tags.self, tags.bool, tags.null, tags.atom, tags.meta, tags.annotation, tags.processingInstruction, tags.changed], color: ink("keyword") },
      { tag: [tags.controlKeyword, tags.moduleKeyword], color: ink("control") },
      { tag: [tags.function(tags.variableName), tags.function(tags.propertyName), tags.function(tags.definition(tags.variableName)), tags.function(tags.definition(tags.propertyName)), tags.macroName], color: ink("function") },
      { tag: [tags.typeName, tags.className, tags.namespace, tags.definition(tags.typeName), tags.definition(tags.className), tags.standard(tags.variableName), tags.standard(tags.typeName)], color: ink("type") },
      { tag: [tags.variableName, tags.definition(tags.variableName), tags.propertyName, tags.definition(tags.propertyName), tags.labelName], color: ink("variable") },
      { tag: [tags.constant(tags.variableName), tags.constant(tags.propertyName)], color: ink("constant") },
      { tag: [tags.string, tags.special(tags.string), tags.character, tags.attributeValue, tags.docString, tags.url, tags.deleted], color: ink("string") },
      { tag: [tags.number, tags.integer, tags.float, tags.unit, tags.inserted], color: ink("number") },
      { tag: tags.regexp, color: ink("regexp") },
      { tag: tags.escape, color: ink("escape") },
      { tag: [tags.comment, tags.lineComment, tags.blockComment, tags.docComment], color: ink("comment") },
      { tag: tags.tagName, color: ink("tag") },
      { tag: tags.attributeName, color: ink("attribute") },
      { tag: tags.angleBracket, color: ink("tag-punctuation") },
      { tag: tags.invalid, color: ink("invalid") },
      { tag: tags.heading, color: ink("keyword"), fontWeight: "650" },
      { tag: tags.strong, fontWeight: "650" },
      { tag: tags.emphasis, fontStyle: "italic" },
      { tag: tags.strikethrough, textDecoration: "line-through" },
      { tag: tags.link, textDecoration: "underline" },
    ]),
  ),
];

/** How long a code block's copy button reads "복사됨" after a copy. */
const COPIED_MS = 1500;
/** The copy button last clicked; Crepe's `onCopy` only receives the text. */
let pressedCopyButton = null;
window.addEventListener(
  "click",
  (event) => {
    pressedCopyButton = event.target instanceof Element ? event.target.closest(".milkdown-code-block .copy-button") : null;
  },
  true
);

/** Marks the clicked copy button as copied; reader.css swaps its label. */
function markCopied() {
  const button = pressedCopyButton;
  if (!button) return;
  button.dataset.copied = uiText("복사됨");
  clearTimeout(button.kmCopiedTimer);
  button.kmCopiedTimer = setTimeout(() => delete button.dataset.copied, COPIED_MS);
}

/**
 * Local-only Milkdown Crepe host for Kissmark Document surface
 * (Read Mode + Edit Mode share one WKWebView, plus a CodeMirror source view).
 * Exposed as window.KissmarkEditor for the Swift bridge.
 */
function createAPI() {
  /** @type {Crepe | null} */
  let crepe = null;
  /** @type {(markdown: string) => void | null} */
  let onChange = null;
  let applying = false;
  /** True while `mount` swaps the document: the view on screen is not `rawText` yet. */
  let mounting = false;
  /**
   * "The user changed the document" flag. Only an edited Document gets a final
   * change on Lock — Crepe's serialization can differ from the file bytes
   * (`# A` → `# A\n`), so an unedited Lock must not post anything that would
   * rewrite the file. Armed by the ProseMirror plugin registered in `mount`:
   * any root transaction that changed the doc while in Edit Mode. DOM events
   * are not used — they fire in locked code blocks, and keymap edits (Enter,
   * ⌘B, ⌘Z) preventDefault before `beforeinput` exists.
   */
  let userEdited = false;
  /**
   * The file text as Swift last knew it: what was mounted, or what this side last
   * posted. The source view starts from it so an unedited Document shows its own
   * bytes (`-` bullets, `---` rules), not Crepe's re-serialization.
   */
  let rawText = "";
  /**
   * The rendered document `rawText` was serialized from by the last posted change,
   * or `null`. While it is still the live document, a final change can post
   * `rawText` as is: serializing the same document again costs seconds on a
   * large Document and gives the same text. ProseMirror documents are immutable,
   * so any later change (one the listener skips included) is a different object.
   */
  let postedDoc = null;
  /** The text the app last sent; its line endings are the ones saved back, even after the body is cleared. */
  let endings = "";
  /** @type {'read' | 'edit'} */
  let mode = "edit";
  /** @type {'render' | 'source'} */
  let view = "render";
  /**
   * Raw frontmatter block, fences included. Crepe only ever sees the body; the
   * box above the editor is a read-only view of this string, and every message
   * to Swift carries `front + body` so the file on disk stays whole.
   * @type {string}
   */
  let front = "";
  /** CodeMirror source view, created the first time source view is entered. */
  let source = null;
  /** Source view holds text Crepe has not mounted yet. */
  /** Pending debounced `change` from the source view. */
  let sourceTimer = 0;
  /**
   * Last document info from Swift (polish 1.5, item 1). Callable before ready:
   * stored here and rendered after mount; re-sent whenever any field changes.
   * @type {{ path: string, saveState: string, saveLabel: string,
   *          modified: string, created: string, expanded: boolean } | null}
   */
  let docInfo = null;

  /** Renders the info bar from the stored info; the toggle reports to Swift. */
  function renderDocInfoBar() {
    const container = document.getElementById("docinfo");
    if (!container) return;
    renderDocInfo(container, docInfo, {
      expanded: Boolean(docInfo?.expanded),
      onToggle: (expanded) => {
        if (docInfo) docInfo.expanded = expanded;
        window.webkit?.messageHandlers?.kissmark?.postMessage({
          type: "infoExpanded",
          expanded,
        });
      },
    });
  }

  /**
   * Last review payload from Swift (round 3). Callable before ready, like the
   * document info. `null` hides the card and clears the highlights.
   * @type {{ points: object[], completedLabel: string|null, expanded: boolean } | null}
   */
  let review = null;

  function post(message) {
    window.webkit?.messageHandlers?.kissmark?.postMessage(message);
  }

  function renderReviewCard() {
    const container = document.getElementById("review");
    if (!container) return;
    renderReview(container, review, {
      onCheck: (id) => post({ type: "reviewCheck", id }),
      onUncheck: (id) => post({ type: "reviewUncheck", id }),
      onComment: (id, comment) => post({ type: "reviewComment", id, comment }),
      onRemove: (id) => post({ type: "reviewRemove", id }),
      onResolve: (id, resolved) => post({ type: "reviewResolve", id, resolved }),
      onComplete: () => post({ type: "reviewComplete" }),
      onToggle: (expanded) => {
        if (review) review.expanded = expanded;
        post({ type: "reviewExpanded", expanded });
      },
      onReveal: revealReviewMark,
    });
  }

  /** Scrolls the body highlight of point `id` into view (no-op without a match). */
  function revealReviewMark(id) {
    document
      .querySelector(`.km-review-mark[data-km-review-id="${Number(id)}"]`)
      ?.scrollIntoView({ block: "center", behavior: prefersReducedMotion() ? "auto" : "smooth" });
  }

  /**
   * Highlight ranges of every unchecked point, and of the reader's own
   * comments checked or not: the first textblock whose text holds the quote. Inline code and non-text inlines become placeholder
   * characters of the same width, so no match runs through them and positions
   * stay exact; code blocks are skipped. The reader's own quote is rendered
   * text, so it is matched against `plain`: inline code kept, and a non-text
   * inline as spaces of the same width (what the selection gave for it).
   */
  function reviewMarks(doc) {
    const marks = [];
    const points = (review?.points ?? []).filter(reviewShowsMark);
    if (points.length === 0) return marks;
    const blocks = [];
    doc.descendants((node, pos) => {
      if (node.type.name === "code_block" || node.type.spec.code) return false;
      if (!node.isTextblock) return true;
      let text = "";
      let plain = "";
      node.forEach((child) => {
        const code = child.marks.some((m) => m.type.name === "inlineCode" || m.type.spec.code);
        text += child.isText && !code ? child.text : "\uFFFC".repeat(child.nodeSize);
        plain += child.isText ? child.text : " ".repeat(child.nodeSize);
      });
      blocks.push({ start: pos + 1, text, plain });
      return false;
    });
    for (const p of points) {
      for (const block of blocks) {
        const hit = matchPointQuote(block, p);
        if (!hit) continue;
        const kind = typeof p.kind === "string" ? p.kind : "agent";
        marks.push(
          Decoration.inline(block.start + hit.from, block.start + hit.to, {
            class: `km-review-mark km-review-${kind}`,
            "data-km-review-id": String(p.id),
          })
        );
        break;
      }
    }
    return marks;
  }

  /**
   * Renders the read-only properties box. Built with `textContent` only — the
   * frontmatter is untrusted text and must never be parsed as HTML. The path
   * from the info push lets a title that repeats the file name drop out.
   */
  function renderFrontmatter() {
    const container = document.getElementById("frontmatter");
    if (!container) return;
    container.textContent = "";
    const rows = frontmatterRows(front, docInfo?.path);
    if (rows.length === 0) {
      container.hidden = true;
      return;
    }
    const box = document.createElement("div");
    box.className = "km-fm-box";
    for (const row of rows) {
      const rowEl = document.createElement("div");
      rowEl.className = "km-fm-row";
      if (row.raw !== undefined) {
        const raw = document.createElement("span");
        raw.className = "km-fm-raw";
        raw.textContent = row.raw;
        rowEl.appendChild(raw);
      } else {
        const key = document.createElement("span");
        key.className = "km-fm-key";
        key.textContent = row.key;
        const value = document.createElement("span");
        value.className = "km-fm-value";
        value.textContent = row.value;
        rowEl.appendChild(key);
        rowEl.appendChild(value);
      }
      box.appendChild(rowEl);
    }
    container.appendChild(box);
    container.hidden = false;
  }

  function applyModeClass() {
    document.documentElement.dataset.kmMode = mode;
    document.body?.classList.toggle("km-mode-read", mode === "read");
    document.body?.classList.toggle("km-mode-edit", mode === "edit");
    const root = document.getElementById("editor");
    if (root) {
      root.setAttribute("aria-label", mode === "read" ? uiText("문서 읽기") : uiText("문서 편집"));
      root.setAttribute("aria-readonly", mode === "read" ? "true" : "false");
    }
    if (mode === "read") menu.close();
    else commenter.close();
  }

  function applyViewClass() {
    // The block menu belongs to the rendered view only.
    if (view === "source") {
      menu.close();
      commenter.close();
    }
    document.documentElement.dataset.kmView = view;
    document.body?.classList.toggle("km-view-source", view === "source");
    const el = document.getElementById("source");
    if (el) el.hidden = view !== "source";
  }

  /* ------------------------------------------------------------------ blocks */

  /** What the caret's block is, for the menu check mark and the conversion plan. */
  function describeBlock(ctx) {
    const { $from } = ctx.get(editorViewCtx).state.selection;
    for (let depth = $from.depth; depth > 0; depth--) {
      const node = $from.node(depth);
      if (node.type.name === "list_item") {
        const listType =
          node.attrs.checked == null
            ? node.attrs.listType === "ordered"
              ? "ordered"
              : "bullet"
            : "task";
        return { node: "listItem", listType, listCount: $from.node(depth - 1)?.childCount ?? 1 };
      }
      if (node.type.name === "blockquote") {
        return { node: "blockquote", callout: Boolean(blockquoteCalloutType(node)) };
      }
    }
    const top = $from.depth > 0 ? $from.node(1) : null;
    switch (top?.type.name) {
      case "heading":
        return { node: "heading", level: top.attrs.level };
      case "code_block":
        return { node: "codeBlock" };
      case "hr":
        return { node: "divider" };
      default:
        return { node: "paragraph" };
    }
  }

  /** Converts the caret's block into `target` (a TURN_INTO_ITEMS key). */
  function turnIntoTarget(target) {
    if (mode !== "edit" || view !== "render") return;
    runEditorAction((ctx) => {
      const ops = turnIntoOps(target, describeBlock(ctx));
      return ops.length > 0 && applyBlockOps(ctx, ops);
    });
  }

  /** The menu's current block, plus the rect the popover should hang from. */
  function blockAnchor() {
    let anchor = null;
    runEditorAction((ctx) => {
      const editorView = ctx.get(editorViewCtx);
      const coords = editorView.coordsAtPos(editorView.state.selection.from);
      anchor = {
        info: describeBlock(ctx),
        rect: { left: coords.left, right: coords.right, top: coords.top, bottom: coords.bottom },
      };
      return true;
    });
    return anchor;
  }

  function openMenuAt(rect, info) {
    if (mode !== "edit" || view !== "render") return;
    menu.open(rect, currentKindKey(info));
  }

  /** ⌘/ — the menu for the selection's block. */
  function openMenuForSelection() {
    const anchor = blockAnchor();
    if (anchor) openMenuAt(anchor.rect, anchor.info);
  }

  /** A press (not a drag) on the block handle's drag item opens the same menu. */
  function dragHandleFrom(target) {
    if (!(target instanceof Element)) return null;
    const item = target.closest(".milkdown-block-handle .operation-item");
    if (!item) return null;
    const items = item.parentElement?.querySelectorAll(".operation-item");
    // The first item is Crepe's own add button; only the second is the handle.
    if (!items || items.length < 2 || items[1] !== item) return null;
    return item;
  }

  function openMenuForHandle(rect) {
    runEditorAction((ctx) => {
      const editorView = ctx.get(editorViewCtx);
      const at = editorView.posAtCoords({ left: rect.right + 8, top: rect.top + rect.height / 2 });
      if (!at) return false;
      // Act on the block the handle points at, not on wherever the caret was.
      const $pos = editorView.state.doc.resolve(at.pos);
      editorView.dispatch(
        editorView.state.tr.setSelection(TextSelection.near($pos))
      );
      return true;
    });
    const anchor = blockAnchor();
    if (anchor) openMenuAt(rect, anchor.info);
  }

  /* ------------------------------------------------------------------ mount */

  async function mount(markdown, fromApp = true) {
    const root = document.getElementById("editor");
    if (!root) throw new Error("missing #editor");
    mounting = true;
    rawText = markdown ?? "";
    if (fromApp) endings = rawText;
    const parts = splitFrontmatter(markdown ?? "");
    front = parts.front;
    renderFrontmatter();
    renderDocInfoBar();
    renderReviewCard();
    if (crepe) {
      await crepe.destroy();
      crepe = null;
      root.innerHTML = "";
    }
    if (view === "source") {
      // Booted in 코드 보기: CodeMirror only. Leaving source mounts Crepe from the text.
      applyModeClass();
      applyViewClass();
      userEdited = false;
      postedDoc = null;
      baselineDoc = null;
      mounting = false;
      enterSource();
      return;
    }

    applyModeClass();
    applyViewClass();

    crepe = new Crepe({
      root,
      // Feed LF to Crepe so ProseMirror code_block textContent matches
      // CodeMirror's LF doc offsets 1:1 (CRLF in code_block causes forwardUpdate
      // to shift edits left by 1 char per preceding line). `rawText` and `front`
      // keep the original bytes for preserve.mjs and matchLineEndings.
      defaultValue: parts.body.replace(/\r\n?/g, "\n"),
      features: {
        [CrepeFeature.Latex]: false,
        [CrepeFeature.ImageBlock]: false,
        [CrepeFeature.TopBar]: false,
        [CrepeFeature.AI]: false,
        // Toolbar hides itself when the view is not editable; block/slash chrome is
        // hidden by editor.html in km-mode-read. Mount once; Lock only flips readonly.
      },
      featureConfigs: {
        [CrepeFeature.ListItem]: {
          bulletIcon,
          checkBoxCheckedIcon,
          checkBoxUncheckedIcon,
        },
        [CrepeFeature.Placeholder]: { text: uiText("내용을 입력하세요…") },
        [CrepeFeature.LinkTooltip]: { inputPlaceholder: uiText("링크를 붙여넣으세요…") },
        [CrepeFeature.Toolbar]: {
          boldLabel: uiText("굵게"),
          italicLabel: uiText("기울임"),
          strikethroughLabel: uiText("취소선"),
          codeLabel: uiText("코드"),
          linkLabel: uiText("링크"),
        },
        [CrepeFeature.CodeMirror]: {
          // `null`, not omitted: Crepe deep-merges its defaults (One Dark) into
          // anything left undefined — and into any object passed here.
          theme: null,
          extensions: [
            codeBlockReadOnly.of([]),
            ...codeBlockTheme,
            ...findCodeExtension(scheduleFindRefresh),
            ...changeCodeExtension(scheduleChangesRefresh),
          ],
          searchPlaceholder: uiText("언어 검색"),
          copyText: uiText("복사"),
          noResultText: uiText("결과 없음"),
          onCopy: markCopied,
          // Diagrams (```mermaid) and math (```math, ```latex, ```tex): renderPreview and its
          // labels come from reader-blocks.js, a plain script editor.html loads before this
          // bundle. A global keeps the renderers out of the build; undefined spreads nothing.
          ...window.KissmarkCodePreview,
        },
        [CrepeFeature.BlockEdit]: {
          // Slash menu labels come from the app catalogue; H6 is not offered (spec item 7).
          textGroup: {
            label: uiText("텍스트"),
            text: { label: uiText("텍스트") },
            h1: { label: uiText("제목 1") },
            h2: { label: uiText("제목 2") },
            h3: { label: uiText("제목 3") },
            h4: { label: uiText("제목 4") },
            h5: { label: uiText("제목 5") },
            h6: null,
            quote: { label: uiText("인용") },
            divider: { label: uiText("구분선") },
          },
          listGroup: {
            label: uiText("목록"),
            bulletList: { label: uiText("글머리 기호 목록") },
            orderedList: { label: uiText("번호 매기기 목록") },
            taskList: { label: uiText("할 일 목록") },
          },
          advancedGroup: {
            label: uiText("고급"),
            image: null,
            codeBlock: { label: uiText("코드 블록") },
            table: { label: uiText("표") },
          },
          buildMenu: (builder) => {
            builder.getGroup("text")?.addItem("callout", {
              label: uiText("콜아웃"),
              onRun: runCalloutMenuItem,
            });
          },
        },
      },
    });

    // Write lists and rules the way Notion and most Markdown files type them
    // (`- item`, `---`), so an edit elsewhere does not turn them into `*`/`***`.
    crepe.editor.config((ctx) => {
      ctx.update(remarkStringifyOptionsCtx, (prev) => ({ ...prev, bullet: "-", rule: "-" }));
    });

    crepe.editor.use(
      $prose(
        () =>
          new Plugin({
            appendTransaction(trs) {
              // Root doc changes only: appended transactions (trailing
              // paragraph, history bookkeeping) never arm the flag, and the
              // `applying`/`mode` guards exclude setMarkdown and Read Mode.
              if (
                !applying &&
                mode === "edit" &&
                trs.some((tr) => tr.docChanged && !tr.getMeta("appendedTransaction"))
              ) {
                userEdited = true;
              }
              return null;
            },
          })
      )
    );

    // `[]` + Space and `"` + Space, which Crepe's presets do not cover.
    crepe.editor.use($prose((ctx) => notInputRulePlugin(ctx)));

    // Presentation decorations preserve Markdown and its block semantics.
    crepe.editor.use(
      $prose(
        () =>
          new Plugin({
            props: {
              decorations(state) {
                const marks = [];
                state.doc.descendants((node, pos, parent) => {
                  if (isStrongHeading(node, parent)) {
                    marks.push(Decoration.node(pos, pos + node.nodeSize, { class: "km-strong-heading" }));
                    return false;
                  }
                  if (node.type.name !== "blockquote") return true;
                  const type = blockquoteCalloutType(node);
                  if (!type) return false;
                  marks.push(
                    Decoration.node(pos, pos + node.nodeSize, {
                      class: `callout callout-${type}`,
                      "data-callout": type,
                    })
                  );
                  const label = node.firstChild;
                  if (label) {
                    marks.push(
                      Decoration.node(pos + 1, pos + 1 + label.nodeSize, {
                        class: "callout-label",
                      })
                    );
                  }
                  return false;
                });
                return DecorationSet.create(state.doc, marks);
              },
            },
          })
      )
    );

    // Body highlights of unchecked review quotes. Recomputed when the doc or
    // the review changes (setReview dispatches a `kmReview` meta).
    crepe.editor.use(
      $prose(
        () =>
          new Plugin({
            state: {
              init: (_config, state) => DecorationSet.create(state.doc, reviewMarks(state.doc)),
              apply: (tr, set, _old, state) =>
                tr.docChanged || tr.getMeta("kmReview")
                  ? DecorationSet.create(state.doc, reviewMarks(state.doc))
                  : set,
            },
            props: {
              decorations(state) {
                return this.getState(state);
              },
            },
          })
      )
    );

    // Find highlights (decoration-only; see `find` below).
    crepe.editor.use($prose(() => findProsePlugin({ onDocChanged: scheduleFindRefresh })));
    crepe.editor.use($prose(() => changesProsePlugin({ onDocChanged: scheduleChangesRefresh })));

    // Mirror each code block's `language` attr onto its wrapper DOM as
    // `data-language`: the Crepe node view only exposes the language through
    // the picker's list items, and reader.css labels the block from it.
    crepe.editor.use(
      $prose(
        () =>
          new Plugin({
            view(editorView) {
              const sync = (view) => {
                view.state.doc.descendants((node, pos) => {
                  if (node.type.name !== "code_block") return false;
                  const dom = view.nodeDOM(pos);
                  if (dom instanceof HTMLElement) {
                    const language = node.attrs.language ?? "";
                    if (dom.dataset.language !== language) dom.dataset.language = language;
                  }
                  return false;
                });
              };
              sync(editorView);
              return {
                update(view, _prevState, tr) {
                  if (tr?.docChanged) sync(view);
                },
              };
            },
          })
      )
    );

    crepe.on((listener) => {
      // `updated` runs just before `markdownUpdated`, with the document it serializes.
      let serializedDoc = null;
      listener.updated((_ctx, doc) => {
        serializedDoc = doc;
      });
      listener.markdownUpdated((_ctx, next) => {
        if (applying || mode === "read" || view === "source") return;
        // This message is debounced (200 ms) and may still be in flight when Lock
        // arrives, in which case Swift drops it — the final change posted by
        // `setMode` is what carries the text in that case.
        if (typeof onChange === "function") {
          onChange((rawText = getMarkdown(next)));
          postedDoc = serializedDoc;
        }
      });
    });

    // Before create: a code block's CodeMirror takes the read-only state it is created with.
    crepe.setReadonly(mode === "read");
    await crepe.create();
    userEdited = false;
    postedDoc = null;
    // A new Crepe has a new schema: the baseline is parsed again for it.
    baselineDoc = null;
    mounting = false;
    refreshChanges();
    // Swift may have asked for source view before the editor was ready.
    if (view === "source") enterSource();
  }

  /* -------------------------------------------------------------- source view */

  function ensureSource() {
    if (!source) {
      source = createSourceView({
        parent: document.getElementById("source"),
        onDocChanged: () => {
          userEdited = true;
          scheduleSourceChange();
          scheduleFindRefresh();
          scheduleChangesRefresh();
        },
      });
    }
    return source;
  }

  function scheduleSourceChange() {
    clearTimeout(sourceTimer);
    sourceTimer = setTimeout(() => {
      sourceTimer = 0;
      if (mode !== "edit" || view !== "source") return;
      if (typeof onChange === "function") onChange((rawText = getMarkdown()));
    }, CHANGE_DEBOUNCE);
  }

  /** Crepe out of the way, CodeMirror over the whole raw file. */
  function enterSource() {
    // Read the text while the rendered view is still the active one:
    // `getMarkdown()` prefers the source view as soon as `view` says so.
    const text = userEdited ? getMarkdown() : rawText;
    view = "source";
    applyViewClass();
    ensureSource().attach(text, mode === "edit");
    refreshFind();
    refreshChanges();
  }

  /** Back to the rendered document, rebuilt from the source text. */
  async function leaveSource() {
    clearTimeout(sourceTimer);
    sourceTimer = 0;
    // Read while `view` is still "source": the spliced text keeps the loaded bytes.
    const text = source ? getMarkdown() : undefined;
    view = "render";
    if (text === undefined) {
      applyViewClass();
      return;
    }
    // Always rebuild: the source view is authoritative while it is up, and a
    // hidden Crepe must not keep stale content (spec item 6).
    const edited = userEdited;
    applying = true;
    try {
      await mount(text, false);
    } finally {
      applying = false;
    }
    userEdited = edited;
    applyViewClass();
    refreshFind();
  }

  /* ------------------------------------------------------------- churn-free */

  function runEditorAction(action) {
    if (!crepe || mode === "read") return false;
    try {
      crepe.editor.action(action);
      return true;
    } catch {
      return false;
    }
  }

  function applyMarkupShortcut(event) {
    const applied = performMarkupShortcut(event);
    // The listener runs in the capture phase (see DOMContentLoaded): once a
    // shortcut is handled here, stop the event so ProseMirror's own keymap
    // (e.g. Mod-Alt-N -> wrapInHeadingCommand) cannot dispatch a second tr.
    if (applied) event.stopPropagation();
    return applied;
  }

  /** Notion's block shortcuts (spec item 7); every one stops ProseMirror's keymap. */
  function performMarkupShortcut(event) {
    if (mode !== "edit" || view !== "render") return false;
    const meta = event.metaKey || event.ctrlKey;
    if (!meta) return false;

    if (event.altKey) {
      const digit = event.code.match(/^Digit([0-6])$/)?.[1];
      if (digit !== undefined) {
        event.preventDefault();
        turnIntoTarget(
          { 0: "text", 1: "h1", 2: "h2", 3: "h3", 4: "taskList", 5: "bulletList", 6: "orderedList" }[
            digit
          ]
        );
        return true;
      }
      if (event.code === "Period") {
        event.preventDefault();
        turnIntoTarget("quote");
        return true;
      }
      if (event.code === "Minus" || event.code === "NumpadSubtract") {
        event.preventDefault();
        runEditorAction((ctx) => applyBlockOps(ctx, ["insert:hr"]));
        return true;
      }
      if (event.code === "KeyC") {
        event.preventDefault();
        turnIntoTarget("callout");
        return true;
      }
      return false;
    }

    if (event.code === "Slash" || event.code === "NumpadDivide") {
      event.preventDefault();
      openMenuForSelection();
      return true;
    }
    return false;
  }

  /** Remounts (rendered view) or replaces the source text; `find` waits for it. */
  function setMarkdown(markdown) {
    const run = (async () => {
      applying = true;
      try {
        if (view === "source" && (crepe || source)) {
          // A push while the source view is up only replaces the text.
          endings = rawText = markdown ?? "";
          ensureSource().setText(rawText);
        } else {
          await mount(markdown ?? "");
        }
      } finally {
        applying = false;
      }
      refreshFind();
      refreshChanges();
    })();
    markdownSet = run.catch(() => {});
    return run;
  }

  /** Posts the final change and clears the dirty flag; only an edited Document calls it. */
  function postFinalChange() {
    if (!crepe && !source) return;
    const live = view === "render" ? proseView()?.state.doc ?? null : null;
    const markdown = live && live === postedDoc ? rawText : getMarkdown();
    window.webkit?.messageHandlers?.kissmark?.postMessage({
      type: "change",
      markdown: (rawText = markdown),
      final: true,
    });
    postedDoc = live;
    userEdited = false;
  }

  async function setMode(next) {
    const normalized = next === "read" ? "read" : "edit";
    if (!crepe && !source) {
      mode = normalized;
      applyModeClass();
      return;
    }
    if (mode === "edit" && normalized === "read" && userEdited) {
      postFinalChange();
    }
    mode = normalized;
    if (view === "source" && source) source.setEditable(mode === "edit");
    if (crepe) {
      crepe.setReadonly(mode === "read");
      syncCodeBlockReadOnly();
    }
    applyModeClass();
  }

  /** Every code block CodeMirror Crepe has created so far follows `mode`. */
  function syncCodeBlockReadOnly() {
    const readOnly = mode === "read";
    for (const element of document.querySelectorAll("#editor .milkdown-code-block .cm-editor")) {
      const code = EditorView.findFromDOM(element);
      if (code && code.state.readOnly !== readOnly) {
        code.dispatch({ effects: codeBlockReadOnly.reconfigure(Prec.highest(EditorState.readOnly.of(readOnly))) });
      }
    }
  }

  /**
   * Swift's "코드 보기" toggle. Callable before or after ready. Switches run one
   * after another, and `view` flips inside the transition's update, so until
   * the repaint happens getMarkdown(), setMarkdown() and setMode() keep
   * addressing the view that is still on screen.
   */
  let viewSwitch = Promise.resolve();
  function setViewMode(next) {
    const target = next === "source" ? "source" : "render";
    if (!crepe && !source) {
      view = target;
      applyViewClass();
      return viewSwitch;
    }
    viewSwitch = viewSwitch
      .then(() => {
        if (target === view && (target === "render" || source)) return undefined;
        return withViewTransition("view", target === "source" ? enterSource : leaveSource);
      })
      // One failed switch must not stall every later one.
      .catch((error) => console.error(error));
    return viewSwitch;
  }

  function getMarkdown(body) {
    // The source view shows the raw text: only the edited span is rewritten.
    if (view === "source" && source) return spliceSourceEdit(rawText, source.getText(), endings);
    const editor = body ?? (crepe ? crepe.getMarkdown() : "");
    const full = unescapeCalloutMarkers(joinFrontmatter(front, editor));
    // Crepe serializes the whole document, and the remark round trip rewrites
    // blocks nobody edited: `x\` before a blank line doubles to `x\\`, list
    // continuation lines gain the marker's indent, a blank line appears before
    // a list that interrupts a paragraph. Blocks whose tree survived unchanged
    // take the original bytes back; only real edits keep the serializer's
    // spelling (issue #42).
    return matchLineEndings(endings, mergePreservingOriginal(rawText, full));
  }

  function focus() {
    if (mode === "read") return;
    if (view === "source") {
      source?.focus();
      return;
    }
    const el = document.querySelector(".milkdown .ProseMirror");
    // preventScroll: a focus-induced scroll would rubber-band the page and
    // flash a gap between the action bar and the document info card.
    if (el instanceof HTMLElement) el.focus({ preventScroll: true });
  }

  function setOnChange(fn) {
    onChange = fn;
  }

  /**
   * Swift's document info push (polish 1.5, item 1). Idempotent, callable
   * before ready (stored, rendered after mount) and in any mode or view —
   * the bar is the first element of the scroll flow in both views.
   * A new path (first push after mount, or a document switch) also redraws
   * the properties box, whose title filter depends on the file name.
   */
  function setDocumentInfo(info) {
    const previousPath = docInfo?.path;
    docInfo = info && typeof info === "object" ? info : null;
    renderDocInfoBar();
    if (docInfo?.path !== previousPath) renderFrontmatter();
    if (entrancePending) requestAnimationFrame(playOpeningEntrance);
  }

  /**
   * Swift's review push (round 3). Idempotent, callable before ready and in
   * any mode or view; the highlights are refreshed through a plugin meta.
   */
  function setReview(next) {
    review = next && typeof next === "object" ? next : null;
    renderReviewCard();
    if (crepe) {
      try {
        crepe.editor.action((ctx) => {
          const editorView = ctx.get(editorViewCtx);
          editorView.dispatch(editorView.state.tr.setMeta("kmReview", true).setMeta("addToHistory", false));
        });
      } catch {
        // Not mounted yet: the plugin's init reads `review` on mount.
      }
    }
    if (entrancePending) requestAnimationFrame(playOpeningEntrance);
  }

  /* --------------------------------------------------------------- changes */

  /**
   * 변경 표시 from Swift: on/off plus the file text as it was when the
   * Document was opened. Callable before ready and in any mode or view;
   * decorations only, so the text, selection and undo history never change.
   * `notice` says the baseline is what the reader last saw: the 지난번 본 뒤
   * 바뀐 곳 card then counts the changes and offers 본 것으로 표시.
   */
  let changeView = { enabled: false, baseline: "", notice: false };
  let changeTimer = 0;
  /** The baseline body parsed by the mounted Crepe's parser (its schema). */
  let baselineDoc = null;

  function setChanges(next) {
    const enabled = Boolean(next?.enabled);
    const baseline = typeof next?.baseline === "string" ? next.baseline : "";
    if (baseline !== changeView.baseline) baselineDoc = null;
    changeView = { enabled, baseline, notice: next?.notice === true };
    seenAutoAck.update(changeView);
    refreshChanges();
  }

  /** A notice whose diff shows nothing (frontmatter or markers only) is acknowledged for the reader, once. */
  const seenAutoAck = createSeenAutoAck(() => post({ type: "changesSeen" }));

  /**
   * The notice card follows the diff the highlight was just drawn from.
   * `ran`: that diff was computed (not skipped for a missing view or an error).
   */
  function renderSeenCard(changes, ran = false) {
    let container = document.getElementById("seen");
    if (!container) {
      // An editor.html without the slot: the card still sits above 검토.
      const review = document.getElementById("review");
      if (!review) return;
      container = document.createElement("div");
      container.id = "seen";
      container.hidden = true;
      review.before(container);
    }
    const count = countChanges(changes);
    renderSeenNotice(container, seenNoticeCount(changeView, count), {
      onSeen: () => post({ type: "changesSeen" }),
    });
    if (ran) seenAutoAck.ran(changeView, count, mounting || mode !== "read" ? null : rawText);
  }

  /** Debounced re-run after an edit. */
  function scheduleChangesRefresh() {
    if (!changeView.enabled) return;
    clearTimeout(changeTimer);
    changeTimer = setTimeout(refreshChanges, CHANGE_DEBOUNCE);
  }

  function refreshChanges() {
    clearTimeout(changeTimer);
    changeTimer = 0;
    const on = changeView.enabled;
    const sourceResult =
      on && view === "source" && source ? textChanges(changeView.baseline.replace(/\r\n?/g, "\n"), source.getText()) : null;
    source?.setChanges(sourceResult);
    const pv = proseView();
    if (!pv) {
      renderSeenCard(sourceResult, sourceResult !== null);
      return;
    }
    let result = null;
    let ran = sourceResult !== null;
    if (on && view === "render") {
      try {
        baselineDoc ??= crepe.editor.action((ctx) => ctx.get(parserCtx)(splitFrontmatter(changeView.baseline).body.replace(/\r\n?/g, "\n")));
        result = docChanges(baselineDoc, pv.state.doc);
        ran = true;
      } catch (error) {
        console.error(error);
      }
    }
    pv.dispatch(proseChangesTransaction(pv.state, result));
    applyCodeChanges(pv, result);
    renderSeenCard(view === "source" ? sourceResult : result, ran);
  }

  /**
   * The opening entrance runs once per surface (every Document gets a fresh
   * page), after the first info push so the info card rises with the text.
   * A later remount (an outside edit, leaving the source view) never replays it.
   */
  let entrancePending = false;
  function armOpeningEntrance() {
    entrancePending = true;
    setTimeout(playOpeningEntrance, ENTRANCE_FALLBACK_MS);
  }

  function playOpeningEntrance() {
    if (!entrancePending) return;
    entrancePending = false;
    const blocks = document.querySelector(".milkdown .ProseMirror")?.children ?? [];
    const targets = [
      document.querySelector("#docinfo:not([hidden]) .km-di-card"),
      document.querySelector("#seen:not([hidden]) .km-di-card"),
      document.querySelector("#review:not([hidden]) .km-di-card"),
      document.querySelector("#frontmatter:not([hidden]) .km-fm-box"),
      ...Array.from(blocks).slice(0, ENTRANCE_LIMIT),
    ].filter((el) => el && el.getBoundingClientRect().top < window.innerHeight);
    playEntrance(targets);
  }

  /**
   * Swift's style updates, in send order. A palette change (theme, accent,
   * light/dark, an element color) crossfades the page; anything sent while
   * that crossfade is still capturing joins it, so no older update can land
   * after a newer one. Everything else applies at once and glides on the
   * registered --km-* numbers.
   * @type {Array<() => void> | null}
   */
  let styleQueue = null;
  function applyStyle(apply, crossfade) {
    if (styleQueue) {
      styleQueue.push(apply);
      return;
    }
    if (!crossfade) {
      apply();
      return;
    }
    styleQueue = [apply];
    withViewTransition("theme", () => {
      const queue = styleQueue;
      styleQueue = null;
      for (const run of queue) run();
    });
  }

  function getMode() {
    return mode;
  }

  const menu = createBlockMenu({ onSelect: (key) => turnIntoTarget(key), onClose: () => focus() });

  // 내 코멘트: in Read Mode's rendered view a text selection offers the 코멘트
  // button. The DOM selection is read (a read-only ProseMirror does not track
  // it); nothing in the document or its selection is changed.
  const commenter = createCommenter({
    onSubmit: (point) => {
      window.getSelection()?.removeAllRanges();
      post({ type: "reviewAddUser", ...point });
    },
  });
  let selecting = false;
  let offerFrame = 0;
  function offerComment() {
    offerFrame = 0;
    if (commenter.isOpen()) return;
    const pv = mode === "read" && view === "render" && !selecting ? proseView() : null;
    const selection = pv ? window.getSelection() : null;
    if (!selection || selection.rangeCount === 0 || selection.isCollapsed) return commenter.offer(null);
    const range = selection.getRangeAt(0);
    if (!pv.dom.contains(range.startContainer) || !pv.dom.contains(range.endContainer)) return commenter.offer(null);
    let found = null;
    try {
      found = selectionQuote(
        pv.state.doc,
        pv.posAtDOM(range.startContainer, range.startOffset),
        pv.posAtDOM(range.endContainer, range.endOffset)
      );
    } catch {
      // A selection ProseMirror cannot place (inside a node view) offers nothing.
    }
    const rect = range.getBoundingClientRect();
    commenter.offer(found && (rect.width > 0 || rect.height > 0) ? { ...found, rect } : null);
  }
  function scheduleOfferComment() {
    if (!offerFrame) offerFrame = requestAnimationFrame(offerComment);
  }
  document.addEventListener("selectionchange", scheduleOfferComment);
  window.addEventListener("scroll", scheduleOfferComment, true);
  window.addEventListener("resize", scheduleOfferComment);
  window.addEventListener(
    "pointerdown",
    (event) => {
      if (commenter.contains(event.target)) return;
      selecting = true;
      commenter.offer(null);
    },
    true
  );
  window.addEventListener(
    "pointerup",
    () => {
      selecting = false;
      scheduleOfferComment();
    },
    true
  );
  window.addEventListener("pointercancel", () => { selecting = false; }, true);

  // A press without movement on the block handle's drag item opens the block
  // menu. The handle is Crepe's, so the press is observed, never owned.
  let handlePress = null;
  window.addEventListener(
    "pointerdown",
    (event) => {
      const item = dragHandleFrom(event.target);
      handlePress = item
        ? { x: event.clientX, y: event.clientY, rect: item.getBoundingClientRect() }
        : null;
    },
    true
  );
  window.addEventListener(
    "pointerup",
    (event) => {
      const press = handlePress;
      handlePress = null;
      if (!press) return;
      if (
        Math.abs(event.clientX - press.x) > CLICK_SLOP ||
        Math.abs(event.clientY - press.y) > CLICK_SLOP
      ) {
        return;
      }
      openMenuForHandle(press.rect);
    },
    true
  );

  landDropsNearby(document.getElementById("editor"), () =>
    mode === "edit" && view === "render" && !mounting && crepe ? crepe.editor.action((ctx) => ctx.get(editorViewCtx).dom) : null
  );

  // Seed mode before first mount (Swift injects this).
  if (window.__KISSMARK_INITIAL_MODE__ === "read" || window.__KISSMARK_INITIAL_MODE__ === "edit") {
    mode = window.__KISSMARK_INITIAL_MODE__;
  }
  // A Document the app opens in 코드 보기 never mounts Crepe until the view leaves
  // source (a large Document: the rendered view is where the time goes).
  if (window.__KISSMARK_INITIAL_VIEW__ === "source") view = "source";

  /**
   * 텍스트 정리: replaces banned display punctuation (em/en dash, middle dot)
   * char-for-char in prose text — never inside fenced code or inline code.
   * Edit Mode only (a locked Document never changes); one undoable
   * transaction; every mapping is one character wide, so positions hold.
   * Returns whether anything changed.
   */
  function cleanTypography() {
    if (mode !== "edit" || view === "source" || !crepe) return false;
    return crepe.editor.action((ctx) => {
      const editorView = ctx.get(editorViewCtx);
      const { state } = editorView;
      const tr = state.tr;
      let changed = false;
      state.doc.descendants((node, pos) => {
        if (!node.isText) return true;
        if (node.marks.some((mark) => mark.type.name === "inlineCode" || mark.type.spec.code)) return true;
        // `node.parent` is unset on traversal callbacks; resolve instead.
        const $from = state.doc.resolve(pos);
        for (let depth = $from.depth; depth > 0; depth--) {
          const ancestor = $from.node(depth);
          if (ancestor.type.name === "code_block" || ancestor.type.spec.code) return true;
        }
        if (!BANNED_TYPOGRAPHY.test(node.text ?? "")) return true;
        const next = lintTypographyText(node.text);
        if (next !== node.text) {
          tr.replaceWith(pos, pos + node.text.length, state.schema.text(next, node.marks));
          changed = true;
        }
        return false;
      });
      if (changed) editorView.dispatch(tr);
      return changed;
    });
  }

  /* ------------------------------------------------------------------- find */

  /**
   * Current-document find. `findState` is the last request (`null` = closed);
   * it is re-applied after every edit, remount and view switch, so Swift only
   * sends a request when the query, an option or the step changes. Highlights
   * are decorations: no document change, autosave, history entry or selection
   * change. Every result carries the request `id` so Swift can drop stale ones.
   */
  let findState = null;
  let latestFindId = 0;
  let findTimer = 0;
  let pendingCodeReveal = false;
  /** Settles when the last `setMarkdown` (a remount in rendered view) is done. */
  let markdownSet = Promise.resolve();

  function proseView() {
    if (!crepe) return null;
    try {
      return crepe.editor.action((ctx) => ctx.get(editorViewCtx));
    } catch {
      return null;
    }
  }

  function applyFind({ step = 0, reveal = false, id } = {}) {
    const s = findState;
    const pv = proseView();
    const inSource = view === "source";
    let matches = [];
    let error = null;
    if (s) {
      const segments = inSource
        ? [{ start: 0, text: source ? source.getText() : "" }]
        : pv
          ? textblockSegments(pv.state.doc)
          : [];
      ({ matches, error } = findMatches(segments, s.query, s));
    }
    const active =
      matches.length === 0 ? -1 : step ? stepIndex(s.active, matches.length, step) : Math.min(Math.max(s.active, 0), matches.length - 1);
    if (s) s.active = Math.max(active, 0);
    if (pv) {
      const rendered = inSource ? [] : matches;
      pv.dispatch(proseFindTransaction(pv.state, rendered, active));
      pendingCodeReveal = applyCodeFind(pv, rendered, active, (reveal || pendingCodeReveal) && !inSource);
    }
    source?.setFind(inSource ? matches : [], active, reveal && inSource);
    if (reveal && !inSource) {
      pv?.dom.querySelector(".km-find-active")?.scrollIntoView({ block: "center", behavior: "auto" });
    }
    const result = { id: id ?? s?.id ?? latestFindId, total: matches.length, active, error, view };
    post({ type: "find", ...result });
    return result;
  }

  /** Debounced re-run after an edit. */
  function scheduleFindRefresh() {
    if (!findState) return;
    clearTimeout(findTimer);
    findTimer = setTimeout(() => {
      findTimer = 0;
      if (findState && !applying) applyFind();
    }, 80);
  }

  /** Immediate re-run after a remount or view switch (new DOM, same query). */
  function refreshFind() {
    if (!findState) return;
    clearTimeout(findTimer);
    findTimer = 0;
    applyFind({ reveal: true });
  }

  /**
   * `request`: `{ id, query, caseSensitive, wholeWord, regex, step }`; `step`
   * 0 = (re)search, 1 / -1 = next / previous match (wraps). An empty query
   * closes find and clears the highlights. Resolves to
   * `{ id, total, active (0-based, -1 = none), error: null | "invalid-regex", view }`,
   * or `{ id, stale: true }` when a newer request superseded this one. The same
   * result (without `stale`) is posted as `{ type: "find", ... }`.
   */
  async function find(request) {
    const id = Number(request?.id) || 0;
    latestFindId = id;
    await viewSwitch;
    await markdownSet;
    if (id !== latestFindId) return { id, stale: true };
    clearTimeout(findTimer);
    findTimer = 0;
    const query = typeof request.query === "string" ? request.query : "";
    if (query === "") {
      findState = null;
      return applyFind({ id });
    }
    const next = {
      id,
      query,
      caseSensitive: Boolean(request.caseSensitive),
      wholeWord: Boolean(request.wholeWord),
      regex: Boolean(request.regex),
      active: 0,
    };
    const prev = findState;
    const same =
      prev &&
      prev.query === next.query &&
      prev.caseSensitive === next.caseSensitive &&
      prev.wholeWord === next.wholeWord &&
      prev.regex === next.regex;
    if (same) next.active = prev.active;
    findState = next;
    const step = same ? Number(request.step) || 0 : 0;
    return applyFind({ step, reveal: !same || step !== 0 });
  }

  return {
    mount,
    setMarkdown,
    setMode,
    setViewMode,
    getMode,
    getMarkdown,
    focus,
    setOnChange,
    setDocumentInfo,
    applyMarkupShortcut,
    setReview,
    setChanges,
    armOpeningEntrance,
    applyStyle,
    cleanTypography,
    find,
  };
}

window.KissmarkEditor = createAPI();

// Static chrome of editor.html follows the running app language (set before first paint of the mounted editor).
document.documentElement.lang = uiLanguage();
document.getElementById("source")?.setAttribute("aria-label", uiText("원문"));
suspendTransitionsWhileResizing();

window.addEventListener("DOMContentLoaded", () => {
  const initial = window.__KISSMARK_INITIAL_MARKDOWN__ ?? "";
  window.KissmarkEditor.mount(initial).then(() => {
    window.KissmarkEditor.armOpeningEntrance();
    window.webkit?.messageHandlers?.kissmark?.postMessage({
      type: "ready",
      // The text just mounted: serializing it again only gave back the same
      // bytes, and costs seconds on a large Document.
      markdown: initial,
      mode: window.KissmarkEditor.getMode(),
    });
  }).catch((error) => {
    window.webkit?.messageHandlers?.kissmark?.postMessage({
      type: "error",
      message: String(error?.message ?? error),
    });
  });

  window.KissmarkEditor.setOnChange((markdown) => {
    window.webkit?.messageHandlers?.kissmark?.postMessage({
      type: "change",
      markdown,
    });
  });

  // Capture phase + stopPropagation (inside applyMarkupShortcut when it handles
  // the key): ProseMirror's keymap listens on view.dom and runs before a
  // bubble-phase window listener — without this it would dispatch a second,
  // duplicate tr for every markup shortcut we handle.
  window.addEventListener("keydown", (event) => {
    window.KissmarkEditor.applyMarkupShortcut(event);
  }, true);
});
