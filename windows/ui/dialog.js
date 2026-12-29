// In-app modal dialog, the pattern of the 문서 검색 sheet: #app is inert while it is up, the focus stays on
// its buttons, Escape picks `escape`. Real DOM only (no Node test); CDP checks on Windows drive it.
export const mk = (tag, cls, parent) => { const e = document.createElement(tag); if (cls) e.className = cls; parent?.append(e); return e; };

export function buildDialog(app) {
  const el = mk("div", "");
  el.id = "dialog";
  el.hidden = true;
  const panel = mk("div", "km-dialog", el);
  panel.setAttribute("role", "alertdialog");
  panel.setAttribute("aria-modal", "true");
  const head = mk("h2", "", panel);
  head.id = "dialog-title";
  const text = mk("p", "", panel);
  text.id = "dialog-body";
  panel.setAttribute("aria-labelledby", head.id);
  panel.setAttribute("aria-describedby", text.id);
  const actions = mk("div", "km-dialog-actions", panel);
  let finish = null;
  let escape = null;

  return {
    el,
    get isOpen() { return finish !== null; },
    /**
     * Resolves with the `value` of the pressed button, or `escape` for Escape (null: Escape does nothing).
     * `buttons`: [{ label, value, danger? }]; the first one has the focus.
     */
    ask({ title, body = "", buttons, escape: esc = null }) {
      return new Promise((resolve) => {
        const opener = document.activeElement;
        head.textContent = title;
        text.textContent = body;
        text.hidden = !body;
        escape = esc;
        const nodes = buttons.map((b) => {
          const n = mk("button", b.danger ? "km-action danger" : "km-action");
          n.type = "button";
          n.textContent = b.label;
          n.addEventListener("click", () => close(b.value));
          return n;
        });
        actions.replaceChildren(...nodes);
        const wasInert = app.inert; // stacked on the 문서 검색 sheet: the shell stays inert after this closes
        finish = (v) => { finish = null; el.hidden = true; app.inert = wasInert; if (opener?.isConnected) opener.focus(); resolve(v); };
        const close = (v) => finish?.(v);
        app.inert = true;
        el.hidden = false;
        nodes[0].focus();
      });
    },
    /** Answers the open dialog with `value` from outside (a window close during the recovery offer). */
    cancel(value) { finish?.(value); },
    /** The shell's key handler hands every key to this while the dialog is open. */
    handleKey(e) {
      if (e.key === "Escape" && !e.isComposing) {
        e.preventDefault();
        if (escape !== null) finish?.(escape);
      } else if (e.key === "Tab") {
        e.preventDefault(); // the focus cycles over the buttons only
        const n = [...actions.children];
        const at = n.indexOf(document.activeElement);
        n[at < 0 ? 0 : (at + (e.shiftKey ? -1 : 1) + n.length) % n.length].focus();
      }
    },
  };
}
