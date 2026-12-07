//! Claude Code and Codex are registered only through their own CLIs (`claude mcp add`, `codex mcp add`),
//! as on the Mac; their config files are never written here.
//!
//! Planning is read-only. Before an add, a same-name server that is not ours stops the install. Before a
//! remove, the server must be ours (its command is this helper). Under `KISSMARK_TEST_USERPROFILE` no
//! native CLI is ever run: Claude's ownership check still reads its config file inside the test home,
//! Codex's cannot be checked and the plan says so.

use super::env::{same_path, Env};
use super::jsonc::{read_regular, Jsonc, MAX_BYTES};
use super::runner::{Call, Runner};
use super::{Failure, Noop, Scope, Step};
use serde_json::Value;
use std::path::{Path, PathBuf};


#[derive(Debug, PartialEq, Eq)]
enum Decision {
    Add,
    Remove,
    Same,
    Absent,
}

/// `existing` is the server object recorded under our name, if any.
fn decide(existing: Option<&Value>, remove: bool, helper: &str) -> Result<Decision, Failure> {
    let Some(server) = existing else {
        return Ok(if remove { Decision::Absent } else { Decision::Add });
    };
    let ours = server.get("command").and_then(Value::as_str).is_some_and(|c| same_path(c, helper));
    match (remove, ours) {
        (true, true) => Ok(Decision::Remove),
        (true, false) => Err(Failure::ConfigUnsafe),
        (false, false) => Err(Failure::NameInUse),
        (false, true) => {
            if server.get("args").is_some_and(|args| !args.as_array().is_some_and(Vec::is_empty)) {
                return Err(Failure::ConfigUnsafe);
            }
            Ok(Decision::Same)
        }
    }
}

fn strs(values: &[&str]) -> Vec<String> {
    values.iter().map(|v| (*v).to_owned()).collect()
}

fn program(name: &str, env: &Env, runner: &dyn Runner) -> Result<PathBuf, Failure> {
    if env.test_override {
        return Ok(PathBuf::from(name));
    }
    runner.find(name, env).ok_or(Failure::ClientNotFound)
}

fn step(decision: Decision, remove: Vec<Call>, add: Vec<Call>, config: PathBuf, create_dir: Option<PathBuf>, verified: bool) -> Step {
    let calls = match decision {
        Decision::Same => return Step::Unchanged(Noop::AlreadyRegistered),
        Decision::Absent => return Step::Unchanged(Noop::NotRegistered),
        Decision::Add => add,
        Decision::Remove => remove,
    };
    Step::Commands { calls, config, create_dir, verified }
}

/// `%USERPROFILE%\.claude.json`, or `.claude.json` inside `CLAUDE_CONFIG_DIR`.
fn claude_user_config(env: &Env) -> PathBuf {
    match env.get("CLAUDE_CONFIG_DIR").filter(|v| !v.is_empty()) {
        Some(dir) => env.cwd.join(dir).join(".claude.json"),
        None => env.home.join(".claude.json"),
    }
}

/// `mcpServers.kissmark` of a Claude config file (`.claude.json` or a project `.mcp.json`).
fn claude_entry(config: &Path) -> Result<Option<Value>, Failure> {
    let Some(data) = read_regular(config, MAX_BYTES as u64)? else { return Ok(None) };
    let root = Jsonc::parse(&data)?.object;
    match root.get("mcpServers") {
        None => Ok(None),
        Some(Value::Object(servers)) => Ok(servers.get("kissmark").cloned()),
        Some(_) => Err(Failure::ConfigMalformed),
    }
}

pub(super) fn claude(scope: Scope, project: Option<&Path>, remove: bool, helper: &str, env: &Env, runner: &dyn Runner) -> Result<Step, Failure> {
    let program = program("claude", env, runner)?;
    let config = match project {
        Some(dir) => dir.join(".mcp.json"),
        None => claude_user_config(env),
    };
    let decision = decide(claude_entry(&config)?.as_ref(), remove, helper)?;
    let call = |args: Vec<String>| Call { program: program.clone(), args, cwd: project.map(Path::to_path_buf), env: Vec::new() };
    let scope_id = scope.id();
    let removal = vec![call(strs(&["mcp", "remove", "--scope", scope_id, "kissmark"]))];
    let mut add_args = strs(&["mcp", "add", "--scope", scope_id, "--transport", "stdio", "kissmark", "--env", "KISSMARK_CLIENT_ID=claude-code"]);
    add_args.extend([format!("KISSMARK_CLIENT_SCOPE={scope_id}"), "--".to_owned(), helper.to_owned()]);
    Ok(step(decision, removal, vec![call(add_args)], config, None, true))
}

/// The `transport` object of our server as the Codex CLI reports it. `get` failing is ambiguous (missing
/// or broken), so absence is confirmed through `list`. An unrecognised shape counts as someone else's server.
fn codex_entry(call: &dyn Fn(Vec<String>) -> Call, runner: &dyn Runner) -> Result<Option<Value>, Failure> {
    match runner.run(&call(strs(&["mcp", "get", "kissmark", "--json"]))) {
        Ok(out) => {
            let server: Value = serde_json::from_slice(&out).map_err(|_| Failure::ClientFailed)?;
            Ok(Some(server.get("transport").cloned().unwrap_or(Value::Null)))
        }
        Err(_) => {
            let out = runner.run(&call(strs(&["mcp", "list", "--json"])))?;
            let list: Value = serde_json::from_slice(&out).map_err(|_| Failure::ClientFailed)?;
            let listed = list.as_array().ok_or(Failure::ClientFailed)?;
            if listed.iter().any(|server| {
                server.get("name").and_then(Value::as_str).is_none_or(|name| name == "kissmark")
            }) {
                return Err(Failure::ClientFailed);
            }
            Ok(None)
        }
    }
}

pub(super) fn codex(scope: Scope, project: Option<&Path>, remove: bool, helper: &str, env: &Env, runner: &dyn Runner) -> Result<Step, Failure> {
    let program = program("codex", env, runner)?;
    // A project install points Codex at `<project>\.codex`, which holds that project's config.toml.
    let home = project.map(|dir| dir.join(".codex")).unwrap_or_else(|| {
        env.get("CODEX_HOME").filter(|dir| !dir.is_empty())
            .map_or_else(|| env.home.join(".codex"), |dir| env.cwd.join(dir))
    });
    let config = home.join("config.toml");
    let home_value = home.to_str().ok_or(Failure::InvalidRequest)?.to_owned();
    // Probe and write the same CODEX_HOME without loading the caller's project layer.
    let cwd = env.get("SystemRoot").map(PathBuf::from).filter(|p| p.is_absolute()).unwrap_or_else(|| env.home.clone());
    let call = |args: Vec<String>| Call {
        program: program.clone(), args, cwd: Some(cwd.clone()),
        env: vec![("CODEX_HOME".to_owned(), home_value.clone())],
    };
    let verified = !env.test_override;
    let decision = if !verified {
        if remove { Decision::Remove } else { Decision::Add }
    } else if project.is_some() && !home.exists() {
        // No `.codex` directory yet, so nothing to ask the CLI about.
        decide(None, remove, helper)?
    } else {
        decide(codex_entry(&call, runner)?.as_ref(), remove, helper)?
    };
    let removal = vec![call(strs(&["mcp", "remove", "kissmark"]))];
    let mut add_args = strs(&["mcp", "add", "kissmark", "--env", "KISSMARK_CLIENT_ID=codex", "--env"]);
    add_args.extend([format!("KISSMARK_CLIENT_SCOPE={}", scope.id()), "--".to_owned(), helper.to_owned()]);
    let create_dir = (!remove && project.is_some()).then_some(home);
    Ok(step(decision, removal, vec![call(add_args)], config, create_dir, verified))
}

#[cfg(test)]
mod tests {
    use super::super::runner::fake::Fake;
    use super::*;
    use serde_json::json;
    use std::fs;

    const HELPER: &str = "C:\\Kissmark\\kissmark-mcp.exe";

    fn env(dir: &Path, override_: bool) -> Env {
        let home = dir.join("home");
        fs::create_dir_all(&home).unwrap();
        Env::fixture(&home, &home, &[], override_)
    }

    fn argv(step: &Step) -> Vec<Vec<String>> {
        match step {
            Step::Commands { calls, .. } => calls.iter().map(|c| c.args.clone()).collect(),
            _ => panic!("not a command step"),
        }
    }

    fn write_claude(env: &Env, server: Value) {
        fs::write(env.home.join(".claude.json"), json!({"theme": "dark", "mcpServers": {"kissmark": server, "other": {"command": "x"}}}).to_string()).unwrap();
    }

    #[test]
    fn claude_add_and_remove_argv_user_and_project() {
        let dir = tempfile::tempdir().unwrap();
        let env = env(dir.path(), false);
        let fake = Fake::new(&["claude"], vec![]);
        let step = claude(Scope::User, None, false, HELPER, &env, &fake).unwrap();
        assert_eq!(
            argv(&step),
            vec![strs(&["mcp", "add", "--scope", "user", "--transport", "stdio", "kissmark", "--env", "KISSMARK_CLIENT_ID=claude-code", "KISSMARK_CLIENT_SCOPE=user", "--", HELPER])]
        );
        let project = dir.path().join("proj");
        fs::create_dir_all(&project).unwrap();
        fs::write(project.join(".mcp.json"), json!({"mcpServers": {"kissmark": {"command": HELPER, "args": []}}}).to_string()).unwrap();
        let Step::Commands { calls, config, .. } = claude(Scope::Project, Some(&project), true, HELPER, &env, &fake).unwrap() else { panic!() };
        assert_eq!(calls[0].args, strs(&["mcp", "remove", "--scope", "project", "kissmark"]));
        assert_eq!(calls[0].cwd.as_deref(), Some(project.as_path()));
        assert_eq!(config, project.join(".mcp.json"));
        assert!(fake.calls.borrow().is_empty(), "claude is only read from its config file, never asked");
    }

    #[test]
    fn claude_ownership_gates_install_and_remove() {
        let dir = tempfile::tempdir().unwrap();
        let env = env(dir.path(), false);
        let fake = Fake::new(&["claude"], vec![]);
        write_claude(&env, json!({"command": "C:\\other\\x.exe"}));
        assert_eq!(claude(Scope::User, None, false, HELPER, &env, &fake).unwrap_err(), Failure::NameInUse);
        assert_eq!(claude(Scope::User, None, true, HELPER, &env, &fake).unwrap_err(), Failure::ConfigUnsafe);
        write_claude(&env, json!({"command": HELPER, "args": []}));
        assert_eq!(claude(Scope::User, None, false, HELPER, &env, &fake).unwrap(), Step::Unchanged(Noop::AlreadyRegistered));
        let step = claude(Scope::User, None, true, HELPER, &env, &fake).unwrap();
        assert_eq!(argv(&step).len(), 1);
        write_claude(&env, json!({"command": HELPER, "args": ["old"]}));
        assert_eq!(claude(Scope::User, None, false, HELPER, &env, &fake).unwrap_err(), Failure::ConfigUnsafe);
        fs::remove_file(env.home.join(".claude.json")).unwrap();
        assert_eq!(claude(Scope::User, None, true, HELPER, &env, &fake).unwrap(), Step::Unchanged(Noop::NotRegistered));
        fs::write(env.home.join(".claude.json"), "{").unwrap();
        assert_eq!(claude(Scope::User, None, false, HELPER, &env, &fake).unwrap_err(), Failure::ConfigMalformed);
    }

    #[test]
    fn claude_missing_cli_is_reported() {
        let dir = tempfile::tempdir().unwrap();
        let env = env(dir.path(), false);
        let fake = Fake::new(&[], vec![]);
        assert_eq!(claude(Scope::User, None, false, HELPER, &env, &fake).unwrap_err(), Failure::ClientNotFound);
    }

    #[test]
    fn claude_config_dir_moves_the_read_file() {
        let dir = tempfile::tempdir().unwrap();
        let mut env = env(dir.path(), false);
        let cfg = dir.path().join("cfg");
        fs::create_dir_all(&cfg).unwrap();
        env.set("CLAUDE_CONFIG_DIR", cfg.to_str().unwrap());
        fs::write(cfg.join(".claude.json"), json!({"mcpServers": {"kissmark": {"command": "C:\\o.exe"}}}).to_string()).unwrap();
        let fake = Fake::new(&["claude"], vec![]);
        assert_eq!(claude(Scope::User, None, false, HELPER, &env, &fake).unwrap_err(), Failure::NameInUse);
    }

    #[test]
    fn codex_install_when_absent_and_project_home() {
        let dir = tempfile::tempdir().unwrap();
        let env = env(dir.path(), false);
        // `get` fails and `list` does not mention us: absent.
        let fake = Fake::new(&["codex"], vec![Err(Failure::ClientFailed), Ok(b"[{\"name\":\"other\"}]".to_vec())]);
        let step = codex(Scope::User, None, false, HELPER, &env, &fake).unwrap();
        assert_eq!(
            argv(&step),
            vec![strs(&["mcp", "add", "kissmark", "--env", "KISSMARK_CLIENT_ID=codex", "--env", "KISSMARK_CLIENT_SCOPE=user", "--", HELPER])]
        );
        let project = dir.path().join("proj");
        fs::create_dir_all(&project).unwrap();
        let fake = Fake::new(&["codex"], vec![]);
        let Step::Commands { calls, create_dir, config, .. } = codex(Scope::Project, Some(&project), false, HELPER, &env, &fake).unwrap() else { panic!() };
        // No `.codex` yet: no CLI question, the directory is created on apply.
        assert!(fake.calls.borrow().is_empty());
        assert_eq!(create_dir, Some(project.join(".codex")));
        assert_eq!(config, project.join(".codex").join("config.toml"));
        assert_eq!(calls[0].env, vec![("CODEX_HOME".to_owned(), project.join(".codex").to_str().unwrap().to_owned())]);
        assert_eq!(calls[0].cwd.as_deref(), Some(env.home.as_path()));
    }

    #[test]
    fn codex_ownership_uses_the_cli_report() {
        let dir = tempfile::tempdir().unwrap();
        let env = env(dir.path(), false);
        let ours = serde_json::to_vec(&json!({"name": "kissmark", "transport": {"type": "stdio", "command": HELPER, "args": []}})).unwrap();
        let foreign = serde_json::to_vec(&json!({"name": "kissmark", "transport": {"type": "stdio", "command": "C:\\o.exe"}})).unwrap();
        let fake = Fake::new(&["codex"], vec![Ok(ours.clone())]);
        let step = codex(Scope::User, None, true, HELPER, &env, &fake).unwrap();
        assert_eq!(argv(&step), vec![strs(&["mcp", "remove", "kissmark"])]);
        assert_eq!(fake.calls.borrow()[0].args, strs(&["mcp", "get", "kissmark", "--json"]));
        let fake = Fake::new(&["codex"], vec![Ok(foreign.clone())]);
        assert_eq!(codex(Scope::User, None, true, HELPER, &env, &fake).unwrap_err(), Failure::ConfigUnsafe);
        let fake = Fake::new(&["codex"], vec![Ok(foreign)]);
        assert_eq!(codex(Scope::User, None, false, HELPER, &env, &fake).unwrap_err(), Failure::NameInUse);
        let fake = Fake::new(&["codex"], vec![Ok(ours)]);
        assert_eq!(codex(Scope::User, None, false, HELPER, &env, &fake).unwrap(), Step::Unchanged(Noop::AlreadyRegistered));
        // Unknown report shape is treated as somebody else's server.
        let fake = Fake::new(&["codex"], vec![Ok(b"{}".to_vec())]);
        assert_eq!(codex(Scope::User, None, true, HELPER, &env, &fake).unwrap_err(), Failure::ConfigUnsafe);
        // `get` failing while `list` shows the name, or `list` failing too, never falls through to an overwrite.
        let fake = Fake::new(&["codex"], vec![Err(Failure::ClientFailed), Ok(b"[{\"name\":\"kissmark\"}]".to_vec())]);
        assert_eq!(codex(Scope::User, None, false, HELPER, &env, &fake).unwrap_err(), Failure::ClientFailed);
        let fake = Fake::new(&["codex"], vec![Err(Failure::ClientFailed), Err(Failure::ClientFailed)]);
        assert_eq!(codex(Scope::User, None, false, HELPER, &env, &fake).unwrap_err(), Failure::ClientFailed);
        let fake = Fake::new(&["codex"], vec![Err(Failure::ClientFailed), Ok(b"[]".to_vec())]);
        assert_eq!(codex(Scope::User, None, true, HELPER, &env, &fake).unwrap(), Step::Unchanged(Noop::NotRegistered));
    }

    #[test]
    fn test_override_never_runs_a_native_cli() {
        let dir = tempfile::tempdir().unwrap();
        let env = env(dir.path(), true);
        let fake = Fake::new(&[], vec![]);
        let step = codex(Scope::User, None, true, HELPER, &env, &fake).unwrap();
        assert!(matches!(step, Step::Commands { verified: false, .. }));
        let step = claude(Scope::User, None, false, HELPER, &env, &fake).unwrap();
        assert!(matches!(step, Step::Commands { verified: true, .. }));
        assert!(fake.calls.borrow().is_empty());
        assert_eq!(env.home.join(".codex").exists(), false);
    }
}
