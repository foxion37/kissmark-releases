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

fn same_canonical_path(a: &Path, b: &Path) -> bool {
    dunce::simplified(a) == dunce::simplified(b)
}

fn same_rename_file(source: &Path, destination: &Path, resolved: &Path) -> bool {
    same_canonical_path(source, resolved) && source.file_name().zip(destination.file_name())
        .is_some_and(|(old, new)| old.to_string_lossy().to_uppercase() == new.to_string_lossy().to_uppercase())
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
            out.push(DirEntry { name: name.to_string(), path: dir.join(&os).to_string_lossy().into_owned(), kind });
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

fn snap(s: &Mutex<State>) -> State {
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
pub async fn rename_document(path: String, proposed: String, s: tauri::State<'_, Mutex<State>>) -> Result<DocFile, FileError> {
    s.lock().unwrap_or_else(|e| e.into_inner()).rename_document(&path, &proposed)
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

    #[cfg(windows)]
    #[test]
    fn case_sensitive_siblings_have_distinct_folder_and_pin_grants() {
        let t = tmp();
        let out = std::process::Command::new("fsutil.exe")
            .args(["file", "setCaseSensitiveInfo"]).arg(t.path()).arg("enable").output();
        // fsutil can exit 0 without changing anything, so check the folder itself: a file that is also found
        // under its uppercase name means the folder still ignores case.
        let probe = t.path().join("case-probe");
        fs::write(&probe, b"").unwrap();
        let ignores_case = t.path().join("CASE-PROBE").exists();
        fs::remove_file(&probe).unwrap();
        match out {
            Ok(out) if out.status.success() && !ignores_case => println!("fsutil case sensitivity enabled"),
            out => {
                if ignores_case {
                    println!("the folder still ignores case after fsutil");
                }
                match out {
                    Ok(out) => println!("fsutil failed ({}): {} {}", out.status,
                        String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr)),
                    Err(e) => println!("fsutil could not start: {e}"),
                }
                let root = t.path().join("Notes");
                let sibling = t.path().join("notes");
                let approved = FileId { volume: 1, index: 2 };
                let other = FileId { volume: 1, index: 3 };
                let state = State { root: Some(root.clone()), root_id: Some(approved), ..State::default() };
                let id = |p: &Path| Some(if p == root { approved } else { other });
                assert!(state.in_root_with(&root.join("a.md"), id));
                assert!(!state.in_root_with(&sibling.join("a.md"), id));
                let pin = Grant { path: t.path().join("Pinned.md"), saved_alias: None, binding: GrantBinding::Parent(approved) };
                assert!(pin.matches(&pin.path, || Some(approved)));
                assert!(!pin.matches(&t.path().join("pinned.md"), || Some(approved)));
                assert!(!pin.matches(&sibling.join("Pinned.md"), || Some(other)));
                return;
            }
        }
        let inside = put(t.path(), r"Notes\a.md", b"allowed");
        let sibling = put(t.path(), r"notes\a.md", b"other folder");
        let pinned = put(t.path(), "Pinned.md", b"allowed pin");
        let other = put(t.path(), "pinned.md", b"other file");
        let mut s = state(&t.path().join("Notes"));
        s.pins.push(Grant::from_saved(Path::new(&pinned)).unwrap().bind().unwrap());
        let mut without_ids = s.clone();
        without_ids.set_root_with(&t.path().join("Notes"), |_| None).unwrap();
        without_ids.pins[0].binding = GrantBinding::CanonicalPath;
        assert_eq!(without_ids.read_document(&inside).unwrap().text, "allowed");
        assert_eq!(without_ids.read_document(&pinned).unwrap().text, "allowed pin");
        assert_eq!(without_ids.read_document(&sibling), Err(OutsideFolder));
        assert_eq!(without_ids.read_document(&other), Err(OutsideFolder));

        assert_eq!(s.read_document(&inside).unwrap().text, "allowed");
        assert_eq!(s.read_document(&pinned).unwrap().text, "allowed pin");
        for refused in [&sibling, &other] {
            assert_eq!(s.reveal_target(refused), Err(OutsideFolder));
            assert_eq!(s.read_document(refused), Err(OutsideFolder));
        }
        assert_eq!(s.rename_document(&pinned, "pinned"), Err(DestinationExists));
        s.open_document(&pinned).unwrap();
        s.pins.clear();
        replace_externally(&pinned, b"replacement");
        let reloaded = s.read_document(&pinned).unwrap();
        assert_eq!(reloaded.text, "replacement");
        s.write_document(&pinned, "saved", false, Some(reloaded.version)).unwrap();
        assert_eq!(s.read_document(&pinned).unwrap().text, "saved");
        assert_eq!(s.read_document(&other), Err(OutsideFolder));
        assert_eq!(s.write_document(&other, "denied", false, None), Err(OutsideFolder));
        assert_eq!(fs::read(&other).unwrap(), b"other file");
    }

    #[test]
    fn outside_or_non_markdown_is_outside_folder() {
        let t = tmp();
        let root = t.path().join("root");
        fs::create_dir(&root).unwrap();
        let outside = put(t.path(), "other.md", b"x");
        let txt = put(&root, "n.txt", b"x");
        let escape = format!("{}\\..\\other.md", root.display());
        let mut s = state(&root);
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
        let mut s = state(t.path());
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
    fn document_version_follows_outside_writes_inside_the_folder_only() {
        let t = tmp();
        let root = t.path().join("root");
        fs::create_dir(&root).unwrap();
        let s = state(&root);
        let p = put(&root, "a.md", b"first");
        let read = s.read_document(&p).unwrap().version;
        assert_eq!(s.document_version(&p).unwrap(), read);
        fs::write(&p, b"first, then the agent").unwrap();
        let changed = s.document_version(&p).unwrap();
        assert_ne!(changed, read);
        assert_eq!(changed, s.read_document(&p).unwrap().version);
        let outside = put(t.path(), "outside.md", b"x");
        assert_eq!(s.document_version(&outside).unwrap_err(), OutsideFolder);
        assert_eq!(s.document_version(&format!("{}\\gone.md", root.display())).unwrap_err(), NotFound);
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
    fn an_oversized_document_is_refused_not_read() {
        let t = tmp();
        let s = state(t.path());
        let p = put(t.path(), "huge.md", b"");
        fs::OpenOptions::new().write(true).open(&p).unwrap().set_len(MAX_DOCUMENT_BYTES + 1).unwrap();
        assert_eq!(s.read_document(&p).unwrap_err(), TooLarge);
        let edge = put(t.path(), "edge.md", b"");
        fs::OpenOptions::new().write(true).open(&edge).unwrap().set_len(MAX_DOCUMENT_BYTES).unwrap();
        // Exactly at the limit is read (zeros are valid UTF-8).
        assert_eq!(s.read_document(&edge).unwrap().text.len() as u64, MAX_DOCUMENT_BYTES);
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
        let mut s = state(t.path());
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
        let mut s = state(t.path());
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
        let mut s = state(t.path());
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
    fn a_pinned_document_outside_the_folder_keeps_its_grant_after_save() {
        let t = tmp();
        let root = t.path().join("root");
        fs::create_dir(&root).unwrap();
        let pinned = put(t.path(), "pinned.md", b"p");
        let other = put(t.path(), "other.md", b"o");
        let mut s = state(&root);
        s.pins.push(Grant::from_saved(Path::new(&pinned)).unwrap().bind().unwrap());
        let f = s.read_document(&pinned).unwrap();
        assert_eq!((f.text.as_str(), f.relative), ("p", None));
        s.write_document(&pinned, "p2", false, Some(f.version)).unwrap();
        assert_eq!(fs::read(&pinned).unwrap(), b"p2");
        assert_eq!(s.read_document(&pinned).unwrap().text, "p2");
        assert_eq!(s.read_document(&other).unwrap_err(), OutsideFolder);
        assert_eq!(s.list_dir(t.path().to_str().unwrap()).unwrap_err(), OutsideFolder);
    }

    #[test]
    fn a_returning_pin_is_bound_for_existing_or_open_without_reloading_settings() {
        for check_existing_first in [true, false] {
            let t = tmp();
            let root = t.path().join("root");
            fs::create_dir(&root).unwrap();
            let pinned = t.path().join("Pinned.md").to_string_lossy().into_owned();
            let mut state = state(&root);
            state.pins.push(Grant::from_saved(Path::new(&pinned)).unwrap());
            let state = Mutex::new(state);

            assert_eq!(document_snapshot(&state, std::iter::once(pinned.as_str())).existing(&[pinned.clone()]), [false]);
            put(t.path(), "Pinned.md", b"returned");
            if check_existing_first {
                assert_eq!(document_snapshot(&state, std::iter::once(pinned.as_str())).existing(&[pinned.clone()]), [true]);
            } else {
                refresh_pending_pins(&state, std::iter::once(pinned.as_str()));
                assert_eq!(state.lock().unwrap().open_document(&pinned).unwrap().text, "returned");
            }
            assert_eq!(snap(&state).read_document(&pinned).unwrap().text, "returned");
        }
    }

    #[test]
    fn a_completed_rebind_cannot_restore_a_removed_pin() {
        let t = tmp();
        let pinned = put(t.path(), "pin.md", b"pin");
        let rebound = Grant::from_saved(Path::new(&pinned)).unwrap().bind().unwrap();
        let mut s = State::default(); // the pin was removed while its file was being resolved
        s.rebind_pending_pins(vec![rebound]);
        assert_eq!(s.reveal_target(&pinned), Err(OutsideFolder));
    }

    #[test]
    fn rename_only_treats_the_same_canonical_entry_with_a_case_change_as_the_source() {
        let t = tmp();
        let source = t.path().join("Ä.md");
        assert!(same_rename_file(&source, &t.path().join("ä.md"), &source));
        assert!(!same_rename_file(&source, &t.path().join("alias.md"), &source));
        let distinct = t.path().join("ä.md");
        assert!(!same_rename_file(&source, &distinct, &distinct));
    }

    #[test]
    fn unavailable_ids_allow_canonical_folder_and_document_paths() {
        let t = tmp();
        let root = t.path().join("root");
        let inside = put(&root, "inside.md", b"root");
        let pinned = put(t.path(), "Pinned.md", b"pin");
        let peer = put(t.path(), "other.md", b"peer");
        let mut s = State::default();
        s.set_root_with(&root, |_| None).unwrap();
        s.pins.push(Grant {
            path: dunce::canonicalize(&pinned).unwrap(), saved_alias: None,
            binding: GrantBinding::CanonicalPath,
        });

        assert_eq!(s.read_document(&inside).unwrap().text, "root");
        assert_eq!(s.read_document(&pinned).unwrap().text, "pin");
        assert_eq!(s.read_document(&peer), Err(OutsideFolder));
    }

    #[cfg(windows)]
    fn replace_externally(target: &str, text: &[u8]) {
        use std::os::windows::ffi::OsStrExt;
        use windows_sys::Win32::Storage::FileSystem::{MoveFileExW, MOVEFILE_REPLACE_EXISTING};

        let target = Path::new(target);
        let previous = path_id(target).unwrap();
        let temporary = put(target.parent().unwrap(), "external.tmp", text);
        let wide = |p: &Path| p.as_os_str().encode_wide().chain(std::iter::once(0)).collect::<Vec<_>>();
        let temporary = wide(Path::new(&temporary));
        let destination = wide(target);
        let moved = unsafe { MoveFileExW(temporary.as_ptr(), destination.as_ptr(), MOVEFILE_REPLACE_EXISTING) };
        assert_ne!(moved, 0, "{}", io::Error::last_os_error());
        assert_ne!(path_id(target).unwrap(), previous, "replacement must have a different file ID");
    }

    #[cfg(windows)]
    #[test]
    fn external_atomic_replace_preserves_open_and_pinned_document_access() {
        let t = tmp();
        let root = t.path().join("root");
        fs::create_dir(&root).unwrap();
        let pinned = put(t.path(), "Pinned.md", b"before");
        let same_name = put(t.path(), r"elsewhere\Pinned.md", b"different parent");
        let mut s = state(&root);
        s.pins.push(Grant::from_saved(Path::new(&pinned)).unwrap().bind().unwrap());
        let alternate_case = pinned.to_uppercase();
        assert_eq!(s.open_document(&alternate_case).unwrap().text, "before");
        s.pins.clear();
        replace_externally(&pinned, b"external replacement");

        let reloaded = s.read_document(&alternate_case).unwrap();
        assert_eq!(reloaded.text, "external replacement");
        s.write_document(&pinned, "edited after reload", false, Some(reloaded.version)).unwrap();
        assert_eq!(s.read_document(&pinned).unwrap().text, "edited after reload");
        assert_eq!(s.read_document(&same_name), Err(OutsideFolder));
        let grant = s.pin_grant(&pinned).unwrap();
        s.pins.push(grant);
        s.close_document();
        replace_externally(&pinned, b"pinned replacement while closed");
        assert_eq!(s.read_document(&pinned).unwrap().text, "pinned replacement while closed");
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

    #[test]
    fn reveal_target_only_for_an_existing_document_inside_the_folder_or_pinned() {
        let t = tmp();
        let root = t.path().join("root");
        fs::create_dir(&root).unwrap();
        let inside = put(&root, "sub\\a b, c.md", b"x");
        let outside = put(t.path(), "o.md", b"x");
        let pinned = put(t.path(), "pinned.md", b"x");
        let txt = put(&root, "n.txt", b"x");
        let escape = format!("{}\\..\\o.md", root.display());
        let mut s = state(&root);
        assert_eq!(s.reveal_target(&inside).unwrap(), dunce::canonicalize(&inside).unwrap());
        for p in [&outside, &pinned, &txt, &escape, &root.to_string_lossy().into_owned()] {
            assert_eq!(s.reveal_target(p).unwrap_err(), OutsideFolder, "{p}");
        }
        s.pins.push(Grant::from_saved(Path::new(&pinned)).unwrap().bind().unwrap());
        assert!(s.reveal_target(&pinned).is_ok(), "a pinned Document outside the Folder is the single-Document case");
        assert_eq!(s.reveal_target(&format!("{}\\gone.md", root.display())).unwrap_err(), NotFound);
        assert_eq!(State::default().reveal_target(&inside).unwrap_err(), OutsideFolder, "no Folder open");
        assert_eq!(explorer_select_arg(Path::new(r"C:\n\a b, c.md")).as_deref(), Some(r#"/select,"C:\n\a b, c.md""#));
        assert_eq!(explorer_select_arg(Path::new(r#"C:\n\a".md"#)), None, "a quote would end the quoted argument");
    }

    #[test]
    fn explorer_runs_from_an_absolute_windows_directory() {
        for bad in [None, Some("".into()), Some("Windows".into()), Some(r"..\Windows".into())] {
            assert_eq!(explorer_exe(bad.clone()), None, "{bad:?}");
        }
        #[cfg(windows)]
        assert_eq!(explorer_exe(Some(r"C:\Windows".into())), Some(PathBuf::from(r"C:\Windows\explorer.exe")));
        #[cfg(not(windows))]
        assert_eq!(explorer_exe(Some("/win".into())), Some(PathBuf::from("/win/explorer.exe")));
    }

    #[test]
    fn a_path_outside_every_approved_drive_or_share_is_never_looked_up() {
        use std::cell::Cell;
        let t = tmp();
        let root = t.path().join("root");
        fs::create_dir(&root).unwrap();
        let inside = put(&root, "a.md", b"x");
        let s = state(&root);
        let calls = Cell::new(0);
        let look = |q: &Path| {
            calls.set(calls.get() + 1);
            dunce::canonicalize(q)
        };
        // The approved drive is looked up, as before.
        assert!(s.canon_with(Path::new(&inside), true, NotFound, look).is_ok());
        assert_eq!(calls.get(), 1);
        #[cfg(windows)]
        {
            let other = if scope(&root) == "z:" { r"Y:\x.md" } else { r"Z:\x.md" };
            for p in [r"\\srv\share\x.md", r"\\?\UNC\srv\share\x.md", other, "x.md"] {
                assert_eq!(s.canon_with(Path::new(p), true, NotFound, look), Err(OutsideFolder), "{p}");
            }
            // A pinned Document on another share makes that share (and only it) approved.
            let mut s = s.clone();
            s.pins.push(Grant::from_saved(Path::new(r"\\srv\share\pinned.md")).unwrap());
            assert!(s.in_scope(Path::new(r"\\SRV\Share\other.md"), true));
            assert!(!s.in_scope(Path::new(r"\\srv\share\other.md"), false), "folders only come from the root's share");
            assert!(!s.in_scope(Path::new(r"\\srv\other\x.md"), true));
            assert_eq!(calls.get(), 1, "refused paths never reached the file system");
        }
    }
}
