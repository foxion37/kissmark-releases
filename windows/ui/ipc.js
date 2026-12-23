// Tauri command wrappers. `window` is read lazily so Node can import this file.
const call = (cmd, args) => window.__TAURI__.core.invoke(cmd, args);

export const listConnectionInstances = () => call("list_connection_instances");
export const probeConnectionInstance = (id) => call("probe_connection_instance", { id });
export const discoverConnectionClients = () => call("discover_connection_clients");

export const readDocument = (path) => call("read_document", { path });
export const openDocument = (path) => call("open_document", { path });
// The open Document's version on disk, without its text: polled to notice an outside write (disk-watch.js).
export const documentVersion = (path) => call("document_version", { path });
export const closeDocument = () => call("close_document");
export const openReview = (path, text) => call("review_open", { path, text });
export const reviewAction = (documentId, action) => call("review_action", { documentId, action });
// The review status when an agent replied since the last one the shell got, else null.
export const refreshReview = (documentId) => call("review_refresh", { documentId });

const externalOpen = {
  take: () => call("take_external_open"),
  finish: (ticket, accept) => call("finish_external_open", { ticket, accept }),
  commit: (ticket, documentId, text) => call("finish_external_review", { ticket, documentId, text }),
};

// The event only wakes the shell. Rust owns the path and ticket, even if a
// caller changes the path passed to the ordinary document-open function.
export async function dispatchExternalOpen(open, attach, { take, finish, commit } = externalOpen) {
  const request = await take();
  if (!request) return;
  try {
    let granted = false;
    if (request.open !== false) {
      await open(request.path, async () => {
        const file = await finish(request.ticket, true);
        granted = !!file;
        return file;
      });
    }
    if (request.hasPoints && (granted || request.open === false)) {
      await attach(request.path, (id, text) => commit(request.ticket, id, text));
    }
  } finally {
    await finish(request.ticket, false);
  }
}
export const writeDocument = (path, text, bom, expected) =>
  call("write_document", { path, text, bom, expected: expected ?? null });
export const createDocument = (dir, title, text) => call("create_document", { dir, title, text });
export const renameDocument = (path, proposed) => call("rename_mirrored_document", { path, proposed });
export const pickFolder = (title) => call("pick_folder", { title });
export const listDir = (path) => call("list_dir", { path });
export const existing = (paths) => call("existing", { paths });
export const loadSettings = () => call("load_settings");
export const saveSettings = (settings) => call("save_settings", { settings });
// Folder search: results arrive as `search-result` / `search-done` events carrying `searchId`; these only start and stop.
export const searchFolder = (query, searchId) => call("search_folder", { query, searchId });
export const cancelSearch = (searchId) => call("cancel_search", { searchId });
// Recovery files for a Draft with text, or a Document whose write keeps failing.
export const saveDraftRecovery = (id, text, originalPath) => call("save_draft_recovery", { id, text, originalPath: originalPath ?? null });
export const deleteDraftRecovery = (id) => call("delete_draft_recovery", { id });
export const listDraftRecovery = () => call("list_draft_recovery");
export const markdownDefaultApps = () => call("markdown_default_apps");
export const openDefaultApps = () => call("open_default_apps");
export const archiveFolder = () => call("archive_folder");
export const pickArchiveFolder = (title) => call("pick_archive_folder", { title });
export const archiveDocument = (path) => call("archive_document", { path });
export const archiveSource = (path) => call("archive_source", { path });
export const loadMirror = () => call("load_mirror");
export const pickMirrorTarget = (title) => call("pick_mirror_target", { title });
export const removeMirrorTarget = (path) => call("remove_mirror_target", { path });
export const sendMirrorAll = () => call("send_mirror_all");
export const mirrorDocument = (path) => call("mirror_document", { path });
