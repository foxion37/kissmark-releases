//! App-local discovery of installed Claude Code, Codex and OMP and their live sessions (T19H2).
//!
//! Port of the Mac `ClientDiscovery` for the clients that have a CLI on Windows, run on demand
//! (`scan()` from `spawn_blocking`), never in the background. Discovery is not installation, registration
//! or a connection: it only reports what the clients' own metadata commands say.
//!
//! Sources, each checked on 2026-12-07 and not pinned to a version:
//! - Claude Code: `claude agents --json` prints a JSON array, `--all` is not used
//!   (<https://code.claude.com/docs/en/agent-view#list-sessions-as-json>). Agent view is a research
//!   preview, so `claude agents --help` must still advertise `--json` before the list is asked for.
//! - OMP: `omp collab list --json` prints `{"version":1,"hosts":[...]}`, metadata only, with a named
//!   pipe registry on Windows (<https://github.com/can1357/oh-my-pi/blob/main/docs/collab.md>).
//! - Codex: the documented way to read loaded threads is `thread/loaded/list` on a Unix socket
//!   (<https://developers.openai.com/codex/app-server>). No Windows endpoint of an already running Codex
//!   is documented (TCP WebSocket is "experimental and unsupported" and only exists if the user started it),
//!   so an installed `codex` reports `unsupported`, a missing one `unavailable`.
//!
//! Only fixed argument vectors run: no shell string, no console window, no stdin, stderr discarded, a
//! per-provider time budget and an output cap. Raw output is parsed and dropped; the result below carries an
//! allowlist and nothing else (no cwd, name, title, model, URL, config or credentials).
//!
//! Exported JSON (camelCase; one entry per client, sorted `claude-code`, `codex`, `omp`):
//! ```text
//! ProviderOutcome = {
//!   "client":    "claude-code" | "codex" | "omp",
//!   "status":    "available" | "unsupported" | "unavailable" | "failed",
//!   "reason":    "unavailable" | "unsafeEndpoint" | "malformed" | "oversized" | "timeout"
//!                | "unsupported" | "clientFailed" | "accessDenied"      // absent when available
//!   "installed": boolean,                                               // an executable was found
//!   "sessions":  [{ "instance": string, "session"?: string }]          // live, sorted by instance
//! }
//! ```
//! `instance` is `process:<pid>:<startedAt>` for Claude Code and `<instanceId>:<generation>` for OMP.
//! `status` follows `reason`: `unsupported`→unsupported, `unavailable`→unavailable, anything else→failed.
//! A running session is not an MCP connection; only a fresh ping response from the helper is.

use serde::Serialize;
use serde_json::Value;
use std::io::{self, Read};
use std::os::windows::{io::{AsRawHandle, FromRawHandle, OwnedHandle}, process::CommandExt};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};
use windows_sys::Win32::{
    Foundation::{HANDLE, INVALID_HANDLE_VALUE},
    System::{
        Diagnostics::ToolHelp::{CreateToolhelp32Snapshot, Thread32First, Thread32Next, TH32CS_SNAPTHREAD, THREADENTRY32},
        JobObjects::{AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation, SetInformationJobObject, TerminateJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE},
        Threading::{OpenThread, ResumeThread, CREATE_NO_WINDOW, CREATE_SUSPENDED, THREAD_SUSPEND_RESUME},
    },
};

#[path = "registration/lookup.rs"]
mod lookup;

/// Same budget as the Mac `ConnectionProtocol.providerTimeout`; help and list share it.
const PROVIDER_TIMEOUT: Duration = Duration::from_secs(10);
const HELP_TIMEOUT: Duration = Duration::from_secs(5);
const MAX_OUTPUT: usize = 4 * 1024 * 1024;
const MAX_ROWS: usize = 1000;
const MAX_SESSIONS: usize = 200;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
pub(crate) enum Client {
    #[serde(rename = "claude-code")]
    ClaudeCode,
    #[serde(rename = "codex")]
    Codex,
    #[serde(rename = "omp")]
    Omp,
}

const CLIENTS: [Client; 3] = [Client::ClaudeCode, Client::Codex, Client::Omp];

impl Client {
    fn executable(self) -> &'static str {
        match self {
            Client::ClaudeCode => "claude",
            Client::Codex => "codex",
            Client::Omp => "omp",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Status {
    Available,
    Unsupported,
    Unavailable,
    Failed,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Reason {
    Unavailable,
    UnsafeEndpoint,
    Malformed,
    Oversized,
    Timeout,
    Unsupported,
    ClientFailed,
    AccessDenied,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub(crate) struct Session {
    pub(crate) instance: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) session: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub(crate) struct ProviderOutcome {
    pub(crate) client: Client,
    pub(crate) status: Status,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) reason: Option<Reason>,
    pub(crate) installed: bool,
    pub(crate) sessions: Vec<Session>,
}

impl ProviderOutcome {
    fn new(client: Client, installed: bool, result: Result<Vec<Session>, Reason>) -> Self {
        match result {
            Ok(sessions) => ProviderOutcome { client, status: Status::Available, reason: None, installed, sessions },
            Err(reason) => {
                let status = match reason {
                    Reason::Unsupported => Status::Unsupported,
                    Reason::Unavailable => Status::Unavailable,
                    _ => Status::Failed,
                };
                ProviderOutcome { client, status, reason: Some(reason), installed, sessions: Vec::new() }
            }
        }
    }
}

/// Everything that touches the machine, so the providers can be driven by fixtures.
trait Cli: Sync {
    fn find(&self, name: &str) -> Option<PathBuf>;
    /// Child stdout of a command that exited 0 within `timeout`.
    fn run(&self, program: &Path, args: &[&str], timeout: Duration) -> Result<Vec<u8>, Reason>;
}

struct System;

impl Cli for System {
    fn find(&self, name: &str) -> Option<PathBuf> {
        let home = std::env::var_os("USERPROFILE").map(PathBuf::from).filter(|p| p.is_absolute())?;
        let roaming = std::env::var_os("APPDATA")
            .map(PathBuf::from)
            .filter(|p| p.is_absolute())
            .unwrap_or_else(|| home.join("AppData").join("Roaming"));
        lookup::find_executable(name, std::env::var_os("PATH").unwrap_or_default(), &home, &roaming)
    }

    fn run(&self, program: &Path, args: &[&str], timeout: Duration) -> Result<Vec<u8>, Reason> {
        run_bounded(program, args, &[], timeout, MAX_OUTPUT)
    }
}

/// The three providers, probed in parallel. Always one outcome per client.
pub(crate) fn scan() -> Vec<ProviderOutcome> {
    scan_with(&System)
}

fn scan_with(cli: &dyn Cli) -> Vec<ProviderOutcome> {
    std::thread::scope(|scope| {
        let jobs = CLIENTS.map(|client| (client, scope.spawn(move || discover(client, cli))));
        jobs.map(|(client, job)| {
            job.join().unwrap_or_else(|_| ProviderOutcome::new(client, false, Err(Reason::ClientFailed)))
        })
        .to_vec()
    })
}

fn discover(client: Client, cli: &dyn Cli) -> ProviderOutcome {
    let Some(program) = cli.find(client.executable()) else {
        return ProviderOutcome::new(client, false, Err(Reason::Unavailable));
    };
    let result = match client {
        Client::Codex => Err(Reason::Unsupported),
        _ => list(client, cli, &program),
    };
    ProviderOutcome::new(client, true, result)
}

fn list(client: Client, cli: &dyn Cli, program: &Path) -> Result<Vec<Session>, Reason> {
    let (help, list, word): (&[&str], &[&str], &str) = match client {
        Client::ClaudeCode => (&["agents", "--help"][..], &["agents", "--json"][..], "agents"),
        _ => (&["collab", "list", "--help"][..], &["collab", "list", "--json"][..], "collab"),
    };
    let deadline = Instant::now() + PROVIDER_TIMEOUT;
    let step = |args: &[&str], cap: Duration| {
        let left = deadline.saturating_duration_since(Instant::now());
        if left.is_zero() { Err(Reason::Timeout) } else { cli.run(program, args, left.min(cap)) }
    };
    let text = String::from_utf8_lossy(&step(help, HELP_TIMEOUT)?).into_owned();
    // An older client has no machine-readable list; asking anyway could open its interactive UI.
    if !(text.contains("--json") && text.contains(word)) {
        return Err(Reason::Unsupported);
    }
    parse(client, &step(list, PROVIDER_TIMEOUT)?)
}

fn parse(client: Client, data: &[u8]) -> Result<Vec<Session>, Reason> {
    if data.len() > MAX_OUTPUT {
        return Err(Reason::Oversized);
    }
    let object: Value = serde_json::from_slice(data).map_err(|_| Reason::Malformed)?;
    let claude = client == Client::ClaudeCode;
    let rows = match client {
        Client::ClaudeCode => object.as_array().ok_or(Reason::Malformed)?,
        Client::Omp => object
            .as_object()
            .filter(|o| o.get("version").and_then(Value::as_u64) == Some(1))
            .and_then(|o| o.get("hosts"))
            .and_then(Value::as_array)
            .ok_or(Reason::Unsupported)?,
        Client::Codex => return Err(Reason::Unsupported),
    };
    if rows.len() > MAX_ROWS {
        return Err(Reason::Oversized);
    }
    let mut sessions: Vec<Session> = Vec::new();
    for row in rows {
        let row = row.as_object().ok_or(Reason::Malformed)?;
        let pid = row.get("pid").and_then(Value::as_u64).filter(|pid| *pid > 0);
        let instance = if claude {
            // An exited background entry has no live process.
            let Some(pid) = pid else { continue };
            let started = row.get("startedAt").and_then(Value::as_f64).filter(|s| s.is_finite() && *s > 0.0);
            let status = row.get("status").and_then(Value::as_str).filter(|s| ["busy", "waiting", "idle"].contains(s));
            let kind = row.get("kind").and_then(Value::as_str).filter(|s| ["interactive", "background"].contains(s));
            match (started, status, kind) {
                (Some(started), Some(_), Some(_)) => format!("process:{pid}:{started}"),
                _ => return Err(Reason::Malformed),
            }
        } else {
            let id = row.get("instanceId").and_then(Value::as_str).filter(|s| !s.is_empty() && s.len() <= 64);
            let generation = row.get("generation").and_then(Value::as_u64).filter(|g| *g >= 1);
            match (pid, id, generation) {
                (Some(_), Some(id), Some(generation)) => format!("{id}:{generation}"),
                _ => return Err(Reason::Malformed),
            }
        };
        if sessions.len() >= MAX_SESSIONS {
            return Err(Reason::Oversized);
        }
        let session = match row.get("sessionId").and_then(Value::as_str) {
            Some(s) if s.is_empty() || s.len() > 256 => return Err(Reason::Malformed),
            other => other.map(str::to_owned),
        };
        if !sessions.iter().any(|s| s.instance == instance) {
            sessions.push(Session { instance, session });
        }
    }
    sessions.sort_by(|a, b| a.instance.cmp(&b.instance));
    Ok(sessions)
}

/// cmd.exe still interprets these inside a `.cmd` / `.bat` shim path after std's escaping.
fn shim_unsafe(program: &Path) -> bool {
    let shim = program.extension().is_some_and(|e| e.eq_ignore_ascii_case("cmd") || e.eq_ignore_ascii_case("bat"));
    shim && program.to_str().is_none_or(|p| p.chars().any(|c| c.is_control() || "%^&|<>!\"".contains(c)))
}

fn own_handle(raw: HANDLE) -> io::Result<OwnedHandle> {
    if raw.is_null() || raw == INVALID_HANDLE_VALUE { return Err(io::Error::last_os_error()); }
    Ok(unsafe { OwnedHandle::from_raw_handle(raw) })
}

fn resume_primary_thread(pid: u32) -> io::Result<()> {
    let snapshot = own_handle(unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPTHREAD, 0) })?;
    let mut entry = THREADENTRY32 { dwSize: size_of::<THREADENTRY32>() as u32, ..unsafe { std::mem::zeroed() } };
    let mut found = unsafe { Thread32First(snapshot.as_raw_handle(), &mut entry) };
    while found != 0 {
        if entry.th32OwnerProcessID == pid {
            let thread = own_handle(unsafe { OpenThread(THREAD_SUSPEND_RESUME, 0, entry.th32ThreadID) })?;
            if unsafe { ResumeThread(thread.as_raw_handle()) } == u32::MAX {
                return Err(io::Error::last_os_error());
            }
            return Ok(());
        }
        found = unsafe { Thread32Next(snapshot.as_raw_handle(), &mut entry) };
    }
    Err(io::Error::last_os_error())
}

fn spawn_query(command: &mut Command) -> Result<(Child, OwnedHandle), Reason> {
    let job = own_handle(unsafe { CreateJobObjectW(std::ptr::null(), std::ptr::null()) })
        .map_err(|_| Reason::ClientFailed)?;
    let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = unsafe { std::mem::zeroed() };
    limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    let configured = unsafe { SetInformationJobObject(
        job.as_raw_handle(), JobObjectExtendedLimitInformation,
        std::ptr::from_ref(&limits).cast(), size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
    ) };
    if configured == 0 { return Err(Reason::ClientFailed); }

    // A script shim can start the actual client immediately. Keep it suspended until job assignment.
    let mut child = command.creation_flags(CREATE_NO_WINDOW | CREATE_SUSPENDED).spawn().map_err(|error| {
        if error.kind() == io::ErrorKind::PermissionDenied { Reason::AccessDenied } else { Reason::Unavailable }
    })?;
    let assigned = unsafe { AssignProcessToJobObject(job.as_raw_handle(), child.as_raw_handle()) };
    if assigned == 0 || resume_primary_thread(child.id()).is_err() {
        let _ = child.kill();
        let _ = child.wait();
        return Err(Reason::ClientFailed);
    }
    Ok((child, job))
}

/// Child configuration without any process or global state: cwd and PATH come from the validated absolute
/// executable directory, PATH keeps only absolute inherited entries (no relative, drive-relative `C:x`,
/// rooted `\x` or empty ones). Caller `env` is applied first so it cannot override the sanitized values.
fn configure(
    program: &Path,
    args: &[&str],
    env: &[(&str, &str)],
    inherited_path: Option<&std::ffi::OsStr>,
) -> Result<Command, Reason> {
    let dir = program.parent().filter(|d| d.is_absolute()).ok_or(Reason::Unavailable)?;
    let inherited = inherited_path.unwrap_or_default();
    let entries = std::iter::once(dir.to_path_buf())
        .chain(std::env::split_paths(inherited).filter(|p| p.is_absolute()));
    let path = std::env::join_paths(entries).map_err(|_| Reason::ClientFailed)?;
    let mut command = Command::new(program);
    command.args(args).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null());
    for (key, value) in env {
        command.env(key, value);
    }
    // Node-based shims find their runtime next to themselves.
    command.env("PATH", path).env("NoDefaultCurrentDirectoryInExePath", "1").current_dir(dir);
    Ok(command)
}

/// Spawns `program` without a console window and returns its stdout if it exits 0 within `timeout` and
/// writes at most `max` bytes. Its process tree is stopped on timeout or overflow.
fn run_bounded(
    program: &Path,
    args: &[&str],
    env: &[(&str, &str)],
    timeout: Duration,
    max: usize,
) -> Result<Vec<u8>, Reason> {
    if shim_unsafe(program) {
        return Err(Reason::UnsafeEndpoint);
    }
    let mut command = configure(program, args, env, std::env::var_os("PATH").as_deref())?;
    let deadline = Instant::now() + timeout;
    let (mut child, job) = spawn_query(&mut command)?;
    let stdout = child.stdout.take().ok_or(Reason::ClientFailed)?;
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let mut data = Vec::new();
        let result = stdout.take(max as u64 + 1).read_to_end(&mut data).map(|_| data);
        let _ = tx.send(result);
    });
    let kill = |child: &mut std::process::Child, reason| {
        if unsafe { TerminateJobObject(job.as_raw_handle(), 1) } == 0 {
            let _ = child.kill();
        }
        let _ = child.wait();
        Err(reason)
    };
    let data = match rx.recv_timeout(deadline.saturating_duration_since(Instant::now())) {
        Ok(Ok(data)) if data.len() > max => return kill(&mut child, Reason::Oversized),
        Ok(Ok(data)) => data,
        Err(std::sync::mpsc::RecvTimeoutError::Timeout) => return kill(&mut child, Reason::Timeout),
        Ok(Err(_)) | Err(_) => return kill(&mut child, Reason::ClientFailed),
    };
    loop {
        match child.try_wait() {
            Ok(Some(status)) if status.success() => return Ok(data),
            Ok(Some(_)) => return Err(Reason::ClientFailed),
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(10)),
            Ok(None) => return kill(&mut child, Reason::Timeout),
            Err(_) => return kill(&mut child, Reason::ClientFailed),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;

    const CLAUDE_LIST: &str = r#"[
        {"cwd":"C:\\secret\\project","kind":"background","startedAt":1780000000000,"id":"ab12","state":"working",
         "pid":4242,"status":"busy","sessionId":"6b1a4f0e-0000-4000-8000-000000000001","name":"private conversation title"},
        {"cwd":"D:\\x","kind":"interactive","startedAt":1780000001000.5,"pid":77,"status":"idle"},
        {"cwd":"D:\\x","kind":"background","startedAt":1779999999999,"id":"cd34","state":"done"},
        {"cwd":"C:\\secret\\project","kind":"background","startedAt":1780000000000,"pid":4242,"status":"busy","kind":"background"}
    ]"#;

    const OMP_LIST: &str = r#"{"version":1,"hosts":[
        {"instanceId":"i-b","generation":2,"pid":900,"sessionId":"s-2","name":"private","cwd":"C:\\x","model":"m","url":"https://secret"},
        {"instanceId":"i-a","generation":1,"pid":800,"busy":null}
    ]}"#;

    struct Fake {
        found: &'static [&'static str],
        reply: Box<dyn Fn(&str, &[&str]) -> Result<Vec<u8>, Reason> + Sync>,
        calls: Mutex<Vec<(String, Vec<String>)>>,
    }

    impl Fake {
        fn new(
            found: &'static [&'static str],
            reply: impl Fn(&str, &[&str]) -> Result<Vec<u8>, Reason> + Sync + 'static,
        ) -> Fake {
            Fake { found, reply: Box::new(reply), calls: Mutex::new(Vec::new()) }
        }

        fn calls(&self, program: &str) -> Vec<Vec<String>> {
            let calls = self.calls.lock().unwrap();
            calls.iter().filter(|(p, _)| p == program).map(|(_, a)| a.clone()).collect()
        }
    }

    impl Cli for Fake {
        fn find(&self, name: &str) -> Option<PathBuf> {
            self.found.contains(&name).then(|| PathBuf::from(format!("C:\\bin\\{name}.exe")))
        }

        fn run(&self, program: &Path, args: &[&str], _: Duration) -> Result<Vec<u8>, Reason> {
            let name = program.file_stem().unwrap().to_str().unwrap().to_owned();
            self.calls.lock().unwrap().push((name.clone(), args.iter().map(|a| (*a).to_owned()).collect()));
            (self.reply)(&name, args)
        }
    }

    fn installed_cli() -> Fake {
        Fake::new(&["claude", "codex", "omp"], |program, args| match (program, args.last().copied()) {
            ("claude", Some("--help")) => Ok(b"Usage: claude agents [options]\n  --json  Print sessions as JSON".to_vec()),
            ("claude", Some("--json")) => Ok(CLAUDE_LIST.as_bytes().to_vec()),
            ("omp", Some("--help")) => Ok(b"omp collab list\n  --json".to_vec()),
            ("omp", Some("--json")) => Ok(OMP_LIST.as_bytes().to_vec()),
            _ => Err(Reason::ClientFailed),
        })
    }

    fn session(instance: &str, id: Option<&str>) -> Session {
        Session { instance: instance.to_owned(), session: id.map(str::to_owned) }
    }

    #[test]
    fn claude_lists_live_processes_only_with_fixed_arguments() {
        let cli = installed_cli();
        let outcome = discover(Client::ClaudeCode, &cli);
        assert_eq!(outcome.status, Status::Available);
        assert!(outcome.installed);
        // The exited entry (no pid) is skipped and the repeated process is listed once.
        assert_eq!(
            outcome.sessions,
            [
                session("process:4242:1780000000000", Some("6b1a4f0e-0000-4000-8000-000000000001")),
                session("process:77:1780000001000.5", None),
            ]
        );
        assert_eq!(cli.calls("claude"), [["agents", "--help"], ["agents", "--json"]]);
    }

    #[test]
    fn omp_lists_hosts_sorted_with_fixed_arguments() {
        let cli = installed_cli();
        let outcome = discover(Client::Omp, &cli);
        assert_eq!(outcome.status, Status::Available);
        assert_eq!(outcome.sessions, [session("i-a:1", None), session("i-b:2", Some("s-2"))]);
        assert_eq!(cli.calls("omp"), [["collab", "list", "--help"], ["collab", "list", "--json"]]);
    }

    #[test]
    fn output_is_an_allowlist() {
        let json = serde_json::to_string(&scan_with(&installed_cli())).unwrap();
        for leaked in ["secret", "private", "cwd", "name", "model", "url", "state"] {
            assert!(!json.contains(leaked), "{leaked}: {json}");
        }
        assert_eq!(
            json,
            concat!(
                r#"[{"client":"claude-code","status":"available","installed":true,"sessions":["#,
                r#"{"instance":"process:4242:1780000000000","session":"6b1a4f0e-0000-4000-8000-000000000001"},"#,
                r#"{"instance":"process:77:1780000001000.5"}]},"#,
                r#"{"client":"codex","status":"unsupported","reason":"unsupported","installed":true,"sessions":[]},"#,
                r#"{"client":"omp","status":"available","installed":true,"sessions":["#,
                r#"{"instance":"i-a:1"},{"instance":"i-b:2","session":"s-2"}]}]"#
            )
        );
    }

    #[test]
    fn codex_without_a_documented_windows_endpoint_is_unsupported_not_missing() {
        let cli = Fake::new(&["codex"], |_, _| panic!("codex must not be run"));
        let outcome = discover(Client::Codex, &cli);
        assert_eq!((outcome.status, outcome.reason, outcome.installed), (Status::Unsupported, Some(Reason::Unsupported), true));
        assert!(outcome.sessions.is_empty());
        let none = Fake::new(&[], |_, _| panic!("nothing to run"));
        let outcome = discover(Client::Codex, &none);
        assert_eq!((outcome.status, outcome.reason, outcome.installed), (Status::Unavailable, Some(Reason::Unavailable), false));
    }

    #[test]
    fn missing_clients_are_unavailable_and_never_run() {
        let cli = Fake::new(&[], |_, _| panic!("nothing to run"));
        let all = scan_with(&cli);
        assert_eq!(all.iter().map(|o| o.client).collect::<Vec<_>>(), CLIENTS);
        assert!(all.iter().all(|o| o.status == Status::Unavailable && !o.installed && o.sessions.is_empty()));
    }

    #[test]
    fn a_client_without_json_listing_is_unsupported_and_the_list_is_never_asked() {
        let cli = Fake::new(&["claude", "omp"], |program, _| match program {
            "claude" => Ok(b"Usage: claude agents  List configured agents".to_vec()),
            _ => Ok(b"omp collab list --json".to_vec()),
        });
        let claude = discover(Client::ClaudeCode, &cli);
        assert_eq!((claude.status, claude.reason, claude.installed), (Status::Unsupported, Some(Reason::Unsupported), true));
        assert_eq!(cli.calls("claude"), [["agents", "--help"]]);
        // Help that names `--json` but not the command is not a Collab client either.
        let cli = Fake::new(&["omp"], |_, _| Ok(b"usage --json".to_vec()));
        assert_eq!(discover(Client::Omp, &cli).status, Status::Unsupported);
    }

    #[test]
    fn command_failures_keep_their_reason() {
        for (failure, status) in [
            (Reason::Timeout, Status::Failed),
            (Reason::ClientFailed, Status::Failed),
            (Reason::AccessDenied, Status::Failed),
            (Reason::UnsafeEndpoint, Status::Failed),
            (Reason::Unavailable, Status::Unavailable),
        ] {
            let cli = Fake::new(&["claude"], move |_, _| Err(failure));
            let outcome = discover(Client::ClaudeCode, &cli);
            assert_eq!((outcome.status, outcome.reason, outcome.installed), (status, Some(failure), true));
        }
        // A list that times out after a good help is still a timeout, with no partial sessions.
        let cli = Fake::new(&["omp"], |_, args| match args.last().copied() {
            Some("--help") => Ok(b"collab list --json".to_vec()),
            _ => Err(Reason::Timeout),
        });
        let outcome = discover(Client::Omp, &cli);
        assert_eq!((outcome.status, outcome.reason), (Status::Failed, Some(Reason::Timeout)));
        assert!(outcome.sessions.is_empty());
    }

    #[test]
    fn claude_rows_are_validated() {
        let ok = |json: &str| parse(Client::ClaudeCode, json.as_bytes());
        assert_eq!(ok("[]"), Ok(vec![]));
        assert_eq!(ok(r#"[{"kind":"background","startedAt":1,"state":"done"}]"#), Ok(vec![]));
        let live = |extra: &str| format!(r#"[{{"pid":5,"startedAt":9,"status":"idle","kind":"interactive"{extra}}}]"#);
        assert_eq!(ok(&live("")).unwrap(), [session("process:5:9", None)]);
        assert_eq!(ok(&live(r#","sessionId":"""#)), Err(Reason::Malformed));
        assert_eq!(ok(&live(&format!(r#","sessionId":"{}""#, "x".repeat(257)))), Err(Reason::Malformed));
        for bad in [
            r#"{"pid":5}"#,
            r#"[7]"#,
            r#"[{"pid":5,"startedAt":9,"status":"dead","kind":"interactive"}]"#,
            r#"[{"pid":5,"startedAt":9,"status":"idle","kind":"remote"}]"#,
            r#"[{"pid":5,"startedAt":0,"status":"idle","kind":"interactive"}]"#,
            r#"[{"pid":5,"status":"idle","kind":"interactive"}]"#,
            "not json",
        ] {
            assert_eq!(ok(bad), Err(Reason::Malformed), "{bad}");
        }
        let many = format!("[{}]", vec!["{}"; 1001].join(","));
        assert_eq!(ok(&many), Err(Reason::Oversized));
        let live_rows = (1..=201)
            .map(|pid| format!(r#"{{"pid":{pid},"startedAt":9,"status":"idle","kind":"interactive"}}"#))
            .collect::<Vec<_>>()
            .join(",");
        assert_eq!(ok(&format!("[{live_rows}]")), Err(Reason::Oversized));
        assert_eq!(parse(Client::ClaudeCode, &vec![b' '; MAX_OUTPUT + 1]), Err(Reason::Oversized));
    }

    #[test]
    fn omp_envelope_and_rows_are_validated() {
        let ok = |json: &str| parse(Client::Omp, json.as_bytes());
        assert_eq!(ok(r#"{"version":1,"hosts":[]}"#), Ok(vec![]));
        // A different envelope is a client we do not know, not damaged output.
        for unknown in [r#"{"version":2,"hosts":[]}"#, r#"{"hosts":[]}"#, r#"{"version":1}"#, r#"[]"#] {
            assert_eq!(ok(unknown), Err(Reason::Unsupported), "{unknown}");
        }
        let host = |row: &str| format!(r#"{{"version":1,"hosts":[{row}]}}"#);
        for bad in [
            r#"{"instanceId":"a","generation":1}"#,
            r#"{"instanceId":"a","generation":0,"pid":1}"#,
            r#"{"instanceId":"","generation":1,"pid":1}"#,
            r#"{"generation":1,"pid":1}"#,
            r#"{"instanceId":"a","pid":1}"#,
            r#"{"instanceId":"a","generation":1,"pid":0}"#,
        ] {
            assert_eq!(ok(&host(bad)), Err(Reason::Malformed), "{bad}");
        }
        let long = format!(r#"{{"instanceId":"{}","generation":1,"pid":1}}"#, "i".repeat(65));
        assert_eq!(ok(&host(&long)), Err(Reason::Malformed));
        assert_eq!(parse(Client::Codex, b"[]"), Err(Reason::Unsupported));
    }

    #[test]
    fn shims_with_cmd_metacharacters_are_never_spawned() {
        for bad in ["C:\\a&b\\omp.cmd", "C:\\100%\\omp.bat", "C:\\a^b\\claude.CMD"] {
            assert!(shim_unsafe(Path::new(bad)), "{bad}");
            assert_eq!(run_bounded(Path::new(bad), &[], &[], Duration::from_secs(1), 10), Err(Reason::UnsafeEndpoint));
        }
        // A real executable path is not a shim, whatever it contains.
        assert!(!shim_unsafe(Path::new("C:\\a&b\\omp.exe")));
        assert!(!shim_unsafe(Path::new("C:\\Users\\Jane Doe\\AppData\\Roaming\\npm\\codex.cmd")));
        assert_eq!(
            run_bounded(Path::new("Z:\\nonexistent\\omp.exe"), &[], &[], Duration::from_secs(1), 10),
            Err(Reason::Unavailable)
        );
    }

    const ROLE: &str = "KISSMARK_DISCOVERY_TEST_ROLE";
    const DESCENDANT_PID_FILE: &str = "KISSMARK_DISCOVERY_DESCENDANT_PID_FILE";
    const FIXTURE_TEST: &str = "discovery::tests::fixture_child";
    const MARKER: &str = "kissmark-discovery-test-marker";

    /// Also its own fixture: `run_bounded` starts this test binary as the client. Without `ROLE` it does nothing.
    #[test]
    fn fixture_child() {
        use std::io::Write;
        match std::env::var(ROLE).as_deref() {
            Ok("echo") => println!("{MARKER}"),
            Ok("flood") => {
                let mut out = std::io::stdout().lock();
                for _ in 0..16 {
                    let _ = out.write_all(&[b'x'; 8192]);
                }
            }
            Ok("sleep") => std::thread::sleep(Duration::from_secs(20)),
            Ok("wrapper") => {
                let mut descendant = Command::new(std::env::current_exe().unwrap());
                let child = descendant.args([FIXTURE_TEST, "--exact", "--nocapture"])
                    .env(ROLE, "sleep").stdin(Stdio::null()).spawn().unwrap();
                std::fs::write(std::env::var_os(DESCENDANT_PID_FILE).unwrap(), child.id().to_string()).unwrap();
            }
            Ok("fail") => std::process::exit(3),
            Ok("cwd") => println!("{MARKER}={}", std::env::current_dir().unwrap().display()),
            _ => {}
        }
    }

    fn run_fixture(role: &str, timeout: Duration, max: usize) -> Result<Vec<u8>, Reason> {
        let args = [FIXTURE_TEST, "--exact", "--nocapture"];
        let exe = std::env::current_exe().unwrap();
        run_bounded(&exe, &args, &[(ROLE, role)], timeout, max)
    }

    #[test]
    fn subprocess_is_bounded_in_time_size_and_status() {
        let generous = Duration::from_secs(30);
        let out = run_fixture("echo", generous, MAX_OUTPUT).unwrap();
        assert!(String::from_utf8_lossy(&out).contains(MARKER));
        let started = Instant::now();
        assert_eq!(run_fixture("sleep", Duration::from_millis(600), MAX_OUTPUT), Err(Reason::Timeout));
        assert!(started.elapsed() < Duration::from_secs(15), "the child was not killed");
        assert_eq!(run_fixture("flood", generous, 1024), Err(Reason::Oversized));
        assert_eq!(run_fixture("fail", generous, MAX_OUTPUT), Err(Reason::ClientFailed));
    }

    #[test]
    fn child_runs_in_the_executable_directory() {
        let exe = std::env::current_exe().unwrap();
        let out = run_fixture("cwd", Duration::from_secs(30), MAX_OUTPUT).unwrap();
        let printed = String::from_utf8_lossy(&out);
        let dir = exe.parent().unwrap().to_string_lossy().into_owned();
        assert!(
            printed.lines().filter_map(|line| line.split_once(&format!("{MARKER}=")).map(|(_, path)| path))
                .any(|path| path.trim_start_matches(r"\\?\").eq_ignore_ascii_case(dir.trim_start_matches(r"\\?\"))),
            "{printed}"
        );
    }

    #[test]
    fn child_path_is_the_executable_directory_plus_absolute_entries_only() {
        let program = Path::new(r"C:\clients\bin\omp.exe");
        let inherited = std::ffi::OsString::from(r"C:\Windows;;rel\bin;.;C:drive;\rooted;D:\tools");
        let command = configure(program, &["x"], &[("PATH", "evil"), ("NoDefaultCurrentDirectoryInExePath", "0")], Some(&inherited)).unwrap();
        assert_eq!(command.get_current_dir(), Some(Path::new(r"C:\clients\bin")));
        let value = |key: &str| command.get_envs().find(|(k, _)| k.eq_ignore_ascii_case(key)).and_then(|(_, v)| v.map(|v| v.to_owned())).unwrap();
        let path: Vec<PathBuf> = std::env::split_paths(&value("PATH")).collect();
        assert_eq!(path, [r"C:\clients\bin", r"C:\Windows", r"D:\tools"].map(PathBuf::from));
        assert_eq!(value("NoDefaultCurrentDirectoryInExePath"), "1");
        assert!(configure(program, &[], &[], None).is_ok());
        // An unjoinable directory cannot fall back to the unsanitized inherited PATH.
        let quoted = Path::new("C:\\a\"b\\omp.exe");
        assert_eq!(configure(quoted, &[], &[], None).err(), Some(Reason::ClientFailed));
        for relative in ["omp.exe", r"bin\omp.exe", r"C:omp.exe", r"\omp.exe"] {
            assert_eq!(configure(Path::new(relative), &[], &[], None).err(), Some(Reason::Unavailable), "{relative}");
        }
    }

    #[test]
    fn timeout_ends_descendants_that_inherited_the_output_pipe() {
        use windows_sys::Win32::{
            Foundation::{ERROR_INVALID_PARAMETER, STILL_ACTIVE},
            System::Threading::{GetExitCodeProcess, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION},
        };

        let scratch = tempfile::tempdir().unwrap();
        let pid_file = scratch.path().join("pid");
        let env = [(ROLE, "wrapper"), (DESCENDANT_PID_FILE, pid_file.to_str().unwrap())];
        let exe = std::env::current_exe().unwrap();
        assert_eq!(run_bounded(&exe, &[FIXTURE_TEST, "--exact", "--nocapture"], &env, Duration::from_secs(2), MAX_OUTPUT), Err(Reason::Timeout));
        let pid = std::fs::read_to_string(pid_file).unwrap().parse().unwrap();
        let handle = own_handle(unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) });
        match handle {
            Ok(process) => {
                let mut code = STILL_ACTIVE as u32;
                let deadline = Instant::now() + Duration::from_secs(2);
                while code == STILL_ACTIVE as u32 && Instant::now() < deadline {
                    assert_ne!(unsafe { GetExitCodeProcess(process.as_raw_handle(), &mut code) }, 0);
                    std::thread::sleep(Duration::from_millis(10));
                }
                assert_ne!(code, STILL_ACTIVE as u32, "client descendant survived the timeout");
            }
            Err(error) => assert_eq!(error.raw_os_error(), Some(ERROR_INVALID_PARAMETER as i32)),
        }
    }
}
