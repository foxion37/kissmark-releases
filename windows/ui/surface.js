// Document surface host: the shared editor bundle in an iframe that loads a real
// URL (no srcdoc), so every load() gives a fresh Window. See bridge-shim.js.
const EDITOR_URL = "editor/editor.html";

export class Surface {
  /** Called with each editor message: {type:"ready"|"change"|"error"|"find"|"infoExpanded", ...}. */
  onMessage = () => {};
  /** Optional: capture-phase keydown handler, attached to every editor Window as it loads. */
  onKeyDown = null;
  #iframe;

  constructor(iframe) {
    this.#iframe = iframe;
    iframe.addEventListener("load", () => {
      iframe.contentWindow?.addEventListener("keydown", (e) => this.onKeyDown?.(e), true);
    });
    window.__kissmarkReceive = (m) => {
      // Shown on ready or error, as DocumentSurfaceView does, so a dark theme never flashes white.
      if (m?.type === "ready" || m?.type === "error") iframe.style.opacity = "1";
      this.onMessage(m);
    };
  }

  /** @param {{text: string, mode: "read"|"edit", viewMode?: "render"|"source"}} init */
  load({ text, mode, viewMode }) {
    window.__kissmarkBoot = { mode, text, viewMode };
    this.#iframe.style.opacity = "0";
    this.#iframe.src = EDITOR_URL;
  }

  /** After 수정 the focus is still on the shell: move it into the editor frame. */
  focus() {
    this.#iframe.contentWindow?.focus();
    this.editor?.focus?.();
  }

  /** @returns {object | null} window.KissmarkEditor of the current frame */
  get editor() {
    return this.#iframe.contentWindow?.KissmarkEditor ?? null;
  }
}
