// Serialized shell action queue and title synchronization / rename flow for the open Document / Draft.
// No DOM: every collaborator comes in through `createActionQueue` and `createTitleFlow`.
import { t } from "./i18n.js";
import { renameErrorText } from "./notices.js";

/**
 * One serial queue for every action that can leave or replace the open Document.
 * Records the `failureSeq` when each action is enqueued so a leave that was already queued before a post-save
 * rename failure can be stopped, while a fresh request made after the failure runs normally.
 */
export function createActionQueue({ onSettled = () => {}, onError = (e) => console.error(e) } = {}) {
  let queue = Promise.resolve();
  let failureSeq = 0;
  let currentEnqueuedSeq = null;
  return {
    get queue() { return queue; },
    markFailure() { failureSeq++; },
    isStaleAfterFailure() { return currentEnqueuedSeq !== null && currentEnqueuedSeq < failureSeq; },
    serial(fn) {
      return (...args) => {
        const enqueuedAt = failureSeq;
        queue = queue
          .then(async () => {
            currentEnqueuedSeq = enqueuedAt;
            try { return await fn(...args); }
            finally { currentEnqueuedSeq = null; }
          })
          .then(() => onSettled())
          .catch(onError);
        return queue;
      };
    },
    // Waits for what is queued without joining the queue.
    afterQueue(fn) {
      return async (...args) => { await queue; return fn(...args); };
    },
  };
}

/**
 * @param {{
 *   session: () => (object | null),
 *   bar: () => {
 *     titleValue(): string,
 *     hasEditedTitle(): boolean,
 *     isComposing(): boolean,
 *     pendingTitle(): (string | null),
 *     syncTitle(text: string, expected?: (string | null)): void,
 *   },
 *   leave: () => Promise<boolean>,
 *   renameFile: (proposed: string) => Promise<void>, // performs renameDocument + session/settings/review/tree updates
 *   notice: (text: string) => void,
 *   failureText: () => string,
 *   refresh: () => void,
 *   render: () => void,
 *   resumeEdit: () => void,
 *   onTitleFailure?: () => void,
 *   serial: (fn: (...a: any[]) => Promise<any>) => (...a: any[]) => Promise<any>,
 * }} d
 */
export function createTitleFlow(d) {
  let shownDoc = 0;   // bumped when a different Document (or Draft) replaces the open one; not on rename or a Draft save
  let activeSave = null; // { session, doc, startValue, hasCommitted, committedValue } while a Draft save is in progress
  // { doc, startValue, value } when a Draft save succeeded while IME composition was still open. `value` is null until the
  // composition is committed; then it waits here for whichever queued action runs first (a leave, a save or its own rename).
  let pendingComp = null;

  function nextDoc() {
    shownDoc++;
    if (activeSave && activeSave.doc !== shownDoc) activeSave = null;
    if (pendingComp && pendingComp.doc !== shownDoc) pendingComp = null;
    return shownDoc;
  }

  // Applies an uncommitted Draft title from the title field before saving or leaving, so shortcuts (Ctrl+S, Ctrl+N,
  // Alt+F4, ...) that do not blur the field still keep the typed title and a later blur does not queue a second rename.
  function flushDraftTitle() {
    const session = d.session();
    if (!session || session.path !== null) return;
    const bar = d.bar();
    const pending = bar.pendingTitle();
    if (pending === null) return;
    session.setDraftTitle(pending);
    bar.syncTitle(session.title, pending);
  }

  // Snapshots a Draft's title field before an async discard.
  function captureDraftTitle() {
    const session = d.session();
    if (!session || session.path !== null) return null;
    return { session, doc: shownDoc, value: d.bar().titleValue() };
  }

  function syncDraftTitle(snap) {
    const session = d.session();
    if (!snap || session !== snap.session || shownDoc !== snap.doc) return;
    d.bar().syncTitle(session.title, snap.value);
  }

  // Starts tracking a Draft save (covers createDocument, recovery deletion, and any post-save rename).
  function beginDraftSave() {
    const session = d.session();
    if (!session || session.path !== null) return null;
    activeSave = { session, doc: shownDoc, startValue: d.bar().titleValue(), hasCommitted: false, committedValue: null };
    return activeSave;
  }

  // Records every blur (including reverting back to the baseline value) while a Draft save is in flight,
  // and synchronously commits a Draft's title on blur when no save is in flight so it never depends on queue order.
  function onTitleBlur(value, doc) {
    if (activeSave && String(doc) === String(activeSave.doc)) {
      activeSave.hasCommitted = true;
      activeSave.committedValue = value;
      d.bar().syncTitle(value);
      return false;
    }
    if (pendingComp && String(doc) === String(pendingComp.doc) && shownDoc === pendingComp.doc) {
      return onCompositionEnd(value, doc);
    }
    const session = d.session();
    if (session?.path === null && String(doc) === String(shownDoc)) {
      session.setDraftTitle(value);
      d.bar().syncTitle(session.title);
    }
    return false;
  }

  // The title the field shows: while a Draft save runs, the last confirmed title rather than the initial save name, and
  // a title committed after the save while its rename still waits.
  function shownTitle() {
    if (activeSave && activeSave.doc === shownDoc) {
      return activeSave.hasCommitted ? activeSave.committedValue : activeSave.startValue;
    }
    if (pendingComp?.doc === shownDoc && pendingComp.value !== null) return pendingComp.value;
    return d.session()?.title ?? "";
  }

  async function renameSavedFile(proposed) {
    try {
      await d.renameFile(proposed);
      return true;
    } catch (e) {
      d.notice(t("이름을 바꾸지 못했습니다. %@", renameErrorText(e?.code)));
      return false;
    }
  }

  function readCommittedValue(save) {
    const bar = d.bar();
    if (bar.hasEditedTitle()) return bar.titleValue();
    return save.hasCommitted ? save.committedValue : bar.titleValue();
  }

  // Finishes a Draft save (both success and failure).
  // - On failure: persists any title typed/blurred during the failed save into the Draft session before refresh/retry.
  // - On success: applies any non-composing title committed during the save (and during any follow-up rename) once,
  //   returning false and marking a title failure if renaming the saved file fails.
  async function finishDraftSave(save, ok = true) {
    const bar = d.bar();
    const clear = () => { if (activeSave === save) activeSave = null; };
    if (!save || shownDoc !== save.doc || !d.session()) { clear(); return ok; }

    if (!ok) {
      const session = d.session();
      if (session === save.session && session.path === null) {
        if (bar.isComposing()) {
          if (save.hasCommitted && save.committedValue !== save.startValue) {
            session.setDraftTitle(save.committedValue);
          }
          bar.syncTitle(session.title);
        } else {
          const finalVal = readCommittedValue(save);
          if (finalVal !== save.startValue) {
            session.setDraftTitle(finalVal);
            bar.syncTitle(session.title, bar.hasEditedTitle() ? finalVal : null);
          } else if (save.hasCommitted) {
            bar.syncTitle(session.title, bar.hasEditedTitle() ? finalVal : null);
          }
        }
      }
      clear();
      return false;
    }

    if (d.session() !== save.session || d.session().path === null) { clear(); return true; }

    for (;;) {
      const session = d.session();
      if (!session || shownDoc !== save.doc) { clear(); return true; }
      if (bar.isComposing()) {
        bar.syncTitle(session.title, save.startValue);
        pendingComp = { doc: save.doc, startValue: save.startValue, value: null };
        clear();
        return true;
      }
      const currentVal = readCommittedValue(save);
      if (currentVal === save.startValue) {
        bar.syncTitle(session.title, bar.hasEditedTitle() ? save.startValue : null);
        clear();
        return true;
      }
      const proposed = currentVal.trim();
      if (!proposed || proposed === session.title) {
        bar.syncTitle(session.title, bar.hasEditedTitle() ? currentVal : null);
        clear();
        return true;
      }
      save.startValue = currentVal;
      save.hasCommitted = false;
      save.committedValue = null;
      const renamed = await renameSavedFile(proposed);
      if (!renamed) {
        d.onTitleFailure?.();
        if (shownDoc === save.doc && d.session()) {
          bar.syncTitle(d.session().title, bar.hasEditedTitle() ? currentVal : null);
        }
        clear();
        return false;
      }
      if (shownDoc === save.doc && d.session()) {
        bar.syncTitle(d.session().title, bar.hasEditedTitle() ? currentVal : null);
      }
      // Loop in case the user typed/blurred another title while renameSavedFile was in flight.
    }
  }

  async function applyPostSaveComposition(comp, initialValue) {
    const bar = d.bar();
    let value = initialValue;
    for (;;) {
      const session = d.session();
      if (!session || session.path === null || shownDoc !== comp.doc) return true;
      if (value === comp.startValue) {
        bar.syncTitle(session.title, value);
        return true;
      }
      const proposed = value.trim();
      if (!proposed || proposed === session.title) {
        bar.syncTitle(session.title, value);
        return true;
      }
      const wasEditing = session.mode === "edit";
      if (wasEditing && !(await d.leave())) return false;
      comp.startValue = value;
      const beforeRename = bar.titleValue();
      const renamed = await renameSavedFile(proposed);
      if (!renamed) {
        d.onTitleFailure?.();
        if (wasEditing && shownDoc === comp.doc && d.session()) d.resumeEdit();
        if (shownDoc === comp.doc && d.session()) {
          bar.syncTitle(d.session().title, bar.hasEditedTitle() ? beforeRename : null);
        }
        return false;
      }
      if (wasEditing) d.resumeEdit();
      if (shownDoc !== comp.doc || !d.session()) return true;
      const nextValue = bar.titleValue();
      if ((bar.hasEditedTitle() || bar.isComposing()) && nextValue !== beforeRename) {
        value = nextValue;
        continue;
      }
      bar.syncTitle(d.session().title, bar.hasEditedTitle() ? beforeRename : null);
      return true;
    }
  }

  // Takes the waiting title. What the user typed after the commit wins over it.
  function takePendingValue(comp) {
    pendingComp = null;
    const bar = d.bar();
    return comp.value === null || (bar.hasEditedTitle() && !bar.isComposing()) ? bar.titleValue() : comp.value;
  }

  const queuedPostSaveComposition = d.serial(async (comp) => {
    if (pendingComp !== comp) return; // an action queued earlier applied it, or the Document is gone
    await applyPostSaveComposition(comp, takePendingValue(comp));
    d.render();
  });

  function onCompositionEnd(value, doc) {
    if (!pendingComp || String(doc) !== String(pendingComp.doc) || shownDoc !== pendingComp.doc) return false;
    const comp = pendingComp;
    const session = d.session();
    if (!session || session.path === null) { pendingComp = null; return false; }
    const proposed = value.trim();
    const queued = comp.value !== null;
    if (!proposed && queued) { d.bar().syncTitle(comp.value, value); return true; } // blank keeps the committed title
    if (value === comp.startValue || !proposed || proposed === session.title) {
      pendingComp = null;
      d.bar().syncTitle(session.title, value);
      return true;
    }
    comp.value = value;
    d.bar().syncTitle(value);
    if (!queued) queuedPostSaveComposition(comp);
    return true;
  }

  function flushPendingComposition() {
    if (!pendingComp || shownDoc !== pendingComp.doc) { pendingComp = null; return null; }
    const comp = pendingComp;
    const bar = d.bar();
    if (bar.isComposing()) {
      pendingComp = null; // the compositionend this raises must not queue a rename of its own
      bar.endComposition?.();
      return applyPostSaveComposition(comp, bar.titleValue());
    }
    return applyPostSaveComposition(comp, takePendingValue(comp));
  }

  // Saves the open Document (flushing & finalizing Draft title). Returns true when save and any post-save rename succeeded.
  async function saveActive() {
    if (!d.session()) return false;
    if (pendingComp && !d.bar().isComposing() && !(await flushPendingComposition())) return false;
    const session = d.session(); // after the flush: its rename replaces the session
    flushDraftTitle();
    const save = beginDraftSave();
    const ok = await session.save();
    if (!ok) d.notice(d.failureText());
    if (!save) return ok;
    return await finishDraftSave(save, ok);
  }

  // 저장 returns to Read Mode through commit(); a failed write has already put the editor back in Edit Mode.
  async function doSave() {
    if (!d.session()) return;
    await saveActive();
    d.render();
  }

  async function rename(value, doc = null) {
    const session = d.session();
    if (!session || session.path === null) return;
    if (doc != null && String(doc) !== String(shownDoc)) return;
    const proposed = value.trim();
    if (!proposed || proposed === session.title) { d.refresh(); return; }
    const wasEditing = session.mode === "edit";
    if (!(await d.leave())) return;
    await renameSavedFile(proposed);
    if (wasEditing) d.resumeEdit();
    d.render();
  }

  const queuedRename = d.serial(rename);
  function onBlurRename(value, doc) {
    // Draft blurs are handled synchronously by onTitleBlur (either into activeSave or directly into session.title);
    // never queue a duplicate rename for a Draft.
    if (activeSave && String(doc) === String(activeSave.doc)) return Promise.resolve();
    if (d.session()?.path === null && String(doc) === String(shownDoc)) return Promise.resolve();
    return queuedRename(value, doc);
  }

  return {
    get shownDoc() { return shownDoc; },
    shownTitle,
    nextDoc,
    flushDraftTitle,
    captureDraftTitle,
    syncDraftTitle,
    beginDraftSave,
    onTitleBlur,
    onCompositionEnd,
    hasPendingComposition: () => pendingComp !== null && pendingComp.doc === shownDoc,
    flushPendingComposition,
    finishDraftSave,
    saveActive,
    doSave,
    rename,
    onBlurRename,
  };
}
