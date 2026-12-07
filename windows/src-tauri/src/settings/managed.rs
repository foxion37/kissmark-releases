// The managed Connections list (Settings › 연결): the clients or OMP profiles the user added from search results.
// Nothing else lives here: no status, no sessions, no registration state. The list is stored in settings.json as
// one hex string of a DPAPI blob, so it is tied to the Windows user (DPAPI user scope) and to this machine (the
// MachineGuid is part of the DPAPI entropy): a copied or roamed settings.json reads as an empty list here.
use crate::files::FileError;
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

pub const MAX_ENTRIES: usize = 64;
const HELPER: &str = "kissmark-mcp.exe";
const VERSION: u32 = 1;

/// One managed client. `profile` is an OMP profile name and only OMP has one. Unknown fields are refused, so
/// nothing transient (a status, a session) can be stored.
#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct Entry {
    pub client: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub profile: Option<String>,
}

/// OMP's profile name rules (`mcp/registration/omp.rs::profile_name`, which is in the helper binary): `^[a-z0-9][a-z0-9._-]{0,63}$`,
/// no trailing dot, no Windows device name.
fn profile_ok(name: &str) -> bool {
    let bytes = name.as_bytes();
    let plain = |b: &u8| b.is_ascii_lowercase() || b.is_ascii_digit();
    let stem = name.split('.').next().unwrap_or(name);
    let device = matches!(stem, "con" | "prn" | "aux" | "nul")
        || (stem.len() == 4 && (stem.starts_with("com") || stem.starts_with("lpt")) && stem.as_bytes()[3].is_ascii_digit());
    !bytes.is_empty()
        && bytes.len() <= 64
        && plain(&bytes[0])
        && bytes.iter().all(|b| plain(b) || matches!(b, b'.' | b'_' | b'-'))
        && !name.ends_with('.')
        && !device
}

impl Entry {
    /// `None` for a client other than `claude-code`, `codex`, `omp`, a profile on another client, or a name
    /// OMP's CLI would refuse. `default` is OMP's "no profile" and is stored as none, as `--profile default` is.
    pub fn normalized(self) -> Option<Entry> {
        if !matches!(self.client.as_str(), "claude-code" | "codex" | "omp") {
            return None;
        }
        let profile = match self.profile {
            None => None,
            Some(_) if self.client != "omp" => return None,
            Some(p) if p == "default" => None,
            Some(p) if profile_ok(&p) => Some(p),
            Some(_) => return None,
        };
        Some(Entry { client: self.client, profile })
    }
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Payload {
    v: u32,
    entries: Vec<Entry>,
}

/// A missing value is an empty list. An unreadable or unsupported value must be preserved before replacement.
pub fn open(stored: Option<&str>) -> Result<Vec<Entry>, ()> {
    let Some(stored) = stored else { return Ok(Vec::new()) };
    let sealed = unhex(stored).ok_or(())?;
    let machine = dpapi::machine().ok_or(())?;
    let bytes = dpapi::unprotect(&sealed, &machine).ok_or(())?;
    let payload: Payload = serde_json::from_slice(&bytes).map_err(|_| ())?;
    if payload.v != VERSION {
        return Err(());
    }
    let mut out: Vec<Entry> = Vec::new();
    for entry in payload.entries {
        if let Some(entry) = entry.normalized() {
            if !out.contains(&entry) && out.len() < MAX_ENTRIES {
                out.push(entry);
            }
        }
    }
    Ok(out)
}

/// The value to store for `entries`; `None` (store nothing) for an empty list.
pub fn seal(entries: &[Entry]) -> Result<Option<String>, FileError> {
    if entries.is_empty() {
        return Ok(None);
    }
    let bytes = serde_json::to_vec(&Payload { v: VERSION, entries: entries.to_vec() }).map_err(|_| FileError::WriteFailed)?;
    let machine = dpapi::machine().ok_or(FileError::WriteFailed)?;
    let sealed = dpapi::protect(&bytes, &machine).ok_or(FileError::WriteFailed)?;
    Ok(Some(hex(&sealed)))
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn unhex(s: &str) -> Option<Vec<u8>> {
    if s.len() % 2 != 0 || !s.is_ascii() {
        return None;
    }
    (0..s.len()).step_by(2).map(|i| u8::from_str_radix(&s[i..i + 2], 16).ok()).collect()
}

/// `kissmark-mcp.exe` in the folder of `exe`, when it is there: an absolute path to an existing file. Never run.
pub fn helper_beside(exe: &Path) -> Option<String> {
    let helper = exe.parent()?.join(HELPER);
    if !helper.is_absolute() || !helper.is_file() {
        return None;
    }
    dunce::simplified(&helper).to_str().map(str::to_owned)
}

/// What the project picker returns: the absolute spelling of an existing local directory.
pub fn directory(picked: PathBuf) -> Result<String, FileError> {
    let canonical = dunce::canonicalize(picked).map_err(|_| FileError::NotFound)?;
    if !canonical.is_absolute() || !canonical.is_dir() {
        return Err(FileError::NotFound);
    }
    canonical.into_os_string().into_string().map_err(|_| FileError::InvalidName)
}

#[cfg(windows)]
mod dpapi {
    use std::ptr::{null, null_mut};
    use windows_sys::Win32::Foundation::LocalFree;
    use windows_sys::Win32::Security::Cryptography::{
        CryptProtectData, CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
    };
    use windows_sys::Win32::System::Registry::{RegGetValueW, HKEY_LOCAL_MACHINE, RRF_RT_REG_SZ, RRF_SUBKEY_WOW6464KEY};

    /// `HKLM\SOFTWARE\Microsoft\Cryptography\MachineGuid`, the machine's identity.
    pub fn machine() -> Option<Vec<u8>> {
        let flags = RRF_RT_REG_SZ | RRF_SUBKEY_WOW6464KEY;
        let key = windows_sys::w!("SOFTWARE\\Microsoft\\Cryptography");
        let value = windows_sys::w!("MachineGuid");
        let mut size = 0u32;
        // SAFETY: The names are terminated wide strings; no data pointer asks only for the size.
        let status = unsafe { RegGetValueW(HKEY_LOCAL_MACHINE, key, value, flags, null_mut(), null_mut(), &mut size) };
        if status != 0 || size == 0 {
            return None;
        }
        let mut buf = vec![0u16; (size as usize).div_ceil(2)];
        let mut size = (buf.len() * 2) as u32;
        // SAFETY: The buffer holds `size` bytes.
        let status = unsafe { RegGetValueW(HKEY_LOCAL_MACHINE, key, value, flags, null_mut(), buf.as_mut_ptr().cast(), &mut size) };
        if status != 0 {
            return None;
        }
        buf.truncate(size as usize / 2);
        while buf.last() == Some(&0) {
            buf.pop();
        }
        let guid = String::from_utf16(&buf).ok().filter(|g| !g.is_empty())?;
        Some(guid.into_bytes())
    }

    fn entropy(machine: &[u8]) -> Vec<u8> {
        [b"Kissmark managed connections v1\0".as_slice(), machine].concat()
    }

    fn blob(bytes: &[u8]) -> CRYPT_INTEGER_BLOB {
        CRYPT_INTEGER_BLOB { cbData: bytes.len() as u32, pbData: bytes.as_ptr().cast_mut() }
    }

    /// Copies a blob DPAPI allocated and frees it.
    fn take(out: CRYPT_INTEGER_BLOB) -> Vec<u8> {
        // SAFETY: DPAPI returned `cbData` bytes at `pbData`, allocated with LocalAlloc and freed once, here.
        unsafe {
            let bytes = std::slice::from_raw_parts(out.pbData, out.cbData as usize).to_vec();
            LocalFree(out.pbData.cast());
            bytes
        }
    }

    /// Current-user scope, no UI.
    pub fn protect(data: &[u8], machine: &[u8]) -> Option<Vec<u8>> {
        let (entropy, mut out) = (entropy(machine), CRYPT_INTEGER_BLOB { cbData: 0, pbData: null_mut() });
        // SAFETY: Both input blobs point at live slices for the call; the output is read and freed by `take`.
        let ok = unsafe { CryptProtectData(&blob(data), null(), &blob(&entropy), null(), null(), CRYPTPROTECT_UI_FORBIDDEN, &mut out) };
        (ok != 0).then(|| take(out))
    }

    pub fn unprotect(sealed: &[u8], machine: &[u8]) -> Option<Vec<u8>> {
        let (entropy, mut out) = (entropy(machine), CRYPT_INTEGER_BLOB { cbData: 0, pbData: null_mut() });
        // SAFETY: As in `protect`; no description is asked for.
        let ok = unsafe { CryptUnprotectData(&blob(sealed), null_mut(), &blob(&entropy), null(), null(), CRYPTPROTECT_UI_FORBIDDEN, &mut out) };
        (ok != 0).then(|| take(out))
    }
}

// Not shipped: the app is Windows-only. This keeps the crate compiling elsewhere.
#[cfg(not(windows))]
mod dpapi {
    pub fn machine() -> Option<Vec<u8>> {
        Some(Vec::new())
    }
    pub fn protect(data: &[u8], _machine: &[u8]) -> Option<Vec<u8>> {
        Some(data.to_vec())
    }
    pub fn unprotect(sealed: &[u8], _machine: &[u8]) -> Option<Vec<u8>> {
        Some(sealed.to_vec())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entry(client: &str, profile: Option<&str>) -> Entry {
        Entry { client: client.into(), profile: profile.map(str::to_owned) }
    }

    #[test]
    fn only_the_three_clients_and_omp_profiles_legal_to_its_cli_are_valid() {
        for client in ["claude-code", "codex", "omp"] {
            assert_eq!(entry(client, None).normalized(), Some(entry(client, None)));
        }
        for client in ["", "Claude-Code", "claude", "cursor", "omp "] {
            assert_eq!(entry(client, None).normalized(), None, "{client:?}");
        }
        assert_eq!(entry("omp", Some("work-2.a_b")).normalized(), Some(entry("omp", Some("work-2.a_b"))));
        assert_eq!(entry("omp", Some("default")).normalized(), Some(entry("omp", None)));
        let long = "a".repeat(65);
        for bad in ["", " ", "Work", "-x", ".x", "a b", "a/b", "..", "a.", "con", "nul.txt", "com1", "LPT9", "한글", long.as_str()] {
            assert_eq!(entry("omp", Some(bad)).normalized(), None, "{bad:?}");
        }
        for client in ["claude-code", "codex"] {
            assert_eq!(entry(client, Some("work")).normalized(), None);
        }
    }

    #[test]
    fn an_entry_carries_nothing_but_client_and_profile() {
        let ok: Entry = serde_json::from_str(r#"{"client":"omp","profile":null}"#).unwrap();
        assert_eq!(ok, entry("omp", None));
        assert!(serde_json::from_str::<Entry>(r#"{"client":"omp","status":"connected"}"#).is_err());
        assert_eq!(serde_json::to_string(&entry("codex", None)).unwrap(), r#"{"client":"codex"}"#);
    }

    #[test]
    fn the_list_round_trips_in_order_without_plain_text_and_empty_stores_nothing() {
        assert_eq!(seal(&[]).unwrap(), None);
        assert_eq!(open(None), Ok(Vec::new()));
        let list = vec![entry("omp", Some("work")), entry("claude-code", None), entry("omp", None)];
        let stored = seal(&list).unwrap().unwrap();
        assert!(stored.bytes().all(|b| b.is_ascii_hexdigit()));
        if cfg!(windows) {
            for word in ["omp", "claude", "work"] {
                assert!(!stored.contains(word));
                assert!(!String::from_utf8_lossy(&unhex(&stored).unwrap()).contains(word), "DPAPI output is not plain text");
            }
        }
        assert_eq!(open(Some(&stored)), Ok(list));
    }

    #[test]
    fn a_damaged_or_foreign_value_is_distinct_from_an_empty_list() {
        let stored = seal(&[entry("codex", None)]).unwrap().unwrap();
        for bad in ["", "zz", "abc", &stored[..stored.len() / 2]] {
            assert_eq!(open(Some(bad)), Err(()), "{bad}");
        }
        if cfg!(windows) {
            let machine = dpapi::machine().unwrap();
            let sealed = dpapi::protect(b"x", &machine).unwrap();
            assert_eq!(dpapi::unprotect(&sealed, &machine).as_deref(), Some(b"x".as_slice()));
            assert_eq!(dpapi::unprotect(&sealed, b"another machine"), None, "the machine id is part of the key");
        }
    }

    #[test]
    fn a_stored_list_is_revalidated_and_deduplicated_on_read() {
        let machine = dpapi::machine().unwrap();
        let payload = r#"{"v":1,"entries":[{"client":"codex"},{"client":"codex"},{"client":"omp","profile":"default"},{"client":"omp","profile":"BAD"},{"client":"x"}]}"#;
        let stored = hex(&dpapi::protect(payload.as_bytes(), &machine).unwrap());
        // The duplicate collapses, `default` is no profile, `BAD` and `x` are dropped.
        assert_eq!(open(Some(&stored)), Ok(vec![entry("codex", None), entry("omp", None)]));
    }

    #[test]
    fn a_future_version_or_unknown_field_cannot_be_opened_for_replacement() {
        let machine = dpapi::machine().unwrap();
        for payload in [
            br#"{"v":2,"entries":[]}"#.as_slice(),
            br#"{"v":1,"entries":[],"future":true}"#,
            br#"{"v":1,"entries":[{"client":"codex","future":true}]}"#,
        ] {
            let stored = hex(&dpapi::protect(payload, &machine).unwrap());
            assert_eq!(open(Some(&stored)), Err(()));
        }
    }

    #[test]
    fn the_helper_is_only_an_existing_file_beside_the_executable() {
        let t = tempfile::tempdir().unwrap();
        let exe = dunce::canonicalize(t.path()).unwrap().join("kissmark.exe");
        assert_eq!(helper_beside(&exe), None);
        std::fs::create_dir(exe.parent().unwrap().join(HELPER)).unwrap();
        assert_eq!(helper_beside(&exe), None, "a folder is not the helper");
        std::fs::remove_dir(exe.parent().unwrap().join(HELPER)).unwrap();
        std::fs::write(exe.parent().unwrap().join(HELPER), b"").unwrap();
        let found = helper_beside(&exe).unwrap();
        assert!(Path::new(&found).is_absolute() && found.ends_with(HELPER));
        assert_eq!(helper_beside(Path::new("kissmark.exe")), None, "no absolute folder, no helper");
    }

    #[test]
    fn the_picker_result_is_an_absolute_existing_directory() {
        let t = tempfile::tempdir().unwrap();
        let folder = directory(t.path().to_path_buf()).unwrap();
        assert!(Path::new(&folder).is_absolute() && Path::new(&folder).is_dir());
        let file = t.path().join("a.txt");
        std::fs::write(&file, b"").unwrap();
        assert_eq!(directory(file), Err(FileError::NotFound));
        assert_eq!(directory(t.path().join("gone")), Err(FileError::NotFound));
    }
}
