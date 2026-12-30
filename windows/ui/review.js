// The shared editor owns the card and its marks. Rust owns the document ID and stored status.
import { sameSeen } from "./seen.js";
const EXPANSION_KEY = "kissmark.review.expanded";

export function isReviewMessage(message) {
  return typeof message?.type === "string" && message.type.startsWith("review");
}

export class Review {
  #ipc; #storage; #push; #enqueue; #onError; #formatDate;
  #current = null;
  #refreshing = false; // a refresh is queued or running
  #asking = Promise.resolve(); // settles once the last refresh's answer is applied; never rejects

  constructor({ ipc, storage, push, enqueue, onError, formatDate }) {
    this.#ipc = ipc;
    this.#storage = storage;
    this.#push = push;
    this.#enqueue = enqueue;
    this.#onError = onError;
    this.#formatDate = formatDate;
  }

  // `onOpened({ path, text, seen })`: called once this attach is the current one, with the text the reader last
  // acknowledged (`null`: none stored). Only a normal open passes it; a reattach of the open Document does not.
  open({ path, text }, { onOpened } = {}) {
    if (this.#current?.path !== path) this.clear();
    const current = { path, id: null, status: null, seen: null };
    this.#current = current;
    current.ready = this.#attach(current, text, onOpened);
    return current.ready;
  }

  async #attach(current, text, onOpened) {
    try {
      const { documentId, status, seen = null } = await this.#ipc.openReview(current.path, text);
      if (this.#current !== current) return;
      current.id = documentId;
      current.seen = seen;
      this.#publish(current, status);
      onOpened?.({ path: current.path, text, seen });
    } catch {
      if (this.#current !== current) return;
      this.clear();
      this.#onError("open");
    }
  }

  clear() {
    if (this.#current === null) return;
    this.#current = null;
    this.#push(null);
  }

  async addIncoming(path, snapshot, commit) {
    const current = this.#current;
    if (current?.path !== path || current.id === null) {
      await commit(null, "");
      return;
    }
    if (this.#refreshing) await this.#asking;
    try {
      const status = await commit(current.id, snapshot());
      if (this.#current === current && status) this.#publish(current, status);
    } catch {
      if (this.#current === current) this.#onError("save");
    }
  }

  // Stores `text` as what the reader last acknowledged, unless that is what is stored already. It joins the same
  // queue as the card's actions. Bookkeeping: a failure is not reported, and the next call tries again.
  markSeen(text) {
    const current = this.#current;
    if (!current) return;
    this.#enqueue(async () => {
      if (this.#current !== current) return;
      if (current.id === null) await current.ready;
      if (this.#current !== current || current.id === null || sameSeen(current.seen, text)) return;
      try {
        // `null`: a stale attach, nothing stored.
        if (await this.#ipc.reviewAction(current.id, { type: "seen", text })) current.seen = text;
      } catch { /* see above */ }
    });
  }

  // Shows the replies an agent wrote since the last status. Polled, so it joins the queue only when none waits there,
  // and a failure is silent: the next call tries again. The queue decides when it asks but does not wait for the answer:
  // a Ctrl+N meanwhile would get its Draft late and lose what is typed right after it (#130). The card's actions wait
  // for the answer instead, so an older status never replaces theirs.
  refresh() {
    const current = this.#current;
    if (!current || this.#refreshing) return;
    this.#refreshing = true;
    this.#enqueue(async () => { this.#asking = this.#ask(current); });
  }

  async #ask(current) {
    try {
      if (this.#current !== current || current.id === null) return; // an attach under way brings its own status
      const status = await this.#ipc.refreshReview(current.id);
      if (status && this.#current === current) this.#publish(current, status);
    } catch { /* see above */ } finally { this.#refreshing = false; }
  }

  // The reader's own save of `path`: stores `text` as seen at once, without the queue. A save made while leaving the
  // Document runs inside the queued job that switches Documents, so a queued `markSeen` would only run after the
  // switch and be dropped. The caller awaits this before it goes on. Failures are silent, like `markSeen`.
  async markSaved(path, text) {
    const current = this.#current;
    if (current?.path !== path) return;
    if (current.id === null) await current.ready;
    if (current.id === null || sameSeen(current.seen, text)) return;
    try {
      if (await this.#ipc.reviewAction(current.id, { type: "seen", text })) current.seen = text;
    } catch { /* bookkeeping */ }
  }

  receive(message, snapshot) {
    const current = this.#current;
    if (!current) return;
    const action = reviewAction(message, snapshot);
    if (!action) return;
    // Join the workspace queue at receipt. A same-file reattach may still be waiting for its Rust ID.
    this.#enqueue(async () => {
      if (this.#current !== current) return;
      if (current.id === null) await current.ready;
      if (this.#refreshing) await this.#asking;
      if (this.#current !== current) return;
      if (action.type === "expanded") {
        this.#storage.setItem(EXPANSION_KEY, String(action.expanded));
        this.#publish(current, current.status);
        return;
      }
      try {
        const status = await this.#ipc.reviewAction(current.id, action);
        if (action.type === "complete" && status) current.seen = action.text; // Rust stores it with the completion
        if (this.#current === current) this.#publish(current, status ?? current.status);
      } catch {
        if (this.#current !== current) return;
        this.#publish(current, current.status);
        this.#onError("save");
      }
    });
  }

  #publish(current, status) {
    current.status = status;
    const { points, completedAt } = status;
    this.#push({
      points: points.map((point) => ({ ...point, checked: point.checkedAt != null, checkedAt: seconds(point.checkedAt) })),
      completedAt: seconds(completedAt),
      completedLabel: completedAt == null ? null : this.#formatDate(completedAt),
      expanded: this.#storage.getItem(EXPANSION_KEY) !== "false",
      waiting: status.waiting === true, // an agent waits for this review
    });
  }
}

// Rust and the shell use milliseconds; the shared card takes Unix seconds like DocumentReview on Mac.
const seconds = (ms) => ms == null ? null : ms / 1000;

function reviewAction(message, snapshot) {
  if (message.type === "reviewExpanded") {
    return typeof message.expanded === "boolean" ? { type: "expanded", expanded: message.expanded } : null;
  }
  if (message.type === "reviewComplete") return { type: "complete", text: snapshot() };
  // 내 코멘트: Rust trims and bounds the texts and refuses an empty quote.
  if (message.type === "reviewAddUser") {
    const { quote, comment, heading = null } = message;
    const ok = typeof quote === "string" && typeof comment === "string" && (heading === null || typeof heading === "string");
    return ok ? { type: "addUser", quote, comment, heading } : null;
  }
  const { id } = message;
  if (!Number.isSafeInteger(id) || id <= 0) return null;
  switch (message.type) {
    case "reviewCheck": return { type: "check", id };
    case "reviewUncheck": return { type: "uncheck", id };
    case "reviewComment": return typeof message.comment === "string" ? { type: "comment", id, comment: message.comment } : null;
    case "reviewRemove": return { type: "remove", id }; // Rust removes only a point of source "user"
    case "reviewResolve": return typeof message.resolved === "boolean" ? { type: "resolve", id, resolved: message.resolved } : null;
    default: return null;
  }
}
