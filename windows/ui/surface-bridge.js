// Port of Kissmark/Features/Document/SurfaceBridge.swift (no style, review, changes, terminate paths).
// Modes: "read" | "edit". View modes: "render" | "source".
const READY_TIMEOUT_SECONDS = 5;

export class SurfaceBridge {
  #commands; #onTextChange; #onError; #onReady;
  #isReady = false;
  #lastPushed = null; #lastMode = null; #lastViewMode = "render"; #lastInfo = null;
  #suppressNextPush = false;
  #pendingText = ""; #pendingMode = "read"; #pendingViewMode = "render"; #pendingInfo = null;

  constructor({ commands, onTextChange, onError, onReady }) {
    this.#commands = commands;
    this.#onTextChange = onTextChange;
    this.#onError = onError;
    this.#onReady = onReady;
  }

  get isReady() { return this.#isReady; }

  /** @param {"render"|"source"} viewMode the view the page boots in (`__kissmarkBoot.viewMode`) */
  didStartLoading(viewMode = "render") {
    this.#isReady = false;
    this.#lastPushed = null;
    this.#lastMode = null;
    this.#lastViewMode = viewMode;
    this.#lastInfo = null;
    this.#suppressNextPush = false;
  }

  update({ text, mode, viewMode }) {
    this.#pendingText = text;
    this.#pendingMode = mode;
    this.#pendingViewMode = viewMode;
    if (this.#isReady) this.#pushIfNeeded();
  }

  updateInfo(info) {
    this.#pendingInfo = info;
    if (this.#isReady) this.#pushIfNeeded();
  }

  receive(msg) {
    switch (msg.type) {
      case "ready":
        this.#isReady = true;
        this.#onError(null);
        if (msg.markdown != null) this.#lastPushed = msg.markdown;
        if (msg.mode != null) this.#lastMode = msg.mode;
        this.#pushIfNeeded();
        this.#onReady?.();
        break;
      case "change":
        if (this.#pendingMode !== "edit" && !msg.final) return;
        this.#lastPushed = msg.markdown;
        // A final change repeating the current text must not swallow the next real push.
        if (msg.markdown !== this.#pendingText) this.#suppressNextPush = true;
        this.#onTextChange(msg.markdown);
        break;
      case "error":
        this.#onError(msg.message);
        break;
    }
  }

  readyTimedOut() {
    if (this.#isReady) return;
    this.#onError(`편집기가 ${READY_TIMEOUT_SECONDS}초 안에 준비되지 않았습니다.`);
  }

  #pushIfNeeded() {
    if (this.#lastMode !== this.#pendingMode) {
      this.#lastMode = this.#pendingMode;
      this.#commands.setMode(this.#pendingMode);
    }
    if (this.#lastViewMode !== this.#pendingViewMode) {
      this.#lastViewMode = this.#pendingViewMode;
      this.#commands.setViewMode(this.#pendingViewMode);
    }
    const info = this.#pendingInfo == null ? null : JSON.stringify(this.#pendingInfo);
    if (info !== null && info !== this.#lastInfo) {
      this.#lastInfo = info; // a snapshot: the caller may mutate and resend the same object
      this.#commands.setDocumentInfo(this.#pendingInfo);
    }
    if (this.#suppressNextPush) {
      this.#suppressNextPush = false;
      return;
    }
    if (this.#lastPushed !== this.#pendingText) {
      this.#lastPushed = this.#pendingText;
      this.#commands.setMarkdown(this.#pendingText);
    }
  }
}
