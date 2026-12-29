import { t } from "./i18n.js";

// Port of Kissmark/Features/Document/DocumentSession.swift, plus the recovery mirror.
const AUTOSAVE_MS = 400;

export const titleFromPath = (path) => path.replace(/^.*[\\/]/, "").replace(/\.[^.]*$/, "");

export class DocumentSession {
  path = null; title; text; bom = false; mode = "read"; version = null; saveError = null;
  id; // names this session's recovery file
  #baseline = ""; // 변경 표시's baseline: the text when 수정 last started (at open until then; a Draft's is empty), or what the shell set
  #orig; #origTitle = ""; #ipc; #em; #dir = null; #timer = null; #chain = Promise.resolve();
  #writing = false; #mirrored = false; #mirrorTimer = null; #mirrorQ = Promise.resolve(); #recoveredFrom = null;

  // ipc: { writeDocument, createDocument, saveDraftRecovery, deleteDraftRecovery }; editorMode: { toRead, toEdit }
  constructor(ipc, editorMode, id = crypto.randomUUID()) { this.#ipc = ipc; this.#em = editorMode; this.id = id; }

  // `changeBaseline` carries a renamed Document's baseline over: the rename reopens the file in a new session.
  static open(file, { ipc, editorMode, id, changeBaseline }) {
    const s = new DocumentSession(ipc, editorMode, id);
    s.path = file.path; s.#adopt(file);
    s.#baseline = changeBaseline ?? file.text;
    return s;
  }

  // `text` / `originalPath` / `id` come from a leftover recovery file: its file is this Draft's mirror until the
  // Draft is saved or discarded. A Draft never writes to `originalPath`; it only names it in the next recovery file.
  // `recovered`: built from a leftover, so its file exists even when its text is empty and must go on discard.
  static draft({ ipc, editorMode, dir, title = t("제목 없음"), id, text = "", originalPath = null, recovered = false }) {
    const s = new DocumentSession(ipc, editorMode, id);
    s.title = title; s.#origTitle = title; s.text = text; s.#orig = ""; s.#dir = dir; s.mode = "edit";
    s.#recoveredFrom = originalPath; s.#mirrored = recovered || text !== "";
    return s;
  }

  get isDirty() { return this.text !== this.#orig; }
  get isTitleDirty() { return this.path === null && this.title !== this.#origTitle; }
  // Updates a Draft's title; blank or whitespace-only falls back to the default title.
  setDraftTitle(value) {
    if (this.path !== null) return;
    this.title = String(value ?? "").trim() || t("제목 없음");
  }
  // A write is in flight: the disk may already hold it while `version` is still the one before (disk-watch.js).
  get isSaving() { return this.#writing; }
  get changeBaseline() { return this.#baseline; }
  // 지난번 본 뒤 바뀐 곳: the shell compares against what the reader last acknowledged, or makes the text on screen the
  // baseline when they acknowledge it (seen.js).
  setChangeBaseline(text) { this.#baseline = text; }

  #adopt(f) {
    this.path = f.path; this.title = titleFromPath(f.path);
    this.#origTitle = this.title;
    this.text = this.#orig = f.text; this.bom = f.bom; this.version = f.version; this.saveError = null;
  }

  // `resume`: the shell puts the user back in Edit Mode after a rename or an aborted leave; it is the same round, so the
  // baseline stays. Only the user's own 수정 starts a new one.
  edit({ resume = false } = {}) { if (this.mode === "read" && !resume) this.#baseline = this.text; this.mode = "edit"; }

  // In Read Mode only the surface's final change arrives (the bridge drops the rest); it goes to disk at once.
  setText(t) {
    if (t === this.text) return;
    this.text = t;
    if (this.mode === "edit") this.scheduleAutosave();
    else this.#queue(() => this.#flush());
    this.#scheduleMirror();
  }

  // The recovery mirror: a Draft with text, or a Document whose write failed. At most AUTOSAVE_MS behind the text
  // (a throttle, not a debounce: steady typing still reaches disk).
  #scheduleMirror() {
    if (this.#mirrorTimer === null && (this.path === null || this.saveError !== null)) {
      this.#mirrorTimer = setTimeout(() => this.#syncRecovery(), AUTOSAVE_MS);
    }
  }

  #syncRecovery() {
    clearTimeout(this.#mirrorTimer); this.#mirrorTimer = null;
    return (this.#mirrorQ = this.#mirrorQ.then(() => this.#mirror()));
  }

  async #mirror() {
    const want = this.isDirty && (this.path === null || this.saveError !== null);
    try {
      if (want) { await this.#ipc.saveDraftRecovery(this.id, this.text, this.path ?? this.#recoveredFrom); this.#mirrored = true; }
      else if (this.#mirrored) { await this.#ipc.deleteDraftRecovery(this.id); this.#mirrored = false; }
    } catch { /* best effort: the next change, write or discard tries again */ }
  }

  scheduleAutosave() {
    clearTimeout(this.#timer); this.#timer = null;
    if (this.mode !== "edit" || this.path === null || this.saveError === "changedExternally") return;
    this.#timer = setTimeout(() => { this.#timer = null; this.#queue(() => this.#flush()); }, AUTOSAVE_MS);
  }

  #queue(fn) { return (this.#chain = this.#chain.then(fn, fn)); }

  // Fire and forget: the shell's queue (mirror.js) sends and orders; a save never waits for it or fails with it.
  #sendMirror() {
    if (this.path === null) return;
    try { void Promise.resolve(this.#ipc.mirrorDocument?.(this.path)).catch(() => {}); } catch { /* same */ }
  }

  // Writes when dirty; no-op (true) otherwise. Records failure in saveError.
  async #flush({ sendIfClean = false, send = true } = {}) {
    clearTimeout(this.#timer); this.#timer = null;
    if (!this.isDirty || this.path === null) {
      // A failed Document typed back to its saved text: its mirror goes now, not with a timer the close would kill.
      if (this.path !== null) await this.#syncRecovery();
      if (sendIfClean && !this.saveError) this.#sendMirror();
      return true;
    }
    const t = this.text;
    let ok = true;
    this.#writing = true;
    try {
      this.version = await this.#ipc.writeDocument(this.path, t, this.bom, this.version);
      this.#orig = t; this.saveError = null;
    } catch (e) {
      this.saveError = e?.code === "changedExternally" ? "changedExternally" : "writeFailed";
      ok = false;
    } finally {
      this.#writing = false;
    }
    await this.#syncRecovery();
    if (ok && send) this.#sendMirror();
    return ok;
  }

  async #create() {
    let ok = true;
    try {
      this.#adopt(await this.#ipc.createDocument(this.#dir, this.title, this.text));
    } catch (e) {
      this.saveError = e?.code === "invalidName" ? "invalidName" : "writeFailed";
      ok = false;
    }
    await this.#syncRecovery(); // saved: the Draft's file goes; failed: the text is on disk now, not 400 ms from now
    if (ok) this.#sendMirror();
    return ok;
  }

  // The single path for 저장, Close, Document switch and window close.
  commit() { return this.#queue(() => this.#commit(false)); }

  // commit() plus, on a Draft, the first createDocument.
  save() { return this.#queue(() => this.#commit(true)); }

  async #commit(createDraft) {
    clearTimeout(this.#timer); this.#timer = null;
    if (this.mode === "edit") { await this.#em.toRead(); this.mode = "read"; }
    // a Draft without save() has no file to write; its text or title stays dirty
    const ok = this.path === null
      ? (createDraft ? await this.#create() : !this.isDirty && !this.isTitleDirty)
      : await this.#flush({ sendIfClean: true });
    if (!ok) { this.mode = "edit"; await this.#em.toEdit(); }
    return ok;
  }

  // Restores the text at once; a write already in flight may still land, so a queued step puts the restored text back.
  // The recovery file goes with it.
  discard() {
    clearTimeout(this.#timer); this.#timer = null;
    this.text = this.#orig;
    if (this.path === null) this.title = this.#origTitle;
    this.saveError = null;
    return this.#queue(async () => {
      const ok = this.isDirty ? await this.#flush({ send: false }) : ((this.saveError = null), true);
      await this.#syncRecovery();
      return ok;
    });
  }
}
