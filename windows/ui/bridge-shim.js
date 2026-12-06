// Runs inside the editor frame before editor.bundle.js. It gives the unchanged
// bundle the WebKit contract it expects, backed by plain same-origin calls into
// the shell (parent). Synchronous on purpose: setMode("read") posts its final
// change before it returns, and the shell must see it by then.
(() => {
  const boot = parent.__kissmarkBoot ?? {};
  window.__KISSMARK_INITIAL_MODE__ = boot.mode === "read" ? "read" : "edit";
  window.__KISSMARK_INITIAL_VIEW__ = boot.viewMode === "source" ? "source" : "render";
  window.__KISSMARK_INITIAL_MARKDOWN__ = typeof boot.text === "string" ? boot.text : "";
  window.webkit = {
    messageHandlers: {
      kissmark: {
        postMessage: (m) => {
          try { parent.__kissmarkReceive(m); } catch (e) { console.error(e); }
        },
      },
    },
  };
  // A link press must never navigate the frame (EditorNavigationPolicy on the Mac).
  const stop = (e) => { if (e.target instanceof Element && e.target.closest("a[href]")) e.preventDefault(); };
  addEventListener("click", stop, true);
  addEventListener("auxclick", stop, true);
  // The default menu only where copy and paste need it.
  // Elsewhere it would offer Back and Refresh, which reload the shell and drop a Draft.
  addEventListener("contextmenu", (e) => {
    const t = e.target instanceof Element ? e.target : null;
    const editable = t && (t.isContentEditable || t.closest("input, textarea"));
    if (!editable && getSelection().isCollapsed) e.preventDefault();
  }, true);
})();
