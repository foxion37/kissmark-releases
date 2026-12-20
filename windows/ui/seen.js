// 지난번 본 뒤 바뀐 곳: what the reader last acknowledged (`seen`, stored by Rust beside the review record) against the
// text on screen. The shell keeps only 변경 표시's on/off state and whether the card (`notice`) is pending; the
// baseline is the session's.

// Texts compare without a BOM, with LF only and without white space at the end of the file.
export const normalizeSeen = (text) => text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").trimEnd();
export const sameSeen = (a, b) => typeof a === "string" && typeof b === "string" && normalizeSeen(a) === normalizeSeen(b);

export class ChangeView {
  shows = false;  // 변경 표시 of the open Document; a newly opened Document starts off
  notice = false; // the 지난번 본 뒤 바뀐 곳 card is pending

  // Another Document, a Draft, a manual reload or no Document.
  reset() { this.shows = false; this.notice = false; }

  // A normal open, once Rust has answered with the stored `seen` for the `text` that was opened.
  // `reading`: that text is still on screen in Read Mode. `huge`: a source-only file, never tracked.
  // Returns { baseline } to show the changes since `seen`, { store } to record `text` as seen, or {}.
  opened({ seen, text, reading, huge = false }) {
    if (huge || sameSeen(seen, text)) return {};
    if (typeof seen === "string" && reading) {
      this.shows = true; this.notice = true;
      return { baseline: seen };
    }
    return { store: text };
  }

  // The file changed on disk while reading. Returns the baseline to carry: the pending one while a notice already
  // waits, else the text that was on screen (`shown`). The stored `seen` stays. `huge`: a source-only file is never
  // tracked, so it only moves the baseline: 변경 표시 stays as the reader left it and no notice is raised.
  reloadedOutside({ baseline, shown, huge = false }) {
    const next = this.notice ? baseline : shown;
    if (huge) return next;
    this.shows = true; this.notice = true;
    return next;
  }

  // 본 것으로 표시. The caller stores the text and makes it the baseline.
  acknowledged() { this.shows = false; this.notice = false; }
  // 검토 완료 (Rust stores the text as seen with it) and the start of 수정: the card goes, 변경 표시 stays as it is.
  completed() { this.notice = false; }
  editing() { this.notice = false; }
  // The manual 변경 표시 toggle changes neither the notice nor `seen`; the card follows `enabled`.
  toggle() { this.shows = !this.shows; }

  payload(session) {
    const enabled = this.shows && !!session;
    return { enabled, baseline: session?.changeBaseline ?? "", notice: enabled && this.notice };
  }
}
