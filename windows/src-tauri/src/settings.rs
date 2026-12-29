// Settings commands. One `settings.json` in the Tauri `app_config_dir`.
// The logic is plain functions over a config dir and `&mut State`, so `cargo test` runs without a Tauri
// runtime; the `#[tauri::command]` functions at the bottom are thin wrappers.
use crate::files::{refresh_pending_pins, replace_file, FileError, Grant, State};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::collections::BTreeMap;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

mod managed;
use managed::Entry;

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

type Extra = Map<String, Value>;

#[derive(Serialize, Deserialize, Debug, Clone, Copy, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub enum Appearance {
    #[default]
    System,
    Light,
    Dark,
}

/// The Swift `KissmarkTextSize` raw values.
#[derive(Serialize, Deserialize, Debug, Clone, Copy, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub enum TextSize {
    XSmall,
    Small,
    #[default]
    Medium,
    Large,
    XLarge,
}

#[derive(Serialize, Deserialize, Debug, Clone, Copy, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub enum TextAlign {
    #[default]
    Start,
    Justify,
}

#[derive(Serialize, Deserialize, Debug, Clone, Copy, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub enum EnglishFont {
    #[default]
    System,
    Inter,
}

// Every struct below follows the `Sidebar` rule: a field this build does not know is collected in `extra`,
// never sent to a window, never written back, and makes `Preferences::lossless` false so the next write backs
// the file up first. Optional values are omitted when `None` and read the same from a missing key or a `null`.

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, Eq)]
#[serde(default)]
pub struct Updates {
    pub enabled: bool,
    #[serde(flatten, skip_serializing)]
    extra: Extra,
}

impl Default for Updates {
    fn default() -> Self {
        Updates { enabled: true, extra: Map::new() }
    }
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, Default)]
#[serde(default, rename_all = "camelCase")]
pub struct Spacing {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub line_height: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub letter_spacing_em: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub measure_ch: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub paragraph_spacing_em: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub indent_em: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub code_line_height: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub code_letter_spacing_em: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub code_measure_ch: Option<f64>,
    #[serde(flatten, skip_serializing)]
    extra: Extra,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, Eq, Default)]
#[serde(default, rename_all = "camelCase")]
pub struct Code {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub font_family: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub wraps_lines: Option<bool>,
    #[serde(flatten, skip_serializing)]
    extra: Extra,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, Eq, Default)]
#[serde(default)]
pub struct SchemeColor {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub light: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub dark: Option<String>,
    #[serde(flatten, skip_serializing)]
    extra: Extra,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, Default)]
#[serde(default, rename_all = "camelCase")]
pub struct Element {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub size_scale: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub weight: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub color: Option<SchemeColor>,
    #[serde(flatten, skip_serializing)]
    extra: Extra,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, Default)]
#[serde(default, rename_all = "camelCase")]
pub struct Typography {
    pub text_size: TextSize,
    pub text_align: TextAlign,
    pub english_font: EnglishFont,
    pub spacing: Spacing,
    pub code: Code,
    /// Keyed by the Swift `ElementKey` raw value (`body`, `h1`, `codeBlock`, ...).
    pub elements: BTreeMap<String, Element>,
    #[serde(flatten, skip_serializing)]
    extra: Extra,
}

const MAX_RECENT: u32 = 30;

/// What the Settings window owns: the preferences half of `settings.json`. It is flattened into `Settings`, so
/// these keys sit at the top level of the file (an unknown top-level key lands in `Settings.extra`).
#[derive(Serialize, Deserialize, Debug, Clone, PartialEq)]
#[serde(default, rename_all = "camelCase")]
pub struct Preferences {
    pub recent_count: u32,
    pub updates: Updates,
    pub text_lint_enabled: bool,
    pub appearance: Appearance,
    pub theme: String,
    /// `"<theme>.<light|dark>"` -> `#RRGGBB`.
    pub theme_accents: BTreeMap<String, String>,
    pub typography: Typography,
    /// A physical KeyboardEvent code with canonical Ctrl/Alt/Shift prefixes.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sidebar_shortcut: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub language: Option<String>,
}

impl Default for Preferences {
    fn default() -> Self {
        Preferences {
            recent_count: 8,
            updates: Updates::default(),
            text_lint_enabled: true,
            appearance: Appearance::System,
            theme: "system".into(),
            theme_accents: BTreeMap::new(),
            typography: Typography::default(),
            sidebar_shortcut: None,
            language: None,
        }
    }
}

fn is_hex(s: &str) -> bool {
    s.len() == 7 && s.starts_with('#') && s.bytes().skip(1).all(|b| b.is_ascii_hexdigit())
}

fn valid_shortcut(value: &str) -> bool {
    let ctrl = value.strip_prefix("Ctrl+");
    let code = ctrl.unwrap_or(value);
    let alt = code.strip_prefix("Alt+");
    let code = alt.unwrap_or(code);
    let shift = code.strip_prefix("Shift+");
    let code = shift.unwrap_or(code);
    let function = matches!(code.as_bytes(), [b'F', b'1'..=b'9'] | [b'F', b'1', b'0'..=b'9'] | [b'F', b'2', b'0'..=b'4']);
    if function {
        return shift.is_none() || ctrl.is_some() || alt.is_some();
    }
    if ctrl.is_none() && alt.is_none() {
        return false;
    }
    matches!(code.as_bytes(), [b'K', b'e', b'y', b'A'..=b'Z'] | [b'D', b'i', b'g', b'i', b't', b'0'..=b'9'])
        || code.strip_prefix("Numpad").is_some_and(|suffix| matches!(suffix.as_bytes(), [b'0'..=b'9'])
            || matches!(suffix, "Add" | "Subtract" | "Multiply" | "Divide" | "Decimal"))
        || matches!(code, "Backquote" | "Minus" | "Equal" | "BracketLeft" | "BracketRight" | "Backslash"
            | "Semicolon" | "Quote" | "Comma" | "Period" | "Slash" | "Space"
            | "ArrowUp" | "ArrowDown" | "ArrowLeft" | "ArrowRight" | "Enter" | "Tab" | "Escape"
            | "Home" | "End" | "Insert" | "Backspace" | "Delete" | "PageUp" | "PageDown")
}

fn language_override(value: &str) -> bool {
    matches!(value, "ko" | "en" | "ja" | "zh-Hans")
}

impl Preferences {
    /// No unknown field at any nesting.
    fn lossless(&self) -> bool {
        let t = &self.typography;
        self.updates.extra.is_empty()
            && t.extra.is_empty()
            && t.spacing.extra.is_empty()
            && t.code.extra.is_empty()
            && t.elements.values().all(|e| e.extra.is_empty() && e.color.as_ref().is_none_or(|c| c.extra.is_empty()))
    }

    /// The Settings window is not trusted with out-of-range values: the recent count is clamped and a color that
    /// is not `#RRGGBB` is dropped (the Mac ignores such a value the same way).
    fn sanitize(&mut self) {
        self.recent_count = self.recent_count.min(MAX_RECENT);
        self.theme_accents.retain(|_, c| is_hex(c));
        if self.sidebar_shortcut.as_deref().is_some_and(|s| !valid_shortcut(s)) {
            self.sidebar_shortcut = None;
        }
        if !self.language.as_deref().is_some_and(language_override) {
            self.language = None;
        }
        for c in self.typography.elements.values_mut().filter_map(|e| e.color.as_mut()) {
            for v in [&mut c.light, &mut c.dark] {
                if v.as_deref().is_some_and(|s| !is_hex(s)) {
                    *v = None;
                }
            }
        }
    }
}

/// The settings JSON. A missing field takes its default; a field this build does not know (top level, in
/// `sidebar`, in a pin or at any typed nesting of `Preferences`) is collected in an `extra` map, never sent to
/// the shell, and makes the next write back the file up first.
#[derive(Serialize, Deserialize, Debug, Clone, PartialEq)]
#[serde(default, rename_all = "camelCase")]
pub struct Settings {
    pub version: u32,
    pub folder: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    archive_folder: Option<String>,
    /// The managed Connections list, sealed (see `managed`). Only `set_connection` changes it; `save`,
    /// `save_prefs` and `save_archive_folder` keep what the file holds.
    #[serde(skip_serializing_if = "Option::is_none")]
    connections: Option<String>,
    pub sidebar_width: f64,
    pub sidebar: Sidebar,
    #[serde(flatten)]
    pub prefs: Preferences,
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
            archive_folder: None,
            connections: None,
            sidebar_width: 260.0,
            sidebar: Sidebar::default(),
            prefs: Preferences::default(),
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
        self.extra.is_empty()
            && self.sidebar.extra.is_empty()
            && self.pinned.iter().all(|p| p.extra.is_empty())
            && self.prefs.lossless()
    }
}

/// `Some((settings, lossless))` for a version 1 file this build can read; `None` for corrupt, unreadable
/// as JSON, wrong field types or any other `version`. Lossless: saving it back drops nothing. The preferences
/// come back sanitized, so every reader and every write below sees clamped counts and valid colors only.
fn parse(bytes: &[u8]) -> Option<(Settings, bool)> {
    // A file saved by Notepad or PowerShell starts with a UTF-8 BOM; serde_json rejects it.
    let bytes = bytes.strip_prefix(b"\xEF\xBB\xBF").unwrap_or(bytes);
    let mut v: Value = serde_json::from_slice(bytes).ok()?;
    if v.get("version").and_then(Value::as_u64) != Some(VERSION as u64) {
        return None;
    }
    // A malformed shortcut should not reset the Folder or other preferences.
    let invalid_shortcut_type = v.get("sidebarShortcut").is_some_and(|s| !s.is_null() && !s.is_string());
    if invalid_shortcut_type {
        v.as_object_mut()?.remove("sidebarShortcut");
    }
    let invalid_language = v.get("language").is_some_and(|value| {
        !value.is_null() && !value.as_str().is_some_and(|s| s == "system" || language_override(s))
    });
    if invalid_language {
        v.as_object_mut()?.remove("language");
    }
    let invalid_connections_type = v.get("connections").is_some_and(|value| !value.is_null() && !value.is_string());
    if invalid_connections_type {
        v.as_object_mut()?.remove("connections");
    }
    let mut s: Settings = serde_json::from_value(v).ok()?;
    s.prefs.sanitize();
    let lossless = !invalid_shortcut_type && !invalid_language && !invalid_connections_type && s.lossless();
    Some((s, lossless))
}

/// The file as `parse` reads it. Missing is `None` like a file that is not ours; one that exists but cannot be
/// read is an error, so nothing goes on to write over it.
fn read_parsed(dir: &Path) -> Result<Option<(Settings, bool)>, FileError> {
    match fs::read(dir.join(FILE)) {
        Ok(b) => Ok(parse(&b)),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(_) => Err(FileError::WriteFailed),
    }
}

fn now_ms() -> u128 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_millis())
}

/// Reads `settings.json`; missing, corrupt or unknown files give defaults (and are left alone). A file that
/// exists but cannot be read (sharing violation, access denied) is an error, so the shell does not go on to
/// save defaults over it without a backup. The preferences are sanitized on the way in; the file is not touched.
/// Sets `State.root` from the saved Folder when it still exists (else `folder` is `None` and the root stays
/// unset, so the shell offers the picker) and stages the saved pins for binding.
pub fn load(dir: &Path, state: &mut State) -> Result<Settings, FileError> {
    state.close_document();
    let mut s = read_parsed(dir)?.map_or_else(Settings::default, |(s, _)| s);
    state.saved_folder = s
        .folder
        .clone()
        .filter(|f| !Path::new(f).exists() || Path::new(f).is_dir());
    s.folder = s.folder.take().and_then(|f| state.set_root(Path::new(&f)).ok());
    state.pins = s.pinned.iter().filter_map(|p| Grant::from_saved(Path::new(&p.path))).collect();
    s.connections = None;
    Ok(s)
}

fn load_session(dir: &Path, state: &Mutex<State>) -> Result<Settings, FileError> {
    let settings = load(dir, &mut state.lock().unwrap_or_else(|e| e.into_inner()))?;
    refresh_pending_pins(state, settings.pinned.iter().map(|p| p.path.as_str()));
    Ok(settings)
}

/// Writes `incoming` atomically. `folder` comes from `State.root`, or while no root is set from the Folder
/// the file last held (`State.saved_folder`), so a removable Folder that was missing at one launch is not
/// forgotten; the value sent is ignored either way. Keep only approved Documents as pins, and publish
/// the new grant list after the atomic write. The file on disk is first copied to `settings.json.bak-<ms>`
/// unless it is a lossless version 1 file. The preferences are not the shell's:
/// `incoming.prefs` is never used. The (sanitized) ones already on disk are kept; a missing or
/// unreadable-as-ours file gets `Preferences::default()`. Returns the shell-facing settings.
pub fn save(dir: &Path, state: &mut State, incoming: Settings) -> Result<Settings, FileError> {
    let path = dir.join(FILE);
    let disk = read_for_write(dir)?;

    let mut s = incoming;
    (s.prefs, s.archive_folder, s.connections) =
        disk.map(|d| (d.prefs, d.archive_folder, d.connections)).unwrap_or_default();
    s.version = VERSION;
    s.extra.clear();
    s.folder = state
        .root
        .as_ref()
        .map(|r| r.to_string_lossy().into_owned())
        .or_else(|| state.saved_folder.clone());
    let mut grants = Vec::with_capacity(s.pinned.len());
    s.pinned.retain(|p| {
        let Some(grant) = state.pin_grant(&p.path) else { return false };
        if grants.iter().any(|g| grant.same_pin(g)) {
            return false;
        }
        grants.push(grant);
        true
    });

    let bytes = serde_json::to_vec_pretty(&s).map_err(|_| FileError::WriteFailed)?;
    replace_file(&path, &bytes)?;
    state.pins = grants;
    s.connections = None;
    Ok(s)
}

/// Makes `dir`, backs the file up unless it is a lossless version 1 file, and returns what the file held when
/// it was ours (`None`: missing, corrupt or another version). An unreadable file is an error, never overwritten.
fn read_for_write(dir: &Path) -> Result<Option<Settings>, FileError> {
    fs::create_dir_all(dir).map_err(|_| FileError::WriteFailed)?;
    let parsed = match fs::read(dir.join(FILE)) {
        Ok(b) => parse(&b),
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err(FileError::WriteFailed),
    };
    if !matches!(parsed, Some((_, true))) {
        backup(dir)?;
    }
    Ok(parsed.map(|(s, _)| s))
}

/// The preferences the file holds, sanitized; defaults for a missing, corrupt or other-version file. Changes
/// nothing (no backup, no directory) and returns no path.
pub fn load_prefs(dir: &Path) -> Result<Preferences, FileError> {
    Ok(read_parsed(dir)?.map_or_else(Preferences::default, |(s, _)| s.prefs))
}

/// Writes `incoming` (clamped by `sanitize`) as the file's preferences and keeps what else the file holds
/// (Folder, pins, recents, sidebar) exactly as it is on disk; the shell's `State` is not involved. A file
/// that is not a lossless version 1 file is backed up first. Returns what was written.
pub fn save_prefs(dir: &Path, mut incoming: Preferences) -> Result<Preferences, FileError> {
    incoming.sanitize();
    let mut s = read_for_write(dir)?.unwrap_or_default();
    s.prefs = incoming;
    let bytes = serde_json::to_vec_pretty(&s).map_err(|_| FileError::WriteFailed)?;
    replace_file(&dir.join(FILE), &bytes)?;
    Ok(s.prefs)
}

pub(crate) fn load_archive_folder(dir: &Path) -> Result<Option<String>, FileError> {
    Ok(read_parsed(dir)?.and_then(|(s, _)| s.archive_folder))
}

pub(crate) fn save_archive_folder(dir: &Path, folder: &str) -> Result<(), FileError> {
    let mut s = read_for_write(dir)?.unwrap_or_default();
    s.archive_folder = Some(folder.to_owned());
    let bytes = serde_json::to_vec_pretty(&s).map_err(|_| FileError::WriteFailed)?;
    replace_file(&dir.join(FILE), &bytes)
}

/// The managed Connections list: empty for a file without one or one sealed by another user or machine.
pub(crate) fn load_connections(dir: &Path) -> Result<Vec<Entry>, FileError> {
    let disk = read_parsed(dir)?;
    let stored = disk.as_ref().and_then(|(s, _)| s.connections.as_deref());
    Ok(managed::open(stored).unwrap_or_default())
}

/// Adds (`selected`) or removes `entry` and returns the whole list in the order it was added. Adding a
/// present entry or removing an absent one changes nothing and writes nothing. Everything else the file
/// holds stays as it is. Back up an unreadable list or a settings file the app cannot round-trip.
pub(crate) fn set_connection(dir: &Path, entry: Entry, selected: bool) -> Result<Vec<Entry>, FileError> {
    let entry = entry.normalized().ok_or(FileError::InvalidName)?;
    let disk = read_parsed(dir)?;
    let stored = disk.as_ref().and_then(|(s, _)| s.connections.as_deref());
    let opened = managed::open(stored);
    let unreadable = opened.is_err();
    let mut next = opened.unwrap_or_default();
    match (next.iter().position(|existing| *existing == entry), selected) {
        (Some(index), false) => { next.remove(index); }
        (None, true) if next.len() < managed::MAX_ENTRIES => next.push(entry),
        (None, true) => return Err(FileError::InvalidName),
        _ => return Ok(next),
    }
    let sealed = managed::seal(&next)?;
    if unreadable {
        backup(dir)?;
    }
    let mut s = read_for_write(dir)?.unwrap_or_default();
    s.connections = sealed;
    let bytes = serde_json::to_vec_pretty(&s).map_err(|_| FileError::WriteFailed)?;
    replace_file(&dir.join(FILE), &bytes)?;
    Ok(next)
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

/// Debug builds only, for the real-app E2E run (windows/scripts/e2e.mjs): `KISSMARK_TEST_PROFILE_DIR` replaces the
/// user's config and local data folders, so a test launch never reads or writes the real settings, pins, recents
/// or Draft recovery files. A release build compiles this to `None`.
fn test_profile_dir() -> Option<PathBuf> {
    cfg!(debug_assertions).then(|| std::env::var_os("KISSMARK_TEST_PROFILE_DIR"))
        .flatten().filter(|dir| !dir.is_empty()).map(PathBuf::from)
}

pub(crate) fn config_dir(app: &tauri::AppHandle) -> Result<PathBuf, FileError> {
    use tauri::Manager;
    if let Some(dir) = test_profile_dir() {
        return Ok(dir.join("config"));
    }
    app.path().app_config_dir().map_err(|_| FileError::NotFound)
}

/// `None` follows the OS theme.
fn native_theme(appearance: Appearance) -> Option<tauri::Theme> {
    match appearance {
        Appearance::System => None,
        Appearance::Light => Some(tauri::Theme::Light),
        Appearance::Dark => Some(tauri::Theme::Dark),
    }
}

/// The title bars are native, so the page's Appearance does not reach them: set it on every window that
/// exists. The Settings window is built on its first open; its own `load_preferences` applies it before the
/// page shows the window.
pub fn apply_native_theme(app: &tauri::AppHandle, appearance: Appearance) {
    use tauri::Manager;
    for label in ["main", WINDOW] {
        if let Some(w) = app.get_webview_window(label) {
            let _ = w.set_theme(native_theme(appearance));
        }
    }
}

/// At launch: the saved Appearance (the OS theme for a missing or unreadable file) on the shell's title bar.
pub fn apply_saved_native_theme(app: &tauri::AppHandle) {
    if let Some(p) = config_dir(app).ok().and_then(|d| load_prefs(&d).ok()) {
        apply_native_theme(app, p.appearance);
    }
}

#[tauri::command]
pub async fn load_settings(app: tauri::AppHandle, s: tauri::State<'_, Mutex<State>>) -> Result<Settings, FileError> {
    load_session(&config_dir(&app)?, &s)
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

/// Called by the Settings window to read, and by it alone to write (`scoped` in main.rs). Both lock the shell's
/// `Mutex<State>` only to order themselves against `save_settings`; the state itself is not read or changed.
/// Loading also applies the saved Appearance to the native title bars, before the page shows its window.
#[tauri::command]
pub async fn load_preferences(app: tauri::AppHandle, s: tauri::State<'_, Mutex<State>>) -> Result<Preferences, FileError> {
    let dir = config_dir(&app)?;
    let _g = s.lock().unwrap_or_else(|e| e.into_inner());
    let prefs = load_prefs(&dir)?;
    apply_native_theme(&app, prefs.appearance);
    Ok(prefs)
}

/// After the write, the native title bars take the written Appearance and `preferences-changed` goes to the
/// `main` window only, with the written `Preferences`. Both happen while the lock is held, so they reach the
/// shell in the order the writes landed.
#[tauri::command]
pub async fn save_preferences(
    preferences: Preferences,
    app: tauri::AppHandle,
    s: tauri::State<'_, Mutex<State>>,
) -> Result<Preferences, FileError> {
    use tauri::Emitter;
    let dir = config_dir(&app)?;
    let _g = s.lock().unwrap_or_else(|e| e.into_inner());
    let saved = save_prefs(&dir, preferences)?;
    // The file is written; a window that cannot be told (the shell is closing) does not undo that.
    apply_native_theme(&app, saved.appearance);
    let _ = app.emit_to("main", "preferences-changed", &saved);
    Ok(saved)
}

pub const WINDOW: &str = "settings";

/// Set once the Settings page has applied its theme and may be seen. The window is built hidden
/// (`visible: false` in tauri.conf.json); until then `open_settings` leaves it hidden.
#[derive(Default)]
pub struct SettingsReady(AtomicBool);

fn focus(w: &tauri::WebviewWindow) -> Result<(), String> {
    let _ = w.unminimize();
    w.show().and_then(|_| w.set_focus()).map_err(|e| e.to_string())
}

/// Opens the Settings window from its `tauri.conf.json` entry (`create: false`), or brings the open one forward:
/// there is never more than one. A window just built stays hidden, and so does one asked for again before its
/// page is ready: the page shows it with `show_localized_settings`. The native close button only hides it (`on_window_event`
/// in main.rs), so a reopen shows the same window at the size the user left it; it is destroyed when the shell exits.
#[tauri::command]
pub async fn open_settings(app: tauri::AppHandle, ready: tauri::State<'_, SettingsReady>) -> Result<(), String> {
    use tauri::Manager;
    let w = match app.get_webview_window(WINDOW) {
        Some(w) => w,
        None => {
            let cfg = app.config().app.windows.iter().find(|w| w.label == WINDOW).ok_or("settings window is not configured")?;
            match tauri::WebviewWindowBuilder::from_config(&app, cfg).and_then(|b| b.build()) {
                Ok(w) => w,
                // A second call that raced this one built it first: use that one.
                Err(e) => app.get_webview_window(WINDOW).ok_or_else(|| e.to_string())?,
            }
        }
    };
    if ready.0.load(Ordering::Acquire) { focus(&w) } else { Ok(()) }
}

/// Behind the `show_localized_settings` command (main.rs): the Settings page calls it once, after its first load
/// has applied the theme (or rendered why it could not load), the first moment the window may be seen.
pub async fn show_settings(window: tauri::WebviewWindow, ready: tauri::State<'_, SettingsReady>) -> Result<(), String> {
    ready.0.store(true, Ordering::Release);
    focus(&window)
}

fn drafts_dir(app: &tauri::AppHandle) -> Result<PathBuf, FileError> {
    use tauri::Manager;
    if let Some(dir) = test_profile_dir() {
        return Ok(dir.join("local").join(DRAFTS));
    }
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

// ---------- managed Connections (Settings window only, `allowed` in main.rs) ----------

/// Both commands lock the shell's `Mutex<State>` only to order themselves against `save_settings`.
#[tauri::command]
pub async fn load_connection_selections(app: tauri::AppHandle, s: tauri::State<'_, Mutex<State>>) -> Result<Vec<Entry>, FileError> {
    let dir = config_dir(&app)?;
    let _g = s.lock().unwrap_or_else(|e| e.into_inner());
    load_connections(&dir)
}

#[tauri::command]
pub async fn set_connection_selection(
    entry: Entry,
    selected: bool,
    app: tauri::AppHandle,
    s: tauri::State<'_, Mutex<State>>,
) -> Result<Vec<Entry>, FileError> {
    let dir = config_dir(&app)?;
    let _g = s.lock().unwrap_or_else(|e| e.into_inner());
    set_connection(&dir, entry, selected)
}

/// `kissmark-mcp.exe` beside this executable, or `null` when it is not there. It is never run.
#[tauri::command]
pub fn connection_helper_path() -> Option<String> {
    std::env::current_exe().ok().and_then(|exe| managed::helper_beside(&exe))
}

/// The OS folder dialog for the install sheet's project. Changes neither the Folder nor any preference.
#[tauri::command]
pub async fn pick_connection_project(title: String, app: tauri::AppHandle) -> Result<Option<String>, FileError> {
    let Some(picked) = crate::files::pick_folder_path(&app, title)? else {
        return Ok(None);
    };
    managed::directory(picked).map(Some)
}

// ---------- tests ----------

#[cfg(test)]
mod tests;
