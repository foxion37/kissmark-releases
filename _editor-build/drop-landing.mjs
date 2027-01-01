// Text dragged in from another app, dropped where the page has no editable text: the empty space around the
// blocks, or a code block's toolbar, padding and line numbers. The browser refuses such a drop without a word,
// so it is handed to the nearest editable place instead. The same goes for `dragover`, which draws the editors'
// own drop marks there.

const clamp = (value, low, high) => Math.min(Math.max(value, low), Math.max(low, high));

/** Where a drop at (x, y) over `target` goes, or null when the browser already handles it. */
function landing(target, x, y, documentBody) {
  if (!(target instanceof Element) || target.isContentEditable || target.closest("input, textarea")) return null;
  const block = target.closest(".milkdown-code-block");
  const code = block?.querySelector(".cm-content");
  if (code?.getClientRects().length) {
    const box = code.getBoundingClientRect();
    return { element: code, x: clamp(x, box.left + 1, box.right - 1), y: clamp(y, box.top + 1, box.bottom - 1) };
  }
  // Beside a code block that shows only its preview, or after the last block. The drop goes to the block edge
  // whose left or right end is nearest, so point at the left end: from further in, a table cell would be nearer.
  const near = block ?? [...documentBody.children].findLast((child) => child.offsetHeight > 0) ?? documentBody;
  const box = near.getBoundingClientRect();
  // Beside the text, in a page margin: the editor picks the nearest line itself, and finds none outside its box.
  if (!block && y <= box.bottom) {
    const own = documentBody.getBoundingClientRect();
    return { element: documentBody, x: clamp(x, own.left + 1, own.right - 1), y };
  }
  // The empty paragraph Crepe keeps at the end stays last; text after it would save it as a `<br />`.
  const blank = near.localName === "p" && !near.textContent && !near.querySelector("img");
  return { element: documentBody, x: box.left + 1, y: blank ? box.top + 1 : clamp(y, box.top + 1, box.bottom - 1) };
}

/**
 * @param {HTMLElement} root the element the document is mounted in; the whole page is watched, since a drop
 *   beside the text can land on the page around it
 * @param {() => HTMLElement | null} editableBody ProseMirror's element, or null while the Document is locked
 */
export function landDropsNearby(root, editableBody) {
  const page = root.ownerDocument;
  /** A drag that began in this page moves its own content; its editor decides. */
  let fromPage = false;
  /** The element last shown a `dragover` it would not have had. */
  let shown = null;
  /** True while an event of ours passes `root` on its way to that element. */
  let sending = false;
  window.addEventListener("dragstart", (event) => {
    fromPage = true;
    // A cancelled dragstart (Crepe's table cancels its own) starts no drag, so no dragend follows.
    setTimeout(() => { if (event.defaultPrevented) fromPage = false; });
  }, true);
  for (const type of ["dragend", "pointerdown"]) window.addEventListener(type, () => { fromPage = false; }, true);

  const send = (type, event, { element, x, y }) => {
    sending = true;
    try {
      element.dispatchEvent(
        new DragEvent(type, { bubbles: false, cancelable: true, dataTransfer: event.dataTransfer, clientX: x, clientY: y })
      );
    } finally {
      sending = false;
    }
  };
  const leave = (event, next = null) => {
    if (shown && shown !== next) send("dragleave", event, { element: shown, x: event.clientX, y: event.clientY });
    shown = next;
  };

  const forward = (event) => {
    if (sending) return;
    const types = event.dataTransfer?.types ?? [];
    const body = !fromPage && !types.includes("Files") && types.some((type) => type.startsWith("text/")) ? editableBody() : null;
    // A move may take its source element away, and the dragend with it.
    if (event.type === "drop") fromPage = false;
    const place = body && landing(event.target, event.clientX, event.clientY, body);
    leave(event, place?.element);
    if (!place) return;
    event.preventDefault();
    event.stopPropagation();
    event.dataTransfer.dropEffect = "copy";
    // WebKit takes the answer from `dragenter` alone when the pointer has just reached an element.
    if (event.type !== "dragenter") send(event.type, event, place);
    if (event.type === "drop") shown = null;
  };
  for (const type of ["dragenter", "dragover", "drop"]) page.addEventListener(type, forward, true);
  // Leaving the page, not just one element for another.
  page.addEventListener("dragleave", (event) => { if (!sending && !page.documentElement.contains(event.relatedTarget)) leave(event); }, true);
}
