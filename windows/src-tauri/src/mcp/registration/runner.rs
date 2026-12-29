//! Runs a native client's own CLI (`claude mcp ...`, `codex mcp ...`).
//!
//! Only fixed argument vectors go through here, never a shell string. A resolved `.exe` is spawned
//! directly. A `.cmd` / `.bat` shim (npm installs) goes through std's batch-file escaping, and any
//! argument that cmd.exe could still interpret is refused first.

use super::env::{find_executable, Env};
use super::Failure;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

const TIMEOUT: Duration = Duration::from_secs(30);
const MAX_OUTPUT: u64 = 4 * 1024 * 1024;

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct Call {
    pub(super) program: PathBuf,
    pub(super) args: Vec<String>,
    pub(super) cwd: Option<PathBuf>,
    /// Added to the inherited environment.
    pub(super) env: Vec<(String, String)>,
}

pub(super) trait Runner {
    fn find(&self, name: &str, env: &Env) -> Option<PathBuf>;
    /// Child stdout. A non-zero exit, a timeout or oversized output is `ClientFailed`. `mcp add` and
    /// `mcp remove` are judged by the exit status alone: their stdout is discarded (empty result).
    fn run(&self, call: &Call) -> Result<Vec<u8>, Failure>;
}

pub(super) struct Process;

fn is_shim(program: &Path) -> bool {
    program.extension().is_some_and(|e| e.eq_ignore_ascii_case("cmd") || e.eq_ignore_ascii_case("bat"))
}

/// cmd.exe expands `%VAR%` and `!VAR!` and treats these as operators even after escaping.
fn shim_safe(arg: &str) -> bool {
    !arg.chars().any(|c| c.is_control() || matches!(c, '%' | '^' | '&' | '|' | '<' | '>' | '!' | '"'))
}

/// Only the exit status of a mutating call matters. Its stdout goes to NUL, so a grandchild that
/// inherits the handle cannot keep us waiting; queries (`mcp get`, `mcp list`) are still captured.
fn discards_stdout(args: &[String]) -> bool {
    matches!(args, [mcp, verb, ..] if mcp == "mcp" && (verb == "add" || verb == "remove"))
}

impl Runner for Process {
    fn find(&self, name: &str, env: &Env) -> Option<PathBuf> {
        find_executable(name, env)
    }

    fn run(&self, call: &Call) -> Result<Vec<u8>, Failure> {
        if is_shim(&call.program) {
            let program = call.program.to_str().ok_or(Failure::UnsafeArgument)?;
            if !std::iter::once(program).chain(call.args.iter().map(String::as_str)).all(shim_safe) {
                return Err(Failure::UnsafeArgument);
            }
            if call.cwd.as_deref().is_some_and(|dir| dir.to_str().is_none_or(|dir| dir.starts_with(r"\\"))) {
                return Err(Failure::UnsafeArgument);
            }
        }
        let mut command = Command::new(&call.program);
        let capture = !discards_stdout(&call.args);
        let stdout = if capture { Stdio::piped() } else { Stdio::null() };
        command.args(&call.args).stdin(Stdio::null()).stdout(stdout).stderr(Stdio::null());
        if let Some(dir) = &call.cwd {
            command.current_dir(dir);
        }
        for (key, value) in &call.env {
            command.env(key, value);
        }
        command.env("NoDefaultCurrentDirectoryInExePath", "1");
        // Node-based shims find their runtime next to themselves.
        if let Some(dir) = call.program.parent() {
            let inherited = std::env::var_os("PATH").unwrap_or_default();
            // A relative entry would resolve inside `cwd`, a project folder anyone may have written to.
            let paths = std::iter::once(dir.to_path_buf())
                .chain(std::env::split_paths(&inherited).filter(|p| p.is_absolute()));
            if let Ok(joined) = std::env::join_paths(paths) {
                command.env("PATH", joined);
            }
        }
        let mut child = command.spawn().map_err(|_| Failure::ClientFailed)?;
        let output = if capture {
            let stdout = child.stdout.take().ok_or(Failure::ClientFailed)?;
            let (tx, rx) = std::sync::mpsc::channel();
            std::thread::spawn(move || {
                let mut data = Vec::new();
                let _ = stdout.take(MAX_OUTPUT + 1).read_to_end(&mut data);
                let _ = tx.send(data);
            });
            Some(rx)
        } else {
            None
        };
        let deadline = Instant::now() + TIMEOUT;
        let status = loop {
            match child.try_wait() {
                Ok(Some(status)) => break status,
                Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(20)),
                _ => {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err(Failure::ClientFailed);
                }
            }
        };
        // A grandchild that inherited the pipe must not hold the helper hostage.
        let data = match output {
            Some(rx) => rx.recv_timeout(Duration::from_secs(2)).map_err(|_| Failure::ClientFailed)?,
            None => Vec::new(),
        };
        if status.success() && data.len() as u64 <= MAX_OUTPUT {
            Ok(data)
        } else {
            Err(Failure::ClientFailed)
        }
    }
}

#[cfg(test)]
pub(super) mod fake {
    use super::*;
    use std::cell::RefCell;
    use std::collections::VecDeque;

    /// Scripted runner: `found` maps a client name to its path, `replies` answers `run` in order.
    pub(in super::super) struct Fake {
        pub(in super::super) found: Vec<(&'static str, PathBuf)>,
        pub(in super::super) replies: RefCell<VecDeque<Result<Vec<u8>, Failure>>>,
        pub(in super::super) calls: RefCell<Vec<Call>>,
    }

    impl Fake {
        pub(in super::super) fn new(found: &[&'static str], replies: Vec<Result<Vec<u8>, Failure>>) -> Fake {
            Fake {
                found: found.iter().map(|n| (*n, PathBuf::from(format!("C:\\bin\\{n}.exe")))).collect(),
                replies: RefCell::new(replies.into()),
                calls: RefCell::new(Vec::new()),
            }
        }
    }

    impl Runner for Fake {
        fn find(&self, name: &str, _: &Env) -> Option<PathBuf> {
            self.found.iter().find(|(n, _)| *n == name).map(|(_, p)| p.clone())
        }

        fn run(&self, call: &Call) -> Result<Vec<u8>, Failure> {
            self.calls.borrow_mut().push(call.clone());
            self.replies.borrow_mut().pop_front().unwrap_or(Err(Failure::ClientFailed))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shim_arguments_that_cmd_could_interpret_are_refused() {
        for bad in ["a&b", "%PATH%", "x|y", "a>b", "^", "!x!", "q\"q", "line\nbreak"] {
            assert!(!shim_safe(bad), "{bad}");
        }
        for good in ["mcp", "--scope", "KISSMARK_CLIENT_ID=codex", "C:\\Users\\Jane Doe\\AppData\\Local\\Kissmark\\kissmark-mcp.exe"] {
            assert!(shim_safe(good), "{good}");
        }
    }

    #[test]
    fn unsafe_shim_call_never_spawns() {
        let call = Call {
            program: PathBuf::from("C:\\nonexistent\\codex.cmd"),
            args: vec!["mcp".into(), "add".into(), "C:\\a&b\\kissmark-mcp.exe".into()],
            cwd: None,
            env: Vec::new(),
        };
        // Refusal comes before spawn: a missing program would otherwise be `ClientFailed`.
        assert_eq!(Process.run(&call), Err(Failure::UnsafeArgument));
        let unc = Call { args: vec!["mcp".into()], cwd: Some(PathBuf::from(r"\\host\share\project")), ..call.clone() };
        assert_eq!(Process.run(&unc), Err(Failure::UnsafeArgument));
        let exe = Call { program: PathBuf::from("C:\\nonexistent\\codex.exe"), ..call };
        assert_eq!(Process.run(&exe), Err(Failure::ClientFailed));
    }

    const ROLE: &str = "KISSMARK_RUNNER_TEST_ROLE";
    const MARKER: &str = "kissmark-runner-test-marker";

    /// Also its own fixture: `Process` runs this test binary as the client CLI. `mcp <verb>` reaches libtest
    /// as name filters, and `--exact` narrows the run to this one test, which then acts out `ROLE`.
    #[test]
    fn mutating_calls_ignore_stdout_held_by_a_grandchild() {
        let name = format!("{}::mutating_calls_ignore_stdout_held_by_a_grandchild", module_path!());
        let name = name.split_once("::").map_or(name.as_str(), |(_, rest)| rest).to_owned();
        let exe = std::env::current_exe().unwrap();
        match std::env::var(ROLE).as_deref() {
            // Client that exits 0 but leaves a grandchild holding its inherited stdout.
            Ok("client") => {
                let mut grandchild = Command::new(&exe);
                grandchild.args(["--exact", name.as_str()]).env(ROLE, "grandchild").stdin(Stdio::null());
                grandchild.spawn().unwrap();
                return;
            }
            Ok("grandchild") => {
                std::thread::sleep(Duration::from_secs(4));
                return;
            }
            Ok("echo") => {
                println!("{MARKER}");
                return;
            }
            _ => {}
        }
        let call = |verb: &str, role: &str| Call {
            program: exe.clone(),
            args: ["mcp", verb, "--exact", name.as_str(), "--nocapture"].map(String::from).to_vec(),
            cwd: None,
            env: vec![(ROLE.to_owned(), role.to_owned())],
        };
        // The grandchild outlives the 2 second drain limit, which used to turn exit 0 into `ClientFailed`.
        for verb in ["add", "remove"] {
            assert_eq!(Process.run(&call(verb, "client")), Ok(Vec::new()), "{verb}");
        }
        assert_eq!(Process.run(&call("add", "echo")), Ok(Vec::new()));
        let out = Process.run(&call("get", "echo")).unwrap();
        assert!(String::from_utf8_lossy(&out).contains(MARKER));
    }
}
