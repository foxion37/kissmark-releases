//! Process environment, home directory, helper identity and client lookup.
//!
//! Everything that reads the real machine lives here so the rest of the module can be
//! driven by a fixture [`Env`].

use super::Failure;
use std::collections::HashMap;
use std::path::{Component, Path, PathBuf};

#[path = "lookup.rs"]
mod lookup;

/// Terminal language of the helper's own prompts. Commands, flags, `yes` and error codes never change.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Lang {
    Ko,
    En,
}

impl Lang {
    /// Same order as the Mac: `KISSMARK_LANGUAGE` wins when it names a supported language, then the first
    /// supported language of the system, else Korean. `system` returns a locale name such as `en-US`.
    pub(super) fn detect(get: impl Fn(&str) -> Option<String>, system: impl FnOnce() -> Option<String>) -> Lang {
        // The app UI also speaks Japanese and Chinese; these prompts do not, so those read English, not Korean.
        let code = |value: &str| match value.split(['-', '_']).next().unwrap_or("").to_ascii_lowercase().as_str() {
            "ko" => Some(Lang::Ko),
            "en" | "ja" | "zh" => Some(Lang::En),
            _ => None,
        };
        get("KISSMARK_LANGUAGE")
            .and_then(|v| match v.as_str() {
                "ko" => Some(Lang::Ko),
                "en" | "ja" | "zh-Hans" => Some(Lang::En),
                _ => None,
            })
            .or_else(|| system().and_then(|v| code(&v)))
            .unwrap_or(Lang::Ko)
    }

    pub(super) fn detect_process() -> Lang {
        Lang::detect(|key| std::env::var(key).ok(), system_locale)
    }
}

/// The user's default locale name (`GetUserDefaultLocaleName`), e.g. `ko-KR`.
#[cfg(windows)]
fn system_locale() -> Option<String> {
    use windows_sys::Win32::Globalization::GetUserDefaultLocaleName;
    let mut buffer = [0u16; 85]; // LOCALE_NAME_MAX_LENGTH
    // SAFETY: the buffer is valid for the stated number of UTF-16 units.
    let length = unsafe { GetUserDefaultLocaleName(buffer.as_mut_ptr(), buffer.len() as i32) };
    // The count includes the terminating NUL.
    (length > 1).then(|| String::from_utf16_lossy(&buffer[..length as usize - 1]))
}

#[cfg(not(windows))]
fn system_locale() -> Option<String> {
    None
}

/// Variables that could point a native client outside the test home.
const ESCAPING: [&str; 4] = ["PI_CODING_AGENT_DIR", "PI_CONFIG_DIR", "CLAUDE_CONFIG_DIR", "CODEX_HOME"];

#[derive(Clone, Debug)]
pub(super) struct Env {
    vars: HashMap<String, String>,
    pub(super) home: PathBuf,
    pub(super) cwd: PathBuf,
    /// `KISSMARK_TEST_USERPROFILE` is active (debug builds only): no native client is ever run.
    pub(super) test_override: bool,
}

#[cfg(debug_assertions)]
fn override_dir(vars: &HashMap<String, String>) -> Option<String> {
    vars.get("KISSMARK_TEST_USERPROFILE").filter(|v| !v.is_empty()).cloned()
}

#[cfg(not(debug_assertions))]
fn override_dir(_: &HashMap<String, String>) -> Option<String> {
    None
}

impl Env {
    pub(super) fn from_process() -> Result<Env, Failure> {
        let mut vars: HashMap<String, String> = std::env::vars_os()
            .filter_map(|(k, v)| Some((k.into_string().ok()?.to_ascii_uppercase(), v.into_string().ok()?)))
            .collect();
        let cwd = std::env::current_dir().map_err(|_| Failure::InvalidRequest)?;
        if let Some(dir) = override_dir(&vars) {
            let home = PathBuf::from(dir);
            if !home.is_absolute() || !home.is_dir() {
                return Err(Failure::HomeUnresolved);
            }
            for key in ESCAPING {
                vars.remove(key);
            }
            return Ok(Env { vars, home, cwd, test_override: true });
        }
        let home = vars
            .get("USERPROFILE")
            .map(PathBuf::from)
            .filter(|p| p.is_absolute())
            .ok_or(Failure::HomeUnresolved)?;
        Ok(Env { vars, home, cwd, test_override: false })
    }

    #[cfg(test)]
    pub(super) fn fixture(home: &Path, cwd: &Path, vars: &[(&str, &str)], test_override: bool) -> Env {
        Env {
            vars: vars.iter().map(|(k, v)| (k.to_ascii_uppercase(), (*v).to_owned())).collect(),
            home: home.to_path_buf(),
            cwd: cwd.to_path_buf(),
            test_override,
        }
    }

    pub(super) fn get(&self, key: &str) -> Option<&str> {
        self.vars.get(&key.to_ascii_uppercase()).map(String::as_str)
    }

    pub(super) fn set(&mut self, key: &str, value: &str) {
        self.vars.insert(key.to_ascii_uppercase(), value.to_owned());
    }

    fn absolute_var(&self, key: &str) -> Option<PathBuf> {
        if self.test_override {
            return None;
        }
        self.get(key).map(PathBuf::from).filter(|p| p.is_absolute())
    }

    pub(super) fn local_app_data(&self) -> PathBuf {
        self.absolute_var("LOCALAPPDATA").unwrap_or_else(|| self.home.join("AppData").join("Local"))
    }

    pub(super) fn roaming_app_data(&self) -> PathBuf {
        self.absolute_var("APPDATA").unwrap_or_else(|| self.home.join("AppData").join("Roaming"))
    }
}

/// Lexical `.` / `..` removal, like Foundation's `standardizedFileURL`. Never touches the disk.
pub(super) fn normalize(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for component in path.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            other => out.push(other.as_os_str()),
        }
    }
    out
}

/// Ownership check for a recorded command: the same text (separators and a `\\?\` prefix aside) or the same
/// canonical path on disk. Never case-folds, so a case-distinct file in a case-sensitive directory is not ours;
/// on a case-insensitive volume canonicalization restores the real spelling and the paths then match.
pub(super) fn same_path(a: &str, b: &str) -> bool {
    fn canon(s: &str) -> String {
        let s = s.replace('/', "\\");
        s.strip_prefix("\\\\?\\").unwrap_or(&s).trim_end_matches('\\').to_owned()
    }
    if canon(a) == canon(b) {
        return true;
    }
    match (dunce::canonicalize(a), dunce::canonicalize(b)) {
        (Ok(a), Ok(b)) => a == b,
        _ => false,
    }
}

/// Absolute path of this helper, the string every registration records.
pub(super) fn helper_path() -> Result<String, Failure> {
    validate_helper(&std::env::current_exe().map_err(|_| Failure::HelperUnresolved)?)
}

/// Canonical (symlinks, junctions and `\\?\` resolved) path of a real local executable file.
pub(super) fn validate_helper(path: &Path) -> Result<String, Failure> {
    let real = dunce::canonicalize(path).map_err(|_| Failure::HelperUnresolved)?;
    let meta = std::fs::metadata(&real).map_err(|_| Failure::HelperUnresolved)?;
    if !meta.is_file() {
        return Err(Failure::HelperUnresolved);
    }
    #[cfg(windows)]
    {
        if !real.extension().is_some_and(|e| e.eq_ignore_ascii_case("exe")) {
            return Err(Failure::HelperUnresolved);
        }
    }
    let text = real.to_str().ok_or(Failure::HelperUnresolved)?;
    // A network or device path would be written into agent configs and spawned by them.
    if text.starts_with("\\\\") || text.chars().any(char::is_control) {
        return Err(Failure::HelperUnresolved);
    }
    Ok(text.to_owned())
}

/// First `name.exe`, `name.cmd` or `name.bat` in an absolute PATH entry or a conventional install directory.
pub(super) fn find_executable(name: &str, env: &Env) -> Option<PathBuf> {
    lookup::find_executable(name, env.get("PATH").unwrap_or(""), &env.home, &env.roaming_app_data())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn language_precedence() {
        let with = |env: &'static str, system: &'static str| {
            Lang::detect(
                move |k| (k == "KISSMARK_LANGUAGE" && !env.is_empty()).then(|| env.to_owned()),
                move || (!system.is_empty()).then(|| system.to_owned()),
            )
        };
        assert_eq!(with("", ""), Lang::Ko);
        assert_eq!(with("", "en-US"), Lang::En);
        assert_eq!(with("", "ko-KR"), Lang::Ko);
        assert_eq!(with("ko", "en-US"), Lang::Ko);
        assert_eq!(with("en", "ko-KR"), Lang::En);
        assert_eq!(with("fr", "en-US"), Lang::En);
        assert_eq!(with("", "de-DE"), Lang::Ko);
        assert_eq!(with("", "en_GB"), Lang::En);
        assert_eq!(with("", "ja-JP"), Lang::En);
        assert_eq!(with("", "zh-CN"), Lang::En);
        assert_eq!(with("ja", "ko-KR"), Lang::En);
        assert_eq!(with("zh-Hans", "ko-KR"), Lang::En);
    }

    #[test]
    fn normalize_and_same_path() {
        assert_eq!(normalize(Path::new("a/./b/../c")), PathBuf::from("a/c"));
        assert!(same_path("C:/Users/u/h.exe", "C:\\Users\\u\\h.exe"));
        assert!(same_path("\\\\?\\C:\\x\\h.exe", "C:\\x\\h.exe"));
        assert!(!same_path("C:\\x\\h.exe", "C:\\y\\h.exe"));
        // Case alone never proves ownership when neither path can be resolved.
        assert!(!same_path("C:\\Nope\\H.exe", "C:\\nope\\h.exe"));
    }

    #[test]
    fn same_path_resolves_real_files_only() {
        let dir = tempfile::tempdir().unwrap();
        let a = dir.path().join("a.exe");
        let b = dir.path().join("b.exe");
        std::fs::write(&a, b"x").unwrap();
        std::fs::write(&b, b"x").unwrap();
        let (a, b) = (a.to_str().unwrap(), b.to_str().unwrap());
        assert!(same_path(a, &a.replace('\\', "/")));
        assert!(!same_path(a, b));
    }

    #[test]
    fn helper_must_be_a_real_local_exe_file() {
        let dir = tempfile::tempdir().unwrap();
        let exe = dir.path().join("kissmark-mcp.exe");
        std::fs::write(&exe, b"MZ").unwrap();
        let resolved = validate_helper(&exe).unwrap();
        assert!(Path::new(&resolved).is_absolute());
        assert_eq!(validate_helper(dir.path()), Err(Failure::HelperUnresolved));
        assert_eq!(validate_helper(&dir.path().join("missing.exe")), Err(Failure::HelperUnresolved));
        #[cfg(windows)]
        {
            let other = dir.path().join("kissmark-mcp.txt");
            std::fs::write(&other, b"x").unwrap();
            assert_eq!(validate_helper(&other), Err(Failure::HelperUnresolved));
        }
    }

    #[test]
    fn override_ignores_real_app_data_variables() {
        let home = Path::new("H:\\u");
        let env = Env::fixture(home, home, &[("LOCALAPPDATA", "Z:\\real")], true);
        assert_eq!(env.local_app_data(), home.join("AppData").join("Local"));
        let env = Env::fixture(home, home, &[], false);
        assert_eq!(env.roaming_app_data(), home.join("AppData").join("Roaming"));
    }
}
