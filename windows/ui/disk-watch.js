// Port of FolderBrowserWorkspace.checkDiskChange (Kissmark/Features/FolderBrowser/FolderBrowserWorkspace.swift):
// the open Document's file is polled, so an outside write (an agent rewriting the file) shows without Ctrl+R.
export const DISK_POLL_MS = 1000;

// The comparison `write_document` makes before it writes (files.rs).
export function sameVersion(a, b) {
  return !!a && !!b && a.mtimeMs === b.mtimeMs && a.size === b.size;
}

// "unchanged": the disk holds what the session read or wrote last. "reload": Read Mode with nothing unsaved shows the
// disk's text. "keepEdits": Edit Mode or unsaved text keeps the user's words; the next save reports the conflict.
export function decideDiskChange({ known, disk, editing, dirty }) {
  if (!known || !disk || sameVersion(known, disk)) return "unchanged";
  return !editing && !dirty ? "reload" : "keepEdits";
}

// `current()`: { path, version, editing, dirty, saving } for the open Document, or null. `version(path)`: its version on disk
// (rejects when gone or refused). `reload()`: shows the disk's text. `notify()`: says once per outside write that the
// user's edits were kept. One check at a time; the next starts `interval` ms after the last one ended.
// The app's own save is not an outside write: a check that overlaps one compares nothing, and the next one does.
export function startDiskWatch({ current, version, reload, notify, interval = DISK_POLL_MS, timers = globalThis }) {
  let held = null;
  let stopped = false;
  let timer = null;

  async function check() {
    const doc = current();
    if (doc?.path == null || !doc.version || doc.saving) return;
    let disk;
    try { disk = await version(doc.path); } catch { return; } // gone, renamed or refused: nothing to show
    const now = current();
    if (now?.path !== doc.path) return; // another Document opened during the wait
    if (now.saving || !sameVersion(now.version, doc.version)) return; // a save began or ended during the wait
    const change = decideDiskChange({ known: now.version, disk, editing: now.editing, dirty: now.dirty });
    if (change === "unchanged") held = null;
    else if (change === "reload") { held = null; await reload(); }
    else if (!sameVersion(held, disk)) { held = disk; notify(); }
  }

  async function tick() {
    try { await check(); } catch (e) { console.error(e); }
    if (!stopped) timer = timers.setTimeout(tick, interval);
  }

  timer = timers.setTimeout(tick, interval);
  return {
    check,
    stop() { stopped = true; timers.clearTimeout(timer); },
  };
}
