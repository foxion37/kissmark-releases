// The shared editor owns the card and its marks. Rust owns the document ID and stored status.
const EXPANSION_KEY = "kissmark.review.expanded";

export function isReviewMessage(message) {
  return typeof message?.type === "string" && message.type.startsWith("review");
}

export class Review {
  #ipc; #storage; #push; #enqueue; #onError; #formatDate;
  #current = null;

  constructor({ ipc, storage, push, enqueue, onError, formatDate }) {
    this.#ipc = ipc;
    this.#storage = storage;
    this.#push = push;
    this.#enqueue = enqueue;
    this.#onError = onError;
    this.#formatDate = formatDate;
  }

  open({ path, text }) {
    if (this.#current?.path !== path) this.clear();
    const current = { path, id: null, status: null };
    this.#current = current;
    current.ready = this.#attach(current, text);
    return current.ready;
  }

  async #attach(current, text) {
    try {
      const { documentId, status } = await this.#ipc.openReview(current.path, text);
      if (this.#current !== current) return;
      current.id = documentId;
      this.#publish(current, status);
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
    try {
      const status = await commit(current.id, snapshot());
      if (this.#current === current && status) this.#publish(current, status);
    } catch {
      if (this.#current === current) this.#onError("save");
    }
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
      if (this.#current !== current) return;
      if (action.type === "expanded") {
        this.#storage.setItem(EXPANSION_KEY, String(action.expanded));
        this.#publish(current, current.status);
        return;
      }
      try {
        const status = await this.#ipc.reviewAction(current.id, action);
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
  const { id } = message;
  if (!Number.isSafeInteger(id) || id <= 0) return null;
  switch (message.type) {
    case "reviewCheck": return { type: "check", id };
    case "reviewUncheck": return { type: "uncheck", id };
    case "reviewComment": return typeof message.comment === "string" ? { type: "comment", id, comment: message.comment } : null;
    default: return null;
  }
}
