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

/// Set by `show_settings`: the Settings page has applied its theme and may be seen. The window is built hidden
/// (`visible: false` in tauri.conf.json); until then `open_settings` leaves it hidden.
#[derive(Default)]
pub struct SettingsReady(AtomicBool);

fn focus(w: &tauri::WebviewWindow) -> Result<(), String> {
    let _ = w.unminimize();
    w.show().and_then(|_| w.set_focus()).map_err(|e| e.to_string())
}

/// Opens the Settings window from its `tauri.conf.json` entry (`create: false`), or brings the open one forward:
/// there is never more than one. A window just built stays hidden, and so does one asked for again before its
/// page is ready: the page shows it with `show_settings`. The native close button only hides it (`on_window_event`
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

/// Called once by the Settings page, after its first load has applied the theme (or rendered why it could not
/// load): the first moment the window may be seen. Settings window only (`scoped` in main.rs).
#[tauri::command]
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

    use serde_json::json;

    /// Every field set, in every nesting.
    fn full_prefs() -> Preferences {
        Preferences {
            recent_count: 12,
            updates: Updates { enabled: false, ..Updates::default() },
            text_lint_enabled: false,
            appearance: Appearance::Dark,
            theme: "paper".into(),
            theme_accents: BTreeMap::from([("paper.dark".to_string(), "#112233".to_string())]),
            sidebar_shortcut: Some("Ctrl+Alt+KeyK".into()),
            language: Some("en".into()),
            typography: Typography {
                text_size: TextSize::XLarge,
                text_align: TextAlign::Justify,
                english_font: EnglishFont::Inter,
                spacing: Spacing { line_height: Some(1.7), code_measure_ch: Some(80.0), ..Spacing::default() },
                code: Code { font_family: Some("Cascadia Mono".into()), wraps_lines: Some(false), ..Code::default() },
                elements: BTreeMap::from([(
                    "h1".to_string(),
                    Element {
                        size_scale: Some(1.25),
                        weight: Some(600),
                        color: Some(SchemeColor { light: Some("#AA0000".into()), ..SchemeColor::default() }),
                        ..Element::default()
                    },
                )]),
                ..Typography::default()
            },
        }
    }

    fn file_json(dir: &Path) -> Value {
        serde_json::from_slice(&fs::read(dir.join(FILE)).unwrap()).unwrap()
    }

    #[test]
    fn sidebar_shortcut_survives_preferences_and_shell_saves_with_unknown_field_backup() {
        let t = tmp();
        let original = br#"{"version":1,"recentCount":4,"futurePreference":true}"#;
        fs::write(t.path().join(FILE), original).unwrap();
        let mut prefs = load_prefs(t.path()).unwrap();
        assert_eq!(prefs.sidebar_shortcut, None);
        assert_eq!(prefs.recent_count, 4);

        prefs.sidebar_shortcut = Some("Ctrl+Alt+KeyK".into());
        save_prefs(t.path(), prefs).unwrap();
        assert_eq!(fs::read(&baks(t.path())[0]).unwrap(), original);
        let shell = save(t.path(), &mut State::default(), Settings::default()).unwrap();
        assert_eq!(shell.version, 1);
        assert_eq!(shell.prefs.sidebar_shortcut.as_deref(), Some("Ctrl+Alt+KeyK"));
        assert_eq!(file_json(t.path())["sidebarShortcut"], "Ctrl+Alt+KeyK");

        let mut prefs = load_prefs(t.path()).unwrap();
        prefs.sidebar_shortcut = None;
        save_prefs(t.path(), prefs).unwrap();
        assert_eq!(load_prefs(t.path()).unwrap().sidebar_shortcut, None);
    }

    #[test]
    fn text_lint_opt_out_survives_both_save_paths_and_unknown_fields_are_backed_up() {
        let t = tmp();
        let original = br#"{"version":1,"futurePreference":true}"#;
        fs::write(t.path().join(FILE), original).unwrap();
        let mut prefs = load_prefs(t.path()).unwrap();
        assert!(prefs.text_lint_enabled);

        prefs.text_lint_enabled = false;
        save_prefs(t.path(), prefs).unwrap();
        assert_eq!(fs::read(&baks(t.path())[0]).unwrap(), original);
        let shell = save(t.path(), &mut State::default(), Settings::default()).unwrap();
        assert_eq!(shell.version, 1);
        assert!(!shell.prefs.text_lint_enabled);
        assert!(!load_prefs(t.path()).unwrap().text_lint_enabled);
        assert_eq!(file_json(t.path())["textLintEnabled"], false);
    }

    #[test]
    fn archive_folder_can_only_be_replaced_by_the_native_picker_save() {
        let t = tmp();
        let dir = t.path();
        let original = br#"{"version":1,"recentCount":4,"futurePreference":true}"#;
        fs::write(dir.join(FILE), original).unwrap();
        assert!(load_archive_folder(dir).unwrap().is_none());

        save_archive_folder(dir, r"C:\Archive").unwrap();
        assert_eq!(fs::read(&baks(dir)[0]).unwrap(), original);
        let mut prefs = load_prefs(dir).unwrap();
        assert_eq!(prefs.recent_count, 4);
        prefs.recent_count = 5;
        save_prefs(dir, prefs).unwrap();
        let incoming = Settings { archive_folder: Some(r"C:\Unapproved".into()), ..Settings::default() };
        save(dir, &mut State::default(), incoming).unwrap();
        let written = file_json(dir);
        assert_eq!(written["archiveFolder"], r"C:\Archive");
        assert_eq!(written["recentCount"], 5);
    }

    #[test]
    fn sidebar_shortcut_rejects_malformed_values_without_losing_other_preferences() {
        for value in ["", "KeyK", "Shift+F8", "Ctrl+KeyQ\n", "Ctrl+KeyKK", "F05", "F25"] {
            let json = json!({"version": 1, "recentCount": 4, "sidebarShortcut": value});
            let (s, _) = parse(&serde_json::to_vec(&json).unwrap()).unwrap();
            assert_eq!(s.prefs.sidebar_shortcut, None, "{value:?}");
            assert_eq!(s.prefs.recent_count, 4);
        }
        for value in [json!(7), json!({"future": "key"})] {
            let json = json!({"version": 1, "recentCount": 4, "sidebarShortcut": value});
            let (s, lossless) = parse(&serde_json::to_vec(&json).unwrap()).unwrap();
            assert_eq!(s.prefs.sidebar_shortcut, None);
            assert_eq!(s.prefs.recent_count, 4);
            assert!(!lossless, "the original bytes must be backed up");
        }
        let (s, _) = parse(br#"{"version":1,"sidebarShortcut":"F8"}"#).unwrap();
        assert_eq!(s.prefs.sidebar_shortcut.as_deref(), Some("F8"));
    }

    #[test]
    fn language_survives_preference_and_shell_writes_and_omits_system() {
        let t = tmp();
        let original = br#"{"version":1,"recentCount":4,"futurePreference":true}"#;
        fs::write(t.path().join(FILE), original).unwrap();
        let mut prefs = load_prefs(t.path()).unwrap();
        assert_eq!(prefs.language, None);
        assert_eq!(prefs.recent_count, 4);

        let mut state = State::default();
        for language in ["en", "ko", "ja", "zh-Hans"] {
            prefs.language = Some(language.into());
            prefs = save_prefs(t.path(), prefs).unwrap();
            let shell = save(t.path(), &mut state, Settings::default()).unwrap();
            assert_eq!(shell.prefs.language.as_deref(), Some(language));
            assert_eq!(load_prefs(t.path()).unwrap().language.as_deref(), Some(language));
            assert_eq!(file_json(t.path())["language"], language);
            assert_eq!(file_json(t.path())["version"], 1);
        }
        let backups = baks(t.path());
        assert_eq!(backups.len(), 1);
        assert_eq!(fs::read(&backups[0]).unwrap(), original);

        prefs.language = Some("system".into());
        save_prefs(t.path(), prefs).unwrap();
        assert_eq!(load_prefs(t.path()).unwrap().language, None);
        assert!(file_json(t.path()).get("language").is_none());
    }

    #[test]
    fn an_unrecognized_language_keeps_other_settings_and_is_backed_up() {
        for value in [json!("unknown"), json!({"future": "language"})] {
            let t = tmp();
            let original = serde_json::to_vec(&json!({"version": 1, "recentCount": 4, "language": value})).unwrap();
            fs::write(t.path().join(FILE), &original).unwrap();
            let prefs = load_prefs(t.path()).unwrap();
            assert_eq!(prefs.language, None);
            assert_eq!(prefs.recent_count, 4);
            save_prefs(t.path(), prefs).unwrap();
            assert_eq!(fs::read(&baks(t.path())[0]).unwrap(), original);
            assert!(file_json(t.path()).get("language").is_none());
        }
    }

    #[test]
    fn a_malformed_connections_field_keeps_other_settings() {
        let t = tmp();
        let original = br#"{"version":1,"recentCount":4,"connections":{"invalid":true}}"#;
        fs::write(t.path().join(FILE), original).unwrap();
        assert!(load_connections(t.path()).unwrap().is_empty());
        let prefs = load_prefs(t.path()).unwrap();
        assert_eq!(prefs.recent_count, 4);
        save_prefs(t.path(), prefs).unwrap();
        assert_eq!(fs::read(&baks(t.path())[0]).unwrap(), original);
        assert!(file_json(t.path()).get("connections").is_none());
    }

    #[test]
    fn missing_file_loads_defaults_and_sets_no_root() {
        let t = tmp();
        let mut st = State::default();
        let s = load(t.path(), &mut st).unwrap();
        assert_eq!(s, Settings::default());
        assert!(st.root.is_none() && st.pins.is_empty());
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
            prefs: Preferences { recent_count: 12, ..Preferences::default() },
            info_expanded: false,
            pinned: vec![pin(&a, 1764720000000)],
            recent: vec![Recent { path: a.clone(), opened_at: 1764720100000 }],
            ..Settings::default()
        };
        // The Settings window owns the preferences: the shell's save keeps what is on disk and ignores `want.prefs`.
        save_prefs(t.path(), want.prefs.clone()).unwrap();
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
        assert_eq!((s.prefs.recent_count, s.sidebar_width, s.info_expanded), (3, 260.0, true));
        assert_eq!(s.prefs, Preferences { recent_count: 3, ..Preferences::default() }, "an old file has no new field");
        assert_eq!(load_prefs(t.path()).unwrap(), s.prefs);
        save(t.path(), &mut st, s).unwrap();
        assert!(baks(t.path()).is_empty());
    }

    #[test]
    fn corrupt_files_load_defaults_and_survive_in_a_backup() {
        let cases: [&[u8]; 7] = [
            b"{ not json",
            b"",
            b"[]",
            b"\xff\xfe\x00binary",
            br#"{ "version": 1, "recentCount": "many" }"#,
            br#"{ "version": 1, "appearance": "neon" }"#,
            br#"{ "version": 1, "typography": { "spacing": { "lineHeight": "tall" } } }"#,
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
        assert_eq!(s.prefs.recent_count, 5, "the known fields still load");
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
        assert_eq!(st.pins.len(), 1);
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
    fn unpin_revokes_an_outside_document_after_successful_save() {
        let t = tmp();
        let doc = put(t.path(), "pinned.md", "pinned");
        let mut st = rooted(t.path());
        let outside_root = t.path().join("other");
        fs::create_dir(&outside_root).unwrap();
        save(t.path(), &mut st, Settings { pinned: vec![pin(&doc, 1)], ..Settings::default() }).unwrap();
        st.set_root(&outside_root).unwrap();
        assert!(st.reveal_target(&doc).is_ok());

        save(t.path(), &mut st, Settings::default()).unwrap();
        assert_eq!(st.reveal_target(&doc), Err(FileError::OutsideFolder));
    }

    #[test]
    fn saving_the_same_pin_reuses_its_bound_parent_even_when_the_path_now_points_elsewhere() {
        let t = tmp();
        let pin_dir = t.path().join("pins");
        let doc = put(&pin_dir, "Pinned.md", "original");
        let root = t.path().join("root");
        fs::create_dir(&root).unwrap();
        let mut st = rooted(t.path());
        let pinned = Settings { pinned: vec![pin(&doc, 1)], ..Settings::default() };
        save(t.path(), &mut st, pinned.clone()).unwrap();

        fs::rename(&pin_dir, t.path().join("moved")).unwrap();
        put(&pin_dir, "Pinned.md", "different parent");
        assert_eq!(st.read_document(&doc).unwrap().text, "different parent", "still inside the approved Folder");
        save(t.path(), &mut st, pinned).unwrap();
        st.set_root(&root).unwrap();
        assert_eq!(st.reveal_target(&doc), Err(FileError::OutsideFolder));
    }

    #[test]
    fn reloading_settings_revokes_the_open_grant_of_an_unpinned_document() {
        let t = tmp();
        let doc = put(t.path(), "pinned.md", "pin");
        let root = t.path().join("root");
        fs::create_dir(&root).unwrap();
        let mut st = rooted(t.path());
        save(t.path(), &mut st, Settings { pinned: vec![pin(&doc, 1)], ..Settings::default() }).unwrap();
        st.set_root(&root).unwrap();
        st.open_document(&doc).unwrap();
        save(t.path(), &mut st, Settings::default()).unwrap();
        assert_eq!(st.read_document(&doc).unwrap().text, "pin");

        let state = Mutex::new(st);
        load_session(t.path(), &state).unwrap();
        assert_eq!(state.into_inner().unwrap().reveal_target(&doc), Err(FileError::OutsideFolder));
    }

    #[test]
    fn unpinned_open_document_is_readable_and_writable_until_closed_or_replaced() {
        let t = tmp();
        let doc = put(t.path(), "pinned.md", "pinned");
        let root = t.path().join("root");
        let next = put(&root, "next.md", "next");
        let mut st = rooted(t.path());
        let pinned = Settings { pinned: vec![pin(&doc, 1)], ..Settings::default() };
        save(t.path(), &mut st, pinned.clone()).unwrap();
        st.set_root(&root).unwrap();

        let opened = st.open_document(&doc).unwrap();
        save(t.path(), &mut st, Settings::default()).unwrap();
        let updated = st.write_document(&doc, "edited", false, Some(opened.version)).unwrap();
        assert_eq!(st.read_document(&doc).unwrap().version, updated);
        assert_eq!(st.read_document(&doc).unwrap().text, "edited");
        assert!(st.open_document(&root.join("missing.md").to_string_lossy()).is_err());
        assert!(st.reveal_target(&doc).is_ok(), "a failed open keeps the active grant");

        save(t.path(), &mut st, pinned).unwrap();
        save(t.path(), &mut st, Settings::default()).unwrap();
        st.close_document();
        assert_eq!(st.read_document(&doc), Err(FileError::OutsideFolder));
        assert_eq!(st.write_document(&doc, "closed", false, None), Err(FileError::OutsideFolder));

        st.set_root(t.path()).unwrap();
        st.open_document(&doc).unwrap();
        st.set_root(&root).unwrap();
        st.open_document(&next).unwrap();
        assert_eq!(st.reveal_target(&doc), Err(FileError::OutsideFolder));
    }

    #[test]
    fn rename_moves_pin_and_open_grants_before_the_next_settings_save() {
        let t = tmp();
        let doc = put(t.path(), "old.md", "pinned");
        let root = t.path().join("root");
        fs::create_dir(&root).unwrap();
        let mut st = rooted(t.path());
        save(t.path(), &mut st, Settings { pinned: vec![pin(&doc, 1)], ..Settings::default() }).unwrap();
        st.set_root(&root).unwrap();
        st.open_document(&doc).unwrap();
        let renamed = st.rename_document(&doc, "new").unwrap();
        fs::write(&doc, "different file").unwrap();
        assert_eq!(st.reveal_target(&doc), Err(FileError::OutsideFolder));
        st.close_document();
        assert_eq!(st.read_document(&renamed.path).unwrap().text, "pinned");
        let moved = pin(&renamed.path, 1);
        let saved = save(t.path(), &mut st, Settings { pinned: vec![pin(&doc, 1), moved.clone()], ..Settings::default() }).unwrap();
        assert_eq!(saved.pinned, vec![moved]);
    }

    #[cfg(windows)]
    #[test]
    fn failed_settings_replace_neither_grants_a_new_pin_nor_revokes_the_saved_one() {
        use std::os::windows::fs::OpenOptionsExt;
        let t = tmp();
        let old = put(t.path(), "old.md", "old pin");
        let root = t.path().join("root");
        let new = put(&root, "new.md", "new pin");
        let other_root = t.path().join("other");
        fs::create_dir(&other_root).unwrap();
        let mut st = rooted(t.path());
        let pinned = Settings { pinned: vec![pin(&old, 1)], ..Settings::default() };
        save(t.path(), &mut st, pinned.clone()).unwrap();
        st.set_root(&root).unwrap();

        // Both validation and reading the current settings can succeed. Replacing the file cannot.
        let _hold = fs::OpenOptions::new().read(true).share_mode(0x1 | 0x2).open(t.path().join(FILE)).unwrap();
        let incoming = Settings { pinned: vec![pin(&new, 2)], ..Settings::default() };
        assert_eq!(save(t.path(), &mut st, incoming), Err(FileError::WriteFailed));
        assert_eq!(read_parsed(t.path()).unwrap().unwrap().0.pinned, pinned.pinned);
        st.set_root(&other_root).unwrap();
        assert!(st.reveal_target(&old).is_ok());
        assert_eq!(st.reveal_target(&new), Err(FileError::OutsideFolder));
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

        let state = Mutex::new(State::default());
        let s = load_session(t.path(), &state).unwrap();
        let st = state.into_inner().unwrap();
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
        save_prefs(t.path(), Preferences { recent_count: 5, ..Preferences::default() }).unwrap();
        let path = t.path().join(FILE);
        let before = fs::read(&path).unwrap();
        let err = while_read_only(&path, || save(t.path(), &mut st, Settings::default()));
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
        save_prefs(t.path(), Preferences { recent_count: 5, ..Preferences::default() }).unwrap();
        let hold = fs::OpenOptions::new().read(true).share_mode(0).open(t.path().join(FILE)).unwrap();
        let mut st2 = State::default();
        assert_eq!(load(t.path(), &mut st2).unwrap_err(), FileError::WriteFailed);
        drop(hold);
        assert_eq!(load(t.path(), &mut st2).unwrap().prefs.recent_count, 5);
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
        assert_eq!(s.prefs.recent_count, 3);
        save(t.path(), &mut st, s).unwrap();
        assert!(baks(t.path()).is_empty(), "a lossless file is not backed up");
    }

    // ---------- preferences ----------

    #[test]
    fn preference_defaults_match_the_mac() {
        let p = Preferences::default();
        assert_eq!((p.recent_count, p.updates.enabled, p.appearance, p.theme.as_str()), (8, true, Appearance::System, "system"));
        assert!(p.theme_accents.is_empty());
        let t = p.typography;
        assert_eq!((t.text_size, t.text_align, t.english_font), (TextSize::Medium, TextAlign::Start, EnglishFont::System));
        assert_eq!((t.spacing, t.code, t.elements.len()), (Spacing::default(), Code::default(), 0));
    }

    #[test]
    fn preferences_round_trip_and_serialized_shape() {
        let t = tmp();
        let want = full_prefs();
        assert_eq!(save_prefs(t.path(), want.clone()).unwrap(), want);
        assert_eq!(load_prefs(t.path()).unwrap(), want);

        let v = file_json(t.path());
        assert_eq!(v["version"], 1);
        assert_eq!(v["recentCount"], 12);
        assert_eq!(v["updates"], json!({ "enabled": false }));
        assert_eq!(v["appearance"], "dark");
        assert_eq!(v["language"], "en");
        assert_eq!(v["theme"], "paper");
        assert_eq!(v["themeAccents"], json!({ "paper.dark": "#112233" }));
        let ty = &v["typography"];
        assert_eq!((&ty["textSize"], &ty["textAlign"], &ty["englishFont"]), (&json!("xLarge"), &json!("justify"), &json!("inter")));
        assert_eq!(ty["spacing"], json!({ "lineHeight": 1.7, "codeMeasureCh": 80.0 }));
        assert_eq!(ty["code"], json!({ "fontFamily": "Cascadia Mono", "wrapsLines": false }));
        assert_eq!(ty["elements"]["h1"], json!({ "sizeScale": 1.25, "weight": 600, "color": { "light": "#AA0000" } }));

        let mut st = State::default();
        assert_eq!(load(t.path(), &mut st).unwrap().prefs, want, "the shell's load result carries them too");
        assert!(baks(t.path()).is_empty(), "a clean round trip makes no backup");
    }

    #[test]
    fn null_and_missing_optionals_read_the_same_and_are_not_written() {
        let t = tmp();
        save_prefs(t.path(), full_prefs()).unwrap();
        let cleared: Preferences = serde_json::from_value(json!({
            "typography": {
                "spacing": { "lineHeight": null, "measureCh": 66 },
                "code": { "fontFamily": null },
                "elements": { "body": { "weight": null, "color": null } }
            }
        }))
        .unwrap();
        assert_eq!(cleared.typography.spacing.line_height, None);
        save_prefs(t.path(), cleared).unwrap();
        let v = file_json(t.path());
        let ty = &v["typography"];
        assert_eq!(ty["spacing"], json!({ "measureCh": 66.0 }));
        assert_eq!(ty["code"], json!({}));
        assert_eq!(ty["elements"], json!({ "body": {} }));
        assert_eq!(load_prefs(t.path()).unwrap().typography.spacing.code_measure_ch, None, "a save replaces, it does not merge");
    }

    #[test]
    fn unknown_field_at_every_typed_nesting_is_kept_in_a_backup() {
        let cases: [(&str, &str); 7] = [
            (r#"{ "version": 1, "futureTop": 1 }"#, "futureTop"),
            (r#"{ "version": 1, "updates": { "enabled": false, "futureUpdates": 1 } }"#, "futureUpdates"),
            (r#"{ "version": 1, "typography": { "textSize": "small", "futureTypography": 1 } }"#, "futureTypography"),
            (r#"{ "version": 1, "typography": { "spacing": { "lineHeight": 1.4, "futureSpacing": 1 } } }"#, "futureSpacing"),
            (r#"{ "version": 1, "typography": { "code": { "wrapsLines": true, "futureCode": 1 } } }"#, "futureCode"),
            (r#"{ "version": 1, "typography": { "elements": { "h2": { "weight": 500, "futureElement": 1 } } } }"#, "futureElement"),
            (
                r##"{ "version": 1, "typography": { "elements": { "h2": { "color": { "dark": "#010203", "futureColor": 1 } } } } }"##,
                "futureColor",
            ),
        ];
        for (orig, key) in cases {
            for by_prefs in [false, true] {
                let t = tmp();
                fs::write(t.path().join(FILE), orig).unwrap();
                let mut st = State::default();
                let s = load(t.path(), &mut st).unwrap();
                let before = load_prefs(t.path()).unwrap();
                assert!(!serde_json::to_string(&s).unwrap().contains(key), "{key}: never reaches the shell");
                assert!(!serde_json::to_string(&before).unwrap().contains(key), "{key}: never reaches the Settings window");
                assert_eq!(fs::read(t.path().join(FILE)).unwrap(), orig.as_bytes(), "{key}: loading changes nothing");
                assert!(baks(t.path()).is_empty());

                if by_prefs {
                    save_prefs(t.path(), before.clone()).unwrap();
                } else {
                    save(t.path(), &mut st, s).unwrap();
                }
                let b = baks(t.path());
                assert_eq!(b.len(), 1, "{key} by_prefs={by_prefs}");
                assert_eq!(fs::read(&b[0]).unwrap(), orig.as_bytes());
                assert!(!fs::read_to_string(t.path().join(FILE)).unwrap().contains(key));
                // The known part survives the rewrite.
                assert_eq!(serde_json::to_value(load_prefs(t.path()).unwrap()).unwrap(), serde_json::to_value(&before).unwrap());
            }
        }
    }

    #[test]
    fn shell_and_preference_writes_keep_each_others_fields() {
        let t = tmp();
        let folder = t.path().join("notes");
        let a = put(&folder, "a.md", "a");
        let mut st = rooted(&folder);
        // The shell loaded before the Settings window changed anything.
        let stale = load(t.path(), &mut st).unwrap();
        assert_eq!(stale.prefs, Preferences::default());

        save_prefs(t.path(), full_prefs()).unwrap();
        let shell = Settings { sidebar_width: 321.0, pinned: vec![pin(&a, 5)], ..stale };
        let written = save(t.path(), &mut st, shell).unwrap();
        assert_eq!(written.prefs, full_prefs(), "the shell's stale preferences do not overwrite the newer ones");
        assert_eq!(load_prefs(t.path()).unwrap(), full_prefs());

        let mut next = full_prefs();
        next.appearance = Appearance::Light;
        next.recent_count = 3;
        assert_eq!(save_prefs(t.path(), next.clone()).unwrap(), next);
        let mut st2 = State::default();
        let s = load(t.path(), &mut st2).unwrap();
        assert_eq!(s.prefs, next);
        assert_eq!((s.sidebar_width, s.pinned.clone()), (321.0, vec![pin(&a, 5)]), "the preferences write keeps the shell's fields");
        assert_eq!(s.folder.as_deref(), Some(st.root.as_ref().unwrap().to_str().unwrap()));
        assert_eq!(st.root, st2.root, "preferences do not change the shell's Folder");
        let other = t.path().join("other");
        fs::create_dir(&other).unwrap();
        st.set_root(&other).unwrap();
        assert!(st.reveal_target(&a).is_ok(), "preferences do not revoke the shell's pin grant");
        assert!(baks(t.path()).is_empty());
    }

    #[test]
    fn a_preferences_write_over_a_file_that_is_not_ours_backs_it_up() {
        let cases: [&[u8]; 2] = [b"{ not json", br#"{ "version": 2, "folder": "C:\\x" }"#];
        for orig in cases {
            let t = tmp();
            fs::write(t.path().join(FILE), orig).unwrap();
            save_prefs(t.path(), full_prefs()).unwrap();
            let b = baks(t.path());
            assert_eq!((b.len(), fs::read(&b[0]).unwrap()), (1, orig.to_vec()));
            assert_eq!(load_prefs(t.path()).unwrap(), full_prefs());
            save_prefs(t.path(), full_prefs()).unwrap();
            assert_eq!(baks(t.path()).len(), 1, "the file is ours now");
        }
    }

    #[test]
    fn loading_preferences_changes_nothing() {
        let t = tmp();
        let dir = t.path().join("not-yet");
        assert_eq!(load_prefs(&dir).unwrap(), Preferences::default());
        assert!(!dir.exists(), "no directory made");

        let cases: [&[u8]; 2] = [b"{ not json", br#"{ "version": 1, "futureTop": 1, "recentCount": 4 }"#];
        for orig in cases {
            let t = tmp();
            fs::write(t.path().join(FILE), orig).unwrap();
            load_prefs(t.path()).unwrap();
            assert_eq!(fs::read(t.path().join(FILE)).unwrap(), orig);
            assert!(baks(t.path()).is_empty());
        }
    }

    #[test]
    fn save_prefs_clamps_the_recent_count_and_drops_malformed_colors() {
        let t = tmp();
        let mut p = full_prefs();
        p.recent_count = 999;
        p.theme_accents.insert("paper.light".into(), "red; background: url(x)".into());
        p.typography.elements.get_mut("h1").unwrap().color =
            Some(SchemeColor { light: Some("#12345".into()), dark: Some("#abcdef".into()), ..SchemeColor::default() });
        let saved = save_prefs(t.path(), p).unwrap();
        assert_clean(&saved);
        assert_eq!(load_prefs(t.path()).unwrap(), saved);
    }

    /// A version 1 file of ours holding values the Settings window never writes.
    const DIRTY: &str = r##"{
        "version": 1, "recentCount": 999,
        "themeAccents": { "paper.dark": "#112233", "paper.light": "red; background: url(x)" },
        "typography": { "elements": { "h1": { "color": { "light": "#12345", "dark": "#abcdef" } } } }
    }"##;

    fn assert_clean(p: &Preferences) {
        assert_eq!(p.recent_count, 30);
        assert_eq!(p.theme_accents.keys().collect::<Vec<_>>(), ["paper.dark"]);
        let c = p.typography.elements["h1"].color.as_ref().unwrap();
        assert_eq!((c.light.as_deref(), c.dark.as_deref()), (None, Some("#abcdef")));
    }

    #[test]
    fn both_loaders_sanitize_what_they_read_and_leave_the_file_alone() {
        let t = tmp();
        fs::write(t.path().join(FILE), DIRTY).unwrap();
        let mut st = State::default();
        assert_clean(&load(t.path(), &mut st).unwrap().prefs);
        assert_clean(&load_prefs(t.path()).unwrap());
        assert_eq!(fs::read_to_string(t.path().join(FILE)).unwrap(), DIRTY, "reading rewrites nothing");
        assert!(baks(t.path()).is_empty());
    }

    #[test]
    fn a_shell_save_never_takes_preferences_from_the_shell() {
        // Missing, empty, corrupt, wrong field types and another version: none is a file to take preferences from.
        let cases: [Option<&[u8]>; 5] = [
            None,
            Some(b""),
            Some(b"{ not json"),
            Some(br#"{ "version": 1, "recentCount": "many" }"#),
            Some(br#"{ "version": 2, "recentCount": 4 }"#),
        ];
        for orig in cases {
            let t = tmp();
            if let Some(b) = orig {
                fs::write(t.path().join(FILE), b).unwrap();
            }
            let mut st = State::default();
            let saved = save(t.path(), &mut st, Settings { prefs: full_prefs(), ..Settings::default() }).unwrap();
            assert_eq!(saved.prefs, Preferences::default(), "{orig:?}");
            assert_eq!(load_prefs(t.path()).unwrap(), Preferences::default(), "{orig:?}");
            assert_eq!(baks(t.path()).len(), usize::from(orig.is_some()), "{orig:?}");
        }
    }

    #[test]
    fn a_shell_save_writes_the_sanitized_disk_preferences_of_a_known_file() {
        let t = tmp();
        fs::write(t.path().join(FILE), DIRTY).unwrap();
        let mut st = State::default();
        let saved = save(t.path(), &mut st, Settings { prefs: full_prefs(), ..Settings::default() }).unwrap();
        assert_clean(&saved.prefs);
        assert_clean(&load_prefs(t.path()).unwrap());
        assert!(!fs::read_to_string(t.path().join(FILE)).unwrap().contains("red;"));
        assert!(baks(t.path()).is_empty(), "no unknown field: no backup");

        // An unknown field keeps the backup rule: the original bytes, invalid values included, are copied first.
        let t = tmp();
        let orig = DIRTY.replacen(r#""version": 1,"#, r#""version": 1, "futureTop": 1,"#, 1);
        fs::write(t.path().join(FILE), &orig).unwrap();
        let saved = save(t.path(), &mut st, Settings { prefs: full_prefs(), ..Settings::default() }).unwrap();
        assert_clean(&saved.prefs);
        let b = baks(t.path());
        assert_eq!(b.len(), 1);
        assert_eq!(fs::read_to_string(&b[0]).unwrap(), orig);
        assert!(!fs::read_to_string(t.path().join(FILE)).unwrap().contains("futureTop"));
    }

    #[test]
    fn appearance_maps_to_the_native_title_bar_theme() {
        assert_eq!(native_theme(Appearance::System), None, "None: follow the OS");
        assert_eq!(native_theme(Appearance::Light), Some(tauri::Theme::Light));
        assert_eq!(native_theme(Appearance::Dark), Some(tauri::Theme::Dark));
    }

    fn entry(client: &str, profile: Option<&str>) -> Entry {
        Entry { client: client.into(), profile: profile.map(str::to_owned) }
    }

    fn file_json_or_empty(dir: &Path) -> Value {
        fs::read(dir.join(FILE)).map_or(json!({}), |b| serde_json::from_slice(&b).unwrap())
    }

    #[test]
    fn connections_start_empty_and_loading_or_a_no_op_writes_nothing() {
        let t = tmp();
        let dir = t.path();
        assert!(load_connections(dir).unwrap().is_empty());
        assert!(set_connection(dir, entry("omp", None), false).unwrap().is_empty());
        assert!(!dir.join(FILE).exists());
        assert_eq!(set_connection(dir, entry("x", None), true), Err(FileError::InvalidName));
        assert_eq!(set_connection(dir, entry("omp", Some("Bad")), true), Err(FileError::InvalidName));
        assert!(!dir.join(FILE).exists(), "a refused entry writes nothing");
        assert!(file_json_or_empty(dir).get("connections").is_none());
    }

    #[test]
    fn connections_keep_their_order_and_survive_preferences_and_shell_saves() {
        let t = tmp();
        let dir = t.path();
        let original = br#"{"version":1,"recentCount":4,"futurePreference":true}"#;
        fs::write(dir.join(FILE), original).unwrap();

        set_connection(dir, entry("omp", Some("work")), true).unwrap();
        assert_eq!(fs::read(&baks(dir)[0]).unwrap(), original);
        let list = set_connection(dir, entry("claude-code", None), true).unwrap();
        assert_eq!(list, vec![entry("omp", Some("work")), entry("claude-code", None)]);
        assert_eq!(set_connection(dir, entry("omp", Some("work")), true).unwrap(), list, "adding twice is one entry");
        assert_eq!(load_connections(dir).unwrap(), list);
        if cfg!(windows) {
            let text = fs::read_to_string(dir.join(FILE)).unwrap();
            assert!(!text.contains("claude") && !text.contains("work"), "{text}");
        }

        let mut prefs = load_prefs(dir).unwrap();
        assert_eq!(prefs.recent_count, 4);
        prefs.recent_count = 5;
        save_prefs(dir, prefs).unwrap();
        assert_eq!(load_connections(dir).unwrap(), list);

        let incoming = Settings { connections: Some("00".into()), ..Settings::default() };
        save(dir, &mut State::default(), incoming).unwrap();
        save(dir, &mut State::default(), Settings::default()).unwrap();
        save_archive_folder(dir, r"C:\Archive").unwrap();
        assert_eq!(load_connections(dir).unwrap(), list, "the shell cannot replace or drop the list");
        let written = file_json(dir);
        assert_eq!((&written["recentCount"], &written["archiveFolder"]), (&json!(5), &json!(r"C:\Archive")));

        let mut shell = load(dir, &mut State::default()).unwrap();
        shell.sidebar_width = 300.0;
        assert!(serde_json::to_value(&shell).unwrap().get("connections").is_none());
        let saved = save(dir, &mut State::default(), shell).unwrap();
        assert!(serde_json::to_value(&saved).unwrap().get("connections").is_none());
        assert_eq!(load_connections(dir).unwrap(), list);

        assert_eq!(set_connection(dir, entry("omp", Some("work")), false).unwrap(), vec![entry("claude-code", None)]);
        assert_eq!(set_connection(dir, entry("claude-code", None), false).unwrap(), Vec::<Entry>::new());
        assert!(file_json(dir).get("connections").is_none(), "an empty list stores nothing");
        assert_eq!(file_json(dir)["recentCount"], 5);
    }

    #[test]
    fn an_unreadable_list_is_backed_up_only_when_replaced() {
        let t = tmp();
        let dir = t.path();
        let original = br#"{"version":1,"connections":"0011223344556677"}"#;
        fs::write(dir.join(FILE), original).unwrap();
        assert!(load_connections(dir).unwrap().is_empty());
        assert!(set_connection(dir, entry("codex", None), false).unwrap().is_empty());
        assert!(baks(dir).is_empty());
        assert_eq!(fs::read(dir.join(FILE)).unwrap(), original);
        assert_eq!(set_connection(dir, entry("codex", None), true).unwrap(), vec![entry("codex", None)]);
        assert_eq!(load_connections(dir).unwrap(), vec![entry("codex", None)]);
        let backups = baks(dir);
        assert_eq!(backups.len(), 1);
        assert_eq!(fs::read(&backups[0]).unwrap(), original);
    }

    #[test]
    fn the_list_has_a_ceiling() {
        let t = tmp();
        let dir = t.path();
        for n in 0..managed::MAX_ENTRIES {
            set_connection(dir, entry("omp", Some(&format!("p{n}"))), true).unwrap();
        }
        assert_eq!(set_connection(dir, entry("omp", Some("one-more")), true), Err(FileError::InvalidName));
        assert_eq!(load_connections(dir).unwrap().len(), managed::MAX_ENTRIES);
    }
}
