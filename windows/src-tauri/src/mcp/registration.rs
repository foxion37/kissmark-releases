//! Registration CLI of `kissmark-mcp.exe` (T19H1). Port of the Mac `setup`, `install` and `uninstall`.
//!
//! ```text
//! kissmark-mcp setup [--yes] [--dry-run]
//! kissmark-mcp install   --client claude-code|codex|omp --scope user|project [--project ABS] [--profile OMP_PROFILE] [--yes] [--dry-run]
//! kissmark-mcp uninstall --client claude-code|codex|omp --scope user|project [--project ABS] [--profile OMP_PROFILE] [--yes] [--dry-run]
//! ```
//!
//! Nothing changes unless the user runs the command and approves it: the change is printed first, then
//! `--yes` or a typed `yes` is required, and `--dry-run` stops after the preview. Starting the helper
//! without arguments or launching the app never registers anything.
//!
//! Scope. `user` is the selected agent's own user-wide settings, never every agent. Claude Code and Codex
//! are registered only through their official CLIs; a same-name server that is not this helper is never
//! overwritten or removed (the recorded command must be this helper's canonical path). OMP's `mcp.json`
//! is edited in place, keeping other servers, comments, formatting and file locks. `setup` (H1) is
//! read-only for the current user: it checks the installed helper and app paths and writes nothing,
//! registers no agent and starts nothing. The broker, its identity file and any auto start belong to T19H2.
//!
//! Test isolation (debug builds only): `KISSMARK_TEST_USERPROFILE=<dir>` replaces the user profile, drops
//! the client directory variables, and forbids running any native CLI, so a mutation through Claude Code
//! or Codex is refused (`test_override_native_cli`) and `--dry-run` is the way to inspect them.

mod env;
mod jsonc;
mod native;
mod omp;
mod runner;
mod setup;
mod text;

use env::{Env, Lang};
use runner::{Call, Process, Runner};
use serde_json::Value;
use std::collections::HashSet;
use std::ffi::OsString;
use std::io::{BufRead, Write};
use std::path::{Path, PathBuf};

/// Fixed, secret-free failure codes printed as `kissmark-mcp: <code>`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Failure {
    InvalidRequest,
    Unsupported,
    ClientNotFound,
    ClientFailed,
    ConfigMalformed,
    ConfigUnsafe,
    ConfigLocked,
    WriteFailed,
    HelperUnresolved,
    HomeUnresolved,
    AppNotFound,
    /// Another MCP server already uses the name `kissmark`.
    NameInUse,
    /// An argument could not be passed safely to a `.cmd` shim.
    UnsafeArgument,
    TestOverride,
}

impl Failure {
    fn code(self) -> &'static str {
        match self {
            Failure::InvalidRequest => "invalid_request",
            Failure::Unsupported => "unsupported",
            Failure::ClientNotFound => "client_not_found",
            Failure::ClientFailed => "client_failed",
            Failure::ConfigMalformed => "config_malformed",
            Failure::ConfigUnsafe => "config_unsafe",
            Failure::ConfigLocked => "config_locked",
            Failure::WriteFailed => "write_failed",
            Failure::HelperUnresolved => "helper_unresolved",
            Failure::HomeUnresolved => "home_unresolved",
            Failure::AppNotFound => "app_not_found",
            Failure::NameInUse => "name_in_use",
            Failure::UnsafeArgument => "unsafe_argument",
            Failure::TestOverride => "test_override_native_cli",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Client {
    ClaudeCode,
    Codex,
    Omp,
}

impl Client {
    fn parse(id: &str) -> Result<Client, Failure> {
        match id {
            "claude-code" => Ok(Client::ClaudeCode),
            "codex" => Ok(Client::Codex),
            "omp" => Ok(Client::Omp),
            // Known on the Mac, GUI based, not part of the Windows helper.
            "cursor" | "claude-desktop" | "vscode" => Err(Failure::Unsupported),
            _ => Err(Failure::InvalidRequest),
        }
    }

    fn title(self) -> &'static str {
        match self {
            Client::ClaudeCode => "Claude Code",
            Client::Codex => "Codex",
            Client::Omp => "OMP",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Scope {
    User,
    Project,
}

impl Scope {
    fn id(self) -> &'static str {
        match self {
            Scope::User => "user",
            Scope::Project => "project",
        }
    }
}

/// Why nothing needs to change.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Noop {
    AlreadyRegistered,
    NotRegistered,
}

/// What a JSON edit does to the `kissmark` entry.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Change {
    Add,
    Replace,
    Remove,
}

/// A planned change. Planning never writes; applying redoes its checks where the file may have moved.
#[derive(Debug, PartialEq)]
enum Step {
    Unchanged(Noop),
    /// The client's own CLI, in order. `verified`: the ownership / name check really ran.
    Commands { calls: Vec<Call>, config: PathBuf, create_dir: Option<PathBuf>, verified: bool },
    Json { file: PathBuf, entry: Option<Value>, change: Option<Change>, clears_disabled: bool },
}

#[derive(Debug, PartialEq)]
enum Command {
    Setup,
    Change(Request),
}

#[derive(Debug, PartialEq)]
struct Request {
    client: Client,
    scope: Scope,
    project: Option<PathBuf>,
    profile: Option<String>,
    remove: bool,
    yes: bool,
    dry_run: bool,
}

/// `Ok(None)` is `--help`.
fn parse(args: &[String]) -> Result<Option<Command>, Failure> {
    let rest = args.get(1..).unwrap_or_default();
    match args.first().map(String::as_str) {
        Some("--help" | "-h") if args.len() == 1 => Ok(None),
        Some("setup") => {
            let mut seen = HashSet::new();
            for flag in rest {
                if !matches!(flag.as_str(), "--yes" | "--dry-run") || !seen.insert(flag) {
                    return Err(Failure::InvalidRequest);
                }
            }
            Ok(Some(Command::Setup))
        }
        Some(action @ ("install" | "uninstall")) => parse_change(action == "uninstall", rest).map(|r| Some(Command::Change(r))),
        _ => Err(Failure::InvalidRequest),
    }
}

fn parse_change(remove: bool, flags: &[String]) -> Result<Request, Failure> {
    let (mut yes, mut dry_run) = (false, false);
    let mut values: Vec<(&str, &str)> = Vec::new();
    let mut index = 0;
    while index < flags.len() {
        match flags[index].as_str() {
            "--yes" if !yes => {
                yes = true;
                index += 1;
            }
            "--dry-run" if !dry_run => {
                dry_run = true;
                index += 1;
            }
            flag @ ("--client" | "--scope" | "--project" | "--profile")
                if index + 1 < flags.len() && !values.iter().any(|(f, _)| *f == flag) =>
            {
                values.push((flag, flags[index + 1].as_str()));
                index += 2;
            }
            _ => return Err(Failure::InvalidRequest),
        }
    }
    let get = |flag: &str| values.iter().find(|(f, _)| *f == flag).map(|(_, v)| *v);
    let client = Client::parse(get("--client").ok_or(Failure::InvalidRequest)?)?;
    let scope = match get("--scope") {
        Some("user") => Scope::User,
        Some("project") => Scope::Project,
        _ => return Err(Failure::InvalidRequest),
    };
    let project = match (scope, get("--project")) {
        (Scope::Project, Some(path)) if Path::new(path).is_absolute() => Some(PathBuf::from(path)),
        (Scope::User, None) => None,
        _ => return Err(Failure::InvalidRequest),
    };
    let profile = get("--profile").map(str::to_owned);
    if profile.is_some() && (client != Client::Omp || scope != Scope::User) {
        return Err(Failure::Unsupported);
    }
    Ok(Request { client, scope, project, profile, remove, yes, dry_run })
}

struct Ctx<'a> {
    env: &'a Env,
    runner: &'a dyn Runner,
    /// Canonical absolute path of this helper, recorded in every registration.
    helper: &'a str,
    lang: Lang,
}

struct Io<'a> {
    input: &'a mut dyn BufRead,
    out: &'a mut dyn Write,
    err: &'a mut dyn Write,
}

fn say(out: &mut dyn Write, text: impl AsRef<str>) {
    let _ = writeln!(out, "{}", text.as_ref());
}

/// `argv` excludes the executable. Returns the process exit code: 0 done, 1 failed, 2 cancelled.
pub(super) fn run(args: impl Iterator<Item = OsString>) -> i32 {
    let stdin = std::io::stdin();
    let (mut input, mut out, mut err) = (stdin.lock(), std::io::stdout().lock(), std::io::stderr().lock());
    let mut io = Io { input: &mut input, out: &mut out, err: &mut err };
    let lang = Lang::detect_process();
    let Ok(args) = args.map(OsString::into_string).collect::<Result<Vec<String>, _>>() else {
        return fail(&mut io, lang, Failure::InvalidRequest);
    };
    let command = match parse(&args) {
        Ok(Some(command)) => command,
        Ok(None) => {
            say(io.out, text::help(lang));
            return 0;
        }
        Err(failure) => return fail(&mut io, lang, failure),
    };
    match (Env::from_process(), env::helper_path()) {
        (Ok(env), Ok(helper)) => exec(command, &Ctx { env: &env, runner: &Process, helper: &helper, lang }, &mut io),
        (Err(failure), _) | (_, Err(failure)) => fail(&mut io, lang, failure),
    }
}

fn fail(io: &mut Io, lang: Lang, failure: Failure) -> i32 {
    say(io.err, format!("kissmark-mcp: {}", failure.code()));
    if let Some(hint) = text::hint(lang, failure) {
        say(io.err, hint);
    }
    1
}

fn exec(command: Command, ctx: &Ctx, io: &mut Io) -> i32 {
    let result = match command {
        Command::Setup => setup::verify(Path::new(ctx.helper), ctx.env).map(|report| {
            say(io.out, text::setup_done(ctx.lang, ctx.helper, &report.app.to_string_lossy(), report.stable));
            0
        }),
        Command::Change(request) => change(&request, ctx, io),
    };
    result.unwrap_or_else(|failure| fail(io, ctx.lang, failure))
}

fn resolve_project(path: &Path) -> Result<PathBuf, Failure> {
    let real = dunce::canonicalize(path).map_err(|_| Failure::InvalidRequest)?;
    if real.is_dir() {
        Ok(real)
    } else {
        Err(Failure::InvalidRequest)
    }
}

fn plan(request: &Request, project: Option<&Path>, env: &Env, ctx: &Ctx) -> Result<Step, Failure> {
    let (scope, remove, helper) = (request.scope, request.remove, ctx.helper);
    match request.client {
        Client::ClaudeCode => native::claude(scope, project, remove, helper, env, ctx.runner),
        Client::Codex => native::codex(scope, project, remove, helper, env, ctx.runner),
        Client::Omp => omp::plan(scope, project, remove, helper, env),
    }
}

fn change(request: &Request, ctx: &Ctx, io: &mut Io) -> Result<i32, Failure> {
    let lang = ctx.lang;
    let mut env = ctx.env.clone();
    if let Some(profile) = &request.profile {
        env.set("OMP_PROFILE", profile);
    }
    let project = request.project.as_deref().map(resolve_project).transpose()?;
    let step = plan(request, project.as_deref(), &env, ctx)?;
    preview(request, &step, ctx, io);
    if request.dry_run {
        say(io.out, text::dry_run_done(lang));
        return Ok(0);
    }
    if matches!(step, Step::Unchanged(_)) {
        return Ok(0);
    }
    if env.test_override && matches!(step, Step::Commands { .. }) {
        return Err(Failure::TestOverride);
    }
    if !request.yes {
        let _ = write!(io.out, "{} ", text::prompt(lang));
        let _ = io.out.flush();
        let mut line = String::new();
        if io.input.read_line(&mut line).is_err() || line.trim_end_matches(['\r', '\n']) != "yes" {
            say(io.out, text::cancelled(lang));
            return Ok(2);
        }
    }
    // A native client may have changed its config while the confirmation was open.
    if !request.yes && matches!(step, Step::Commands { .. })
        && plan(request, project.as_deref(), &env, ctx)? != step
    {
        return Err(Failure::ConfigUnsafe);
    }
    apply(&step, ctx)?;
    say(io.out, text::done(lang));
    Ok(0)
}

fn apply(step: &Step, ctx: &Ctx) -> Result<(), Failure> {
    match step {
        Step::Unchanged(_) => Ok(()),
        Step::Commands { calls, create_dir, .. } => {
            if let Some(dir) = create_dir {
                std::fs::create_dir_all(dir).map_err(|_| Failure::WriteFailed)?;
            }
            calls.iter().try_for_each(|call| ctx.runner.run(call).map(drop))
        }
        Step::Json { file, entry, .. } => omp::apply(file, entry.as_ref(), ctx.helper),
    }
}

/// Display only, never executed: quotes what a person would need to quote.
fn quote(arg: &str) -> String {
    let plain = !arg.is_empty() && arg.chars().all(|c| c.is_ascii_alphanumeric() || "-_./\\:=@".contains(c));
    if plain {
        arg.to_owned()
    } else {
        format!("\"{}\"", arg.replace('"', "\\\""))
    }
}

fn display_call(call: &Call) -> String {
    let mut shown: Vec<String> = call.env.iter().map(|(k, v)| format!("{k}={}", quote(v))).collect();
    shown.push(quote(&call.program.to_string_lossy()));
    shown.extend(call.args.iter().map(|a| quote(a)));
    shown.join(" ")
}

fn preview(request: &Request, step: &Step, ctx: &Ctx, io: &mut Io) {
    let lang = ctx.lang;
    say(io.out, text::header(lang, request.client.title(), request.scope, request.remove));
    if ctx.env.test_override {
        say(io.out, text::override_notice(lang, &ctx.env.home.to_string_lossy()));
    }
    match step {
        Step::Unchanged(noop) => say(io.out, text::unchanged(lang, *noop)),
        Step::Commands { calls, config, verified, create_dir } => {
            say(io.out, text::config_file(lang, &config.to_string_lossy()));
            if let Some(dir) = create_dir {
                say(io.out, text::creates_dir(lang, &dir.to_string_lossy()));
            }
            if let Some(cwd) = calls.first().and_then(|c| c.cwd.as_ref()) {
                say(io.out, text::working_dir(lang, &cwd.to_string_lossy()));
            }
            for call in calls {
                say(io.out, text::command(lang, &display_call(call)));
            }
            if !verified {
                say(io.out, text::unverified(lang));
            }
        }
        Step::Json { file, entry, change, clears_disabled } => {
            say(io.out, text::config_file(lang, &file.to_string_lossy()));
            if let Some(change) = change {
                let entry = entry.as_ref().map(|e| e.to_string());
                say(io.out, text::json_change(lang, *change, entry.as_deref()));
            }
            if *clears_disabled {
                say(io.out, text::clears_disabled(lang));
            }
        }
    }
    if !request.remove && request.scope == Scope::Project && !matches!(step, Step::Unchanged(_)) {
        say(io.out, text::project_note(lang, request.client));
    }
}

#[cfg(test)]
mod tests {
    use super::runner::fake::Fake;
    use super::*;
    use std::fs;
    use std::io::Cursor;

    const HELPER: &str = "C:\\Kissmark\\kissmark-mcp.exe";

    fn s(args: &[&str]) -> Vec<String> {
        args.iter().map(|a| (*a).to_owned()).collect()
    }

    fn project_dir(dir: &Path) -> String {
        let project = dir.join("proj");
        fs::create_dir_all(&project).unwrap();
        project.to_str().unwrap().to_owned()
    }

    #[test]
    fn parse_accepts_the_documented_forms() {
        assert_eq!(parse(&s(&["--help"])), Ok(None));
        assert_eq!(parse(&s(&["setup", "--yes", "--dry-run"])), Ok(Some(Command::Setup)));
        let Ok(Some(Command::Change(r))) = parse(&s(&["uninstall", "--client", "omp", "--scope", "user", "--profile", "work", "--yes"])) else { panic!() };
        assert!(r.remove && r.yes && !r.dry_run && r.profile.as_deref() == Some("work") && r.project.is_none());
        let abs = std::env::temp_dir();
        let abs = abs.to_str().unwrap();
        let Ok(Some(Command::Change(r))) = parse(&s(&["install", "--dry-run", "--scope", "project", "--project", abs, "--client", "codex"])) else { panic!() };
        assert!(!r.remove && r.dry_run && r.scope == Scope::Project && r.client == Client::Codex);
    }

    #[test]
    fn parse_rejects_everything_else() {
        let abs = std::env::temp_dir();
        let abs = abs.to_str().unwrap();
        for args in [
            vec![],
            vec!["nope"],
            vec!["setup", "--remove"],
            vec!["setup", "--yes", "--yes"],
            vec!["install", "--client", "omp"],
            vec!["install", "--scope", "user"],
            vec!["install", "--client", "omp", "--scope", "everywhere"],
            vec!["install", "--client", "omp", "--scope", "project"],
            vec!["install", "--client", "omp", "--scope", "project", "--project", "relative\\dir"],
            vec!["install", "--client", "omp", "--scope", "user", "--project", abs],
            vec!["install", "--client", "omp", "--client", "codex", "--scope", "user"],
            vec!["install", "--client", "omp", "--scope", "user", "--yes", "--yes"],
            vec!["install", "--client", "omp", "--scope", "user", "--bogus"],
            vec!["install", "--client", "omp", "--scope"],
            vec!["--help", "x"],
        ] {
            assert_eq!(parse(&s(&args)), Err(Failure::InvalidRequest), "{args:?}");
        }
        for (args, failure) in [
            (vec!["install", "--client", "codex", "--scope", "user", "--profile", "work"], Failure::Unsupported),
            (vec!["install", "--client", "omp", "--scope", "project", "--project", abs, "--profile", "work"], Failure::Unsupported),
            (vec!["install", "--client", "cursor", "--scope", "user"], Failure::Unsupported),
            (vec!["install", "--client", "vscode", "--scope", "user"], Failure::Unsupported),
            (vec!["install", "--client", "claude-desktop", "--scope", "user"], Failure::Unsupported),
        ] {
            assert_eq!(parse(&s(&args)), Err(failure), "{args:?}");
        }
    }

    struct Run {
        code: i32,
        out: String,
        err: String,
    }

    fn drive(args: &[&str], env: &Env, fake: &Fake, input: &str) -> Run {
        let ctx = Ctx { env, runner: fake, helper: HELPER, lang: Lang::En };
        let mut stdin = Cursor::new(input.as_bytes().to_vec());
        let (mut out, mut err) = (Vec::new(), Vec::new());
        let code = {
            let mut io = Io { input: &mut stdin, out: &mut out, err: &mut err };
            match parse(&s(args)) {
                Ok(Some(command)) => exec(command, &ctx, &mut io),
                Ok(None) => 0,
                Err(failure) => fail(&mut io, ctx.lang, failure),
            }
        };
        Run { code, out: String::from_utf8(out).unwrap(), err: String::from_utf8(err).unwrap() }
    }

    fn fixture(override_: bool) -> (tempfile::TempDir, Env) {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path().join("home");
        fs::create_dir_all(&home).unwrap();
        let env = Env::fixture(&home, &home, &[], override_);
        (dir, env)
    }

    fn tree(root: &Path) -> Vec<String> {
        let mut found = Vec::new();
        let mut stack = vec![root.to_path_buf()];
        while let Some(dir) = stack.pop() {
            for entry in fs::read_dir(dir).unwrap() {
                let path = entry.unwrap().path();
                found.push(path.strip_prefix(root).unwrap().to_string_lossy().into_owned());
                if path.is_dir() {
                    stack.push(path);
                }
            }
        }
        found.sort();
        found
    }

    #[test]
    fn dry_run_previews_all_six_combinations_and_writes_nothing() {
        let (dir, env) = fixture(true);
        let project = project_dir(dir.path());
        let before = tree(dir.path());
        for client in ["claude-code", "codex", "omp"] {
            for (scope, extra) in [("user", vec![]), ("project", vec!["--project", project.as_str()])] {
                for action in ["install", "uninstall"] {
                    let mut args = vec![action, "--client", client, "--scope", scope, "--dry-run"];
                    args.extend(extra.iter().copied());
                    let fake = Fake::new(&[], vec![]);
                    let run = drive(&args, &env, &fake, "");
                    assert_eq!(run.code, 0, "{args:?}: {}", run.err);
                    assert!(run.out.contains("dry run"), "{args:?}: {}", run.out);
                    assert!(fake.calls.borrow().is_empty(), "no CLI may run under the test override");
                    if action == "install" && client == "omp" {
                        assert!(run.out.contains("kissmark-mcp.exe"), "{}", run.out);
                    }
                }
            }
        }
        assert_eq!(tree(dir.path()), before);
    }

    #[test]
    fn omp_install_asks_then_writes_and_uninstall_removes() {
        let (dir, env) = fixture(true);
        let fake = Fake::new(&[], vec![]);
        let cancelled = drive(&["install", "--client", "omp", "--scope", "user"], &env, &fake, "no\n");
        assert_eq!(cancelled.code, 2);
        assert!(!env.home.join(".omp").exists());
        let eof = drive(&["install", "--client", "omp", "--scope", "user"], &env, &fake, "");
        assert_eq!(eof.code, 2);
        let done = drive(&["install", "--client", "omp", "--scope", "user"], &env, &fake, "yes\r\n");
        assert_eq!(done.code, 0, "{}", done.err);
        let file = env.home.join(".omp").join("agent").join("mcp.json");
        assert!(fs::read_to_string(&file).unwrap().contains("KISSMARK_CLIENT_ID"));
        let again = drive(&["install", "--client", "omp", "--scope", "user"], &env, &fake, "");
        assert_eq!(again.code, 0);
        assert!(again.out.contains("Already registered"), "no prompt when nothing changes: {}", again.out);
        let removed = drive(&["uninstall", "--client", "omp", "--scope", "user", "--yes"], &env, &fake, "");
        assert_eq!(removed.code, 0, "{}", removed.err);
        assert!(!fs::read_to_string(&file).unwrap().contains("kissmark"));
        drop(dir);
    }

    #[test]
    fn test_override_refuses_native_mutation_but_not_preview() {
        let (_dir, env) = fixture(true);
        let fake = Fake::new(&[], vec![]);
        for client in ["claude-code", "codex"] {
            let run = drive(&["install", "--client", client, "--scope", "user", "--yes"], &env, &fake, "");
            assert_eq!(run.code, 1);
            assert!(run.err.contains("test_override_native_cli"), "{}", run.err);
        }
        assert!(fake.calls.borrow().is_empty());
    }

    #[test]
    fn native_install_runs_the_clients_own_cli_after_approval() {
        let (_dir, env) = fixture(false);
        let fake = Fake::new(&["codex"], vec![
            Err(Failure::ClientFailed), Ok(b"[]".to_vec()),
            Err(Failure::ClientFailed), Ok(b"[]".to_vec()),
            Ok(Vec::new()),
        ]);
        let run = drive(&["install", "--client", "codex", "--scope", "user"], &env, &fake, "yes\n");
        assert_eq!(run.code, 0, "{}", run.err);
        let calls = fake.calls.borrow();
        assert_eq!(calls.len(), 5);
        assert_eq!(&calls[4].args[..3], ["mcp", "add", "kissmark"]);
        assert!(run.out.contains("mcp add kissmark"), "{}", run.out);
    }

    #[test]
    fn codex_refuses_install_if_a_foreign_entry_appears_during_confirmation() {
        let (_dir, env) = fixture(false);
        let foreign = br#"{"transport":{"command":"C:\\other\\mcp.exe"}}"#.to_vec();
        let fake = Fake::new(&["codex"], vec![Err(Failure::ClientFailed), Ok(b"[]".to_vec()), Ok(foreign)]);
        let run = drive(&["install", "--client", "codex", "--scope", "user"], &env, &fake, "yes\n");
        assert_eq!(run.code, 1);
        assert!(run.err.contains("name_in_use"));
        assert!(fake.calls.borrow().iter().all(|call| matches!(call.args[1].as_str(), "get" | "list")));
    }

    #[test]
    fn failures_print_only_the_code_and_a_hint() {
        let (_dir, env) = fixture(false);
        let fake = Fake::new(&[], vec![]);
        let run = drive(&["install", "--client", "codex", "--scope", "user", "--yes"], &env, &fake, "");
        assert_eq!(run.code, 1);
        assert!(run.err.starts_with("kissmark-mcp: client_not_found\n"), "{}", run.err);
        let run = drive(&["install", "--client", "omp", "--scope", "project", "--project", "C:\\no\\such\\dir-xyz", "--yes"], &env, &fake, "");
        assert!(run.err.starts_with("kissmark-mcp: invalid_request"), "{}", run.err);
    }

    #[test]
    fn setup_is_read_only() {
        let (dir, env) = fixture(true);
        let app_dir = dir.path().join("Kissmark");
        fs::create_dir_all(&app_dir).unwrap();
        fs::write(app_dir.join("kissmark.exe"), b"MZ").unwrap();
        let helper = app_dir.join("kissmark-mcp.exe");
        fs::write(&helper, b"MZ").unwrap();
        let fake = Fake::new(&[], vec![]);
        let helper = helper.to_str().unwrap();
        let ctx = Ctx { env: &env, runner: &fake, helper, lang: Lang::En };
        let before = tree(dir.path());
        let (mut out, mut err) = (Vec::new(), Vec::new());
        let code = {
            let mut stdin = Cursor::new(Vec::new());
            let mut io = Io { input: &mut stdin, out: &mut out, err: &mut err };
            exec(Command::Setup, &ctx, &mut io)
        };
        assert_eq!(code, 0, "{}", String::from_utf8_lossy(&err));
        assert!(String::from_utf8(out).unwrap().contains(helper));
        assert_eq!(tree(dir.path()), before);
    }
}
