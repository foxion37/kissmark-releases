// Port of Kissmark/Features/Document/SurfaceBridge.swift (without WebKit termination handling).
import { isReviewMessage } from "./review.js";
// Modes: "read" | "edit". View modes: "render" | "source".
import { formatNumber, t } from "./i18n.js";

export const READY_TIMEOUT_SECONDS = 5;
const NO_CHANGES = { enabled: false, baseline: "", notice: false }; // what a freshly loaded page shows

export class SurfaceBridge {
  #commands; #onTextChange; #onError; #onReady; #onReview; #onChangesSeen;
  #isReady = false;
  #lastPushed = null; #lastMode = null; #lastViewMode = "render"; #lastInfo = null;
  #suppressNextPush = false;
  #pendingText = ""; #pendingMode = "read"; #pendingViewMode = "render"; #pendingInfo = null;
  #lastStyle = null; #pendingStyle = null;
  #lastChanges = NO_CHANGES; #pendingChanges = NO_CHANGES;
  #pendingReview = null;

  constructor({ commands, onTextChange, onError, onReady, onReview, onChangesSeen }) {
    this.#commands = commands;
    this.#onTextChange = onTextChange;
    this.#onError = onError;
    this.#onReady = onReady;
    this.#onReview = onReview;
    this.#onChangesSeen = onChangesSeen;
  }

  get isReady() { return this.#isReady; }

  /** @param {"render"|"source"} viewMode the view the page boots in (`__kissmarkBoot.viewMode`) */
  didStartLoading(viewMode = "render") {
    this.#isReady = false;
    this.#lastPushed = null;
    this.#lastMode = null;
    this.#lastViewMode = viewMode;
    this.#lastInfo = null;
    this.#lastStyle = null;
    this.#lastChanges = NO_CHANGES;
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

  updateReview(review) {
    this.#pendingReview = review;
    if (this.#isReady) this.#commands.setReview?.(review);
  }

  // 변경 표시: a snapshot of { enabled, baseline, notice }, like `updateInfo`. It is sent when `enabled` flips (turning off
  // sends the current baseline too) and when the baseline or `notice` changes while on; a baseline change while staying
  // off is not sent. `notice` (the 지난번 본 뒤 바뀐 곳 card) only counts while on.
  updateChanges({ enabled, baseline, notice = false }) {
    this.#pendingChanges = { enabled: !!enabled, baseline, notice: !!enabled && !!notice };
    if (this.#isReady) this.#pushIfNeeded();
  }

  // The caller sends a fresh style snapshot. This path never touches text echo suppression.
  updateStyle(variables) {
    this.#pendingStyle = variables;
    if (this.#isReady) this.#pushStyle();
  }

  receive(msg) {
    switch (msg.type) {
      case "ready":
        this.#isReady = true;
        this.#onError(null);
        if (msg.markdown != null) this.#lastPushed = msg.markdown;
        if (msg.mode != null) this.#lastMode = msg.mode;
        this.#pushStyle();
        this.#pushIfNeeded();
        this.#commands.setReview?.(this.#pendingReview);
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
        console.error("editor error:", msg.message); // detail stays in the log; the UI gets localized text
        this.#onError(t("편집기 오류"));
        break;
      case "changesSeen": // 본 것으로 표시 on the 지난번 본 뒤 바뀐 곳 card
        if (this.#isReady && this.#pendingChanges.notice) this.#onChangesSeen?.();
        break;
      default:
        if (this.#isReady && isReviewMessage(msg)) this.#onReview?.(msg);
    }
  }

  readyTimedOut() {
    if (this.#isReady) return;
    this.#onError(t("편집기가 %lld초 안에 준비되지 않았습니다.", formatNumber(READY_TIMEOUT_SECONDS)));
  }

  #pushStyle() {
    const next = this.#pendingStyle;
    if (!next) return;
    const previous = this.#lastStyle ?? {};
    const removed = Object.keys(previous).filter((key) => !Object.hasOwn(next, key));
    const changed = Object.keys(next).filter((key) => previous[key] !== next[key]);
    if (!changed.length && !removed.length) return;
    const colorKey = (key) => key.startsWith("--km-theme-") || key.endsWith("-color");
    const crossfade = this.#lastStyle !== null && (changed.some(colorKey) || removed.some(colorKey));
    this.#lastStyle = next;
    this.#commands.setStyle(next, removed, crossfade);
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
    const c = this.#pendingChanges, l = this.#lastChanges;
    if (c.enabled !== l.enabled || (c.enabled && (c.baseline !== l.baseline || c.notice !== l.notice))) {
      this.#lastChanges = c;
      this.#commands.setChanges(c);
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
