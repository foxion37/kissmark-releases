/*
 * Kissmark export entry point. Loaded last, after export-core.js and the
 * writers. Both apps call only what is defined here:
 *
 *   KissmarkExport.convert(format, markdown, { title, remoteImages })
 *     format "docx" | "pptx" | "hwpx" → { fileName, extension, mime, base64 }
 *     format "pdf"                   → { fileName, extension, mime, html, remoteImages }
 *       (the app prints the HTML to PDF: WKWebView on macOS, WebView2 on Windows.
 *        The result's `remoteImages` says the document names an https image; the
 *        HTML loads it only when the option `remoteImages` is true)
 *   KissmarkExport.notionRequest(markdown, { title, parentPageId })
 *     → { title, create: <POST /v1/pages body>, append: [<children batch>, ...] }
 *   KissmarkExport.driveUpload(markdown, { title, folderId })
 *     → { boundary, contentType, base64 }  (multipart/related body that uploads
 *        the DOCX and asks Drive to convert it to a Google Doc)
 *
 * Everything returned is plain JSON so it crosses the WKWebView and WebView2
 * bridges unchanged.
 */
(function (root) {
  "use strict";
  const K = root.KissmarkExport;
  if (!K || !K.parseMarkdown) throw new Error("export-core.js must load before export.js");

  const FORMATS = {
    docx: { extension: "docx", mime: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" },
    pptx: { extension: "pptx", mime: "application/vnd.openxmlformats-officedocument.presentationml.presentation" },
    hwpx: { extension: "hwpx", mime: "application/hwp+zip" },
    pdf: { extension: "pdf", mime: "application/pdf" },
  };

  function writer(name) {
    const write = K.writers[name];
    if (typeof write !== "function") throw new Error("No writer for " + name);
    return write;
  }

  function convert(format, markdown, options) {
    const spec = FORMATS[format];
    if (!spec) throw new Error("Unknown export format: " + format);
    const opts = options || {};
    const doc = K.parseMarkdown(markdown, { title: opts.title });
    const fileName = K.safeFileName(opts.title || doc.title) + "." + spec.extension;
    if (format === "pdf") {
      const html = writer("html")(doc, opts);
      // Document text is escaped, so this only matches an image the writer emitted.
      return { fileName, extension: spec.extension, mime: spec.mime, html, remoteImages: /<img src="\s*https:/i.test(html) };
    }
    const bytes = writer(format)(doc, opts);
    return { fileName, extension: spec.extension, mime: spec.mime, base64: K.base64(bytes) };
  }

  function notionRequest(markdown, options) {
    const opts = options || {};
    const doc = K.parseMarkdown(markdown, { title: opts.title });
    const blocks = K.notion.blocks(doc);
    const batches = K.notion.batches(blocks);
    const parentPageId = K.notion.pageId(opts.parentPageId || "");
    if (!parentPageId) throw new Error("Notion page link or id is missing");
    return {
      title: doc.title,
      create: {
        parent: { page_id: parentPageId },
        properties: { title: { title: [{ type: "text", text: { content: doc.title.slice(0, 2000) } }] } },
        children: batches[0] || [],
      },
      append: batches.slice(1),
    };
  }

  function driveUpload(markdown, options) {
    const opts = options || {};
    const doc = K.parseMarkdown(markdown, { title: opts.title });
    const docx = writer("docx")(doc, opts);
    const metadata = { name: K.safeFileName(opts.title || doc.title), mimeType: "application/vnd.google-apps.document" };
    if (opts.folderId) metadata.parents = [opts.folderId];
    const boundary = "kissmark-" + Math.random().toString(36).slice(2) + Date.now().toString(36);
    const body = K.drive.multipart(metadata, docx, FORMATS.docx.mime, boundary);
    return { boundary, contentType: "multipart/related; boundary=" + boundary, base64: K.base64(body), name: metadata.name };
  }

  Object.assign(K, { formats: FORMATS, convert, notionRequest, driveUpload, version: 1 });
})(typeof globalThis !== "undefined" ? globalThis : this);
