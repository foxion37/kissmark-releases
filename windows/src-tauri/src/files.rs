// File commands.
// Rust owns the disk and the Folder boundary. The logic lives in `State` methods and plain functions so
// `cargo test` runs without a Tauri runtime; the `#[tauri::command]` functions at the bottom are thin wrappers.
use serde::{Deserialize, Serialize};
use std::cmp::Ordering;
use std::fs;
use std::io::{self, Read, Seek, SeekFrom, Write};
use std::path::{Component, Path, PathBuf, Prefix, PrefixComponent};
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
    /// Over `MAX_DOCUMENT_BYTES`: refused instead of read whole.
    TooLarge,
}

/// The largest Document read into memory. Reading a file means one allocation of its size, and a
/// failed allocation aborts the app (unsaved drafts included); an agent can ask to open any path.
pub const MAX_DOCUMENT_BYTES: u64 = 64 << 20;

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
    /// Reading it would download it (a OneDrive placeholder). For Rust's search only.
    #[serde(skip)]
    pub online: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct FileId {
    volume: u64,
    index: u128,
}

#[cfg(windows)]
fn file_id(file: &fs::File) -> Option<FileId> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::{
        FileIdInfo, GetFileInformationByHandle, GetFileInformationByHandleEx,
        BY_HANDLE_FILE_INFORMATION, FILE_ID_INFO,
    };
    let handle = file.as_raw_handle();
    let mut info = FILE_ID_INFO::default();
    if unsafe { GetFileInformationByHandleEx(handle, FileIdInfo, (&mut info as *mut FILE_ID_INFO).cast(), size_of::<FILE_ID_INFO>() as u32) } != 0 {
        let index = u128::from_le_bytes(info.FileId.Identifier);
        if index != 0 {
            return Some(FileId { volume: info.VolumeSerialNumber, index });
        }
    }
    // Some file systems only provide the older volume serial and 64-bit file index.
    let mut info = BY_HANDLE_FILE_INFORMATION::default();
    if unsafe { GetFileInformationByHandle(handle, &mut info) } == 0 {
        return None;
    }
    let index = (u128::from(info.nFileIndexHigh) << 32) | u128::from(info.nFileIndexLow);
    (index != 0).then_some(FileId { volume: u64::from(info.dwVolumeSerialNumber), index })
}

#[cfg(not(windows))]
fn file_id(file: &fs::File) -> Option<FileId> {
    use std::os::unix::fs::MetadataExt;
    let m = file.metadata().ok()?;
    Some(FileId { volume: m.dev(), index: u128::from(m.ino()) })
}

fn path_id(path: &Path) -> Option<FileId> {
    #[cfg(windows)]
    let file = {
        use std::os::windows::fs::OpenOptionsExt;
        use windows_sys::Win32::Storage::FileSystem::FILE_FLAG_BACKUP_SEMANTICS;
        // A metadata-only handle with delete sharing, also valid for directories and long paths.
        fs::OpenOptions::new().access_mode(0).custom_flags(FILE_FLAG_BACKUP_SEMANTICS).open(path).ok()?
    };
    #[cfg(not(windows))]
    let file = fs::File::open(path).ok()?;
    file_id(&file)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum GrantBinding {
    Pending,
    CanonicalPath,
    Parent(FileId),
}

#[derive(Debug, Clone)]
pub struct Grant {
    path: PathBuf,
    saved_alias: Option<PathBuf>,
    binding: GrantBinding,
}

impl Grant {
    // Windows canonicalization returns the normalized final name with the directory entry's casing.
    fn from_canonical(path: PathBuf) -> Self {
        let binding = path.parent().and_then(path_id).map_or(GrantBinding::CanonicalPath, GrantBinding::Parent);
        Self { path, saved_alias: None, binding }
    }

    /// A trusted settings entry. Resolve it outside the lock before granting access.
    pub fn from_saved(path: &Path) -> Option<Self> {
        if !path.is_absolute() || !is_markdown(path) {
            return None;
        }
        Some(Self { path: path.to_path_buf(), saved_alias: None, binding: GrantBinding::Pending })
    }

    fn bind(self) -> Option<Self> {
        let share = scope(&self.path);
        if links_elsewhere(&self.path, |target| scope(target) == share) {
            return None;
        }
        let canonical = dunce::canonicalize(&self.path).ok()?;
        if !is_markdown(&canonical) || !canonical.is_file() {
            return None;
        }
        Some(Self::from_canonical(canonical).with_saved_path(&self.path))
    }

    fn with_saved_path(mut self, path: &Path) -> Self {
        self.saved_alias = (self.path != path).then(|| path.to_path_buf());
        self
    }

    fn saved_path(&self) -> &Path {
        self.saved_alias.as_deref().unwrap_or(&self.path)
    }

    fn is_pending(&self) -> bool {
        self.binding == GrantBinding::Pending
    }

    fn same_name(&self, path: &Path) -> bool {
        self.path.file_name() == path.file_name() && scope(&self.path) == scope(path)
    }

    fn matches(&self, path: &Path, parent_id: impl FnOnce() -> Option<FileId>) -> bool {
        match self.binding {
            GrantBinding::Pending => false,
            GrantBinding::CanonicalPath => same_canonical_path(&self.path, path),
            GrantBinding::Parent(id) => self.same_name(path) && parent_id() == Some(id),
        }
    }

    pub fn same_pin(&self, other: &Self) -> bool {
        self.saved_path() == other.saved_path() || same_canonical_path(&self.path, &other.path)
            || self.matches(&other.path, || match other.binding {
                GrantBinding::Parent(id) => Some(id),
                _ => None,
            })
    }
}

#[derive(Default, Debug, Clone)]
pub struct State {
    pub root: Option<PathBuf>,
    root_id: Option<FileId>,
    pub pins: Vec<Grant>,
    open_document: Option<Grant>,
    /// The Folder settings.json last held, even when it did not exist at launch (a removable or network
    /// drive). `save` falls back to it while no root is set, so a briefly missing Folder is not forgotten.
    pub saved_folder: Option<String>,
}

// ---------- paths and names ----------

fn lc(s: &std::ffi::OsStr) -> String {
    s.to_string_lossy().to_lowercase()
}

/// A drive or share, lowercased: `c:` or `\\srv\share`.
fn prefix_key(x: PrefixComponent) -> String {
    match x.kind() {
        Prefix::VerbatimDisk(d) | Prefix::Disk(d) => format!("{}:", (d as char).to_ascii_lowercase()),
        Prefix::VerbatimUNC(a, b) | Prefix::UNC(a, b) => format!("\\\\{}\\{}", lc(a), lc(b)),
        _ => lc(x.as_os_str()),
    }
}

/// The drive or share `p` starts on; empty when it has none (a relative or Unix-style path).
fn scope(p: &Path) -> String {
    match p.components().next() {
        Some(Component::Prefix(x)) => prefix_key(x),
        _ => String::new(),
    }
}

/// Select the candidate ancestor at the root's depth. Its identity, checked below, decides membership.
fn ancestor_at_root_depth<'a>(root: &Path, path: &'a Path) -> Option<&'a Path> {
    let levels = path.components().count().checked_sub(root.components().count())?;
    path.ancestors().nth(levels)
}

/// `path` without `.` and `..`, applied to the spelling as Windows does before it follows a link.
fn collapse(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for part in path.components() {
        match part {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            _ => out.push(part),
        }
    }
    out
}

/// A drive letter or volume name. A share, a device or another NT namespace is not one.
fn on_a_drive(path: &Path) -> bool {
    match path.components().next() {
        Some(Component::Prefix(x)) => match x.kind() {
            Prefix::Disk(_) | Prefix::VerbatimDisk(_) => true,
            Prefix::Verbatim(name) => name.to_string_lossy().starts_with("Volume{"),
            _ => false,
        },
        // Only a Unix host (the tests) has paths without a prefix: on Windows the link's own is joined on first.
        _ => cfg!(not(windows)),
    }
}

/// A `\\?\` spelling skips Win32's normalization, so a `.` or `..` left in it is read after the links before
/// it have been followed. Collapsing it here would hide such a link.
fn verbatim_with_dots(path: &Path) -> bool {
    let bytes = path.as_os_str().as_encoded_bytes();
    bytes.starts_with(br"\\?\") && bytes.split(|&b| b == b'\\').any(|part| part == b"." || part == b"..")
}

/// `path` with its first link or junction replaced by the target. Each step reads the entry itself and every
/// step before it was not a link, so nothing is followed.
fn through_first_link(path: &Path) -> io::Result<Option<PathBuf>> {
    let mut walked = PathBuf::new();
    let mut parts = path.components();
    while let Some(part) = parts.next() {
        walked.push(part);
        if !matches!(part, Component::Normal(_)) {
            continue;
        }
        match fs::symlink_metadata(&walked) {
            Err(e) if e.kind() == io::ErrorKind::NotFound => break,
            Ok(entry) if entry.file_type().is_symlink() => {
                let target = fs::read_link(&walked)?;
                return Ok(walked.parent().map(|dir| dir.join(target).join(parts.as_path())));
            }
            // Other errors are passed over: a narrow ACL on a parent folder must not block a normal path.
            _ => {}
        }
    }
    Ok(None)
}

/// Whether looking `path` up would follow a link or junction off this machine's drives, to a share or device
/// `admitted` does not allow. Opening such a target signs in to the server it names, so this is asked first.
pub(crate) fn links_elsewhere(path: &Path, admitted: impl Fn(&Path) -> bool) -> bool {
    let mut path = path.to_path_buf();
    // Windows follows at most 63 links in one lookup, so a longer chain fails there before it gets further.
    for _ in 0..=63 {
        if verbatim_with_dots(&path) {
            return true;
        }
        match through_first_link(&collapse(&path)) {
            Ok(Some(next)) if on_a_drive(&next) || admitted(&next) => path = next,
            Ok(None) => return false,
            // A target off the drives, or a link that cannot be read. `is_symlink` is name surrogates only:
            // app execution aliases and cloud placeholders are not among them.
            Ok(Some(_)) | Err(_) => return true,
        }
    }
    false
}

fn same_canonical_path(a: &Path, b: &Path) -> bool {
    dunce::simplified(a) == dunce::simplified(b)
}

fn same_rename_file(source: &Path, destination: &Path, resolved: &Path) -> bool {
    same_canonical_path(source, resolved) && source.file_name().zip(destination.file_name())
        .is_some_and(|(old, new)| old.to_string_lossy().to_uppercase() == new.to_string_lossy().to_uppercase())
}

pub(crate) fn is_markdown(p: &Path) -> bool {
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

/// `RECALL_ON_DATA_ACCESS`, `RECALL_ON_OPEN`, `OFFLINE`. Check before opening the content. Windows documents
/// `RECALL_ON_OPEN` for folder listings only.
#[cfg(windows)]
pub(crate) fn online_only(attrs: u32) -> bool {
    attrs & (0x0040_0000 | 0x0004_0000 | 0x1000) != 0
}

#[cfg(windows)]
fn listed_online(e: &fs::DirEntry) -> bool {
    use std::os::windows::fs::MetadataExt;
    e.metadata().is_ok_and(|m| online_only(m.file_attributes()))
}
#[cfg(not(windows))]
fn listed_online(_: &fs::DirEntry) -> bool {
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
    let mut tp = tmp.into_temp_path();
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
        self.set_root_with(p, path_id)
    }

    fn set_root_with(&mut self, p: &Path, id: impl FnOnce(&Path) -> Option<FileId>) -> Result<String, FileError> {
        let c = dunce::canonicalize(p).map_err(|e| io_err(&e, FileError::NotFound))?;
        if !c.is_dir() {
            return Err(FileError::NotFound);
        }
        self.root_id = id(&c);
        self.root = Some(c.clone());
        Ok(c.to_string_lossy().into_owned())
    }

    fn in_root(&self, p: &Path) -> bool {
        self.in_root_with(p, path_id)
    }

    fn in_root_with(&self, p: &Path, id: impl FnOnce(&Path) -> Option<FileId>) -> bool {
        let Some(root) = self.root.as_deref() else { return false };
        scope(root) == scope(p) && ancestor_at_root_depth(root, p).is_some_and(|ancestor| {
            match self.root_id {
                Some(root_id) => id(ancestor) == Some(root_id),
                None => same_canonical_path(root, ancestor),
            }
        })
    }

    fn grants(&self) -> impl Iterator<Item = &Grant> {
        self.pins.iter().chain(self.open_document.iter())
    }

    fn rebind_pending_pins(&mut self, rebound: Vec<Grant>) {
        for bound in rebound {
            if let Some(pin) = self.pins.iter_mut().find(|p| p.is_pending() && p.saved_path() == bound.saved_path()) {
                *pin = bound;
            }
        }
    }

    fn allows(&self, p: &Path) -> bool {
        if self.in_root(p) {
            return true;
        }
        let parent_id = std::cell::OnceCell::new();
        self.grants().any(|g| g.matches(p, || *parent_id.get_or_init(|| p.parent().and_then(path_id))))
    }

    pub fn pin_grant(&self, path: &str) -> Option<Grant> {
        let p = Path::new(path);
        if let Some(grant) = self.pins.iter().find(|g| g.saved_path() == p) {
            return Some(grant.clone());
        }
        let c = self.resolve(path, FileError::NotFound).ok()?;
        c.is_file().then(|| Grant::from_canonical(c).with_saved_path(p))
    }

    /// Check the input drive or share before any file system call.
    fn in_scope(&self, p: &Path, docs: bool) -> bool {
        if !p.is_absolute() {
            return false;
        }
        let s = scope(p);
        self.root.as_deref().is_some_and(|r| scope(r) == s)
            || (docs && self.grants().any(|g| scope(&g.path) == s))
    }

    /// Canonical path, checked after symlinks and junctions are resolved. A missing path is `notFound` only
    /// when its spelling is allowed, so the code does not reveal what exists outside the Folder.
    fn canon(&self, p: &Path, docs: bool, other: FileError) -> Result<PathBuf, FileError> {
        if self.in_scope(p, docs) && links_elsewhere(p, |target| self.in_scope(target, docs)) {
            return Err(FileError::OutsideFolder);
        }
        self.canon_with(p, docs, other, |q| dunce::canonicalize(q))
    }

    fn canon_with(&self, p: &Path, docs: bool, other: FileError, lookup: impl Fn(&Path) -> io::Result<PathBuf>) -> Result<PathBuf, FileError> {
        if !self.in_scope(p, docs) {
            return Err(FileError::OutsideFolder);
        }
        let ok = |q: &Path| if docs { self.allows(q) } else { self.in_root(q) };
        match lookup(p) {
            Ok(c) if self.in_scope(&c, docs) && ok(&c) => Ok(c),
            Ok(_) => Err(FileError::OutsideFolder),
            Err(e) if e.kind() == io::ErrorKind::NotFound => {
                let granted = docs && self.grants().any(|g| g.saved_path() == p || g.path == p);
                // Check the nearest existing ancestor, including junction resolution, for a missing child.
                let mut parents = p.ancestors().skip(1).take_while(|p| self.in_scope(p, docs));
                let inside = parents.find_map(|parent| match lookup(parent) {
                    Ok(c) => Some(self.in_scope(&c, false) && self.in_root(&c)),
                    Err(e) if e.kind() == io::ErrorKind::NotFound => None,
                    Err(_) => Some(false),
                });
                Err(if granted || inside == Some(true) { FileError::NotFound } else { FileError::OutsideFolder })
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
        let r = self.root.as_deref()?;
        if !self.in_root(p) {
            return None;
        }
        let n = r.components().count();
        Some(p.components().skip(n).map(|c| c.as_os_str().to_string_lossy()).collect::<Vec<_>>().join("\\"))
    }

    fn read_at(&self, p: &Path, f: fs::File) -> Result<DocFile, FileError> {
        let version = version_of(&f.metadata().map_err(|_| FileError::NotFound)?);
        if version.size > MAX_DOCUMENT_BYTES {
            return Err(FileError::TooLarge);
        }
        let mut bytes = Vec::new();
        bytes.try_reserve_exact(version.size as usize).map_err(|_| FileError::TooLarge)?;
        // The file may grow between the metadata read and this one.
        f.take(MAX_DOCUMENT_BYTES + 1).read_to_end(&mut bytes).map_err(|_| FileError::NotFound)?;
        if bytes.len() as u64 > MAX_DOCUMENT_BYTES {
            return Err(FileError::TooLarge);
        }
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
            out.push(DirEntry { name: name.to_string(), path: dir.join(&os).to_string_lossy().into_owned(), kind, online: listed_online(&e) });
        }
        out.sort_by(|a, b| (a.kind != Kind::Folder).cmp(&(b.kind != Kind::Folder)).then_with(|| natural_cmp(&a.name, &b.name)));
        Ok(out)
    }

    fn read_authorized(&self, path: &str) -> Result<(DocFile, PathBuf), FileError> {
        let p = self.resolve(path, FileError::NotFound)?;
        let file = fs::File::open(&p).map_err(|e| io_err(&e, FileError::NotFound))?;
        let doc = self.read_at(&p, file)?;
        Ok((doc, p))
    }

    pub fn read_document(&self, path: &str) -> Result<DocFile, FileError> {
        self.read_authorized(path).map(|(doc, _)| doc)
    }

    /// The Document's version on disk now, without reading its text: the shell polls the open Document so an outside
    /// write (an agent rewriting the file) shows without Ctrl+R. Same boundary as `read_document`.
    pub fn document_version(&self, path: &str) -> Result<Version, FileError> {
        let p = self.resolve(path, FileError::NotFound)?;
        fs::metadata(&p).map(|m| version_of(&m)).map_err(|e| io_err(&e, FileError::NotFound))
    }

    pub fn open_document(&mut self, path: &str) -> Result<DocFile, FileError> {
        let (doc, path) = self.read_authorized(path)?;
        self.open_document = Some(Grant::from_canonical(path));
        Ok(doc)
    }

    pub fn close_document(&mut self) {
        self.open_document = None;
    }

    /// The canonical path of the open grant (what `open_document` last returned), no I/O. `None` after `close_document`.
    pub(crate) fn open_document_path(&self) -> Option<&Path> {
        self.open_document.as_ref().map(|g| g.path.as_path())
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

    pub fn create_document(&mut self, dir: &str, title: &str, text: &str) -> Result<DocFile, FileError> {
        let d = self.resolve_dir(dir)?;
        let base = strip_suffix_ci(title.trim(), ".md");
        if !valid_name(base) {
            return Err(FileError::InvalidName);
        }
        for n in 1..=9999 {
            let p = d.join(if n == 1 { format!("{base}.md") } else { format!("{base} {n}.md") });
            // create_new claims the name atomically; NTFS answers AlreadyExists for `T.MD` too.
            match fs::OpenOptions::new().read(true).write(true).create_new(true).open(&p) {
                Ok(mut f) => {
                    if f.write_all(text.as_bytes()).and_then(|_| f.sync_all()).is_err() {
                        drop(f);
                        let _ = fs::remove_file(&p);
                        return Err(FileError::WriteFailed);
                    }
                    f.seek(SeekFrom::Start(0)).map_err(|_| FileError::WriteFailed)?;
                    let doc = self.read_at(&p, f)?;
                    self.open_document = Some(Grant::from_canonical(p));
                    return Ok(doc);
                }
                Err(e) if e.kind() == io::ErrorKind::AlreadyExists => continue,
                Err(_) => return Err(FileError::WriteFailed),
            }
        }
        Err(FileError::WriteFailed)
    }

    pub fn rename_document(&mut self, path: &str, proposed: &str) -> Result<DocFile, FileError> {
        let p = self.resolve(path, FileError::WriteFailed)?;
        let ext = p.extension().and_then(|e| e.to_str()).unwrap_or("md");
        let base = strip_suffix_ci(proposed.trim(), &format!(".{ext}"));
        if !valid_name(base) {
            return Err(FileError::InvalidName);
        }
        let dest = p.with_file_name(format!("{base}.{ext}"));
        if dest.file_name() == p.file_name() {
            return self.read_document(path);
        }
        // A case-only change names the same file on NTFS: allowed only when the file system says so
        // (Unicode lowercase is not NTFS's upcase table). Anything else taken is `destinationExists`.
        // ponytail: check then rename, a file created in between is replaced; no-clobber needs MoveFileExW
        // without REPLACE_EXISTING (windows-sys) or hard_link + remove with a FAT/SMB fallback.
        if let Ok(entry) = fs::symlink_metadata(&dest) {
            let same_file = !entry.file_type().is_symlink()
                && dunce::canonicalize(&dest).is_ok_and(|c| same_rename_file(&p, &dest, &c));
            if !same_file {
                return Err(FileError::DestinationExists);
            }
        }
        let file = fs::File::open(&p).map_err(|e| io_err(&e, FileError::WriteFailed))?;
        let parent_id = p.parent().and_then(path_id);
        fs::rename(&p, &dest).map_err(|_| FileError::WriteFailed)?;
        for g in self.pins.iter_mut().chain(self.open_document.iter_mut()).filter(|g| g.matches(&p, || parent_id)) {
            g.path = dest.clone();
            g.saved_alias = None;
        }
        self.read_at(&dest, file)
    }

    pub fn existing(&self, paths: &[String]) -> Vec<bool> {
        paths.iter().map(|p| self.resolve(p, FileError::NotFound).is_ok_and(|c| c.is_file())).collect()
    }

    /// The canonical path of an existing Document `path` that this app may show: the same boundary as `read_document`.
    pub fn reveal_target(&self, path: &str) -> Result<PathBuf, FileError> {
        let c = self.resolve(path, FileError::NotFound)?;
        if c.is_file() { Ok(c) } else { Err(FileError::NotFound) }
    }
}

// ---------- commands ----------

pub(crate) fn snap(s: &Mutex<State>) -> State {
    s.lock().unwrap_or_else(|e| e.into_inner()).clone()
}

/// Only trusted saved paths are retried. Look them up outside the app state lock, and never
/// reinstall a pin removed after the lookup started.
pub(crate) fn refresh_pending_pins<'a>(s: &Mutex<State>, paths: impl Iterator<Item = &'a str>) {
    let pending = {
        let state = s.lock().unwrap_or_else(|e| e.into_inner());
        let mut pending = state.pins.iter().filter(|p| p.is_pending()).peekable();
        if pending.peek().is_none() {
            return;
        }
        let scopes: std::collections::HashSet<_> = paths.map(Path::new)
            .filter(|p| p.is_absolute() && is_markdown(p)).map(scope).collect();
        pending.filter(|p| scopes.contains(&scope(&p.path))).cloned().collect::<Vec<_>>()
    };
    let rebound: Vec<_> = pending.into_iter().filter_map(Grant::bind).collect();
    if !rebound.is_empty() {
        s.lock().unwrap_or_else(|e| e.into_inner()).rebind_pending_pins(rebound);
    }
}

fn document_snapshot<'a>(s: &Mutex<State>, paths: impl Iterator<Item = &'a str>) -> State {
    refresh_pending_pins(s, paths);
    snap(s)
}

/// Debug builds only, for the real-app E2E run (windows/scripts/e2e.mjs): `KISSMARK_TEST_PICK_FILE` names a text
/// file whose first line answers every native folder dialog; an empty or missing file is a cancelled dialog.
/// A release build compiles this to `None` and always shows the dialog.
fn test_folder_pick() -> Option<Option<PathBuf>> {
    if !cfg!(debug_assertions) {
        return None;
    }
    let file = std::env::var_os("KISSMARK_TEST_PICK_FILE").filter(|f| !f.is_empty())?;
    let text = fs::read_to_string(file).unwrap_or_default();
    let line = text.trim_start_matches('\u{feff}').lines().next().unwrap_or("").trim();
    Some((!line.is_empty()).then(|| PathBuf::from(line)))
}

/// The folder picked in the native dialog; `None` when the dialog was cancelled. Every folder picker goes through here.
pub(crate) fn pick_folder_path(app: &tauri::AppHandle, title: String) -> Result<Option<PathBuf>, FileError> {
    use tauri_plugin_dialog::DialogExt;
    if let Some(answer) = test_folder_pick() {
        return Ok(answer);
    }
    match app.dialog().file().set_title(title).blocking_pick_folder() {
        Some(picked) => picked.into_path().map(Some).map_err(|_| FileError::NotFound),
        None => Ok(None),
    }
}

#[tauri::command]
pub async fn pick_folder(title: String, app: tauri::AppHandle, s: tauri::State<'_, Mutex<State>>) -> Result<Option<String>, FileError> {
    let Some(p) = pick_folder_path(&app, title)? else {
        return Ok(None);
    };
    let mut g = s.lock().unwrap_or_else(|e| e.into_inner());
    g.set_root(&p).map(Some)
}

#[tauri::command]
pub async fn list_dir(path: String, s: tauri::State<'_, Mutex<State>>) -> Result<Vec<DirEntry>, FileError> {
    snap(&s).list_dir(&path)
}

#[tauri::command]
pub async fn read_document(path: String, s: tauri::State<'_, Mutex<State>>) -> Result<DocFile, FileError> {
    document_snapshot(&s, std::iter::once(path.as_str())).read_document(&path)
}

#[tauri::command]
pub async fn document_version(path: String, s: tauri::State<'_, Mutex<State>>) -> Result<Version, FileError> {
    snap(&s).document_version(&path)
}

#[tauri::command]
pub async fn open_document(path: String, s: tauri::State<'_, Mutex<State>>) -> Result<DocFile, FileError> {
    refresh_pending_pins(&s, std::iter::once(path.as_str()));
    s.lock().unwrap_or_else(|e| e.into_inner()).open_document(&path)
}

#[tauri::command]
pub async fn close_document(s: tauri::State<'_, Mutex<State>>) -> Result<(), FileError> {
    s.lock().unwrap_or_else(|e| e.into_inner()).close_document();
    Ok(())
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
    s.lock().unwrap_or_else(|e| e.into_inner()).create_document(&dir, &title, &text)
}

#[tauri::command]
pub async fn existing(paths: Vec<String>, s: tauri::State<'_, Mutex<State>>) -> Result<Vec<bool>, FileError> {
    Ok(document_snapshot(&s, paths.iter().map(String::as_str)).existing(&paths))
}

/// Opens Explorer with the same Document access check as `read_document`.
#[tauri::command]
pub async fn reveal_in_explorer(path: String, s: tauri::State<'_, Mutex<State>>) -> Result<(), FileError> {
    spawn_explorer(&snap(&s).reveal_target(&path)?)
}

/// Explorer's own syntax. A Windows path cannot contain `"`, so quoting the whole path is enough; a path that
/// somehow does is refused here, which is what `raw_arg` below relies on.
#[cfg(any(windows, test))]
fn explorer_select_arg(p: &Path) -> Option<String> {
    let s = p.to_str()?;
    (!s.contains('"')).then(|| format!("/select,\"{s}\""))
}

/// `explorer.exe` under the Windows directory, never a name looked up on PATH or in the current directory.
#[cfg(any(windows, test))]
fn explorer_exe(windows_dir: Option<std::ffi::OsString>) -> Option<PathBuf> {
    let dir = PathBuf::from(windows_dir.filter(|d| !d.is_empty())?);
    dir.is_absolute().then(|| dir.join("explorer.exe"))
}

#[cfg(windows)]
fn spawn_explorer(p: &Path) -> Result<(), FileError> {
    use std::os::windows::process::CommandExt;
    let arg = explorer_select_arg(p).ok_or(FileError::InvalidName)?;
    let exe = explorer_exe(std::env::var_os("SystemRoot").or_else(|| std::env::var_os("windir"))).ok_or(FileError::NotFound)?;
    // Explorer parses its own command line: the quoted argument must go through unchanged. Its exit code is
    // not a success signal (it is 1 after a successful select), so only the spawn is checked.
    std::process::Command::new(exe).raw_arg(arg).spawn().map(|_| ()).map_err(|_| FileError::NotFound)
}

#[cfg(not(windows))]
fn spawn_explorer(_: &Path) -> Result<(), FileError> {
    Err(FileError::NotFound)
}

// ---------- tests ----------

#[cfg(test)]
#[path = "files/tests.rs"]
mod tests;
