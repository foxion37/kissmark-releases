// Draft startup helpers:
// 1) Keep body clicks while a Draft's editor frame is loading from blurring the title (newDocument)
//    or move focus to the end of the title field on body click (openRecovered).
// 2) Close any previous Document's Rust grant after the Draft is already live on screen,
//    still inside the same serial action before reloadTree so a late close never clears a newer grant.

/**
 * @param {{
 *   docEl: { classList: { toggle(name: string, force?: boolean): void } },
 *   mainEl: { addEventListener(type: string, fn: (e: any) => void): void },
 *   focusTitleAtEnd?: () => void,
 * }} deps
 */
export function createDraftLoadingGuard({ docEl, mainEl, focusTitleAtEnd }) {
  let mode = null; // null | "hold" | "focus-title"

  function set(next) {
    mode = next === "focus-title" ? "focus-title" : next ? "hold" : null;
    docEl.classList.toggle("draft-loading", mode !== null);
  }

  function onMouseDown(e) {
    if (!mode || e.target !== mainEl) return;
    e.preventDefault();
    if (mode === "focus-title" && e.button === 0) focusTitleAtEnd?.();
  }

  mainEl.addEventListener("mousedown", onMouseDown);
  return {
    get mode() { return mode; },
    set,
    onMouseDown,
  };
}

/**
 * Synchronously freezes an open editable Document into Read Mode when 새 문서 / Ctrl+N is requested.
 * Flushing to Read Mode synchronously captures everything typed before Ctrl+N while preventing any
 * typing after Ctrl+N from entering the previous Document even if the action queue is busy.
 * @param {{
 *   hasFolder: boolean,
 *   session: (object | null),
 *   getShellMode: () => string,
 *   setShellMode: (mode: string) => void,
 *   updateBridge: () => void,
 * }} deps
 * @returns {boolean}
 */
export function freezeEditorForDraft({ hasFolder, session, getShellMode, setShellMode, updateBridge }) {
  if (!hasFolder || !session || getShellMode() !== "edit") return false;
  setShellMode("read");
  updateBridge();
  return true;
}

/**
 * Handles a 새 문서 / Ctrl+N request: synchronously freezes any open editable Document into Read Mode,
 * then enqueues the serial new-document transition.
 * @param {{
 *   hasFolder: boolean,
 *   session: (object | null),
 *   getShellMode: () => string,
 *   setShellMode: (mode: string) => void,
 *   updateBridge: () => void,
 *   enqueue: () => Promise<void>,
 * }} deps
 * @returns {Promise<void>}
 */
export function requestNewDocument({ hasFolder, session, getShellMode, setShellMode, updateBridge, enqueue }) {
  freezeEditorForDraft({ hasFolder, session, getShellMode, setShellMode, updateBridge });
  return enqueue();
}

/**
 * Finishes a Draft transition inside the shell's serial queue after the Draft session, surface,
 * and title state are already active. Closes the previous file's grant before reloading the tree,
 * swallowing close errors so the new Draft and tree reload still complete.
 * @param {{
 *   hadFile: boolean,
 *   closeDocument: () => Promise<void>,
 *   reloadTree: (selected: string | null) => Promise<void>,
 *   onCloseError?: (err: unknown) => void,
 * }} deps
 */
export async function finishDraftStart({ hadFile, closeDocument, reloadTree, onCloseError = (e) => console.error(e) }) {
  if (hadFile) {
    try {
      await closeDocument();
    } catch (e) {
      onCloseError(e);
    }
  }
  await reloadTree(null);
}
