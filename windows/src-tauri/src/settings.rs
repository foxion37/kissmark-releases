// Settings commands. One `settings.json` in the Tauri `app_config_dir`.
// The logic is plain functions over a config dir and `&mut State`, so `cargo test` runs without a Tauri
// runtime; the `#[tauri::command]` functions at the bottom are thin wrappers.
use crate::files::{contains, normalize, replace_file, FileError, State};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::collections::HashSet;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

const FILE: &str = "settings.json";
const VERSION: u32 = 1;

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq)]
#[serde(default, rename_all = "camelCase")]
pub struct Sidebar {
    pub pinned_expanded: bool,
    pub recents_expanded: bool,
    #[serde(flatten, skip_serializing)]
    extra: Map<String, Value>,
}

impl Default for Sidebar {
    fn default() -> Self {
        Sidebar { pinned_expanded: false, recents_expanded: true, extra: Map::new() }
    }
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Pin {
    pub path: String,
    pub pinned_at: i64,
    #[serde(flatten, skip_serializing)]
    extra: Map<String, Value>,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Recent {
    pub path: String,
    pub opened_at: i64,
}

/// The settings JSON. A missing field takes its default; a field this build does not know (top level, in
/// `sidebar` or in a pin) is collected in an `extra` map, never sent to the shell, and makes the next save back
/// the file up first.
#[derive(Serialize, Deserialize, Debug, Clone, PartialEq)]
#[serde(default, rename_all = "camelCase")]
pub struct Settings {
    pub version: u32,
    pub folder: Option<String>,
    pub sidebar_width: f64,
    pub sidebar: Sidebar,
    pub recent_count: u32,
    pub info_expanded: bool,
    pub pinned: Vec<Pin>,
    pub recent: Vec<Recent>,
    #[serde(flatten, skip_serializing)]
    extra: Map<String, Value>,
}

impl Default for Settings {
    fn default() -> Self {
        Settings {
            version: VERSION,
            folder: None,
            sidebar_width: 260.0,
            sidebar: Sidebar::default(),
            recent_count: 8,
            info_expanded: true,
            pinned: Vec::new(),
            recent: Vec::new(),
            extra: Map::new(),
        }
    }
}

impl Settings {
    /// Saving it back drops nothing: no unknown field anywhere.
    fn lossless(&self) -> bool {
        self.extra.is_empty() && self.sidebar.extra.is_empty() && self.pinned.iter().all(|p| p.extra.is_empty())
    }
}

/// `Some((settings, lossless))` for a version 1 file this build can read; `None` for corrupt, unreadable
/// as JSON, wrong field types or any other `version`. Lossless: saving it back drops nothing.
fn parse(bytes: &[u8]) -> Option<(Settings, bool)> {
    // A file saved by Notepad or PowerShell starts with a UTF-8 BOM; serde_json rejects it.
    let bytes = bytes.strip_prefix(b"\xEF\xBB\xBF").unwrap_or(bytes);
    let v: Value = serde_json::from_slice(bytes).ok()?;
    if v.get("version").and_then(Value::as_u64) != Some(VERSION as u64) {
        return None;
    }
    let s: Settings = serde_json::from_value(v).ok()?;
    let lossless = s.lossless();
    Some((s, lossless))
}

fn now_ms() -> u128 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_millis())
}

/// Reads `settings.json`; missing, corrupt or unknown files give defaults (and are left alone). A file that
/// exists but cannot be read (sharing violation, access denied) is an error, so the shell does not go on to
/// save defaults over it without a backup.
/// Sets `State.root` from the saved Folder when it still exists (else `folder` is `None` and the root stays
/// unset, so the shell offers the picker) and fills `State.extra_allowed` from the saved pins.
pub fn load(dir: &Path, state: &mut State) -> Result<Settings, FileError> {
    let bytes = match fs::read(dir.join(FILE)) {
        Ok(b) => Some(b),
        Err(e) if e.kind() == io::ErrorKind::NotFound => None,
        Err(_) => return Err(FileError::WriteFailed),
    };
    let mut s = bytes.and_then(|b| parse(&b)).map_or_else(Settings::default, |(s, _)| s);
    state.saved_folder = s
        .folder
        .clone()
        .filter(|f| !Path::new(f).exists() || Path::new(f).is_dir());
    s.folder = s.folder.take().and_then(|f| state.set_root(Path::new(&f)).ok());
    for p in &s.pinned {
        state.extra_allowed.insert(normalize(Path::new(&p.path)));
    }
    Ok(s)
}

/// Writes `incoming` atomically. `folder` comes from `State.root`, or while no root is set from the Folder
/// the file last held (`State.saved_folder`), so a removable Folder that was missing at one launch is not
/// forgotten; the value sent is ignored either way. A pin
/// is kept when it is already in `extra_allowed` or inside the root (it is then added to `extra_allowed` so it
/// stays openable after the Folder changes); any other pin is dropped. The file on disk is first copied to
/// `settings.json.bak-<ms>` unless it is a lossless version 1 file. Returns what was written.
pub fn save(dir: &Path, state: &mut State, incoming: Settings) -> Result<Settings, FileError> {
    let path = dir.join(FILE);
    fs::create_dir_all(dir).map_err(|_| FileError::WriteFailed)?;
    let needs_backup = match fs::read(&path) {
        Ok(b) => !matches!(parse(&b), Some((_, true))),
        Err(e) => e.kind() != io::ErrorKind::NotFound,
    };
    if needs_backup {
        backup(dir)?;
    }

    let mut s = incoming;
    s.version = VERSION;
    s.extra.clear();
    s.folder = state
        .root
        .as_ref()
        .map(|r| r.to_string_lossy().into_owned())
        .or_else(|| state.saved_folder.clone());
    let mut seen = HashSet::new();
    let mut kept = Vec::with_capacity(s.pinned.len());
    for p in std::mem::take(&mut s.pinned) {
        let pp = Path::new(&p.path);
        let key = normalize(pp);
        let allowed = state.extra_allowed.contains(&key) || state.root.as_deref().is_some_and(|r| contains(r, pp));
        if allowed && seen.insert(key.clone()) {
            state.extra_allowed.insert(key);
            kept.push(p);
        }
    }
    s.pinned = kept;

    let bytes = serde_json::to_vec_pretty(&s).map_err(|_| FileError::WriteFailed)?;
    replace_file(&path, &bytes)?;
    Ok(s)
}

/// Copies `settings.json` to `settings.json.bak-<ms>`, unless the newest backup already holds the same bytes
/// (a lossy file whose saves keep failing is backed up once, not on every attempt).
fn backup(dir: &Path) -> Result<(), FileError> {
    backup_at(dir, now_ms())
}

fn backup_at(dir: &Path, t: u128) -> Result<(), FileError> {
    let bytes = fs::read(dir.join(FILE)).map_err(|_| FileError::WriteFailed)?;
    let newest = fs::read_dir(dir)
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|e| {
            let ms = e.file_name().to_str()?.strip_prefix("settings.json.bak-")?.parse::<u128>().ok()?;
            Some((ms, e.path()))
        })
        .max();
    if newest.is_some_and(|(_, p)| fs::read(p).is_ok_and(|b| b == bytes)) {
        return Ok(());
    }
    // create_new so an earlier backup of the same millisecond is never replaced.
    for n in 0..1000 {
        let to = dir.join(format!("{FILE}.bak-{}", t + n));
        let Ok(mut dst) = fs::OpenOptions::new().write(true).create_new(true).open(&to) else { continue };
        return match io::Write::write_all(&mut dst, &bytes).and_then(|_| dst.sync_all()) {
            Ok(()) => Ok(()),
            Err(_) => {
                drop(dst);
                let _ = fs::remove_file(&to);
                Err(FileError::WriteFailed)
            }
        };
    }
    Err(FileError::WriteFailed)
}

// ---------- draft recovery ----------
// `<id>.md` holds the text, an optional `<id>.path` the original path of an existing Document whose write failed.
// Plain functions over the `drafts` dir, like the settings ones above.

const DRAFTS: &str = "drafts";

#[derive(Serialize, Debug, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Recovery {
    pub id: String,
    pub text: String,
    pub original_path: Option<String>,
}

/// `id` becomes a file name, so it is a trust-boundary input: a `crypto.randomUUID()` (lowercase hex and `-`)
/// and nothing else. No separator, dot, colon or drive letter can get through.
fn valid_id(id: &str) -> bool {
    (1..=64).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b) || b == b'-')
}

/// Writes `<id>.md` atomically (and `<id>.path`, or removes a stale one when `original` is `None`). The `.path`
/// goes first, so a `.md` is never listed with the path of an older write.
pub fn save_recovery(dir: &Path, id: &str, text: &str, original: Option<&str>) -> Result<(), FileError> {
    if !valid_id(id) {
        return Err(FileError::InvalidName);
    }
    fs::create_dir_all(dir).map_err(|_| FileError::WriteFailed)?;
    let side = dir.join(format!("{id}.path"));
    match original {
        Some(p) => replace_file(&side, p.as_bytes())?,
        None => match fs::remove_file(&side) {
            Ok(()) => {}
            Err(e) if e.kind() == io::ErrorKind::NotFound => {}
            Err(_) => return Err(FileError::WriteFailed),
        },
    }
    replace_file(&dir.join(format!("{id}.md")), text.as_bytes())
}

/// Removes both files; a missing one is fine.
pub fn delete_recovery(dir: &Path, id: &str) -> Result<(), FileError> {
    if !valid_id(id) {
        return Err(FileError::InvalidName);
    }
    for ext in ["md", "path"] {
        match fs::remove_file(dir.join(format!("{id}.{ext}"))) {
            Ok(()) => {}
            Err(e) if e.kind() == io::ErrorKind::NotFound => {}
            Err(_) => return Err(FileError::WriteFailed),
        }
    }
    Ok(())
}

/// Every leftover, oldest first. A file that cannot be read stays on disk and is not listed.
pub fn list_recovery(dir: &Path) -> Vec<Recovery> {
    let Ok(entries) = fs::read_dir(dir) else { return Vec::new() };
    let mut found: Vec<(SystemTime, Recovery)> = entries
        .flatten()
        .filter_map(|e| {
            let p = e.path();
            if p.extension()? != "md" {
                return None;
            }
            let id = p.file_stem()?.to_str()?;
            if !valid_id(id) {
                return None;
            }
            let text = fs::read_to_string(&p).ok()?;
            let original_path = fs::read_to_string(p.with_extension("path")).ok();
            let at = e.metadata().and_then(|m| m.modified()).unwrap_or(UNIX_EPOCH);
            Some((at, Recovery { id: id.to_string(), text, original_path }))
        })
        .collect();
    found.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.id.cmp(&b.1.id)));
    found.into_iter().map(|(_, r)| r).collect()
}

// ---------- commands ----------

fn config_dir(app: &tauri::AppHandle) -> Result<PathBuf, FileError> {
    use tauri::Manager;
    app.path().app_config_dir().map_err(|_| FileError::NotFound)
}

#[tauri::command]
pub async fn load_settings(app: tauri::AppHandle, s: tauri::State<'_, Mutex<State>>) -> Result<Settings, FileError> {
    let dir = config_dir(&app)?;
    let mut g = s.lock().unwrap_or_else(|e| e.into_inner());
    load(&dir, &mut g)
}

#[tauri::command]
pub async fn save_settings(
    settings: Settings,
    app: tauri::AppHandle,
    s: tauri::State<'_, Mutex<State>>,
) -> Result<Settings, FileError> {
    let dir = config_dir(&app)?;
    let mut g = s.lock().unwrap_or_else(|e| e.into_inner());
    save(&dir, &mut g, settings)
}

fn drafts_dir(app: &tauri::AppHandle) -> Result<PathBuf, FileError> {
    use tauri::Manager;
    app.path().app_local_data_dir().map(|d| d.join(DRAFTS)).map_err(|_| FileError::NotFound)
}

#[tauri::command]
pub async fn save_draft_recovery(
    id: String,
    text: String,
    original_path: Option<String>,
    app: tauri::AppHandle,
) -> Result<(), FileError> {
    save_recovery(&drafts_dir(&app)?, &id, &text, original_path.as_deref())
}

#[tauri::command]
pub async fn delete_draft_recovery(id: String, app: tauri::AppHandle) -> Result<(), FileError> {
    delete_recovery(&drafts_dir(&app)?, &id)
}

#[tauri::command]
pub async fn list_draft_recovery(app: tauri::AppHandle) -> Result<Vec<Recovery>, FileError> {
    Ok(list_recovery(&drafts_dir(&app)?))
}

// ---------- tests ----------

#[cfg(test)]
mod tests {
    use super::*;

    // A non-ASCII profile path breaks some tools, so on Windows temp dirs live under the ASCII path below.
    fn tmp() -> tempfile::TempDir {
        let base = if cfg!(windows) { PathBuf::from(r"C:\km\tmp") } else { std::env::temp_dir() };
        fs::create_dir_all(&base).unwrap();
        tempfile::Builder::new().prefix("t7b-").tempdir_in(base).unwrap()
    }

    fn put(dir: &Path, rel: &str, text: &str) -> String {
        let p = dir.join(rel);
        fs::create_dir_all(p.parent().unwrap()).unwrap();
        fs::write(&p, text).unwrap();
        // Paths come back from Rust in canonical spelling, as the shell would hold them.
        dunce::canonicalize(&p).unwrap().to_string_lossy().into_owned()
    }

    fn rooted(root: &Path) -> State {
        let mut s = State::default();
        s.set_root(root).unwrap();
        s
    }

    fn baks(dir: &Path) -> Vec<PathBuf> {
        let mut v: Vec<_> = fs::read_dir(dir)
            .unwrap()
            .flatten()
            .map(|e| e.path())
            .filter(|p| p.file_name().unwrap().to_string_lossy().starts_with("settings.json.bak-"))
            .collect();
        v.sort();
        v
    }

    fn pin(path: &str, at: i64) -> Pin {
        Pin { path: path.into(), pinned_at: at, extra: Map::new() }
    }

    #[test]
    fn missing_file_loads_defaults_and_sets_no_root() {
        let t = tmp();
        let mut st = State::default();
        let s = load(t.path(), &mut st).unwrap();
        assert_eq!(s, Settings::default());
        assert!(st.root.is_none() && st.extra_allowed.is_empty());
    }

    #[test]
    fn round_trip_and_serialized_shape() {
        let t = tmp();
        let folder = t.path().join("notes");
        let a = put(&folder, "a.md", "a");
        let mut st = rooted(&folder);
        let want = Settings {
            sidebar_width: 300.0,
            sidebar: Sidebar { pinned_expanded: true, recents_expanded: false, ..Sidebar::default() },
            recent_count: 12,
            info_expanded: false,
            pinned: vec![pin(&a, 1764720000000)],
            recent: vec![Recent { path: a.clone(), opened_at: 1764720100000 }],
            ..Settings::default()
        };
        let saved = save(t.path(), &mut st, want.clone()).unwrap();
        assert_eq!(saved.folder.as_deref(), Some(st.root.as_ref().unwrap().to_str().unwrap()));

        let v: Value = serde_json::from_slice(&fs::read(t.path().join(FILE)).unwrap()).unwrap();
        assert_eq!(v["version"], 1);
        assert_eq!(v["sidebarWidth"], 300.0);
        assert_eq!(v["sidebar"], serde_json::json!({ "pinnedExpanded": true, "recentsExpanded": false }));
        assert_eq!(v["recentCount"], 12);
        assert_eq!(v["infoExpanded"], false);
        assert_eq!(v["pinned"][0], serde_json::json!({ "path": a, "pinnedAt": 1764720000000i64 }));
        assert_eq!(v["recent"][0], serde_json::json!({ "path": a, "openedAt": 1764720100000i64 }));

        let mut st2 = State::default();
        let loaded = load(t.path(), &mut st2).unwrap();
        assert_eq!(loaded, saved);
        assert_eq!(Settings { folder: None, ..loaded }, Settings { folder: None, ..want });
        assert!(st2.root.is_some());
        assert!(baks(t.path()).is_empty(), "a clean round trip makes no backup");
    }

    #[test]
    fn partial_file_takes_defaults_and_is_not_backed_up() {
        let t = tmp();
        fs::write(t.path().join(FILE), r#"{ "version": 1, "recentCount": 3 }"#).unwrap();
        let mut st = State::default();
        let s = load(t.path(), &mut st).unwrap();
        assert_eq!((s.recent_count, s.sidebar_width, s.info_expanded), (3, 260.0, true));
        save(t.path(), &mut st, s).unwrap();
        assert!(baks(t.path()).is_empty());
    }

    #[test]
    fn corrupt_files_load_defaults_and_survive_in_a_backup() {
        let cases: [&[u8]; 5] = [
            b"{ not json",
            b"",
            b"[]",
            b"\xff\xfe\x00binary",
            br#"{ "version": 1, "recentCount": "many" }"#,
        ];
        for bytes in cases {
            let t = tmp();
            fs::write(t.path().join(FILE), bytes).unwrap();
            let mut st = State::default();
            assert_eq!(load(t.path(), &mut st).unwrap(), Settings::default());
            assert_eq!(fs::read(t.path().join(FILE)).unwrap(), bytes, "load leaves the file alone");

            save(t.path(), &mut st, Settings::default()).unwrap();
            let b = baks(t.path());
            assert_eq!(b.len(), 1);
            assert_eq!(fs::read(&b[0]).unwrap(), bytes);
            assert!(parse(&fs::read(t.path().join(FILE)).unwrap()).is_some());
        }
    }

    #[test]
    fn unknown_version_is_backed_up_once_before_the_first_save() {
        let t = tmp();
        let orig = br#"{ "version": 2, "folder": "C:\\x", "future": [1, 2, 3] }"#;
        fs::write(t.path().join(FILE), orig).unwrap();
        let mut st = State::default();
        let s = load(t.path(), &mut st).unwrap();
        assert_eq!(s, Settings::default());
        assert!(st.root.is_none(), "an unknown file moves nothing");

        save(t.path(), &mut st, s.clone()).unwrap();
        let b = baks(t.path());
        assert_eq!(b.len(), 1);
        assert_eq!(fs::read(&b[0]).unwrap(), orig);
        assert_eq!(parse(&fs::read(t.path().join(FILE)).unwrap()).unwrap().0.version, 1);

        save(t.path(), &mut st, s).unwrap();
        assert_eq!(baks(t.path()).len(), 1, "the file is ours now, no second backup");
    }

    #[test]
    fn unknown_field_in_a_version_1_file_is_kept_in_a_backup() {
        let t = tmp();
        let orig = br#"{ "version": 1, "recentCount": 5, "newThing": { "a": 1 } }"#;
        fs::write(t.path().join(FILE), orig).unwrap();
        let mut st = State::default();
        let s = load(t.path(), &mut st).unwrap();
        assert_eq!(s.recent_count, 5, "the known fields still load");
        let json = serde_json::to_string(&s).unwrap();
        assert!(!json.contains("newThing"), "unknown fields never reach the shell");

        save(t.path(), &mut st, s).unwrap();
        let b = baks(t.path());
        assert_eq!(b.len(), 1);
        assert_eq!(fs::read(&b[0]).unwrap(), orig);
        assert!(!String::from_utf8(fs::read(t.path().join(FILE)).unwrap()).unwrap().contains("newThing"));
    }

    #[test]
    fn unknown_field_inside_sidebar_or_a_pin_is_kept_in_a_backup() {
        let cases: [(&[u8], &str); 2] = [
            (br#"{ "version": 1, "sidebar": { "pinnedExpanded": true, "newKnob": 1 } }"#.as_slice(), "newKnob"),
            (br#"{ "version": 1, "pinned": [{ "path": "x.md", "pinnedAt": 1, "color": "red" }] }"#.as_slice(), "color"),
        ];
        for (orig, key) in cases {
            let t = tmp();
            fs::write(t.path().join(FILE), orig).unwrap();
            let mut st = State::default();
            let s = load(t.path(), &mut st).unwrap();
            assert!(!serde_json::to_string(&s).unwrap().contains(key), "unknown fields never reach the shell");

            save(t.path(), &mut st, s).unwrap();
            let b = baks(t.path());
            assert_eq!(b.len(), 1, "{key}");
            assert_eq!(fs::read(&b[0]).unwrap(), orig);
            assert!(!String::from_utf8(fs::read(t.path().join(FILE)).unwrap()).unwrap().contains(key));
        }
    }

    #[test]
    fn backups_made_at_one_time_value_do_not_replace_each_other() {
        let t = tmp();
        for i in 0..3 {
            fs::write(t.path().join(FILE), format!("junk {i}")).unwrap();
            backup_at(t.path(), 5000).unwrap();
        }
        let names: Vec<_> = baks(t.path()).iter().map(|p| p.file_name().unwrap().to_string_lossy().into_owned()).collect();
        assert_eq!(names, ["settings.json.bak-5000", "settings.json.bak-5001", "settings.json.bak-5002"]);
        let texts: Vec<_> = baks(t.path()).iter().map(|p| fs::read_to_string(p).unwrap()).collect();
        assert_eq!(texts, ["junk 0", "junk 1", "junk 2"]);
    }

    #[test]
    fn a_backup_is_skipped_when_the_newest_one_holds_the_same_bytes() {
        let t = tmp();
        let file = t.path().join(FILE);
        fs::write(&file, "A").unwrap();
        backup_at(t.path(), 1000).unwrap();
        backup_at(t.path(), 2000).unwrap();
        assert_eq!(baks(t.path()).len(), 1, "same bytes as the newest backup");
        fs::write(&file, "B").unwrap();
        backup_at(t.path(), 3000).unwrap();
        fs::write(&file, "A").unwrap();
        backup_at(t.path(), 4000).unwrap();
        let texts: Vec<_> = baks(t.path()).iter().map(|p| fs::read_to_string(p).unwrap()).collect();
        assert_eq!(texts, ["A", "B", "A"], "only the newest backup counts");
    }

    #[test]
    fn save_drops_an_outside_pin_that_was_not_already_allowed() {
        let t = tmp();
        let root = t.path().join("root");
        let inside = put(&root, "in.md", "x");
        let outside = put(t.path(), "elsewhere/out.md", "x");
        let mut st = rooted(&root);

        let s = save(
            t.path(),
            &mut st,
            Settings { pinned: vec![pin(&inside, 2), pin(&outside, 1)], ..Settings::default() },
        )
        .unwrap();
        assert_eq!(s.pinned, vec![pin(&inside, 2)]);
        assert_eq!(parse(&fs::read(t.path().join(FILE)).unwrap()).unwrap().0.pinned, s.pinned);
        assert_eq!(st.read_document(&outside).unwrap_err(), FileError::OutsideFolder);
        assert!(!st.extra_allowed.contains(&normalize(Path::new(&outside))));
    }

    #[test]
    fn a_pin_inside_the_root_stays_openable_after_the_folder_changes() {
        let t = tmp();
        let (r1, r2) = (t.path().join("one"), t.path().join("two"));
        let doc = put(&r1, "p.md", "pinned");
        fs::create_dir_all(&r2).unwrap();
        let mut st = rooted(&r1);
        save(t.path(), &mut st, Settings { pinned: vec![pin(&doc, 1)], ..Settings::default() }).unwrap();

        st.set_root(&r2).unwrap(); // pick_folder
        assert_eq!(st.read_document(&doc).unwrap().text, "pinned");
        // Saving again from the new Folder keeps the pin: it is already allowed.
        let s = save(t.path(), &mut st, Settings { pinned: vec![pin(&doc, 1)], ..Settings::default() }).unwrap();
        assert_eq!(s.pinned.len(), 1);
    }

    #[test]
    fn a_pin_spelled_with_other_case_or_separators_is_one_pin() {
        let t = tmp();
        let root = t.path().join("root");
        let doc = put(&root, "Mixed Case.md", "x");
        let mut st = rooted(&root);
        let alt = doc.to_uppercase().replace('\\', "/");
        let s = save(t.path(), &mut st, Settings { pinned: vec![pin(&doc, 2), pin(&alt, 1)], ..Settings::default() }).unwrap();
        assert_eq!(s.pinned, vec![pin(&doc, 2)]);
    }

    #[test]
    fn a_dot_dot_pin_cannot_leave_the_root() {
        let t = tmp();
        let root = t.path().join("root");
        fs::create_dir_all(&root).unwrap();
        let outside = put(t.path(), "out.md", "x");
        let mut st = rooted(&root);
        let sneaky = format!("{}\\..\\out.md", st.root.as_ref().unwrap().display());
        let s = save(t.path(), &mut st, Settings { pinned: vec![pin(&sneaky, 1)], ..Settings::default() }).unwrap();
        assert!(s.pinned.is_empty());
        assert_eq!(st.read_document(&outside).unwrap_err(), FileError::OutsideFolder);
    }

    #[test]
    fn the_folder_the_shell_sends_is_ignored() {
        let t = tmp();
        let (root, other) = (t.path().join("root"), t.path().join("other"));
        fs::create_dir_all(&other).unwrap();
        fs::create_dir_all(&root).unwrap();
        let mut st = rooted(&root);
        let s = save(t.path(), &mut st, Settings { folder: Some(other.to_string_lossy().into_owned()), ..Settings::default() }).unwrap();
        assert_eq!(s.folder.as_deref(), Some(st.root.as_ref().unwrap().to_str().unwrap()));
        assert_eq!(st.root.as_deref(), Some(dunce::canonicalize(&root).unwrap().as_path()));

        // No Folder open: null, whatever was sent.
        let mut none = State::default();
        let s = save(t.path(), &mut none, Settings { folder: Some("C:\\anything".into()), ..Settings::default() }).unwrap();
        assert_eq!(s.folder, None);
        assert!(none.root.is_none());
    }

    #[test]
    fn load_restores_the_folder_and_opens_pins_outside_it() {
        let t = tmp();
        let root = t.path().join("root");
        fs::create_dir_all(&root).unwrap();
        let outside = put(t.path(), "far/pinned.md", "far text");
        let other = put(t.path(), "far/other.md", "no");
        let canon_root = dunce::canonicalize(&root).unwrap().to_string_lossy().into_owned();
        let file = serde_json::json!({
            "version": 1, "folder": canon_root, "pinned": [{ "path": outside, "pinnedAt": 1 }]
        });
        fs::write(t.path().join(FILE), file.to_string()).unwrap();

        let mut st = State::default();
        let s = load(t.path(), &mut st).unwrap();
        assert_eq!(s.folder.as_deref(), Some(canon_root.as_str()));
        assert_eq!(st.root.as_deref(), Some(Path::new(&canon_root)));
        assert_eq!(st.read_document(&outside).unwrap().text, "far text");
        assert_eq!(st.read_document(&other).unwrap_err(), FileError::OutsideFolder);
        // `existing` reports pins by path, as the shell asks before it builds rows.
        assert_eq!(st.existing(&[outside, other]), [true, false]);
    }

    #[test]
    fn a_saved_folder_that_is_gone_loads_as_null_and_keeps_the_pins() {
        let t = tmp();
        let root = t.path().join("gone");
        let doc = put(&root, "a.md", "x");
        let mut st = rooted(&root);
        save(t.path(), &mut st, Settings { pinned: vec![pin(&doc, 1)], ..Settings::default() }).unwrap();
        fs::remove_dir_all(&root).unwrap();

        let mut st2 = State::default();
        let s = load(t.path(), &mut st2).unwrap();
        assert_eq!(s.folder, None);
        assert!(st2.root.is_none());
        assert_eq!(s.pinned.len(), 1, "a missing file is the shell's row filter, not a deletion here");
        assert!(baks(t.path()).is_empty());

        // A save while the drive is still away keeps the Folder, so the next launch restores it.
        let s2 = save(t.path(), &mut st2, s.clone()).unwrap();
        assert_eq!(s2.folder.as_deref(), Some(root.to_str().unwrap()), "a briefly missing Folder is not forgotten");
    }

    #[test]
    fn a_never_picked_folder_stays_null() {
        let t = tmp();
        let mut st = State::default();
        let s = save(t.path(), &mut st, Settings::default()).unwrap();
        assert_eq!(s.folder, None);
    }

    #[test]
    fn a_saved_folder_that_is_a_file_loads_as_null() {
        let t = tmp();
        let f = put(t.path(), "plain.md", "x");
        fs::write(t.path().join(FILE), serde_json::json!({ "version": 1, "folder": f }).to_string()).unwrap();
        let mut st = State::default();
        assert_eq!(load(t.path(), &mut st).unwrap().folder, None);
        assert!(st.root.is_none());
    }

    #[test]
    fn korean_paths_round_trip() {
        let t = tmp();
        let cfg = t.path().join("설정 폴더");
        let root = t.path().join("내 노트");
        let inside = put(&root, "하위/한글 문서.md", "안녕");
        let outside = put(t.path(), "다른 곳/고정 문서.md", "고정");
        let mut st = rooted(&root);
        save(&cfg, &mut st, Settings { pinned: vec![pin(&inside, 2), pin(&outside, 1)], ..Settings::default() }).unwrap();

        let raw = fs::read_to_string(cfg.join(FILE)).unwrap();
        assert!(raw.contains("한글 문서.md"), "UTF-8 on disk, not \\u escapes");

        let mut st2 = State::default();
        let s = load(&cfg, &mut st2).unwrap();
        assert_eq!(s.folder.as_deref(), Some(st.root.as_ref().unwrap().to_str().unwrap()));
        assert_eq!(s.pinned, vec![pin(&inside, 2)], "the outside pin was never allowed, so it was dropped");
        assert_eq!(st2.read_document(&inside).unwrap().text, "안녕");
        assert_eq!(st2.read_document(&outside).unwrap_err(), FileError::OutsideFolder);
    }

    #[test]
    fn save_creates_a_missing_config_dir() {
        let t = tmp();
        let cfg = t.path().join("a").join("b");
        let mut st = State::default();
        save(&cfg, &mut st, Settings::default()).unwrap();
        assert!(cfg.join(FILE).is_file());
    }

    /// Marks `path` read-only, runs `f`, restores it (so the temp dir can be removed) and returns what `f` gave.
    #[cfg(windows)]
    fn while_read_only<T>(path: &Path, f: impl FnOnce() -> T) -> T {
        let mut perm = fs::metadata(path).unwrap().permissions();
        perm.set_readonly(true);
        fs::set_permissions(path, perm.clone()).unwrap();
        let out = f();
        perm.set_readonly(false);
        fs::set_permissions(path, perm).unwrap();
        out
    }

    #[cfg(windows)]
    #[test]
    fn a_read_only_settings_file_reports_write_failed_and_keeps_its_bytes() {
        let t = tmp();
        let mut st = State::default();
        save(t.path(), &mut st, Settings { recent_count: 5, ..Settings::default() }).unwrap();
        let path = t.path().join(FILE);
        let before = fs::read(&path).unwrap();
        let err = while_read_only(&path, || save(t.path(), &mut st, Settings { recent_count: 9, ..Settings::default() }));
        assert_eq!(err.unwrap_err(), FileError::WriteFailed);
        assert_eq!(fs::read(&path).unwrap(), before);
        assert!(baks(t.path()).is_empty(), "a file of ours needs no backup");
    }

    #[cfg(windows)]
    #[test]
    fn repeated_failed_saves_of_a_lossy_file_leave_one_backup() {
        let t = tmp();
        let orig = br#"{ "version": 1, "recentCount": 5, "newThing": 1 }"#;
        let path = t.path().join(FILE);
        fs::write(&path, orig).unwrap();
        let mut st = State::default();
        let s = load(t.path(), &mut st).unwrap();
        let (a, b) = while_read_only(&path, || (save(t.path(), &mut st, s.clone()), save(t.path(), &mut st, s.clone())));
        assert_eq!(a.unwrap_err(), FileError::WriteFailed);
        assert_eq!(b.unwrap_err(), FileError::WriteFailed);
        assert_eq!(fs::read(&path).unwrap(), orig);
        let backs = baks(t.path());
        assert_eq!(backs.len(), 1);
        assert_eq!(fs::read(&backs[0]).unwrap(), orig);
    }

    #[cfg(windows)]
    #[test]
    fn an_unreadable_file_at_launch_is_an_error_not_defaults() {
        use std::os::windows::fs::OpenOptionsExt;
        let t = tmp();
        let mut st = State::default();
        save(t.path(), &mut st, Settings { recent_count: 5, ..Settings::default() }).unwrap();
        let hold = fs::OpenOptions::new().read(true).share_mode(0).open(t.path().join(FILE)).unwrap();
        let mut st2 = State::default();
        assert_eq!(load(t.path(), &mut st2).unwrap_err(), FileError::WriteFailed);
        drop(hold);
        assert_eq!(load(t.path(), &mut st2).unwrap().recent_count, 5);
    }

    // ---------- draft recovery ----------

    const ID: &str = "0f3c9a52-7b1e-4d6a-9c2e-5a8b7d1e3f40";

    #[test]
    fn recovery_round_trip_after_a_simulated_crash() {
        let t = tmp();
        let dir = t.path().join(DRAFTS); // does not exist yet: the first write creates it
        assert!(list_recovery(&dir).is_empty());
        save_recovery(&dir, ID, "첫 글", None).unwrap();
        save_recovery(&dir, ID, "두 번째 글\r\n줄", Some(r"C:\d\a.md")).unwrap();
        // a new process: nothing but the files
        let got = list_recovery(&dir);
        assert_eq!(got, vec![Recovery { id: ID.into(), text: "두 번째 글\r\n줄".into(), original_path: Some(r"C:\d\a.md".into()) }]);
        save_recovery(&dir, ID, "세 번째", None).unwrap();
        assert_eq!(list_recovery(&dir)[0].original_path, None, "a write without a path drops the old path");
        let names: Vec<_> = fs::read_dir(&dir).unwrap().flatten().map(|e| e.file_name().to_string_lossy().into_owned()).collect();
        assert_eq!(names, vec![format!("{ID}.md")], "no temp file is left behind");
    }

    #[test]
    fn recovery_delete_removes_both_files_and_tolerates_missing() {
        let t = tmp();
        let dir = t.path().join(DRAFTS);
        save_recovery(&dir, ID, "x", Some(r"C:\d\a.md")).unwrap();
        delete_recovery(&dir, ID).unwrap();
        assert!(fs::read_dir(&dir).unwrap().next().is_none());
        delete_recovery(&dir, ID).unwrap();
        delete_recovery(&t.path().join("nope"), ID).unwrap();
    }

    #[test]
    fn recovery_ids_cannot_name_a_path_outside_the_drafts_dir() {
        let t = tmp();
        let dir = t.path().join(DRAFTS);
        fs::write(t.path().join("victim.md"), "keep").unwrap();
        fs::create_dir_all(&dir).unwrap();
        let long = "a".repeat(65);
        let bad = ["", "..", "../victim", r"..\victim", "a/b", r"a\b", "C:x", "A0", "g", "a.b", "a b", "victim\u{0}", long.as_str()];
        for id in bad {
            assert_eq!(save_recovery(&dir, id, "x", None), Err(FileError::InvalidName), "{id:?}");
            assert_eq!(save_recovery(&dir, id, "x", Some("p")), Err(FileError::InvalidName), "{id:?}");
            assert_eq!(delete_recovery(&dir, id), Err(FileError::InvalidName), "{id:?}");
        }
        assert_eq!(fs::read_to_string(t.path().join("victim.md")).unwrap(), "keep");
        assert!(fs::read_dir(&dir).unwrap().next().is_none());
        let longest = "a".repeat(64);
        save_recovery(&dir, &longest, "x", None).unwrap();
    }

    #[test]
    fn recovery_list_skips_files_that_are_not_ours() {
        let t = tmp();
        let dir = t.path().join(DRAFTS);
        save_recovery(&dir, "b", "b", None).unwrap();
        save_recovery(&dir, "a", "a", None).unwrap();
        fs::write(dir.join("Notes.md"), "n").unwrap(); // not a valid id
        fs::write(dir.join(".km-x.tmp"), "t").unwrap();
        fs::write(dir.join("c.path"), "C:\\orphan.md").unwrap(); // a .path without its .md
        fs::write(dir.join("d.md"), b"\xff\xfe\x00").unwrap(); // not UTF-8: stays on disk, not offered
        let mut ids: Vec<_> = list_recovery(&dir).into_iter().map(|r| r.id).collect();
        ids.sort();
        assert_eq!(ids, ["a", "b"]);
        assert!(dir.join("d.md").exists());
    }

    #[test]
    fn settings_file_with_a_leading_bom_is_read_not_reset() {
        let t = tmp();
        fs::write(t.path().join(FILE), b"\xEF\xBB\xBF{\"version\":1,\"recentCount\":3}").unwrap();
        let mut st = State::default();
        let s = load(t.path(), &mut st).unwrap();
        assert_eq!(s.recent_count, 3);
        save(t.path(), &mut st, s).unwrap();
        assert!(baks(t.path()).is_empty(), "a lossless file is not backed up");
    }
}
