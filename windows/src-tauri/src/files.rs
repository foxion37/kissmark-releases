// File commands.
// Rust owns the disk and the Folder boundary. The logic lives in `State` methods and plain functions so
// `cargo test` runs without a Tauri runtime; the `#[tauri::command]` functions at the bottom are thin wrappers.
use serde::{Deserialize, Serialize};
use std::cmp::Ordering;
use std::collections::HashSet;
use std::fs;
use std::io::{self, Read, Write};
use std::path::{Component, Path, PathBuf, Prefix};
use std::sync::Mutex;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

/// Serializes as `{ "code": "<camelCase variant>" }`.
#[derive(Serialize, Debug, Clone, Copy, PartialEq, Eq)]
#[serde(tag = "code", rename_all = "camelCase")]
pub enum FileError {
    ChangedExternally,
    InvalidName,
    DestinationExists,
    WriteFailed,
    OutsideFolder,
    NotUtf8,
    NotFound,
}

#[derive(Serialize, Deserialize, Debug, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Version {
    pub mtime_ms: i64,
    pub size: u64,
    pub created_ms: Option<i64>,
}

#[derive(Serialize, Debug, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DocFile {
    pub path: String,
    pub relative: Option<String>,
    pub text: String,
    pub bom: bool,
    pub version: Version,
}

#[derive(Serialize, Debug, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    Folder,
    Document,
}

#[derive(Serialize, Debug, Clone, PartialEq, Eq)]
pub struct DirEntry {
    pub name: String,
    pub path: String,
    pub kind: Kind,
}

/// Lowercased, `\`-separated, `\\?\` stripped. ponytail: no NFC (needs a crate); pins come from
/// `list_dir` paths, which share the file system's spelling.
pub type NormalizedPath = String;

pub fn normalize(p: &Path) -> NormalizedPath {
    dunce::simplified(p).to_string_lossy().replace('/', "\\").to_lowercase()
}

#[derive(Default, Debug, Clone)]
pub struct State {
    pub root: Option<PathBuf>,
    /// Pinned Documents outside the Folder (settings.rs fills it).
    pub extra_allowed: HashSet<NormalizedPath>,
    /// The Folder settings.json last held, even when it did not exist at launch (a removable or network
    /// drive). `save` falls back to it while no root is set, so a briefly missing Folder is not forgotten.
    pub saved_folder: Option<String>,
}

// ---------- paths and names ----------

fn lc(s: &std::ffi::OsStr) -> String {
    s.to_string_lossy().to_lowercase()
}

/// Case-insensitive component list; `\\?\C:` and `C:` agree, `..` pops, a `..` past the anchor is `None`.
fn key(p: &Path) -> Option<Vec<String>> {
    let mut v: Vec<String> = Vec::new();
    let mut anchor = 0;
    for c in p.components() {
        match c {
            Component::Prefix(x) => {
                v.push(match x.kind() {
                    Prefix::VerbatimDisk(d) | Prefix::Disk(d) => format!("{}:", (d as char).to_ascii_lowercase()),
                    Prefix::VerbatimUNC(a, b) | Prefix::UNC(a, b) => format!("\\\\{}\\{}", lc(a), lc(b)),
                    _ => lc(x.as_os_str()),
                });
                anchor += 1;
            }
            Component::RootDir => {
                v.push("\\".into());
                anchor += 1;
            }
            Component::CurDir => {}
            Component::ParentDir => {
                if v.len() <= anchor {
                    return None;
                }
                v.pop();
            }
            Component::Normal(s) => v.push(lc(s)),
        }
    }
    Some(v)
}

/// `path` is `root` or below it, compared by components, case-insensitively; `..` escapes are refused.
pub fn contains(root: &Path, path: &Path) -> bool {
    match (key(root), key(path)) {
        (Some(r), Some(p)) => p.len() >= r.len() && p[..r.len()] == r[..],
        _ => false,
    }
}

fn is_markdown(p: &Path) -> bool {
    p.extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| e.eq_ignore_ascii_case("md") || e.eq_ignore_ascii_case("markdown"))
}

/// A file name (without extension) Windows accepts for 새 문서 and rename.
pub fn valid_name(base: &str) -> bool {
    if base.is_empty() || base.encode_utf16().count() > 240 {
        return false;
    }
    if base.chars().any(|c| c.is_control() || "<>:\"/\\|?*".contains(c)) || base.ends_with('.') || base.ends_with(' ') {
        return false;
    }
    // Reserved with or without extension, trailing spaces before the dot ignored.
    let stem = base.split('.').next().unwrap_or("").trim_end().to_uppercase();
    if matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL") {
        return false;
    }
    let mut it = stem.chars();
    let dev = matches!((it.next(), it.next(), it.next()), (Some('C'), Some('O'), Some('M')) | (Some('L'), Some('P'), Some('T')));
    !(dev && matches!(it.next(), Some('1'..='9' | '¹' | '²' | '³')) && it.next().is_none())
}

fn strip_suffix_ci<'a>(s: &'a str, suffix: &str) -> &'a str {
    let n = s.len().saturating_sub(suffix.len());
    match s.get(n..) {
        Some(tail) if tail.eq_ignore_ascii_case(suffix) => &s[..n],
        _ => s,
    }
}

/// Digit runs compare by value, the rest case-insensitively (Finder-like order).
fn natural_cmp(a: &str, b: &str) -> Ordering {
    fn digits(it: &mut std::iter::Peekable<std::str::Chars>) -> String {
        let mut s = String::new();
        while let Some(c) = it.next_if(char::is_ascii_digit) {
            s.push(c);
        }
        s.trim_start_matches('0').to_string()
    }
    let (mut x, mut y) = (a.chars().peekable(), b.chars().peekable());
    loop {
        match (x.peek().copied(), y.peek().copied()) {
            (None, None) => return a.cmp(b),
            (None, _) => return Ordering::Less,
            (_, None) => return Ordering::Greater,
            (Some(p), Some(q)) if p.is_ascii_digit() && q.is_ascii_digit() => {
                let (n, m) = (digits(&mut x), digits(&mut y));
                let o = n.len().cmp(&m.len()).then_with(|| n.cmp(&m));
                if o != Ordering::Equal {
                    return o;
                }
            }
            (Some(p), Some(q)) => {
                x.next();
                y.next();
                let (p, q) = (p.to_lowercase().next().unwrap_or(p), q.to_lowercase().next().unwrap_or(q));
                if p != q {
                    return p.cmp(&q);
                }
            }
        }
    }
}

// ---------- versions and I/O ----------

fn ms(t: SystemTime) -> i64 {
    match t.duration_since(UNIX_EPOCH) {
        Ok(d) => d.as_millis() as i64,
        Err(e) => -(e.duration().as_millis() as i64),
    }
}

fn version_of(m: &fs::Metadata) -> Version {
    Version {
        mtime_ms: m.modified().map(ms).unwrap_or(0),
        size: m.len(),
        created_ms: m.created().ok().map(ms),
    }
}

fn io_err(e: &io::Error, other: FileError) -> FileError {
    if e.kind() == io::ErrorKind::NotFound {
        FileError::NotFound
    } else {
        other
    }
}

#[cfg(windows)]
fn hidden(e: &fs::DirEntry) -> bool {
    use std::os::windows::fs::MetadataExt;
    e.metadata().is_ok_and(|m| m.file_attributes() & 0x2 != 0)
}
#[cfg(not(windows))]
fn hidden(_: &fs::DirEntry) -> bool {
    false
}

/// Temp file in the target's directory, then `std::fs::rename` over the target (std handles `\\?\` long
/// paths and targets held open with delete sharing). A failed replace (sharing violation from OneDrive,
/// antivirus, another editor) is retried 3 times, 100 ms apart. The temp file is created with plain
/// `OpenOptions`, not tempfile's default, which sets `FILE_ATTRIBUTE_TEMPORARY` (OneDrive skips such files)
/// and restores it on a failed `persist`. It takes over the target's creation time so 생성일 survives 저장.
pub fn replace_file(target: &Path, bytes: &[u8]) -> Result<(), FileError> {
    let dir = target.parent().ok_or(FileError::WriteFailed)?;
    #[cfg_attr(not(windows), allow(unused_variables))]
    let created = fs::metadata(target).ok().and_then(|m| m.created().ok());
    let mut tmp = tempfile::Builder::new()
        .prefix(".km-")
        .suffix(".tmp")
        .make_in(dir, |p| fs::OpenOptions::new().write(true).create_new(true).open(p))
        .map_err(|_| FileError::WriteFailed)?;
    tmp.write_all(bytes).and_then(|_| tmp.as_file().sync_all()).map_err(|_| FileError::WriteFailed)?;
    #[cfg(windows)]
    if let Some(c) = created {
        use std::os::windows::fs::FileTimesExt;
        let _ = tmp.as_file().set_times(fs::FileTimes::new().set_created(c));
    }
    let mut tp = tmp.into_temp_path(); // closes the handle; dropping it removes the temp file
    for attempt in 0..=3 {
        if attempt > 0 {
            std::thread::sleep(Duration::from_millis(100));
        }
        if fs::rename(&tp, target).is_ok() {
            tp.disable_cleanup(true); // moved; nothing left for Drop to delete
            return Ok(());
        }
    }
    Err(FileError::WriteFailed)
}

// ---------- state logic ----------

impl State {
    pub fn set_root(&mut self, p: &Path) -> Result<String, FileError> {
        let c = dunce::canonicalize(p).map_err(|e| io_err(&e, FileError::NotFound))?;
        if !c.is_dir() {
            return Err(FileError::NotFound);
        }
        self.root = Some(c.clone());
        Ok(c.to_string_lossy().into_owned())
    }

    fn in_root(&self, p: &Path) -> bool {
        self.root.as_deref().is_some_and(|r| contains(r, p))
    }

    fn allows(&self, p: &Path) -> bool {
        self.in_root(p) || self.extra_allowed.contains(&normalize(p))
    }

    /// Canonical path, checked after symlinks and junctions are resolved. A missing path is `notFound` only
    /// when its spelling is allowed, so the code does not reveal what exists outside the Folder.
    fn canon(&self, p: &Path, docs: bool, other: FileError) -> Result<PathBuf, FileError> {
        let ok = |q: &Path| if docs { self.allows(q) } else { self.in_root(q) };
        match dunce::canonicalize(p) {
            Ok(c) if ok(&c) => Ok(c),
            Ok(_) => Err(FileError::OutsideFolder),
            Err(e) if e.kind() == io::ErrorKind::NotFound => {
                Err(if ok(p) { FileError::NotFound } else { FileError::OutsideFolder })
            }
            Err(_) => Err(other),
        }
    }

    fn resolve(&self, path: &str, other: FileError) -> Result<PathBuf, FileError> {
        let p = Path::new(path);
        if !is_markdown(p) {
            return Err(FileError::OutsideFolder);
        }
        let c = self.canon(p, true, other)?;
        if !is_markdown(&c) {
            return Err(FileError::OutsideFolder); // a link named .md pointing at something else
        }
        Ok(c)
    }

    fn resolve_dir(&self, path: &str) -> Result<PathBuf, FileError> {
        let c = self.canon(Path::new(path), false, FileError::NotFound)?;
        if c.is_dir() { Ok(c) } else { Err(FileError::NotFound) }
    }

    fn relative(&self, p: &Path) -> Option<String> {
        let r = self.root.as_deref().filter(|r| contains(r, p))?;
        let n = r.components().count();
        Some(p.components().skip(n).map(|c| c.as_os_str().to_string_lossy()).collect::<Vec<_>>().join("\\"))
    }

    fn read_at(&self, p: &Path) -> Result<DocFile, FileError> {
        let mut f = fs::File::open(p).map_err(|e| io_err(&e, FileError::NotFound))?;
        let version = version_of(&f.metadata().map_err(|_| FileError::NotFound)?);
        let mut bytes = Vec::with_capacity(version.size as usize);
        f.read_to_end(&mut bytes).map_err(|_| FileError::NotFound)?;
        let bom = bytes.starts_with(&[0xEF, 0xBB, 0xBF]);
        if bom {
            bytes.drain(..3);
        }
        let text = String::from_utf8(bytes).map_err(|_| FileError::NotUtf8)?;
        Ok(DocFile { path: p.to_string_lossy().into_owned(), relative: self.relative(p), text, bom, version })
    }

    pub fn list_dir(&self, path: &str) -> Result<Vec<DirEntry>, FileError> {
        let dir = self.resolve_dir(path)?;
        let mut out = Vec::new();
        for e in fs::read_dir(&dir).map_err(|_| FileError::NotFound)?.flatten() {
            let os = e.file_name();
            let Some(name) = os.to_str() else { continue };
            let Ok(ft) = e.file_type() else { continue };
            // Symlinks and junctions are reparse points std reports as symlinks; cloud placeholders are not.
            if name.starts_with('.') || ft.is_symlink() || hidden(&e) {
                continue;
            }
            let kind = if ft.is_dir() {
                Kind::Folder
            } else if ft.is_file() && is_markdown(Path::new(name)) {
                Kind::Document
            } else {
                continue;
            };
            out.push(DirEntry { name: name.to_string(), path: dir.join(&os).to_string_lossy().into_owned(), kind });
        }
        out.sort_by(|a, b| (a.kind != Kind::Folder).cmp(&(b.kind != Kind::Folder)).then_with(|| natural_cmp(&a.name, &b.name)));
        Ok(out)
    }

    pub fn read_document(&self, path: &str) -> Result<DocFile, FileError> {
        self.read_at(&self.resolve(path, FileError::NotFound)?)
    }

    pub fn write_document(&self, path: &str, text: &str, bom: bool, expected: Option<Version>) -> Result<Version, FileError> {
        let p = self.resolve(path, FileError::WriteFailed)?;
        let cur = fs::metadata(&p).map_err(|e| io_err(&e, FileError::WriteFailed))?;
        if let Some(e) = expected {
            let v = version_of(&cur);
            if v.mtime_ms != e.mtime_ms || v.size != e.size {
                return Err(FileError::ChangedExternally);
            }
        }
        let mut bytes = Vec::with_capacity(text.len() + 3);
        if bom {
            bytes.extend_from_slice(&[0xEF, 0xBB, 0xBF]);
        }
        bytes.extend_from_slice(text.as_bytes());
        replace_file(&p, &bytes)?;
        let m = fs::metadata(&p).map_err(|_| FileError::WriteFailed)?;
        Ok(version_of(&m))
    }

    pub fn create_document(&self, dir: &str, title: &str, text: &str) -> Result<DocFile, FileError> {
        let d = self.resolve_dir(dir)?;
        let base = strip_suffix_ci(title.trim(), ".md");
        if !valid_name(base) {
            return Err(FileError::InvalidName);
        }
        for n in 1..=9999 {
            let p = d.join(if n == 1 { format!("{base}.md") } else { format!("{base} {n}.md") });
            // create_new claims the name atomically; NTFS answers AlreadyExists for `T.MD` too.
            match fs::OpenOptions::new().write(true).create_new(true).open(&p) {
                Ok(mut f) => {
                    if f.write_all(text.as_bytes()).and_then(|_| f.sync_all()).is_err() {
                        drop(f);
                        let _ = fs::remove_file(&p);
                        return Err(FileError::WriteFailed);
                    }
                    return self.read_at(&p);
                }
                Err(e) if e.kind() == io::ErrorKind::AlreadyExists => continue,
                Err(_) => return Err(FileError::WriteFailed),
            }
        }
        Err(FileError::WriteFailed)
    }

    pub fn rename_document(&self, path: &str, proposed: &str) -> Result<DocFile, FileError> {
        let p = self.resolve(path, FileError::WriteFailed)?;
        let ext = p.extension().and_then(|e| e.to_str()).unwrap_or("md");
        let base = strip_suffix_ci(proposed.trim(), &format!(".{ext}"));
        if !valid_name(base) {
            return Err(FileError::InvalidName);
        }
        let dest = p.with_file_name(format!("{base}.{ext}"));
        if dest.file_name() == p.file_name() {
            return self.read_at(&p);
        }
        // A case-only change names the same file on NTFS: allowed only when the file system says so
        // (Unicode lowercase is not NTFS's upcase table). Anything else taken is `destinationExists`.
        // ponytail: check then rename, a file created in between is replaced; no-clobber needs MoveFileExW
        // without REPLACE_EXISTING (windows-sys) or hard_link + remove with a FAT/SMB fallback.
        let same_file = key(&dest) == key(&p) && dunce::canonicalize(&dest).is_ok_and(|c| c == p);
        if !same_file && fs::symlink_metadata(&dest).is_ok() {
            return Err(FileError::DestinationExists);
        }
        fs::rename(&p, &dest).map_err(|_| FileError::WriteFailed)?;
        self.read_at(&dest)
    }

    pub fn existing(&self, paths: &[String]) -> Vec<bool> {
        paths.iter().map(|p| self.resolve(p, FileError::NotFound).is_ok_and(|c| c.is_file())).collect()
    }
}

// ---------- commands ----------

fn snap(s: &Mutex<State>) -> State {
    s.lock().unwrap_or_else(|e| e.into_inner()).clone()
}

#[tauri::command]
pub async fn pick_folder(app: tauri::AppHandle, s: tauri::State<'_, Mutex<State>>) -> Result<Option<String>, FileError> {
    use tauri_plugin_dialog::DialogExt;
    let Some(picked) = app.dialog().file().set_title("폴더 열기").blocking_pick_folder() else {
        return Ok(None);
    };
    let p = picked.into_path().map_err(|_| FileError::NotFound)?;
    let mut g = s.lock().unwrap_or_else(|e| e.into_inner());
    g.set_root(&p).map(Some)
}

#[tauri::command]
pub async fn list_dir(path: String, s: tauri::State<'_, Mutex<State>>) -> Result<Vec<DirEntry>, FileError> {
    snap(&s).list_dir(&path)
}

#[tauri::command]
pub async fn read_document(path: String, s: tauri::State<'_, Mutex<State>>) -> Result<DocFile, FileError> {
    snap(&s).read_document(&path)
}

#[tauri::command]
pub async fn write_document(
    path: String,
    text: String,
    bom: bool,
    expected: Option<Version>,
    s: tauri::State<'_, Mutex<State>>,
) -> Result<Version, FileError> {
    snap(&s).write_document(&path, &text, bom, expected)
}

#[tauri::command]
pub async fn create_document(dir: String, title: String, text: String, s: tauri::State<'_, Mutex<State>>) -> Result<DocFile, FileError> {
    snap(&s).create_document(&dir, &title, &text)
}

#[tauri::command]
pub async fn rename_document(path: String, proposed: String, s: tauri::State<'_, Mutex<State>>) -> Result<DocFile, FileError> {
    let file = snap(&s).rename_document(&path, &proposed)?;
    // A pinned Document outside the Folder stays openable under its new name (only the name just written).
    let mut g = s.lock().unwrap_or_else(|e| e.into_inner());
    if g.extra_allowed.contains(&normalize(Path::new(&path))) {
        g.extra_allowed.insert(normalize(Path::new(&file.path)));
    }
    Ok(file)
}

#[tauri::command]
pub async fn existing(paths: Vec<String>, s: tauri::State<'_, Mutex<State>>) -> Result<Vec<bool>, FileError> {
    Ok(snap(&s).existing(&paths))
}

// ---------- tests ----------

#[cfg(test)]
mod tests {
    use super::*;
    use FileError::*;

    // A non-ASCII profile path breaks some tools, so on Windows temp dirs live under the ASCII path below.
    fn tmp() -> tempfile::TempDir {
        let base = if cfg!(windows) { PathBuf::from(r"C:\km\tmp") } else { std::env::temp_dir() };
        fs::create_dir_all(&base).unwrap();
        tempfile::Builder::new().prefix("t3-").tempdir_in(base).unwrap()
    }

    fn state(root: &Path) -> State {
        let mut s = State::default();
        s.set_root(root).unwrap();
        s
    }

    fn put(dir: &Path, rel: &str, bytes: &[u8]) -> String {
        let p = dir.join(rel);
        fs::create_dir_all(p.parent().unwrap()).unwrap();
        fs::write(&p, bytes).unwrap();
        p.to_string_lossy().into_owned()
    }

    fn names(v: &[DirEntry]) -> Vec<&str> {
        v.iter().map(|e| e.name.as_str()).collect()
    }

    #[test]
    fn list_dir_orders_filters_and_skips_hidden() {
        let t = tmp();
        let s = state(t.path());
        for d in ["b folder", "A folder", ".dotdir"] {
            fs::create_dir(t.path().join(d)).unwrap();
        }
        for f in ["10.md", "2.md", "a.MD", "x.markdown", "n.txt", ".dot.md", "hid.md"] {
            put(t.path(), f, b"x");
        }
        #[cfg(windows)]
        {
            let h = t.path().join("hid.md");
            assert!(std::process::Command::new("attrib").arg("+h").arg(&h).status().unwrap().success());
            // A junction (and a file symlink when the account may create one) is skipped, not followed.
            let link = t.path().join("junction");
            let out = std::process::Command::new("cmd").args(["/C", "mklink", "/J"]).arg(&link).arg(t.path().join("A folder")).output().unwrap();
            assert!(out.status.success(), "mklink /J failed");
            let _ = std::os::windows::fs::symlink_file(t.path().join("2.md"), t.path().join("sym.md"));
        }
        let got = s.list_dir(t.path().to_str().unwrap()).unwrap();
        assert_eq!(names(&got), ["A folder", "b folder", "2.md", "10.md", "a.MD", "x.markdown"]);
        assert_eq!(got[0].kind, Kind::Folder);
        assert_eq!(got[2].kind, Kind::Document);
        assert_eq!(got[2].path, dunce::canonicalize(t.path()).unwrap().join("2.md").to_string_lossy());
    }

    #[test]
    fn contains_rules() {
        let r = Path::new(r"C:\Notes\Root");
        assert!(contains(r, Path::new(r"c:\notes\root")));
        assert!(contains(r, Path::new(r"C:/NOTES/root/sub/한글.md")));
        assert!(contains(r, Path::new(r"\\?\C:\Notes\Root\sub\a.md")));
        assert!(!contains(r, Path::new(r"C:\Notes\Root2\a.md")));
        assert!(!contains(r, Path::new(r"C:\Notes")));
        assert!(!contains(r, Path::new(r"C:\Notes\Root\..\Other\a.md")));
        assert!(contains(r, Path::new(r"C:\Notes\Root\sub\..\a.md")));
        assert!(!contains(r, Path::new(r"C:\Notes\Root\..\..\..\Notes\Root\a.md")));
        assert!(!contains(r, Path::new(r"D:\Notes\Root\a.md")));
    }

    #[test]
    fn outside_or_non_markdown_is_outside_folder() {
        let t = tmp();
        let root = t.path().join("root");
        fs::create_dir(&root).unwrap();
        let outside = put(t.path(), "other.md", b"x");
        let txt = put(&root, "n.txt", b"x");
        let escape = format!("{}\\..\\other.md", root.display());
        let s = state(&root);
        for p in [&outside, &txt, &escape] {
            assert_eq!(s.read_document(p).unwrap_err(), OutsideFolder, "{p}");
            assert_eq!(s.write_document(p, "y", false, None).unwrap_err(), OutsideFolder, "{p}");
            assert_eq!(s.rename_document(p, "z").unwrap_err(), OutsideFolder, "{p}");
        }
        assert_eq!(fs::read(&outside).unwrap(), b"x");
        assert_eq!(s.list_dir(t.path().to_str().unwrap()).unwrap_err(), OutsideFolder);
        assert_eq!(s.create_document(t.path().to_str().unwrap(), "t", "").unwrap_err(), OutsideFolder);
        // no Folder open at all
        assert_eq!(State::default().read_document(&outside).unwrap_err(), OutsideFolder);
        // missing inside the Folder is notFound, missing outside does not say so
        assert_eq!(s.read_document(&format!("{}\\gone.md", root.display())).unwrap_err(), NotFound);
        assert_eq!(s.read_document(&format!("{}\\gone.md", t.path().display())).unwrap_err(), OutsideFolder);
    }

    #[cfg(windows)]
    #[test]
    fn junction_out_of_the_folder_is_outside_folder() {
        let t = tmp();
        let root = t.path().join("root");
        fs::create_dir(&root).unwrap();
        let secret = put(t.path(), "elsewhere\\s.md", b"secret");
        let link = root.join("link");
        let out = std::process::Command::new("cmd").args(["/C", "mklink", "/J"]).arg(&link).arg(t.path().join("elsewhere")).output().unwrap();
        assert!(out.status.success());
        let s = state(&root);
        let via = link.join("s.md").to_string_lossy().into_owned();
        assert_eq!(s.read_document(&via).unwrap_err(), OutsideFolder);
        assert_eq!(s.write_document(&via, "x", false, None).unwrap_err(), OutsideFolder);
        assert_eq!(s.list_dir(link.to_str().unwrap()).unwrap_err(), OutsideFolder);
        assert_eq!(fs::read(&secret).unwrap(), b"secret");
        fs::remove_dir(&link).unwrap(); // removes the junction only
    }

    #[test]
    fn valid_name_rules() {
        for bad in ["", "CON", "con.md", "Nul", "aux.tar.gz", "COM1", "lpt9.md", "COM¹", "con .md", "a:b", "x.", "x ", "a/b", "a\\b", "a|b", "a?b", "a*b", "a<b", "a\"b", "tab\there"] {
            assert!(!valid_name(bad), "{bad:?} should be rejected");
        }
        for good in ["제목 없음", "T", "COM", "COM0", "COM10", "console", "a.b", "회의록 2026.12", "con-x"] {
            assert!(valid_name(good), "{good:?} should be accepted");
        }
        assert!(!valid_name(&"가".repeat(241)));
    }

    #[test]
    fn create_document_numbers_taken_names() {
        let t = tmp();
        let s = state(t.path());
        let d = t.path().to_str().unwrap();
        let a = s.create_document(d, "T", "one").unwrap();
        let b = s.create_document(d, "T", "two").unwrap();
        assert!(a.path.ends_with("T.md") && b.path.ends_with("T 2.md"), "{} {}", a.path, b.path);
        assert_eq!((a.text.as_str(), b.text.as_str()), ("one", "two"));
        assert_eq!(b.relative.as_deref(), Some("T 2.md"));
        // T.MD counts as taken (NTFS is case-insensitive); a typed `.md` suffix is not doubled
        put(t.path(), "U.MD", b"x");
        assert!(s.create_document(d, "U.md", "").unwrap().path.ends_with("U 2.md"));
        assert_eq!(s.create_document(d, "CON", "").unwrap_err(), InvalidName);
        assert_eq!(s.create_document(d, "a:b", "").unwrap_err(), InvalidName);
        assert_eq!(s.create_document(d, "  ", "").unwrap_err(), InvalidName);
        assert_eq!(s.create_document(&format!("{d}\\nope"), "T", "").unwrap_err(), NotFound);
    }

    #[test]
    fn stale_expected_never_writes() {
        let t = tmp();
        let s = state(t.path());
        let p = put(t.path(), "a.md", b"first");
        let v = s.read_document(&p).unwrap().version;
        std::thread::sleep(Duration::from_millis(30));
        fs::write(&p, b"other").unwrap(); // same size, newer mtime
        assert_eq!(s.write_document(&p, "mine!", false, Some(v)).unwrap_err(), ChangedExternally);
        assert_eq!(fs::read(&p).unwrap(), b"other");
        fs::write(&p, b"longer text").unwrap(); // different size
        assert_eq!(s.write_document(&p, "mine", false, Some(v)).unwrap_err(), ChangedExternally);
        assert_eq!(fs::read(&p).unwrap(), b"longer text");
        // the fresh version writes, and the returned version is what a read sees next
        let fresh = s.read_document(&p).unwrap().version;
        let after = s.write_document(&p, "mine", false, Some(fresh)).unwrap();
        assert_eq!(after, s.read_document(&p).unwrap().version);
        assert_eq!(fs::read(&p).unwrap(), b"mine");
    }

    #[test]
    fn bom_and_crlf_round_trip_byte_exact() {
        let t = tmp();
        let s = state(t.path());
        let bom_bytes = [&[0xEF, 0xBB, 0xBF][..], "# 제목\r\n\r\n본문\r\n".as_bytes()].concat();
        let p = put(t.path(), "bom.md", &bom_bytes);
        let f = s.read_document(&p).unwrap();
        assert!(f.bom && !f.text.contains('\u{FEFF}') && f.text == "# 제목\r\n\r\n본문\r\n");
        s.write_document(&p, &f.text, f.bom, Some(f.version)).unwrap();
        assert_eq!(fs::read(&p).unwrap(), bom_bytes);
        // dropping the flag drops the BOM, nothing else
        let f = s.read_document(&p).unwrap();
        s.write_document(&p, &f.text, false, Some(f.version)).unwrap();
        assert_eq!(fs::read(&p).unwrap(), &bom_bytes[3..]);
        let plain = put(t.path(), "plain.md", b"a\r\nb\r\n\r\nc");
        let f = s.read_document(&plain).unwrap();
        assert!(!f.bom);
        s.write_document(&plain, &f.text, f.bom, Some(f.version)).unwrap();
        assert_eq!(fs::read(&plain).unwrap(), b"a\r\nb\r\n\r\nc");
    }

    #[test]
    fn invalid_utf8_is_not_utf8_and_untouched() {
        let t = tmp();
        let s = state(t.path());
        let cp949 = [0xB0, 0xA1, 0xB3, 0xAA, 0xB4, 0xD9, 0x0D, 0x0A]; // 가나다
        let p = put(t.path(), "legacy.md", &cp949);
        assert_eq!(s.read_document(&p).unwrap_err(), NotUtf8);
        assert_eq!(fs::read(&p).unwrap(), cp949);
        // a lone BOM is valid and empty
        let e = put(t.path(), "empty.md", &[0xEF, 0xBB, 0xBF]);
        let f = s.read_document(&e).unwrap();
        assert!(f.bom && f.text.is_empty());
    }

    #[test]
    fn write_keeps_created_time_and_leaves_no_temp_file() {
        let t = tmp();
        let s = state(t.path());
        let p = put(t.path(), "a.md", b"one");
        let before = s.read_document(&p).unwrap().version;
        std::thread::sleep(Duration::from_millis(30));
        let after = s.write_document(&p, "two", false, Some(before)).unwrap();
        assert_eq!(after.created_ms, before.created_ms, "created time must survive a write");
        assert_ne!(after.size, 0);
        let left: Vec<_> = fs::read_dir(t.path()).unwrap().map(|e| e.unwrap().file_name()).collect();
        assert_eq!(left, ["a.md"]);
    }

    #[cfg(windows)]
    #[test]
    fn locked_target_retries_then_write_failed() {
        use std::os::windows::fs::OpenOptionsExt;
        let t = tmp();
        let s = state(t.path());
        let p = put(t.path(), "locked.md", b"keep");
        let v = s.read_document(&p).unwrap().version;
        let hold = fs::OpenOptions::new().read(true).share_mode(0).open(&p).unwrap();
        let t0 = std::time::Instant::now();
        let r = s.write_document(&p, "new", false, Some(v));
        let took = t0.elapsed();
        assert_eq!(r.unwrap_err(), WriteFailed);
        assert!(took >= Duration::from_millis(300), "1 try and 3 retries, 100 ms apart: took {took:?}");
        drop(hold);
        assert_eq!(fs::read(&p).unwrap(), b"keep");
        let left: Vec<_> = fs::read_dir(t.path()).unwrap().map(|e| e.unwrap().file_name()).collect();
        assert_eq!(left, ["locked.md"], "temp file removed");
        s.write_document(&p, "new", false, Some(v)).unwrap(); // lock gone: the write goes through
        assert_eq!(fs::read(&p).unwrap(), b"new");
    }

    // A target open with delete sharing (Defender, the indexer, OneDrive) is still replaced, and the saved
    // file does not carry FILE_ATTRIBUTE_TEMPORARY (0x100), which OneDrive does not sync.
    #[cfg(windows)]
    #[test]
    fn write_over_a_shared_open_target_is_not_temporary() {
        use std::os::windows::fs::{MetadataExt, OpenOptionsExt};
        let t = tmp();
        let s = state(t.path());
        let p = put(t.path(), "shared.md", b"keep");
        let v = s.read_document(&p).unwrap().version;
        let hold = fs::OpenOptions::new().read(true).share_mode(0x1 | 0x2 | 0x4).open(&p).unwrap();
        s.write_document(&p, "new", false, Some(v)).unwrap();
        drop(hold);
        assert_eq!(fs::read(&p).unwrap(), b"new");
        assert_eq!(fs::metadata(&p).unwrap().file_attributes() & 0x100, 0);
        let left: Vec<_> = fs::read_dir(t.path()).unwrap().map(|e| e.unwrap().file_name()).collect();
        assert_eq!(left, ["shared.md"]);
    }

    #[cfg(windows)]
    #[test]
    fn read_only_target_is_write_failed() {
        let t = tmp();
        let s = state(t.path());
        let p = put(t.path(), "ro.md", b"keep");
        let v = s.read_document(&p).unwrap().version;
        let mut perm = fs::metadata(&p).unwrap().permissions();
        perm.set_readonly(true);
        fs::set_permissions(&p, perm.clone()).unwrap();
        assert_eq!(s.write_document(&p, "new", false, Some(v)).unwrap_err(), WriteFailed);
        assert_eq!(fs::read(&p).unwrap(), b"keep");
        perm.set_readonly(false);
        fs::set_permissions(&p, perm).unwrap();
    }

    #[test]
    fn korean_folder_and_document_round_trip() {
        let t = tmp();
        let s = state(t.path());
        let p = put(t.path(), "한글 폴더\\문서.md", "# 안녕\n".as_bytes());
        let top = s.list_dir(t.path().to_str().unwrap()).unwrap();
        assert_eq!(names(&top), ["한글 폴더"]);
        let inner = s.list_dir(&top[0].path).unwrap();
        assert_eq!(names(&inner), ["문서.md"]);
        let f = s.read_document(&inner[0].path).unwrap();
        assert_eq!((f.text.as_str(), f.relative.as_deref()), ("# 안녕\n", Some("한글 폴더\\문서.md")));
        let v = s.write_document(&inner[0].path, "# 수정\n", false, Some(f.version)).unwrap();
        let g = s.read_document(&p).unwrap();
        assert_eq!((g.text.as_str(), g.version), ("# 수정\n", v));
        let c = s.create_document(&top[0].path, "새 문서", "내용").unwrap();
        assert!(c.path.ends_with("새 문서.md"));
        let r = s.rename_document(&c.path, "바꾼 이름").unwrap();
        assert!(r.path.ends_with("바꾼 이름.md") && r.text == "내용");
    }

    #[test]
    fn nfd_hangul_name_is_listed_and_read_unchanged() {
        let nfd = "\u{1112}\u{1161}\u{11AB}\u{1100}\u{1173}\u{11AF}.md"; // 한글.md, decomposed
        let nfc = "한글.md";
        assert_ne!(nfd, nfc);
        let t = tmp();
        let s = state(t.path());
        put(t.path(), nfd, "본문".as_bytes());
        let got = s.list_dir(t.path().to_str().unwrap()).unwrap();
        assert_eq!(got.len(), 1);
        assert_eq!(got[0].name, nfd, "the name must not be normalized");
        assert_eq!(s.read_document(&got[0].path).unwrap().text, "본문");
        let names_on_disk: Vec<String> = fs::read_dir(t.path()).unwrap().map(|e| e.unwrap().file_name().into_string().unwrap()).collect();
        assert_eq!(names_on_disk, [nfd]);
    }

    #[test]
    fn long_folder_path_behavior() {
        let t = tmp();
        let s = state(t.path());
        let mut dir = t.path().to_path_buf();
        while dir.as_os_str().len() < 300 {
            dir.push("x".repeat(40));
        }
        fs::create_dir_all(&dir).unwrap();
        let d = dir.to_str().unwrap().to_string();
        assert!(d.len() > 260);
        s.list_dir(&d).unwrap();
        let c = s.create_document(&d, "긴 경로", "첫 글\n").unwrap();
        assert!(c.path.len() > 260);
        assert_eq!(s.list_dir(&d).unwrap().len(), 1);
        let f = s.read_document(&c.path).unwrap();
        assert_eq!(f.text, "첫 글\n");
        assert_eq!(f.relative.as_deref().map(|r| r.starts_with("x")), Some(true));
        let v = s.write_document(&c.path, "둘째\n", false, Some(f.version)).unwrap();
        assert_eq!(fs::read(&c.path).unwrap(), "둘째\n".as_bytes());
        let r = s.rename_document(&c.path, "이름 바꿈").unwrap();
        assert!(r.path.ends_with("이름 바꿈.md") && r.text == "둘째\n" && r.version.size == v.size);
    }

    #[test]
    fn rename_rules() {
        let t = tmp();
        let s = state(t.path());
        let a = put(t.path(), "a.md", b"A");
        put(t.path(), "Taken.md", b"T");
        assert_eq!(s.rename_document(&a, "taken").unwrap_err(), DestinationExists); // differs only by case
        assert_eq!(s.rename_document(&a, "TAKEN.md").unwrap_err(), DestinationExists);
        for bad in ["CON", "a:b", "x.", "", "a/b"] {
            assert_eq!(s.rename_document(&a, bad).unwrap_err(), InvalidName, "{bad:?}");
        }
        assert_eq!(fs::read(t.path().join("Taken.md")).unwrap(), b"T");
        let same = s.rename_document(&a, "a").unwrap();
        assert!(same.path.ends_with("a.md"));
        let b = s.rename_document(&a, " b.md ").unwrap();
        assert!(b.path.ends_with("b.md") && b.text == "A" && !Path::new(&a).exists());
        // the extension is kept as it was
        let mk = put(t.path(), "n.markdown", b"M");
        assert!(s.rename_document(&mk, "m").unwrap().path.ends_with("m.markdown"));
        #[cfg(windows)]
        {
            let c = s.rename_document(&b.path, "B").unwrap(); // case-only change
            assert_eq!(fs::read_dir(t.path()).unwrap().map(|e| e.unwrap().file_name().into_string().unwrap()).filter(|n| n.eq_ignore_ascii_case("b.md")).collect::<Vec<_>>(), ["B.md"]);
            assert!(c.path.ends_with("B.md"));
        }
    }

    #[test]
    fn existing_answers_only_for_allowed_markdown() {
        let t = tmp();
        let root = t.path().join("root");
        fs::create_dir(&root).unwrap();
        let inside = put(&root, "a.md", b"x");
        let outside = put(t.path(), "o.md", b"x");
        let txt = put(&root, "n.txt", b"x");
        let s = state(&root);
        let gone = format!("{}\\gone.md", root.display());
        assert_eq!(s.existing(&[inside.clone(), outside, txt, gone, root.to_string_lossy().into_owned() + "\\sub.md"]), [true, false, false, false, false]);
        assert_eq!(s.existing(&[inside.to_uppercase()]), [cfg!(windows)]); // NTFS ignores case
    }

    #[test]
    fn extra_allowed_opens_a_pinned_document_outside_the_folder() {
        let t = tmp();
        let root = t.path().join("root");
        fs::create_dir(&root).unwrap();
        let pinned = put(t.path(), "pinned.md", b"p");
        let other = put(t.path(), "other.md", b"o");
        let mut s = state(&root);
        s.extra_allowed.insert(normalize(Path::new(&pinned)));
        let f = s.read_document(&pinned).unwrap();
        assert_eq!((f.text.as_str(), f.relative), ("p", None));
        s.write_document(&pinned, "p2", false, Some(f.version)).unwrap();
        assert_eq!(fs::read(&pinned).unwrap(), b"p2");
        assert_eq!(s.read_document(&other).unwrap_err(), OutsideFolder);
        assert_eq!(s.list_dir(t.path().to_str().unwrap()).unwrap_err(), OutsideFolder);
    }

    #[test]
    fn set_root_canonicalizes_and_rejects_files() {
        let t = tmp();
        let mut s = State::default();
        let shown = s.set_root(t.path()).unwrap();
        assert_eq!(Path::new(&shown), dunce::canonicalize(t.path()).unwrap());
        assert!(!shown.starts_with(r"\\?\"));
        let f = put(t.path(), "a.md", b"x");
        assert_eq!(s.set_root(Path::new(&f)).unwrap_err(), NotFound);
        assert_eq!(s.set_root(&t.path().join("nope")).unwrap_err(), NotFound);
        assert_eq!(s.root.as_deref().unwrap(), Path::new(&shown), "a failed pick keeps the old Folder");
    }

    #[test]
    fn natural_order() {
        let mut v = vec!["b10", "B2", "a", "b1", "b01", "A 2", "a10", "a9"];
        v.sort_by(|x, y| natural_cmp(x, y));
        assert_eq!(v, ["a", "A 2", "a9", "a10", "b01", "b1", "B2", "b10"]);
    }
}
