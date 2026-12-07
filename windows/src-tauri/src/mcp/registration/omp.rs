//! OMP registration: `mcp.json` is edited in place (port of `ClientInstallation.changeJSON` and
//! `ClientSetup.ompConfigPath`). OMP has no `mcp add` CLI, so this is the one client written by the helper.

use super::env::{normalize, same_path, Env};
use super::jsonc::{read_regular, Jsonc, MAX_BYTES};
use super::{Change, Failure, Noop, Scope, Step};
use serde_json::{Map, Value};
use std::fs;
use std::io::Write;
use std::path::{Component, Path, PathBuf};

/// Profile name rules of OMP: `^[a-z0-9][a-z0-9._-]{0,63}$`, no trailing dot, no Windows device name.
/// `default`, empty and absent mean no profile.
pub(super) fn profile_name(raw: Option<&str>) -> Result<Option<String>, Failure> {
    let Some(name) = raw.map(str::trim).filter(|n| !n.is_empty() && *n != "default") else {
        return Ok(None);
    };
    let bytes = name.as_bytes();
    let plain = |b: &u8| b.is_ascii_lowercase() || b.is_ascii_digit();
    let valid = bytes.len() <= 64 && plain(&bytes[0]) && bytes.iter().all(|b| plain(b) || matches!(b, b'.' | b'_' | b'-'));
    let stem = name.split('.').next().unwrap_or(name);
    let device = matches!(stem, "con" | "prn" | "aux" | "nul")
        || (stem.len() == 4 && (stem.starts_with("com") || stem.starts_with("lpt")) && stem.as_bytes()[3].is_ascii_digit());
    if !valid || name.ends_with('.') || device {
        return Err(Failure::InvalidRequest);
    }
    Ok(Some(name.to_owned()))
}

/// The user-scope `mcp.json` OMP itself would read for this environment.
pub(super) fn config_path(env: &Env) -> Result<PathBuf, Failure> {
    let name = Path::new(env.get("PI_CONFIG_DIR").filter(|v| !v.is_empty()).unwrap_or(".omp"));
    // OMP joins the name onto the home directory; a rooted or drive-prefixed name cannot be joined faithfully.
    if name.components().any(|c| matches!(c, Component::Prefix(_) | Component::RootDir)) {
        return Err(Failure::InvalidRequest);
    }
    let root = normalize(&env.home.join(name));
    let agent = match profile_name(env.get("OMP_PROFILE").or(env.get("PI_PROFILE")))? {
        Some(profile) => root.join("profiles").join(profile).join("agent"),
        None => {
            let mut over = env.get("PI_CODING_AGENT_DIR");
            // A child of a profiled OMP inherits that profile's agent dir; the default profile must not follow it.
            if let Ok(Some(inherited)) = profile_name(env.get("PI_PROFILE")) {
                let inherited = root.join("profiles").join(inherited).join("agent");
                if over.is_some_and(|o| same_path(o, &inherited.to_string_lossy())) {
                    over = None;
                }
            }
            match over.filter(|o| !o.is_empty()) {
                Some(dir) => normalize(&env.cwd.join(dir)),
                None => root.join("agent"),
            }
        }
    };
    Ok(normalize(&agent).join("mcp.json"))
}

/// The registered server. Keys are inserted in sorted order so the text is stable.
pub(super) fn entry_value(helper: &str, scope: &str, profile: Option<&str>) -> Value {
    let mut env = Map::new();
    env.insert("KISSMARK_CLIENT_ID".into(), "omp".into());
    if let Some(profile) = profile {
        env.insert("KISSMARK_CLIENT_PROFILE".into(), profile.into());
    }
    env.insert("KISSMARK_CLIENT_SCOPE".into(), scope.into());
    let mut entry = Map::new();
    entry.insert("args".into(), Value::Array(Vec::new()));
    entry.insert("command".into(), helper.into());
    entry.insert("env".into(), Value::Object(env));
    entry.insert("type".into(), "stdio".into());
    Value::Object(entry)
}

pub(super) fn plan(scope: Scope, project: Option<&Path>, remove: bool, helper: &str, env: &Env) -> Result<Step, Failure> {
    let (file, profile) = match project {
        Some(dir) => (dir.join(".omp").join("mcp.json"), None),
        None => (config_path(env)?, profile_name(env.get("OMP_PROFILE").or(env.get("PI_PROFILE")))?),
    };
    let entry = (!remove).then(|| entry_value(helper, scope.id(), profile.as_deref()));
    plan_file(file, entry, helper)
}

fn lock_path(file: &Path) -> PathBuf {
    let mut path = file.as_os_str().to_owned();
    path.push(".lock");
    PathBuf::from(path)
}

/// mkdir lock, same protocol as OMP's own writer. Never breaks someone else's lock.
struct Lock(PathBuf);

impl Lock {
    fn acquire(file: &Path) -> Result<Lock, Failure> {
        let path = lock_path(file);
        match fs::create_dir(&path) {
            Ok(()) => Ok(Lock(path)),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => Err(Failure::ConfigLocked),
            Err(_) => Err(Failure::WriteFailed),
        }
    }
}

impl Drop for Lock {
    fn drop(&mut self) {
        let _ = fs::remove_dir(&self.0);
    }
}

fn owned(server: &Value, helper: &str) -> bool {
    server.get("command").and_then(Value::as_str).is_some_and(|c| same_path(c, helper))
}

/// A server edit, removal of its disabled flag, and the resulting bytes.
fn compute(file: &Path, entry: Option<&Value>, helper: &str) -> Result<(Option<Change>, bool, Vec<u8>), Failure> {
    let data = match read_regular(file, MAX_BYTES as u64)? {
        Some(data) => data,
        None if entry.is_some() => b"{}\n".to_vec(),
        // Nothing is registered in a file that does not exist; do not create one.
        None => return Ok((None, false, Vec::new())),
    };
    let config = Jsonc::parse(&data)?;
    let existing = match config.object.get("mcpServers") {
        None => None,
        Some(Value::Object(servers)) => servers.get("kissmark"),
        Some(_) => return Err(Failure::ConfigMalformed),
    };
    let mut output = data.clone();
    let mut change = None;
    match (entry, existing) {
        (None, None) => return Ok((None, false, data)),
        (None, Some(server)) if !owned(server, helper) => return Err(Failure::ConfigUnsafe),
        // Never overwrite a server somebody else registered under our name.
        (Some(_), Some(server)) if !owned(server, helper) => return Err(Failure::NameInUse),
        (Some(wanted), Some(server)) if server == wanted => {}
        (wanted, existing) => {
            change = Some(match (wanted, existing) {
                (None, _) => Change::Remove,
                (Some(_), None) => Change::Add,
                (Some(_), Some(_)) => Change::Replace,
            });
            output = config.changing(&["mcpServers", "kissmark"], wanted)?;
        }
    }
    let mut clears_disabled = false;
    if let Some(disabled) = config.object.get("disabledServers") {
        let names: Vec<&str> = disabled
            .as_array()
            .and_then(|list| list.iter().map(Value::as_str).collect::<Option<Vec<&str>>>())
            .ok_or(Failure::ConfigMalformed)?;
        if names.contains(&"kissmark") {
            output = Jsonc::parse(&output)?.without_array_string("disabledServers", "kissmark")?;
            clears_disabled = true;
        }
    }
    if change.is_some() || clears_disabled {
        Jsonc::parse(&output)?;
    }
    Ok((change, clears_disabled, output))
}

/// Read-only: what `apply` would do. A locked file is refused here too.
pub(super) fn plan_file(file: PathBuf, entry: Option<Value>, helper: &str) -> Result<Step, Failure> {
    if lock_path(&file).exists() {
        return Err(Failure::ConfigLocked);
    }
    let (change, clears_disabled, _) = compute(&file, entry.as_ref(), helper)?;
    Ok(if change.is_some() || clears_disabled {
        Step::Json { file, entry, change, clears_disabled }
    } else if entry.is_some() {
        Step::Unchanged(Noop::AlreadyRegistered)
    } else {
        Step::Unchanged(Noop::NotRegistered)
    })
}

/// Recomputes under the lock (the file may have changed since `plan_file`) and writes atomically.
pub(super) fn apply(file: &Path, entry: Option<&Value>, helper: &str) -> Result<(), Failure> {
    if entry.is_some() {
        fs::create_dir_all(file.parent().ok_or(Failure::WriteFailed)?).map_err(|_| Failure::WriteFailed)?;
    } else if fs::symlink_metadata(file).is_err() {
        return Ok(());
    }
    let _lock = Lock::acquire(file)?;
    let (change, clears_disabled, output) = compute(file, entry, helper)?;
    if change.is_some() || clears_disabled {
        atomic_write(file, &output)?;
    }
    Ok(())
}

/// Temp file in the same directory, fsync, rename over the target. Refuses to replace a link or non-file.
fn atomic_write(file: &Path, data: &[u8]) -> Result<(), Failure> {
    if let Ok(meta) = fs::symlink_metadata(file) {
        if !meta.is_file() {
            return Err(Failure::ConfigUnsafe);
        }
    }
    let dir = file.parent().ok_or(Failure::WriteFailed)?;
    let mut temp = tempfile::Builder::new()
        .prefix(".mcp.")
        .suffix(".tmp")
        .tempfile_in(dir)
        .map_err(|_| Failure::WriteFailed)?;
    temp.write_all(data).map_err(|_| Failure::WriteFailed)?;
    temp.as_file().sync_all().map_err(|_| Failure::WriteFailed)?;
    temp.persist(file).map_err(|_| Failure::WriteFailed)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const HELPER: &str = "C:\\Kissmark\\kissmark-mcp.exe";

    fn fixture(vars: &[(&str, &str)]) -> (tempfile::TempDir, Env) {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path().join("home");
        fs::create_dir_all(&home).unwrap();
        let env = Env::fixture(&home, &home, vars, false);
        (dir, env)
    }

    fn install(file: &Path) -> Result<Step, Failure> {
        plan_file(file.to_path_buf(), Some(entry_value(HELPER, "user", None)), HELPER)
    }

    fn do_install(file: &Path) -> Result<(), Failure> {
        apply(file, Some(&entry_value(HELPER, "user", None)), HELPER)
    }

    #[test]
    fn config_path_follows_omp_rules() {
        let (dir, env) = fixture(&[]);
        let home = env.home.clone();
        assert_eq!(config_path(&env).unwrap(), home.join(".omp").join("agent").join("mcp.json"));
        let custom = dir.path().join("custom");
        let with = |pairs: &[(&str, &str)]| Env::fixture(&home, &home, pairs, false);
        let custom_str = custom.to_str().unwrap();
        let profiled = with(&[("OMP_PROFILE", "work"), ("PI_CODING_AGENT_DIR", custom_str)]);
        assert_eq!(config_path(&profiled).unwrap(), home.join(".omp/profiles/work/agent/mcp.json"));
        let default = with(&[("OMP_PROFILE", "default"), ("PI_CODING_AGENT_DIR", custom_str)]);
        assert_eq!(config_path(&default).unwrap(), custom.join("mcp.json"));
        let inherited = home.join(".omp/profiles/work/agent");
        let child = with(&[("OMP_PROFILE", ""), ("PI_PROFILE", "work"), ("PI_CODING_AGENT_DIR", inherited.to_str().unwrap())]);
        assert_eq!(config_path(&child).unwrap(), home.join(".omp/agent/mcp.json"));
        assert_eq!(config_path(&with(&[("PI_CONFIG_DIR", ".cfg")])).unwrap(), home.join(".cfg/agent/mcp.json"));
        assert_eq!(config_path(&with(&[("PI_CONFIG_DIR", custom_str)])), Err(Failure::InvalidRequest));
        for bad in ["../bad", "UPPER", "con", "con.txt", "com1", "ends.", "-x", "a b"] {
            assert_eq!(config_path(&with(&[("OMP_PROFILE", bad)])), Err(Failure::InvalidRequest), "{bad}");
        }
        assert!(config_path(&with(&[("OMP_PROFILE", "com10")])).is_ok());
    }

    #[test]
    fn install_creates_then_is_idempotent_and_uninstall_removes_only_ours() {
        let (dir, _) = fixture(&[]);
        let file = dir.path().join("agent").join("mcp.json");
        assert!(matches!(install(&file), Ok(Step::Json { change: Some(Change::Add), .. })));
        assert!(!file.exists() && !dir.path().join("agent").exists(), "planning writes nothing");
        do_install(&file).unwrap();
        let first = fs::read(&file).unwrap();
        assert!(matches!(install(&file), Ok(Step::Unchanged(Noop::AlreadyRegistered))));
        do_install(&file).unwrap();
        assert_eq!(fs::read(&file).unwrap(), first);
        assert!(!lock_path(&file).exists(), "lock released");

        let text = "{\n  // mine\n  \"other\": 9007199254740993,\n  \"mcpServers\": {\n    \"keep\": {\"command\": \"x\"},\n    \"kissmark\": ".to_owned()
            + &serde_json::to_string(&entry_value(HELPER, "user", None)).unwrap()
            + "\n  }\n}\n";
        fs::write(&file, &text).unwrap();
        apply(&file, None, HELPER).unwrap();
        let after = fs::read_to_string(&file).unwrap();
        assert!(after.contains("// mine") && after.contains("9007199254740993") && after.contains("\"keep\""));
        assert!(!after.contains("kissmark"));
        assert!(matches!(plan_file(file.clone(), None, HELPER), Ok(Step::Unchanged(Noop::NotRegistered))));
    }

    #[test]
    fn foreign_server_is_never_overwritten_or_removed() {
        let (dir, _) = fixture(&[]);
        let file = dir.path().join("mcp.json");
        let source = r#"{"mcpServers":{"kissmark":{"command":"C:\\other\\thing.exe"}}}"#;
        fs::write(&file, source).unwrap();
        assert!(matches!(install(&file), Err(Failure::NameInUse)));
        assert_eq!(do_install(&file), Err(Failure::NameInUse));
        assert_eq!(apply(&file, None, HELPER), Err(Failure::ConfigUnsafe));
        assert!(matches!(plan_file(file.clone(), None, HELPER), Err(Failure::ConfigUnsafe)));
        assert_eq!(fs::read_to_string(&file).unwrap(), source);
        assert!(!lock_path(&file).exists());
    }

    #[test]
    fn replacing_our_own_stale_entry_and_clearing_only_our_disable() {
        let (dir, _) = fixture(&[]);
        let file = dir.path().join("mcp.json");
        let stale = json!({"command": HELPER, "args": ["--old"], "type": "stdio"});
        let source = format!(
            "{{\"mcpServers\":{{\"kissmark\":{}}},\"disabledServers\":[\"kissmark\",/* keep note */\"keep\",\"kissmark\"]}}",
            serde_json::to_string(&stale).unwrap()
        );
        fs::write(&file, &source).unwrap();
        assert!(matches!(install(&file), Ok(Step::Json { change: Some(Change::Replace), clears_disabled: true, .. })));
        do_install(&file).unwrap();
        let output = fs::read_to_string(&file).unwrap();
        assert!(output.contains("/* keep note */\"keep\""));
        let parsed = Jsonc::parse(output.as_bytes()).unwrap();
        assert_eq!(parsed.object["mcpServers"]["kissmark"], entry_value(HELPER, "user", None));
        assert_eq!(parsed.object["disabledServers"], json!(["keep"]));
        // Already registered but disabled: installing still enables it.
        fs::write(
            &file,
            format!("{{\"mcpServers\":{{\"kissmark\":{}}},\"disabledServers\":[\"kissmark\"]}}", serde_json::to_string(&entry_value(HELPER, "user", None)).unwrap()),
        )
        .unwrap();
        assert!(matches!(install(&file), Ok(Step::Json { change: None, clears_disabled: true, .. })));
        do_install(&file).unwrap();
        assert_eq!(Jsonc::parse(&fs::read(&file).unwrap()).unwrap().object["disabledServers"], json!([]));
    }

    #[test]
    fn locked_malformed_and_odd_files_are_refused_unchanged() {
        let (dir, _) = fixture(&[]);
        let file = dir.path().join("mcp.json");
        for source in ["{", "[]", r#"{"mcpServers":[]}"#, r#"{"mcpServers":{},"mcpServers":{}}"#, r#"{"disabledServers":"bad"}"#] {
            fs::write(&file, source).unwrap();
            assert!(install(&file).is_err(), "{source}");
            assert!(do_install(&file).is_err(), "{source}");
            assert_eq!(fs::read_to_string(&file).unwrap(), source);
        }
        fs::write(&file, "{}").unwrap();
        fs::create_dir(lock_path(&file)).unwrap();
        assert!(matches!(install(&file), Err(Failure::ConfigLocked)));
        assert_eq!(do_install(&file), Err(Failure::ConfigLocked));
        assert!(lock_path(&file).exists(), "someone else's lock stays");
        assert_eq!(fs::read_to_string(&file).unwrap(), "{}");
    }

    #[test]
    fn uninstall_without_a_file_creates_nothing() {
        let (dir, _) = fixture(&[]);
        let file = dir.path().join(".omp").join("mcp.json");
        assert!(matches!(plan_file(file.clone(), None, HELPER), Ok(Step::Unchanged(Noop::NotRegistered))));
        apply(&file, None, HELPER).unwrap();
        assert!(!dir.path().join(".omp").exists());
    }

    #[test]
    fn a_link_is_never_followed_or_replaced() {
        let (dir, _) = fixture(&[]);
        let target = dir.path().join("real.json");
        fs::write(&target, "{}").unwrap();
        let link = dir.path().join("mcp.json");
        #[cfg(windows)]
        let made = std::os::windows::fs::symlink_file(&target, &link);
        #[cfg(not(windows))]
        let made = std::os::unix::fs::symlink(&target, &link);
        if made.is_err() {
            return; // no symlink privilege on this machine
        }
        assert!(install(&link).is_err());
        assert!(do_install(&link).is_err());
        assert_eq!(fs::read_to_string(&target).unwrap(), "{}");
    }

    #[test]
    fn plan_targets_project_file_or_profiled_user_file() {
        let (dir, mut env) = fixture(&[("OMP_PROFILE", "work")]);
        let project = dir.path().join("proj");
        fs::create_dir_all(&project).unwrap();
        let Ok(Step::Json { file, entry, .. }) = plan(Scope::Project, Some(&project), false, HELPER, &env) else { panic!() };
        assert_eq!(file, project.join(".omp").join("mcp.json"));
        assert_eq!(entry.unwrap()["env"]["KISSMARK_CLIENT_SCOPE"], "project");
        let Ok(Step::Json { file, entry, .. }) = plan(Scope::User, None, false, HELPER, &env) else { panic!() };
        assert_eq!(file, env.home.join(".omp/profiles/work/agent/mcp.json"));
        assert_eq!(entry.unwrap()["env"]["KISSMARK_CLIENT_PROFILE"], "work");
        env.set("OMP_PROFILE", "../x");
        assert!(plan(Scope::User, None, false, HELPER, &env).is_err());
        // An unrelated bad profile variable does not block a project install.
        assert!(plan(Scope::Project, Some(&project), false, HELPER, &env).is_ok());
        assert!(!env.home.join(".omp").exists() && !project.join(".omp").exists());
    }
}
