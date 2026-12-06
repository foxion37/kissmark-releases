// Tauri command wrappers. `window` is read lazily so Node can import this file.
const call = (cmd, args) => window.__TAURI__.core.invoke(cmd, args);

export const readDocument = (path) => call("read_document", { path });
export const writeDocument = (path, text, bom, expected) =>
  call("write_document", { path, text, bom, expected: expected ?? null });
export const createDocument = (dir, title, text) => call("create_document", { dir, title, text });
export const renameDocument = (path, proposed) => call("rename_document", { path, proposed });
export const pickFolder = () => call("pick_folder");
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
