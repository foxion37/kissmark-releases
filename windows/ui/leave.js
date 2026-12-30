// Leaving the open Document: the 저장 / 저장 안 함 / 취소 and 다시 시도 / 변경 내용 버리고 닫기 / 취소 decisions,
// the window close and the launch recovery offer. No DOM: every collaborator comes in through `createLeave`.
import { t } from "./i18n.js";

/**
 * @param {{
 *   session: () => (object | null),            // the open DocumentSession
 *   folder: () => (object | null),             // the open Folder (the offer needs one)
 *   dialog: { ask(o: object): Promise<string>, cancel(value: string): void },
 *   ipc: { deleteDraftRecovery(id: string): Promise<void> },
 *   notice: (text: string) => void,
 *   refresh: () => void,                       // the bar and info follow the session
 *   updateEditor: () => void,                  // the editor shows the session's text
 *   flushPendingComposition?: () => Promise<boolean>, // commits any open post-save IME composition before leaving
 *   flushTitle?: () => void,                   // commits any uncommitted Draft title before commit()
 *   captureTitle?: () => unknown,              // remembers the Draft title field value before an async discard
 *   syncTitle?: (snap: unknown) => void,       // syncs the title field to the session if the user did not edit it since captureTitle()
 *   beginDraftSave?: () => unknown,            // starts tracking an in-flight Draft save
 *   finishDraftSave?: (save: unknown, ok: boolean) => Promise<boolean>, // settles Draft title after save succeeds or fails
 *   shouldBlockLeave?: () => boolean,          // true when this queued leave predates a post-save rename failure
 *   failReasons: Record<string, string>,       // saveError -> text for the failed-write dialog
 *   openRecovered: (leftover: object) => Promise<void>,
 *   settle: () => Promise<void>,               // pending settings writes, before the window goes
 *   destroy: () => Promise<void>,
 *   serial: (fn: () => Promise<void>) => () => Promise<void>,  // the shell's action queue
 * }} d
 * @returns {{ leave(): Promise<boolean>, offerRecovery(): Promise<void>, closeWindow(): Promise<void>,
 *   requestClose(e: { preventDefault(): void }): void, leftovers: object[] }}
 */
export function createLeave(d) {
  let closing = false;
  let closeQueued = false; // a second X while the first is still being handled does not raise the dialog again
  let offering = false;    // the recovery offer is up: a close request answers it with "later"

  // Leaves the open Document through the one commit path; false = the user kept it open (취소) or it could not be left.
  // A Draft with text asks 저장 / 저장 안 함 / 취소; a failed write asks 다시 시도 / 변경 내용 버리고 닫기 / 취소.
  async function leave() {
    if (d.shouldBlockLeave?.()) return false;
    if (!d.session()) return true;
    const flushed = d.flushPendingComposition?.();
    if (flushed && !(await flushed)) {
      d.refresh();
      return false;
    }
    const session = d.session(); // after the flush: its rename replaces the session
    d.flushTitle?.();
    const done = await session.commit();
    d.refresh(); // the bar follows the session: never 저장 on a read-only editor
    if (done) {
      if (session.path === null) await session.discard(); // an empty Draft: no recovery file may outlive it
      return true;
    }
    return session.path === null ? draftDecision(session) : escapeFailure(session, () => session.commit());
  }

  async function saveWithTitleSync(session, saveFn) {
    const wasDraft = session.path === null;
    if (wasDraft) d.flushTitle?.();
    const save = wasDraft ? (d.beginDraftSave ? d.beginDraftSave() : d.captureTitle?.()) : null;
    const ok = await saveFn();
    if (!wasDraft) return ok ? "saved" : "failed";
    if (d.finishDraftSave) {
      const synced = await d.finishDraftSave(save, ok);
      if (!ok) return "failed";
      if (!synced) return "stay";
      const flushed = d.flushPendingComposition?.();
      if (flushed && !(await flushed)) return "stay";
      return "saved";
    }
    if (!ok) return "failed";
    d.syncTitle?.(save);
    return "saved";
  }

  async function draftDecision(session) {
    const a = await d.dialog.ask({
      title: t("새 문서를 저장할까요?"), body: t("저장하지 않으면 새 문서의 내용이 사라집니다."),
      buttons: [{ label: t("저장"), value: "save" }, { label: t("저장 안 함"), value: "discard", danger: true }, { label: t("취소"), value: "cancel" }],
      escape: "cancel",
    });
    if (a === "discard") { await discarded(session); return true; }
    if (a !== "save") return false;
    const saveDraft = () => saveWithTitleSync(session, () => session.save());
    const result = await saveDraft();
    if (result === "saved") { d.refresh(); return true; }
    if (result === "stay") { d.refresh(); return false; }
    return escapeFailure(session, saveDraft);
  }

  // After a discard the editor must show what the session holds: an action that then aborts (picker cancelled, read
  // failed) leaves the user on this Document, and the editor would otherwise keep the discarded text on screen.
  async function discarded(session) {
    const wasDraft = session.path === null;
    const titleSnap = wasDraft ? d.captureTitle?.() : null;
    await session.discard();
    d.updateEditor();
    if (wasDraft) d.syncTitle?.(titleSnap);
    d.refresh();
  }

  // The session is back in Edit Mode with its text; stay here until the user picks. Cancel keeps everything.
  async function escapeFailure(session, retry) {
    for (;;) {
      d.refresh();
      const a = await d.dialog.ask({
        title: t("문서를 저장하지 못했습니다"),
        body: d.failReasons[session.saveError] ?? t("파일이 읽기 전용이거나 다른 프로그램이 사용 중일 수 있습니다."),
        buttons: [{ label: t("다시 시도"), value: "retry" }, { label: t("변경 내용 버리고 닫기"), value: "discard", danger: true }, { label: t("취소"), value: "cancel" }],
        escape: "cancel",
      });
      if (a === "discard") { await discarded(session); return true; }
      if (a !== "retry") return false;
      const result = await retry();
      if (result === "saved" || result === true) { d.refresh(); return true; }
      if (result === "stay") { d.refresh(); return false; }
    }
  }

  const self = {
    leave,
    // The launch offers each leftover recovery file; later ones wait until the Draft opened from the previous one is
    // resolved. A leftover leaves the queue only when it is opened or discarded: 취소 on the Draft decision before
    // 열기, or a close ("later"), keeps it for the next offer.
    async offerRecovery() {
      while (self.leftovers.length && d.folder() && !closing) {
        const session = d.session();
        if (session && !(session.path !== null && !session.isDirty && !session.saveError)) return;
        const r = self.leftovers[0];
        offering = true;
        const a = await d.dialog.ask({
          title: t("복구할 문서가 있습니다"),
          body: r.originalPath ? t("저장되지 않은 채 남은 내용입니다. 원래 문서: %@", r.originalPath) : t("저장되지 않은 채 남은 새 문서의 내용입니다."),
          buttons: [{ label: t("열기"), value: "open" }, { label: t("버리기"), value: "discard", danger: true }],
        }).finally(() => { offering = false; }); // no Escape: the file goes only on 버리기, or stays for the next launch
        const drop = () => { if (self.leftovers[0] === r) self.leftovers.shift(); };
        if (a === "discard") {
          try { await d.ipc.deleteDraftRecovery(r.id); } catch { d.notice(t("복구 파일을 지우지 못했습니다.")); }
          drop();
        } else if (a === "open") {
          if (!(await leave())) return;
          // The Draft may already be open on this file when openRecovered throws: never offer it a second time.
          try { await d.openRecovered(r); } finally { drop(); }
        } else return;
      }
    },

    // Close (X, Alt+F4): leave() commits first and asks only when something cannot be written; then destroy. With
    // nothing pending it closes at once. An unexpected error closes the window.
    async closeWindow() {
      if (closing) return;
      let ok = true;
      try { ok = await leave(); } catch (e) { console.error(e); }
      if (!ok) return;
      closing = true;
      await d.settle();
      await d.destroy();
    },

    // A close during the launch recovery offer answers it with "later": the leftover files stay for the next launch.
    requestClose(e) {
      e.preventDefault();
      if (offering) { self.leftovers = []; d.dialog.cancel("later"); }
      if (closeQueued) return;
      closeQueued = true;
      d.serial(self.closeWindow)().finally(() => { closeQueued = false; });
    },

    leftovers: [],
  };
  return self;
}
