// Document surface host: the shared editor bundle in an iframe that loads a real
// URL (no srcdoc), so every load() gives a fresh Window. See bridge-shim.js.
const EDITOR_URL = "editor/editor.html";

import { isReviewMessage } from "./review.js";

export class Surface {
  /** Called with editor messages including ready, change, and review events. */
  onMessage = () => {};
  /** Optional: capture-phase keydown handler for every editor Window. */
  onKeyDown = null;
  #iframe;
  #retiringDocument = null;

  constructor(iframe) {
    this.#iframe = iframe;
    const forwardKey = (event) => this.onKeyDown?.(event);
    const captureKeys = () => iframe.contentWindow?.addEventListener("keydown", forwardKey, true);
    iframe.addEventListener("load", captureKeys);
    window.__kissmarkReceive = (m) => {
      // The shim calls through synchronously. Message literals carry their creating iframe's realm.
      // WindowProxy survives navigation, so check the realm and reject the outgoing Document during load.
      if (m?.type === "ready" || m?.type === "changesSeen" || isReviewMessage(m)) {
        const realmObject = iframe.contentWindow?.Object;
        if (!realmObject || !(m instanceof realmObject) || iframe.contentDocument === this.#retiringDocument) return;
        if (m.type === "ready") {
          this.#retiringDocument = null;
          // The editor can accept input before the iframe's load event.
          captureKeys();
        }
      }
      // Shown on ready or error, as DocumentSurfaceView does, so a dark theme never flashes white.
      if (m?.type === "ready" || m?.type === "error") iframe.style.opacity = "1";
      this.onMessage(m);
    };
  }

  /** @param {{text: string, mode: "read"|"edit", viewMode?: "render"|"source"}} init */
  load({ text, mode, viewMode }) {
    this.#retiringDocument = this.#iframe.contentDocument;
    window.__kissmarkBoot = { mode, text, viewMode };
    this.#iframe.style.opacity = "0";
    this.#iframe.src = EDITOR_URL;
  }

  // Keep the iframe box in place while its own viewport reflows at the new scale.
  setZoom(level) {
    const { style } = this.#iframe;
    style.width = `calc(100% / ${level})`;
    style.height = `calc((100% - var(--km-header-content-gap)) / ${level})`;
    style.transformOrigin = "top left";
    style.transform = level === 1 ? "none" : `scale(${level})`;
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
