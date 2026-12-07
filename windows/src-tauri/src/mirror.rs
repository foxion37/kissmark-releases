use crate::{files::{self, FileError, State}, settings};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};
use std::ffi::OsStr;
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Write};
use std::os::windows::{ffi::OsStrExt, fs::{MetadataExt, OpenOptionsExt}, io::AsRawHandle};
use std::path::{Component, Path, PathBuf, Prefix};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::{Emitter, Manager};
use windows_sys::Win32::{
    Foundation::{ERROR_INVALID_FUNCTION, ERROR_INVALID_PARAMETER, ERROR_NOT_SUPPORTED, GENERIC_READ, GENERIC_WRITE, HANDLE},
    Globalization::CompareStringOrdinal,
    Storage::FileSystem::{
        FileAttributeTagInfo, FileDispositionInfo, FileRenameInfo, FileRenameInfoEx, GetFileInformationByHandleEx,
        GetFileInformationByHandle, GetFileType, SetFileInformationByHandle,
        BY_HANDLE_FILE_INFORMATION, DELETE, FILE_ATTRIBUTE_DEVICE,
        FILE_ATTRIBUTE_HIDDEN,
        FILE_ATTRIBUTE_REPARSE_POINT, FILE_ATTRIBUTE_TAG_INFO, FILE_DISPOSITION_INFO,
        FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT, FILE_LIST_DIRECTORY,
        FILE_SHARE_DELETE, FILE_SHARE_READ, FILE_SHARE_WRITE, FILE_TYPE_DISK,
    },
};

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(tag = "code", rename_all = "camelCase")]
pub enum MirrorError {
    Overlap,
    UnsafePath,
    Unavailable,
    AlreadyAdded,
    NoFolder,
    ExistingFile,
    ChangedExternally,
    OnlineOnlyCopy,
    NotUtf8,
    SourceGone,
    ReadFailed,
    WriteFailed,
    StorageFailed,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
struct Failure {
    path: PathBuf,
    #[serde(flatten)]
    reason: MirrorError,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Report {
    time_ms: u64,
    sent: usize,
    skipped: usize,
    failures: Vec<Failure>,
    #[serde(default)]
    omitted_failures: usize,
    #[serde(skip)]
    checked: Vec<PathBuf>,
}

impl Report {
    fn new() -> Self {
        Self { time_ms: SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_millis() as u64, ..Self::default() }
    }

    fn fail(&mut self, path: &Path, reason: MirrorError) {
        self.failures.push(Failure { path: path.to_path_buf(), reason });
    }
}

const WRITTEN_LIMIT: usize = 8192;
const FAILURE_LIMIT: usize = 256;
const RENAME_LIMIT: usize = 64;
const STORE_VERSION: u32 = 1;

fn path_key(path: &Path) -> PathBuf {
    PathBuf::from(path.to_string_lossy().replace('/', "\\").to_lowercase())
}

fn relative_to(path: &Path, root: &Path) -> Option<PathBuf> {
    under_folded(path, root).then(|| path.components().skip(root.components().count()).collect())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Digest([u8; 32]);

impl Serialize for Digest {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        const HEX: &[u8; 16] = b"0123456789abcdef";
        let mut out = [0; 64];
        for (byte, pair) in self.0.iter().zip(out.chunks_exact_mut(2)) {
            pair[0] = HEX[(byte >> 4) as usize];
            pair[1] = HEX[(byte & 15) as usize];
        }
        serializer.serialize_str(std::str::from_utf8(&out).expect("hex is ASCII"))
    }
}

impl<'de> Deserialize<'de> for Digest {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        #[derive(Deserialize)]
        #[serde(untagged)]
        enum Saved { Hex(String), Legacy([u8; 32]) }
        let hex = match Saved::deserialize(deserializer)? {
            Saved::Hex(hex) => hex,
            Saved::Legacy(bytes) => return Ok(Self(bytes)),
        };
        let invalid = || serde::de::Error::custom("invalid SHA-256 digest");
        if hex.len() != 64 || !hex.bytes().all(|b| b.is_ascii_hexdigit()) { return Err(invalid()); }
        let mut out = [0; 32];
        for (byte, pair) in out.iter_mut().zip(hex.as_bytes().chunks_exact(2)) {
            let digit = |b| (b as char).to_digit(16).expect("validated hex") as u8;
            *byte = digit(pair[0]) << 4 | digit(pair[1]);
        }
        Ok(Self(out))
    }
}

#[derive(Debug, Deserialize, Serialize)]
struct Target {
    path: PathBuf,
    result: Option<Report>,
    written: BTreeMap<PathBuf, Digest>,
    pending: BTreeMap<PathBuf, BTreeSet<PathBuf>>,
}

impl Target {
    fn new(path: &Path, root: Option<&Path>) -> Result<Self, MirrorError> {
        let dir = LockedDir::target(path, root)?;
        Ok(Self { path: dir.path, result: None, written: BTreeMap::new(), pending: BTreeMap::new() })
    }

    // A failed write leaves the old copy in place. Carry rename chains forward until the new copy is published.
    fn queue_rename(&mut self, root: &Path, current: &Path, previous: &Path) {
        if previous == current { return; }
        let mut old = self.pending.remove(&path_key(&root.join(previous))).unwrap_or_default();
        old.insert(previous.to_path_buf());
        old.remove(current);
        let pending = self.pending.entry(path_key(&root.join(current))).or_default();
        pending.append(&mut old);
        while pending.len() > RENAME_LIMIT { pending.pop_first(); }
        while self.pending.len() > WRITTEN_LIMIT { self.pending.pop_first(); }
    }

    fn send(&mut self, dir: &LockedDir, root: &Path, relative: &Path, bytes: &[u8], digest: Digest, report: &mut Report) {
        let current = path_key(&root.join(relative));
        let case_rename = self.pending.get(&current).is_some_and(|old| old.iter().any(|previous| {
            path_key(previous) == path_key(relative) && previous.file_name() != relative.file_name()
        }));
        if let Err(reason) = self.write(dir, relative, bytes, digest, case_rename) {
            report.fail(relative, reason);
            return;
        }
        report.sent += 1;
        if let Some(old) = self.pending.remove(&current) {
            let mut retry = BTreeSet::new();
            for previous in old {
                report.checked.push(previous.clone());
                match self.clean_old(dir, root, relative, &previous) {
                    Ok(()) => {}
                    Err(reason) => {
                        report.fail(&previous, reason);
                        if !matches!(reason, MirrorError::ChangedExternally | MirrorError::ExistingFile) {
                            retry.insert(previous);
                        }
                    }
                }
            }
            if !retry.is_empty() { self.pending.insert(current, retry); }
        }
    }

    fn write(&mut self, dir: &LockedDir, relative: &Path, bytes: &[u8], digest: Digest, case_rename: bool) -> Result<(), MirrorError> {
        let (parent, name) = dir.parent(relative, true)?.ok_or(MirrorError::WriteFailed)?;
        let path = parent.path.join(name);
        if let Some(mut file) = open_copy(&path, false)? {
            let actual = copy_relative(&dir.path, &file)?;
            let recorded = self.written.get(&path_key(&actual));
            let mut current = Vec::new();
            file.read_to_end(&mut current).map_err(|_| MirrorError::ReadFailed)?;
            if current.as_slice() != bytes {
                let previous = recorded.ok_or(MirrorError::ExistingFile)?;
                if digest_bytes(&current)? != *previous { return Err(MirrorError::ChangedExternally); }
                publish(&path, bytes, Some(file))?;
            } else if case_rename && recorded.is_some() && actual.file_name() != relative.file_name() {
                publish(&path, bytes, Some(file))?;
            }
        } else {
            publish(&path, bytes, None)?;
        }
        let key = path_key(relative);
        if self.written.len() >= WRITTEN_LIMIT && !self.written.contains_key(&key) { self.written.pop_first(); }
        self.written.insert(key, digest);
        Ok(())
    }

    fn clean_old(&mut self, dir: &LockedDir, root: &Path, current: &Path, previous: &Path) -> Result<(), MirrorError> {
        let key = path_key(previous);
        let Some((parent, name)) = dir.parent(previous, false)? else { self.written.remove(&key); return Ok(()) };
        let Some(mut file) = open_copy(&parent.path.join(name), true)? else { self.written.remove(&key); return Ok(()) };
        let actual = path_key(&copy_relative(&dir.path, &file)?);
        if actual == path_key(current) { return Ok(()); }
        // The original name may have been reused since a failed cleanup.
        match fs::symlink_metadata(root.join(previous)) {
            Ok(_) => return Ok(()),
            Err(e) if e.kind() == io::ErrorKind::NotFound => {}
            Err(_) => return Err(MirrorError::ReadFailed),
        }
        let hash = self.written.get(&actual).ok_or(MirrorError::ExistingFile)?;
        if file_hash(&mut file)? != *hash { return Err(MirrorError::ChangedExternally); }
        let disposition = FILE_DISPOSITION_INFO { DeleteFile: true };
        if unsafe { SetFileInformationByHandle(file.as_raw_handle(), FileDispositionInfo, (&disposition as *const FILE_DISPOSITION_INFO).cast(), size_of::<FILE_DISPOSITION_INFO>() as u32) } == 0 {
            return Err(MirrorError::WriteFailed);
        }
        self.written.remove(&actual);
        Ok(())
    }

    fn update_result(&mut self, attempt: Report, totals: Option<&mut (usize, usize)>) -> bool {
        let result = self.result.get_or_insert_with(Report::default);
        let newly_failed = attempt.failures.iter().any(|f| !result.failures.iter().any(|old| {
            f.reason == old.reason && path_key(&f.path) == path_key(&old.path)
        }));
        let checked: BTreeSet<_> = attempt.checked.iter().chain(attempt.failures.iter().map(|f| &f.path))
            .map(|path| path_key(path)).collect();
        result.failures.retain(|old| !checked.contains(&path_key(&old.path)));
        result.failures.extend(attempt.failures);
        let extra = result.failures.len().saturating_sub(FAILURE_LIMIT);
        result.failures.drain(..extra);
        result.omitted_failures = result.omitted_failures.saturating_add(extra);
        result.time_ms = attempt.time_ms;
        (result.sent, result.skipped) = if let Some(totals) = totals {
            totals.0 += attempt.sent;
            totals.1 += attempt.skipped;
            *totals
        } else {
            (attempt.sent, attempt.skipped)
        };
        newly_failed
    }
}

#[derive(Deserialize, Serialize)]
struct Store {
    #[serde(default = "store_version")]
    version: u32,
    targets: Vec<Target>,
}

fn store_version() -> u32 { STORE_VERSION }

impl Default for Store {
    fn default() -> Self { Self { version: STORE_VERSION, targets: Vec::new() } }
}

#[derive(Serialize)]
struct TargetView {
    path: PathBuf,
    result: Option<Report>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct View {
    has_folder: bool,
    targets: Vec<TargetView>,
}

impl Store {
    fn read(dir: &Path) -> Result<Self, MirrorError> {
        match fs::read(dir.join("mirror.json")) {
            Ok(bytes) => {
                let json = bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(&bytes);
                if let Ok(mut store) = serde_json::from_slice::<Self>(json) {
                    if store.version == STORE_VERSION {
                        for target in &mut store.targets {
                            target.written = std::mem::take(&mut target.written).into_iter()
                                .map(|(path, hash)| (path_key(&path), hash)).take(WRITTEN_LIMIT).collect();
                            target.pending = std::mem::take(&mut target.pending).into_iter()
                                .map(|(path, old)| (path_key(&path), old.into_iter().take(RENAME_LIMIT).collect()))
                                .take(WRITTEN_LIMIT).collect();
                            if let Some(result) = &mut target.result {
                                let extra = result.failures.len().saturating_sub(FAILURE_LIMIT);
                                result.failures.drain(..extra);
                                result.omitted_failures = result.omitted_failures.saturating_add(extra);
                            }
                        }
                        return Ok(store);
                    }
                }
                let mut backup = tempfile::Builder::new().prefix("mirror.json.bak-").tempfile_in(dir)
                    .map_err(|_| MirrorError::StorageFailed)?;
                backup.write_all(&bytes).and_then(|_| backup.as_file().sync_all()).map_err(|_| MirrorError::StorageFailed)?;
                backup.keep().map_err(|_| MirrorError::StorageFailed)?;
                let empty = Self::default();
                empty.save(dir)?;
                Ok(empty)
            }
            Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(Self::default()),
            Err(_) => Err(MirrorError::StorageFailed),
        }
    }

    fn save(&self, dir: &Path) -> Result<(), MirrorError> {
        fs::create_dir_all(dir).map_err(|_| MirrorError::StorageFailed)?;
        let bytes = serde_json::to_vec(self).map_err(|_| MirrorError::StorageFailed)?;
        files::replace_file(&dir.join("mirror.json"), &bytes).map_err(|_| MirrorError::StorageFailed)
    }

    fn view(&self, state: &State) -> View {
        View { has_folder: state.root.is_some(), targets: self.targets.iter().map(|target| TargetView {
            path: target.path.clone(), result: target.result.clone(),
        }).collect() }
    }
}

fn safe_component(part: &OsStr) -> bool {
    let Some(part) = part.to_str() else { return false };
    let stem = part.split('.').next().unwrap_or_default().trim_end().to_ascii_uppercase();
    !part.is_empty() && !part.ends_with(['.', ' ']) && !part.chars().any(|c| c.is_control() || "<>:\"/\\|?*".contains(c))
        && !matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$")
        && !["COM", "LPT"].into_iter().any(|prefix| matches!(stem.strip_prefix(prefix), Some("1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³")))
}

fn local_path(p: &Path) -> Result<(), MirrorError> {
    let mut parts = p.components();
    if !matches!(parts.next(), Some(Component::Prefix(prefix)) if matches!(prefix.kind(), Prefix::Disk(_)))
        || parts.next() != Some(Component::RootDir)
        || !parts.all(|part| matches!(part, Component::Normal(name) if safe_component(name)))
    {
        return Err(MirrorError::UnsafePath);
    }
    Ok(())
}

fn same_component(a: Component<'_>, b: Component<'_>) -> bool {
    if a == b { return true; }
    let a: Vec<_> = a.as_os_str().encode_wide().collect();
    let b: Vec<_> = b.as_os_str().encode_wide().collect();
    unsafe { CompareStringOrdinal(a.as_ptr(), a.len() as i32, b.as_ptr(), b.len() as i32, 1) == 2 }
}

fn under_folded(path: &Path, root: &Path) -> bool {
    let mut parts = path.components();
    root.components().all(|r| parts.next().is_some_and(|p| same_component(p, r)))
}

fn online_only(attrs: u32) -> bool {
    // RECALL_ON_DATA_ACCESS, RECALL_ON_OPEN, OFFLINE. Check before any content handle is opened.
    attrs & (0x0040_0000 | 0x0004_0000 | 0x1000) != 0
}

fn checked_attributes(file: &File) -> Result<u32, MirrorError> {
    let mut info = FILE_ATTRIBUTE_TAG_INFO::default();
    let handle = file.as_raw_handle();
    if unsafe { GetFileType(handle) } != FILE_TYPE_DISK
        || unsafe { GetFileInformationByHandleEx(handle, FileAttributeTagInfo, (&mut info as *mut FILE_ATTRIBUTE_TAG_INFO).cast(), size_of::<FILE_ATTRIBUTE_TAG_INFO>() as u32) } == 0
    {
        return Err(MirrorError::UnsafePath);
    }
    // Cloud Files reparse tags CLOUD through CLOUD_F are provider placeholders, not redirects.
    if info.FileAttributes & FILE_ATTRIBUTE_DEVICE != 0
        || (info.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT != 0 && info.ReparseTag & !0xf000 != 0x9000_001a)
    {
        return Err(MirrorError::UnsafePath);
    }
    Ok(info.FileAttributes)
}

struct LockedDir {
    path: PathBuf,
    // Windows denies rename/deletion of every component while a write is pending.
    _directories: Vec<File>,
}

fn directory_handle(path: &Path, create: bool) -> Result<Option<File>, MirrorError> {
    let mut options = OpenOptions::new();
    options.access_mode(FILE_LIST_DIRECTORY).share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT);
    let file = match options.open(path) {
        Ok(file) => file,
        Err(e) if e.kind() == io::ErrorKind::NotFound && !create => return Ok(None),
        Err(e) if e.kind() == io::ErrorKind::NotFound => {
            match fs::create_dir(path) {
                Ok(()) => {}
                Err(e) if e.kind() == io::ErrorKind::AlreadyExists => {}
                Err(_) => return Err(MirrorError::WriteFailed),
            }
            options.open(path).map_err(|_| MirrorError::WriteFailed)?
        }
        Err(_) => return Err(MirrorError::Unavailable),
    };
    let attrs = checked_attributes(&file)?;
    if !file.metadata().is_ok_and(|m| m.is_dir()) { return Err(MirrorError::UnsafePath); }
    if online_only(attrs) { return Err(MirrorError::Unavailable); }
    Ok(Some(file))
}

impl LockedDir {
    fn target(path: &Path, root: Option<&Path>) -> Result<Self, MirrorError> {
        local_path(path)?;
        if root.is_some_and(|r| under_folded(path, r) || under_folded(r, path)) { return Err(MirrorError::Overlap); }
        let mut dirs = Vec::new();
        let mut partial = PathBuf::new();
        for part in path.components() {
            partial.push(part.as_os_str());
            if matches!(part, Component::Prefix(_)) { continue; }
            dirs.push(directory_handle(&partial, false)?.ok_or(MirrorError::Unavailable)?);
        }
        // Resolve volume aliases and short names only after every component has passed the no-follow check.
        let canonical = dunce::canonicalize(path).map_err(|_| MirrorError::Unavailable)?;
        local_path(&canonical)?;
        if root.is_some_and(|r| under_folded(&canonical, r) || under_folded(r, &canonical)) { return Err(MirrorError::Overlap); }
        if canonical != path {
            // Keep the picked spelling guarded until we also hold the canonical chain.
            return Self::target(&canonical, root);
        }
        Ok(Self { path: canonical, _directories: dirs })
    }

    fn parent<'a>(&self, relative: &'a Path, create: bool) -> Result<Option<(Self, &'a OsStr)>, MirrorError> {
        let mut parts = relative.components();
        let Some(Component::Normal(name)) = parts.next_back() else { return Err(MirrorError::UnsafePath) };
        if !safe_component(name) { return Err(MirrorError::UnsafePath); }
        let mut path = self.path.clone();
        let mut dirs = Vec::new();
        for part in parts {
            let Component::Normal(part) = part else { return Err(MirrorError::UnsafePath) };
            if !safe_component(part) { return Err(MirrorError::UnsafePath); }
            path.push(part);
            let Some(dir) = directory_handle(&path, create)? else { return Ok(None) };
            dirs.push(dir);
        }
        Ok(Some((Self { path, _directories: dirs }, name)))
    }
}

fn open_copy(path: &Path, delete: bool) -> Result<Option<File>, MirrorError> {
    let metadata = match fs::symlink_metadata(path) {
        Ok(metadata) => metadata,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err(MirrorError::ReadFailed),
    };
    if !metadata.is_file() || metadata.file_type().is_symlink() { return Err(MirrorError::UnsafePath); }
    if online_only(metadata.file_attributes()) { return Err(MirrorError::OnlineOnlyCopy); }
    let file = OpenOptions::new().access_mode(GENERIC_READ | if delete { DELETE } else { 0 })
        .share_mode(FILE_SHARE_READ | if delete { 0 } else { FILE_SHARE_DELETE })
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT).open(path)
        .map_err(|_| MirrorError::ReadFailed)?;
    if online_only(checked_attributes(&file)?) { return Err(MirrorError::OnlineOnlyCopy); }
    if !file.metadata().is_ok_and(|m| m.is_file()) { return Err(MirrorError::UnsafePath); }
    Ok(Some(file))
}

fn copy_relative(root: &Path, file: &File) -> Result<PathBuf, MirrorError> {
    use windows_sys::Win32::Storage::FileSystem::GetFinalPathNameByHandleW;
    let handle = file.as_raw_handle();
    let capacity = unsafe { GetFinalPathNameByHandleW(handle, std::ptr::null_mut(), 0, 0) };
    if capacity == 0 { return Err(MirrorError::UnsafePath); }
    let mut name = vec![0; capacity as usize];
    let len = unsafe { GetFinalPathNameByHandleW(handle, name.as_mut_ptr(), capacity, 0) };
    if len == 0 || len >= capacity { return Err(MirrorError::UnsafePath); }
    let path = String::from_utf16(&name[..len as usize]).map_err(|_| MirrorError::UnsafePath)?;
    let path = path.strip_prefix(r"\\?\").ok_or(MirrorError::UnsafePath)?;
    relative_to(Path::new(path), root).ok_or(MirrorError::UnsafePath)
}

fn file_key(file: &File) -> Result<(u32, u32, u32), MirrorError> {
    let mut info = BY_HANDLE_FILE_INFORMATION::default();
    if unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut info) } == 0 {
        return Err(MirrorError::ReadFailed);
    }
    Ok((info.dwVolumeSerialNumber, info.nFileIndexHigh, info.nFileIndexLow))
}

fn publish(path: &Path, bytes: &[u8], checked: Option<File>) -> Result<(), MirrorError> {
    let dir = path.parent().ok_or(MirrorError::UnsafePath)?;
    let mut file = tempfile::Builder::new().prefix(".km-mirror-").suffix(".tmp").make_in(dir, |p| {
        OpenOptions::new().access_mode(GENERIC_WRITE | DELETE).share_mode(FILE_SHARE_READ | FILE_SHARE_DELETE)
            .write(true).create_new(true).open(p)
    }).map_err(|_| MirrorError::WriteFailed)?;
    file.write_all(bytes).and_then(|_| file.as_file().sync_all()).map_err(|_| MirrorError::WriteFailed)?;
    let Some(checked) = checked else {
        return file.into_temp_path().persist_noclobber(path).map_err(|e| {
            if e.error.kind() == io::ErrorKind::AlreadyExists { MirrorError::ExistingFile } else { MirrorError::WriteFailed }
        });
    };
    replace_staged(file.as_file(), path, checked, rename_staged)
}

fn replace_staged(
    staged: &File, path: &Path, checked: File,
    rename: impl FnOnce(&File, &Path, bool) -> io::Result<()>,
) -> Result<(), MirrorError> {
    // The verified handle denies writes. Reopen after staging to detect a concurrent rename.
    let current = open_copy(path, false)?.ok_or(MirrorError::ChangedExternally)?;
    if file_key(&current)? != file_key(&checked)? { return Err(MirrorError::ChangedExternally); }
    match rename(staged, path, true) {
        Ok(()) => Ok(()),
        Err(error) if error.raw_os_error().is_some_and(|code| matches!(code as u32,
            ERROR_INVALID_FUNCTION | ERROR_NOT_SUPPORTED | ERROR_INVALID_PARAMETER)) => {
            // FAT/exFAT may reject POSIX semantics and require the old handles closed.
            drop(current);
            drop(checked);
            rename_staged(staged, path, false).map_err(|_| MirrorError::WriteFailed)
        }
        Err(_) => Err(MirrorError::WriteFailed),
    }
}

fn rename_staged(staged: &File, path: &Path, posix: bool) -> io::Result<()> {
    #[repr(C)]
    struct RenameInfo { flags: u32, root: HANDLE, len: u32, name: [u16; 1] }
    let mut name: Vec<u16> = OsStr::new(r"\\?\").encode_wide().chain(path.as_os_str().encode_wide()).collect();
    let len = (name.len() * size_of::<u16>()) as u32;
    name.push(0);
    let size = (std::mem::offset_of!(RenameInfo, name) + name.len() * size_of::<u16>()).max(size_of::<RenameInfo>());
    let mut buffer = vec![0usize; size.div_ceil(size_of::<usize>())];
    let info = buffer.as_mut_ptr().cast::<RenameInfo>();
    let ok = unsafe {
        (*info).flags = if posix { 0x1 | 0x2 } else { 0x1 }; // ReplaceIfExists, optionally POSIX_SEMANTICS
        (*info).len = len;
        std::ptr::copy_nonoverlapping(name.as_ptr(), std::ptr::addr_of_mut!((*info).name).cast::<u16>(), name.len());
        let class = if posix { FileRenameInfoEx } else { FileRenameInfo };
        SetFileInformationByHandle(staged.as_raw_handle(), class, info.cast(), size as u32)
    };
    if ok == 0 { return Err(io::Error::last_os_error()); }
    Ok(())
}

fn digest_bytes(bytes: &[u8]) -> Result<Digest, MirrorError> {
    // Use the native SHA-256 provider without adding a Cargo dependency.
    #[link(name = "bcrypt")]
    extern "system" {
        fn BCryptOpenAlgorithmProvider(algorithm: *mut HANDLE, id: *const u16, implementation: *const u16, flags: u32) -> i32;
        fn BCryptHash(algorithm: HANDLE, secret: *const u8, secret_len: u32, input: *const u8, len: u32, output: *mut u8, size: u32) -> i32;
        fn BCryptCloseAlgorithmProvider(algorithm: HANDLE, flags: u32) -> i32;
    }
    let len = u32::try_from(bytes.len()).map_err(|_| MirrorError::ReadFailed)?;
    let mut result = [0; 32];
    let id = [83, 72, 65, 50, 53, 54, 0]; // SHA256, UTF-16
    let mut algorithm = std::ptr::null_mut();
    if unsafe { BCryptOpenAlgorithmProvider(&mut algorithm, id.as_ptr(), std::ptr::null(), 0) } < 0 {
        return Err(MirrorError::ReadFailed);
    }
    let status = unsafe {
        let status = BCryptHash(algorithm, std::ptr::null(), 0, bytes.as_ptr(), len, result.as_mut_ptr(), result.len() as u32);
        BCryptCloseAlgorithmProvider(algorithm, 0);
        status
    };
    if status < 0 { return Err(MirrorError::ReadFailed); }
    Ok(Digest(result))
}

fn file_hash(file: &mut File) -> Result<Digest, MirrorError> {
    let mut bytes = Vec::new();
    file.read_to_end(&mut bytes).map_err(|_| MirrorError::ReadFailed)?;
    digest_bytes(&bytes)
}

fn markdown(path: &Path) -> bool {
    path.extension().and_then(OsStr::to_str).is_some_and(|ext| ext.eq_ignore_ascii_case("md") || ext.eq_ignore_ascii_case("markdown"))
}

fn read_source(state: &State, p: &Path) -> Result<Option<(PathBuf, Vec<u8>)>, MirrorError> {
    let path = state.reveal_target(p.to_str().ok_or(MirrorError::UnsafePath)?).map_err(|error| match error {
        FileError::NotFound => MirrorError::SourceGone,
        _ => MirrorError::ReadFailed,
    })?;
    let root = state.root.as_deref().ok_or(MirrorError::NoFolder)?;
    let Ok(relative) = path.strip_prefix(root) else { return Ok(None) };
    let meta = fs::symlink_metadata(&path).map_err(|_| MirrorError::ReadFailed)?;
    if online_only(meta.file_attributes()) { return Ok(None); }
    let mut file = OpenOptions::new().read(true).share_mode(FILE_SHARE_READ).custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .open(&path).map_err(|_| MirrorError::ReadFailed)?;
    if online_only(checked_attributes(&file)?) { return Ok(None); }
    let mut bytes = Vec::new();
    file.read_to_end(&mut bytes).map_err(|_| MirrorError::ReadFailed)?;
    std::str::from_utf8(&bytes).map_err(|_| MirrorError::NotUtf8)?;
    Ok(Some((relative.to_path_buf(), bytes)))
}

struct CachedStore {
    store: Store,
    dirty: bool,
}

#[derive(Default)]
pub struct Mirrors(Mutex<Option<CachedStore>>);

impl Mirrors {
    fn step<T>(&self, dir: &Path, checkpoint: bool, job: impl FnOnce(&mut Store) -> Result<(T, bool), MirrorError>) -> Result<T, MirrorError> {
        let mut guard = self.0.lock().unwrap_or_else(|e| e.into_inner());
        if guard.is_none() { *guard = Some(CachedStore { store: Store::read(dir)?, dirty: false }); }
        let cached = guard.as_mut().expect("loaded mirror store");
        let (result, changed) = job(&mut cached.store)?;
        cached.dirty |= changed;
        if checkpoint && cached.dirty {
            cached.store.save(dir)?;
            cached.dirty = false;
        }
        Ok(result)
    }
}

async fn run<T: Send + 'static>(app: tauri::AppHandle, job: impl FnOnce(&mut Store) -> Result<(T, bool), MirrorError> + Send + 'static) -> Result<T, MirrorError> {
    tauri::async_runtime::spawn_blocking(move || {
        let dir = settings::config_dir(&app).map_err(|_| MirrorError::StorageFailed)?;
        app.state::<Mirrors>().step(&dir, true, job)
    }).await.map_err(|_| MirrorError::StorageFailed)?
}

fn alert_new_failures(app: &tauri::AppHandle, failures: Vec<PathBuf>) {
    if !failures.is_empty() { let _ = app.emit_to("main", "mirror-failures", failures); }
}

fn snapshot(state: &Mutex<State>) -> State {
    state.lock().unwrap_or_else(|e| e.into_inner()).clone()
}

#[tauri::command]
pub async fn load_mirror(app: tauri::AppHandle, state: tauri::State<'_, Mutex<State>>) -> Result<View, MirrorError> {
    let state = snapshot(&state);
    run(app, move |store| Ok((store.view(&state), false))).await
}

#[tauri::command]
pub async fn pick_mirror_target(title: String, app: tauri::AppHandle, state: tauri::State<'_, Mutex<State>>) -> Result<Option<View>, MirrorError> {
    use tauri_plugin_dialog::DialogExt;
    let Some(picked) = app.dialog().file().set_title(title).blocking_pick_folder() else { return Ok(None) };
    let path = picked.into_path().map_err(|_| MirrorError::UnsafePath)?;
    let state = snapshot(&state);
    run(app, move |store| {
        let target = Target::new(&path, state.root.as_deref())?;
        if store.targets.iter().any(|t| t.path == target.path) { return Err(MirrorError::AlreadyAdded); }
        store.targets.push(target);
        Ok((Some(store.view(&state)), true))
    }).await
}

#[tauri::command]
pub async fn remove_mirror_target(path: String, app: tauri::AppHandle, state: tauri::State<'_, Mutex<State>>) -> Result<View, MirrorError> {
    let state = snapshot(&state);
    run(app, move |store| {
        let size = store.targets.len();
        store.targets.retain(|t| t.path != Path::new(&path));
        Ok((store.view(&state), size != store.targets.len()))
    }).await
}

pub async fn send_document(app: tauri::AppHandle, state: State, path: String, previous: Option<String>) -> Result<(), MirrorError> {
    let Some(root) = state.root.as_deref() else { return Ok(()) };
    if !under_folded(Path::new(&path), root) { return Ok(()); }
    let emitter = app.clone();
    let newly_failed = run(app, move |store| {
        if store.targets.is_empty() { return Ok((Vec::new(), false)); }
        let failures = send_one(&state, store, Path::new(&path), previous.as_deref().map(Path::new));
        Ok((failures, true))
    }).await?;
    alert_new_failures(&emitter, newly_failed);
    Ok(())
}

#[tauri::command]
pub async fn mirror_document(path: String, app: tauri::AppHandle, state: tauri::State<'_, Mutex<State>>) -> Result<(), MirrorError> {
    send_document(app, snapshot(&state), path, None).await
}

type Totals = BTreeMap<PathBuf, (usize, usize)>;

#[derive(Clone, Copy)]
enum BulkEntry { Document, Directory, Skip, Failed(MirrorError) }

fn send_one(state: &State, store: &mut Store, path: &Path, previous: Option<&Path>) -> Vec<PathBuf> {
    apply_entry(state, store, path, previous, None, BulkEntry::Document)
}

fn apply_entry(state: &State, store: &mut Store, path: &Path, previous: Option<&Path>, mut totals: Option<&mut Totals>, entry: BulkEntry) -> Vec<PathBuf> {
    let Some(root) = state.root.as_deref() else { return Vec::new() };
    let Some(relative) = relative_to(path, root) else { return Vec::new() };
    let previous = previous.and_then(|p| relative_to(p, root));
    let file = match entry {
        BulkEntry::Document => read_source(state, path).and_then(|item| item.map(|(relative, bytes)| Ok((relative, digest_bytes(&bytes)?, bytes))).transpose()),
        BulkEntry::Failed(reason) => Err(reason),
        _ => Ok(None),
    };
    // A queued save can arrive after the source was renamed or deleted. Leave its last result intact.
    if totals.is_none() && previous.is_none() && matches!(file, Err(MirrorError::SourceGone)) { return Vec::new(); }
    let mut newly_failed = Vec::new();
    for target in &mut store.targets {
        let counts = match totals.as_deref_mut() {
            Some(totals) => match totals.get_mut(&target.path) { Some(x) => Some(x), None => continue },
            None => None,
        };
        let mut report = Report::new();
        report.checked.push(relative.clone());
        if let Some(previous) = &previous { target.queue_rename(root, &relative, previous); }
        match (entry, &file) {
            (BulkEntry::Directory, _) => {}
            (BulkEntry::Skip | BulkEntry::Document, Ok(None)) => report.skipped = 1,
            (_, Ok(Some((relative, hash, bytes)))) => {
                report.checked.push(target.path.clone());
                report.checked.push(relative.clone());
                match LockedDir::target(&target.path, Some(root)) {
                    Ok(dir) => target.send(&dir, root, relative, bytes, *hash, &mut report),
                    Err(reason) => report.fail(&target.path, reason),
                }
            }
            (_, Err(MirrorError::SourceGone)) => report.fail(&relative, MirrorError::ReadFailed),
            (_, Err(reason)) => report.fail(&relative, *reason),
            _ => {}
        }
        if target.update_result(report, counts) { newly_failed.push(target.path.clone()); }
    }
    newly_failed
}

fn bulk_entry(path: &Path, is_dir: bool, is_file: bool, is_link: bool, attrs: u32) -> Option<BulkEntry> {
    if is_link || attrs & FILE_ATTRIBUTE_HIDDEN != 0 || path.file_name()?.to_str()?.starts_with('.') { return None; }
    let entry = if is_dir { BulkEntry::Directory }
        else if is_file && markdown(path) { BulkEntry::Document }
        else { return None };
    Some(if online_only(attrs) { BulkEntry::Skip } else { entry })
}

fn send_all(state: &State, mirrors: &Mirrors, config: &Path) -> Result<(View, Vec<PathBuf>), MirrorError> {
    let root = state.root.as_deref().ok_or(MirrorError::NoFolder)?;
    let (mut totals, excluded, mut failures) = mirrors.step(config, true, |store| {
        let mut totals = Totals::new();
        let mut excluded = Vec::new();
        let mut failures = BTreeSet::new();
        for target in &mut store.targets {
            if under_folded(&target.path, root) && !under_folded(root, &target.path) { excluded.push(target.path.clone()); }
            let mut attempt = Report::new();
            attempt.checked.push(target.path.clone());
            if let Err(reason) = LockedDir::target(&target.path, Some(root)) { attempt.fail(&target.path, reason); }
            else { totals.insert(target.path.clone(), (0, 0)); }
            target.result.get_or_insert_with(Report::default).omitted_failures = 0;
            if target.update_result(attempt, None) { failures.insert(target.path.clone()); }
        }
        Ok(((totals, excluded, failures), !store.targets.is_empty()))
    })?;
    if !totals.is_empty() {
        let mut steps = 0;
        let mut process = |path: &Path, entry: BulkEntry| -> Result<(), MirrorError> {
            steps += 1;
            // Persist every 32 entries and at each directory boundary. Drop the mutex between files.
            let changed = mirrors.step(config, steps % 32 == 0, |store| {
                Ok((apply_entry(state, store, path, None, Some(&mut totals), entry), true))
            })?;
            failures.extend(changed);
            Ok(())
        };
        let mut pending = vec![root.to_path_buf()];
        while let Some(path) = pending.pop() {
            // Hold the source directory while enumerating it, outside the store lock.
            let _directory = match directory_handle(&path, false) {
                Ok(Some(dir)) => dir,
                Ok(None) => { process(&path, BulkEntry::Failed(MirrorError::ReadFailed))?; continue; }
                Err(reason) => { process(&path, BulkEntry::Failed(reason))?; continue; }
            };
            let entries = match fs::read_dir(&path) {
                Ok(entries) => entries,
                Err(_) => { process(&path, BulkEntry::Failed(MirrorError::ReadFailed))?; continue; }
            };
            process(&path, BulkEntry::Directory)?;
            for entry in entries {
                let Ok(entry) = entry else { process(&path, BulkEntry::Failed(MirrorError::ReadFailed))?; continue };
                let child = entry.path();
                if excluded.iter().any(|e| under_folded(&child, e)) { continue; }
                let Ok(meta) = entry.metadata() else { process(&child, BulkEntry::Failed(MirrorError::ReadFailed))?; continue };
                match bulk_entry(&child, meta.is_dir(), meta.is_file(), meta.file_type().is_symlink(), meta.file_attributes()) {
                    Some(BulkEntry::Directory) => pending.push(child),
                    Some(entry) => process(&child, entry)?,
                    None => {}
                }
            }
            mirrors.step(config, true, |_| Ok(((), false)))?;
        }
    }
    let view = mirrors.step(config, true, |store| Ok((store.view(state), false)))?;
    Ok((view, failures.into_iter().collect()))
}

#[tauri::command]
pub async fn send_mirror_all(app: tauri::AppHandle, state: tauri::State<'_, Mutex<State>>) -> Result<View, MirrorError> {
    let state = snapshot(&state);
    tauri::async_runtime::spawn_blocking(move || {
        let config = settings::config_dir(&app).map_err(|_| MirrorError::StorageFailed)?;
        let (view, failures) = send_all(&state, &app.state::<Mirrors>(), &config)?;
        alert_new_failures(&app, failures);
        Ok(view)
    }).await.map_err(|_| MirrorError::StorageFailed)?
}

#[tauri::command]
pub async fn rename_mirrored_document(path: String, proposed: String, app: tauri::AppHandle, state: tauri::State<'_, Mutex<State>>) -> Result<files::DocFile, FileError> {
    let previous = snapshot(&state).reveal_target(&path)?.to_string_lossy().into_owned();
    let file = files::rename_document(path, proposed, state.clone()).await?;
    if previous != file.path {
        let _ = send_document(app, snapshot(&state), file.path.clone(), Some(previous)).await;
    }
    Ok(file)
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Fixture {
        temp: tempfile::TempDir,
        state: State,
        root: PathBuf,
        target: Target,
    }

    impl Fixture {
        fn new() -> Self {
            let temp = tempfile::tempdir().unwrap();
            let root = temp.path().join("Folder");
            let target = temp.path().join("Mirror");
            fs::create_dir(&root).unwrap();
            fs::create_dir(&target).unwrap();
            let mut state = State::default();
            state.set_root(&root).unwrap();
            let root = state.root.clone().unwrap();
            let target = Target::new(&target, Some(&root)).unwrap();
            Self { temp, state, root, target }
        }

        fn send(&mut self, name: &str, previous: Option<&str>) -> Result<(), MirrorError> {
            let relative = Path::new(name);
            let bytes = read_source(&self.state, &self.root.join(relative))?.unwrap().1;
            let dir = LockedDir::target(&self.target.path, Some(&self.root))?;
            if let Some(previous) = previous { self.target.queue_rename(&self.root, relative, Path::new(previous)); }
            let mut result = Report::new();
            self.target.send(&dir, &self.root, relative, &bytes, digest_bytes(&bytes)?, &mut result);
            result.failures.first().map_or(Ok(()), |failure| Err(failure.reason))
        }
    }

    #[test]
    fn rejects_overlap_both_ways_and_non_local_paths() {
        let f = Fixture::new();
        let child = f.root.join("child");
        fs::create_dir(&child).unwrap();
        for folder in [&f.root, &child, &f.root.parent().unwrap().to_path_buf()] {
            assert_eq!(Target::new(folder, Some(&f.root)).unwrap_err(), MirrorError::Overlap);
        }
        for path in [r"\\server\share\folder", r"\\?\C:\folder", r"\\.\C:\folder", r"C:\NUL"] {
            assert_eq!(local_path(Path::new(path)), Err(MirrorError::UnsafePath));
        }
    }

    fn junction(path: &Path, target: &Path) {
        use std::os::windows::process::CommandExt;
        let command = format!(r#"mklink /J "{}" "{}""#, path.display(), target.display());
        assert!(std::process::Command::new("cmd.exe").args(["/d", "/c"]).raw_arg(command).output().unwrap().status.success());
    }

    #[test]
    fn refuses_junction_as_target_or_destination_parent() {
        let mut f = Fixture::new();
        let outside = f.temp.path().join("outside");
        fs::create_dir(&outside).unwrap();
        let alias = f.target.path.join("linked");
        junction(&alias, &outside);
        assert_eq!(Target::new(&alias, Some(&f.root)).unwrap_err(), MirrorError::UnsafePath);
        fs::create_dir(f.root.join("linked")).unwrap();
        fs::write(f.root.join("linked/note.md"), b"saved").unwrap();
        assert_eq!(f.send("linked/note.md", None), Err(MirrorError::UnsafePath));
        assert!(!outside.join("note.md").exists());
        fs::remove_dir(alias).unwrap();
    }

    #[test]
    fn replaces_only_its_last_bytes_and_keeps_bom_and_crlf() {
        let mut f = Fixture::new();
        let src = f.root.join("note.md");
        let dst = f.target.path.join("note.md");
        fs::write(&src, b"\xEF\xBB\xBFsaved\r\n").unwrap();
        fs::write(&dst, b"mine").unwrap();
        assert_eq!(f.send("note.md", None), Err(MirrorError::ExistingFile));
        assert_eq!(fs::read(&dst).unwrap(), b"mine");
        fs::remove_file(&dst).unwrap();
        f.send("note.md", None).unwrap();
        assert_eq!(fs::read(&dst).unwrap(), b"\xEF\xBB\xBFsaved\r\n");
        // Replacement must publish a new file, leaving a reader of the old one intact.
        let mut reader = fs::File::open(&dst).unwrap();
        fs::write(&src, b"new\r\n").unwrap();
        f.send("note.md", None).unwrap();
        let mut before = Vec::new();
        reader.read_to_end(&mut before).unwrap();
        assert_eq!(before, b"\xEF\xBB\xBFsaved\r\n");
        assert_eq!(fs::read(&dst).unwrap(), b"new\r\n");
        drop(reader);
        fs::write(&dst, b"external").unwrap();
        assert_eq!(f.send("note.md", None), Err(MirrorError::ChangedExternally));
        assert_eq!(fs::read(&dst).unwrap(), b"external");
    }

    #[test]
    fn rename_cleans_owned_copy_and_reports_external_copy() {
        let mut f = Fixture::new();
        for (old, new, edit) in [("a.md", "b.md", false), ("c.md", "d.md", true)] {
            let old_source = f.root.join(old);
            fs::write(&old_source, b"saved").unwrap();
            f.send(old, None).unwrap();
            let old_copy = f.target.path.join(old);
            if edit { fs::write(&old_copy, b"external").unwrap(); }
            fs::rename(&old_source, f.root.join(new)).unwrap();
            assert_eq!(f.send(new, Some(old)), if edit { Err(MirrorError::ChangedExternally) } else { Ok(()) });
            assert_eq!(fs::read(f.target.path.join(new)).unwrap(), b"saved");
            if edit { assert_eq!(fs::read(&old_copy).unwrap(), b"external"); }
            else { assert!(!old_copy.exists()); }
            if edit {
                assert!(f.target.pending.is_empty());
                f.send(new, None).unwrap();
                assert_eq!(fs::read(old_copy).unwrap(), b"external");
            }
        }
    }

    #[test]
    fn differently_cased_destination_parent_keeps_the_same_record() {
        let mut f = Fixture::new();
        fs::create_dir(f.root.join("NOTES")).unwrap();
        fs::create_dir(f.target.path.join("notes")).unwrap();
        let source = f.root.join("NOTES/One.md");
        let previous = f.target.path.join("notes/One.md");
        fs::write(&source, b"first").unwrap();
        f.send("NOTES/One.md", None).unwrap();
        fs::write(&source, b"second").unwrap();
        f.send("NOTES/One.md", None).unwrap();
        assert_eq!(fs::read(&previous).unwrap(), b"second");
        fs::rename(&source, f.root.join("NOTES/Two.md")).unwrap();
        f.send("NOTES/Two.md", Some("NOTES/One.md")).unwrap();
        assert!(!previous.exists());
        assert_eq!(fs::read(f.target.path.join("notes/Two.md")).unwrap(), b"second");
    }

    #[test]
    fn adopts_an_identical_copy_without_replacing_its_file() {
        let mut f = Fixture::new();
        let src = f.root.join("same.md");
        let copy = f.target.path.join("same.md");
        fs::write(&src, b"same\r\n").unwrap();
        fs::write(&copy, b"same\r\n").unwrap();
        let old_file = File::open(&copy).unwrap();
        f.send("same.md", None).unwrap();
        assert_eq!(file_key(&File::open(&copy).unwrap()).unwrap(), file_key(&old_file).unwrap());
        fs::write(&src, b"next\r\n").unwrap();
        f.send("same.md", None).unwrap();
        assert_eq!(fs::read(&copy).unwrap(), b"next\r\n");
    }

    #[test]
    fn new_failures_are_reported_once_and_a_success_only_clears_its_own_path() {
        let mut f = Fixture::new();
        let send = |f: &mut Fixture, name: &str| {
            let mut store = Store { targets: vec![Target::new(&f.target.path, Some(&f.root)).unwrap()], ..Store::default() };
            std::mem::swap(&mut store.targets[0], &mut f.target);
            let path = f.root.join(name);
            let newly_failed = send_one(&f.state, &mut store, &path, None);
            std::mem::swap(&mut store.targets[0], &mut f.target);
            newly_failed
        };
        for name in ["a.md", "b.md"] {
            fs::write(f.root.join(name), b"source").unwrap();
            fs::write(f.target.path.join(name), b"external").unwrap();
            assert_eq!(send(&mut f, name).len(), 1);
        }
        assert!(send(&mut f, "A.md").is_empty());
        fs::remove_file(f.target.path.join("a.md")).unwrap();
        assert!(send(&mut f, "a.md").is_empty());
        fs::remove_file(f.root.join("b.md")).unwrap();
        assert!(send(&mut f, "b.md").is_empty());
        let failures = &f.target.result.as_ref().unwrap().failures;
        assert_eq!(failures.len(), 1);
        assert_eq!(failures[0].path, Path::new("b.md"));
    }

    #[test]
    fn corrupt_or_future_settings_are_backed_up_and_start_empty() {
        for bytes in [b"broken".as_slice(), br#"{"version":99,"targets":[]}"#] {
            let temp = tempfile::tempdir().unwrap();
            let file = temp.path().join("mirror.json");
            fs::write(&file, bytes).unwrap();
            assert!(Store::read(temp.path()).unwrap().targets.is_empty());
            let entries: Vec<_> = fs::read_dir(temp.path()).unwrap().map(Result::unwrap).collect();
            let backup = entries.iter().find(|e| e.file_name().to_string_lossy().starts_with("mirror.json.bak-")).unwrap();
            assert_eq!(fs::read(backup.path()).unwrap(), bytes);
            assert_eq!(serde_json::from_slice::<serde_json::Value>(&fs::read(file).unwrap()).unwrap()["version"], 1);
        }
    }

    #[test]
    fn legacy_hash_array_migrates_to_hex_under_a_folded_key() {
        let f = Fixture::new();
        let legacy = [0_u8; 32];
        let bytes = serde_json::json!({"targets":[{
            "path":f.target.path, "result":null, "pending":{},
            "written":{"NOTES\\One.md": legacy}
        }]});
        fs::write(f.temp.path().join("mirror.json"), serde_json::to_vec(&bytes).unwrap()).unwrap();
        let store = Store::read(f.temp.path()).unwrap();
        store.save(f.temp.path()).unwrap();
        let saved: serde_json::Value = serde_json::from_slice(&fs::read(f.temp.path().join("mirror.json")).unwrap()).unwrap();
        assert_eq!(saved["targets"][0]["written"]["notes\\one.md"], "0".repeat(64));
    }

    #[test]
    fn unsupported_posix_rename_uses_native_replace_if_exists() {
        let f = Fixture::new();
        let dst = f.target.path.join("old.md");
        let src = f.target.path.join("new.md");
        fs::write(&dst, b"old").unwrap();
        fs::write(&src, b"new").unwrap();
        let staged = OpenOptions::new().access_mode(GENERIC_WRITE | DELETE).open(&src).unwrap();
        let checked = open_copy(&dst, false).unwrap().unwrap();
        replace_staged(&staged, &dst, checked, |_, _, _| Err(io::Error::from_raw_os_error(ERROR_NOT_SUPPORTED as i32))).unwrap();
        assert_eq!(fs::read(dst).unwrap(), b"new");
        assert!(!src.exists());
    }

    #[test]
    fn bulk_ignores_hidden_entries_and_checkpoints_a_partial_batch() {
        let f = Fixture::new();
        fs::create_dir(f.root.join(".private")).unwrap();
        fs::write(f.root.join(".private/note.md"), b"private").unwrap();
        fs::write(f.root.join(".secret.md"), b"secret").unwrap();
        fs::write(f.root.join("public.md"), b"public").unwrap();
        let config = f.temp.path().join("config");
        Store { targets: vec![f.target], ..Store::default() }.save(&config).unwrap();
        let mirrors = Mirrors::default();
        send_all(&f.state, &mirrors, &config).unwrap();
        let stored = Store::read(&config).unwrap();
        let target = &stored.targets[0];
        assert_eq!(target.result.as_ref().unwrap().sent, 1);
        assert_eq!(target.written.len(), 1);
        assert!(!target.path.join(".private").exists());
        assert!(!target.path.join(".secret.md").exists());
        assert_eq!(fs::read(target.path.join("public.md")).unwrap(), b"public");
    }

    #[test]
    fn cloud_attribute_skip_never_opens_content() {
        assert!(online_only(0x0040_0000 | 0x20));
        assert!(online_only(0x0004_0000));
        assert!(online_only(0x1000));
        assert!(!online_only(0x400 | 0x20));
        assert!(matches!(bulk_entry(Path::new("cloud"), true, false, false, 0x0040_0000), Some(BulkEntry::Skip)));
        assert!(matches!(bulk_entry(Path::new("note.md"), false, true, false, 0x0004_0000), Some(BulkEntry::Skip)));
        assert!(bulk_entry(Path::new("hidden.md"), false, true, false, FILE_ATTRIBUTE_HIDDEN).is_none());
    }
}
