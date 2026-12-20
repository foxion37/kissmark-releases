/*
 * Kissmark reader: diagrams and math in fenced code blocks.
 *
 * Load order (editor.html, export.html, the Windows export loader):
 *   reader-mermaid.js, reader-math.js, reader-blocks.js
 * all before editor.bundle.js. This file joins the two renderers to the
 * editor without a bundle rebuild: entry.js spreads `window.KissmarkCodePreview`
 * into Crepe's CodeMirror feature config, so a ```mermaid block shows its
 * diagram and a ```math / ```latex / ```tex / ```katex block its formula.
 * Edit Mode shows the code with the drawing under it (the header toggle hides
 * the code); Read Mode shows only the drawing, by reader.css, so the view
 * follows the mode instead of Crepe's mount-time preview-only state. A block
 * that cannot be drawn stays plain code (null preview). ```latex / ```tex are
 * strict: an unknown command or LaTeX document source keeps the code.
 *
 * Crepe passes the returned string through its DOMPurify. That drops MathML
 * <semantics>/<annotation>, so the reader asks reader-math.js for markup
 * without them; the export keeps them (its page is not sanitised).
 *
 * UI copy comes from window.__KISSMARK_UI__ (DocumentUILocalization.swift,
 * windows/ui/bridge-shim.js), read when Crepe mounts, never at load time.
 */
(function (root) {
  "use strict";
  const NS = root.KissmarkReaderBlocks || (root.KissmarkReaderBlocks = {});

  const MERMAID = ["mermaid"];
  const MATH = ["math", "latex", "tex", "katex"];
  const STRICT_MATH = ["latex", "tex"];
  const CACHE_SIZE = 64;
  const CACHE_MAX_TEXT = 20000;
  const cache = new Map();

  /** "mermaid" | "math" | null for a code block's language name. */
  function blockKind(language) {
    const name = String(language || "").trim().toLowerCase();
    if (MERMAID.indexOf(name) !== -1) return "mermaid";
    if (MATH.indexOf(name) !== -1) return "math";
    return null;
  }

  /**
   * @param {string} language code block language
   * @param {string} source   code block text
   * @param {{annotation?: boolean}} [options] annotation: keep the TeX source in MathML (export)
   * @returns {{kind: "mermaid"|"math", html: string}|null}
   */
  function renderBlock(language, source, options) {
    const kind = blockKind(language);
    if (!kind || typeof source !== "string" || !source.trim()) return null;
    let html = null;
    try {
      if (kind === "mermaid" && typeof NS.renderMermaid === "function") {
        html = NS.renderMermaid(source);
      } else if (kind === "math" && typeof NS.renderMath === "function") {
        const name = String(language).trim().toLowerCase();
        html = NS.renderMath(source, {
          display: true,
          annotation: !!(options && options.annotation),
          strict: STRICT_MATH.indexOf(name) !== -1,
        });
      }
    } catch (_) {
      html = null;
    }
    return typeof html === "string" && html ? { kind: kind, html: html } : null;
  }

  /** Crepe `renderPreview(language, content, applyPreview)`: HTML string, or null to keep the code. */
  function renderPreview(language, content) {
    if (!blockKind(language)) return null;
    const key = String(language).trim().toLowerCase() + "\u0000" + content;
    if (cache.has(key)) {
      const hit = cache.get(key);
      cache.delete(key);
      cache.set(key, hit); // most recent last
      return hit;
    }
    const block = renderBlock(language, content, { annotation: false });
    const html = block ? '<div class="km-block-render km-block-render-' + block.kind + '">' + block.html + "</div>" : null;
    if (content.length <= CACHE_MAX_TEXT) {
      cache.set(key, html);
      if (cache.size > CACHE_SIZE) cache.delete(cache.keys().next().value);
    }
    return html;
  }

  function uiText(key) {
    const ui = root.__KISSMARK_UI__;
    const value = ui && ui.messages ? ui.messages[key] : undefined;
    return typeof value === "string" && value !== "" ? value : key;
  }

  NS.blockKind = blockKind;
  NS.renderBlock = renderBlock;
  NS.renderPreview = renderPreview;

  // Spread by entry.js into featureConfigs[CrepeFeature.CodeMirror]. The labels
  // are getters so they are read when Crepe mounts, after __KISSMARK_UI__ exists.
  // previewOnlyByDefault false: Crepe would otherwise fix each block's state to
  // the read-only flag of the moment it mounted (blocks mount lazily), so a mode
  // switch left a mix; reader.css hides the code in Read Mode instead.
  root.KissmarkCodePreview = {
    renderPreview: renderPreview,
    previewOnlyByDefault: false,
    previewToggleText: function (previewOnly) {
      return uiText(previewOnly ? "코드 펼치기" : "코드 접기");
    },
    get previewLabel() {
      return uiText("미리보기");
    },
  };
})(typeof globalThis !== "undefined" ? globalThis : this);
