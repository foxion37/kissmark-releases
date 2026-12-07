use serde_json::{json, Value};
use std::io::{self, BufRead, Write};
use std::sync::mpsc::{self, TrySendError};
use std::sync::{Arc, Mutex, PoisonError};
use std::thread;

#[cfg(windows)]
#[path = "path.rs"]
mod document_path;
#[allow(dead_code)] // The helper only uses the read side of the shared review store.
#[path = "../files.rs"]
mod files;
#[allow(dead_code)]
#[path = "../review.rs"]
mod review;
mod presence;
mod registration;
#[cfg(windows)]
mod transport;
mod wire;

use presence::Presence;
use wire::Reason;

const MAX_STDIO_BYTES: usize = 1024 * 1024;
const PROTOCOL_VERSION: &str = "2025-06-18";
/// Tool calls that may wait behind the one being delivered. More are refused as busy, so reading
/// stdin, and with it the presence ping replies, never blocks.
const MAX_QUEUED_CALLS: usize = 8;

fn main() {
    let mut args = std::env::args_os().skip(1).peekable();
    if args.peek().is_some() {
        std::process::exit(registration::run(args));
    }
    if serve_stdio(io::stdin().lock(), io::stdout(), deliver, &Presence::real()).is_err() {
        std::process::exit(1);
    }
}

/// Stdout shared by the reader, the delivery worker and the presence pings: one frame per lock.
struct Output<W>(Mutex<W>);

impl<W: Write> Output<W> {
    fn send(&self, message: &Value) -> io::Result<()> {
        let mut frame = serde_json::to_vec(message)?;
        frame.push(b'\n');
        let mut output = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        output.write_all(&frame)?;
        output.flush()
    }
}

/// Reads requests on the calling thread and delegates tool calls that use the disk or app.
/// The worker runs them in order, so a slow call never keeps the reader from receiving ping responses
/// or noticing EOF. EOF or a stdio error stops presence at once, even during a delivery; a clean
/// EOF then still waits for the accepted deliveries so their responses are written.
fn serve_stdio<W: Write + Send + 'static>(
    mut input: impl BufRead,
    output: W,
    mut deliver: impl FnMut(Call) -> Result<String, Reason> + Send + 'static,
    presence: &Presence,
) -> io::Result<()> {
    let output = Arc::new(Output(Mutex::new(output)));
    let (queue, jobs) = mpsc::sync_channel::<(Value, Call)>(MAX_QUEUED_CALLS);
    let worker = {
        let (output, presence) = (output.clone(), presence.clone());
        thread::spawn(move || {
            for (id, call) in jobs {
                let (text, failed) = match deliver(call) {
                    Ok(text) => (text, false),
                    Err(reason) => (refusal(reason), true),
                };
                if output.send(&tool_result(id, &text, failed)).is_err() {
                    presence.stop();
                    return;
                }
            }
        })
    };
    let result = serve_requests(&mut input, &output, &queue, presence);
    presence.stop();
    presence.join();
    drop(queue);
    if result.is_ok() {
        let _ = worker.join();
    }
    result
}

fn serve_requests<W: Write + Send + 'static>(
    input: &mut impl BufRead,
    output: &Arc<Output<W>>,
    queue: &mpsc::SyncSender<(Value, Call)>,
    presence: &Presence,
) -> io::Result<()> {
    let mut frame = Vec::new();
    while let Some(oversized) = read_frame(input, &mut frame)? {
        if oversized {
            output.send(&error(Value::Null, -32700, "JSON-RPC frame too large"))?;
            continue;
        }
        if frame.iter().all(u8::is_ascii_whitespace) {
            continue;
        }
        let Ok(request) = serde_json::from_slice::<Value>(&frame) else {
            output.send(&error(Value::Null, -32700, "Parse error"))?;
            continue;
        };
        if presence.receive_response(&request) {
            continue;
        }
        match respond(&request) {
            Outcome::Silent => {}
            Outcome::Reply(reply) => output.send(&reply)?,
            Outcome::Initialize(reply) => {
                output.send(&reply)?;
                presence.did_respond_to_initialize(&request["params"]);
            }
            Outcome::Initialized => {
                let output = output.clone();
                presence.did_initialize(move |ping| output.send(ping));
            }
            Outcome::Deliver(id, path) => match queue.try_send((id, path)) {
                Ok(()) => {}
                Err(TrySendError::Full((id, _))) => output.send(&tool_result(id, &refusal(Reason::Busy), true))?,
                // The worker only ends early when stdout failed.
                Err(TrySendError::Disconnected(_)) => return Err(io::ErrorKind::BrokenPipe.into()),
            },
        }
    }
    Ok(())
}

/// Discard oversized frames through their delimiter without buffering the excess.
fn read_frame(input: &mut impl BufRead, frame: &mut Vec<u8>) -> io::Result<Option<bool>> {
    frame.clear();
    let mut oversized = false;
    loop {
        let bytes = input.fill_buf()?;
        if bytes.is_empty() {
            return Ok((oversized || !frame.is_empty()).then_some(oversized));
        }
        let newline = bytes.iter().position(|byte| *byte == b'\n');
        let len = newline.unwrap_or(bytes.len());
        if !oversized && frame.len() + len <= MAX_STDIO_BYTES {
            frame.extend_from_slice(&bytes[..len]);
        } else {
            oversized = true;
        }
        input.consume(len + usize::from(newline.is_some()));
        if newline.is_some() {
            return Ok(Some(oversized));
        }
    }
}

fn error(id: Value, code: i32, message: &str) -> Value {
    json!({"jsonrpc":"2.0", "id":id, "error":{"code":code, "message":message}})
}

fn tool_result(id: Value, text: &str, failed: bool) -> Value {
    json!({"jsonrpc":"2.0", "id":id, "result":{"content":[{"type":"text", "text":text}], "isError":failed}})
}

fn refusal(reason: Reason) -> String {
    match reason {
        Reason::DocumentNotOpen => return "Open this document in Kissmark before calling add_review_points (document_not_open).".into(),
        Reason::DocumentSwitched => return "The document changed or closed before Kissmark could add the review points (document_switched).".into(),
        Reason::ReviewUnavailable => return "Kissmark could not access the review record (review_unavailable).".into(),
        Reason::OutsideReviewProject => return "The requested review document is outside the working project (outside_review_project).".into(),
        Reason::RequestTooLarge => return "The review point request is too large for the Kissmark connection (request_too_large).".into(),
        _ => (),
    }
    format!("Kissmark could not accept the document ({}).", reason.code())
}

enum Outcome {
    /// A notification, or a response to something we sent: nothing to say.
    Silent,
    Reply(Value),
    /// The successful `initialize` response. Presence may start once it was written.
    Initialize(Value),
    /// A valid `notifications/initialized`.
    Initialized,
    /// A tool call for the worker and its request id.
    Deliver(Value, Call),
}

struct Call {
    path: String,
    tool: Tool,
}

enum Tool {
    Open(Vec<review::AgentPoint>),
    Add(Vec<review::AgentPoint>),
    Status,
}

fn tools() -> Value {
    let path = json!({"type":"string", "description":"Path to a .md or .markdown file; relative paths resolve against the server's working directory."});
    let agent = json!({"type":"string", "description":"Name of the calling agent, recorded as provenance."});
    let session = json!({"type":"string", "description":"Session identifier, recorded as provenance."});
    let point = json!({
        "type":"object", "required":["quote"], "properties":{
            "heading":{"type":"string", "description":"Heading the point belongs under."},
            "quote":{"type":"string", "description":"Exact sentence from the document (1-500 characters)."},
            "note":{"type":"string", "description":"Why the user should check this."}
        }
    });
    json!({"tools":[
        {
            "name":"open_document",
            "description":"Show a Markdown file in the Kissmark window. Use it to put an agent-written document (plan, report, review) in front of the user.",
            "inputSchema":{"type":"object", "required":["path"], "properties":{
                "path":path, "agent":agent, "session":session,
                "project":{"type":"string", "description":"Project the open belongs to; defaults to the git root of the server's working directory."},
                "points":{"type":"array", "description":"Up to 20 review points for the user to check. Each point: {heading?, quote, note?}; quote is an exact sentence from the document (max 500 characters).", "items":point}
            }}
        },
        {
            "name":"add_review_points",
            "description":"Queue review points for a Markdown document and open it in Kissmark, where the user can check them.",
            "inputSchema":{"type":"object", "required":["path", "points"], "properties":{
                "path":path, "agent":agent, "session":session,
                "points":{"type":"array", "description":"Up to 20 review points. Each point: {heading?, quote, note?}; quote is an exact sentence from the document (max 500 characters).", "items":point}
            }}
        },
        {
            "name":"review_status",
            "description":concat!("Report the review state of a document: completion time and its review points in creation order. ",
                "A point's checked_at is null while it is unchecked. checked_by is \"user\" when the person checked that point ",
                "themselves (possibly with a comment) and \"completion\" when pressing Review complete checked it as one of the ",
                "remaining points, which does not show they looked at it individually. Read-only."),
            "inputSchema":{"type":"object", "required":["path"], "properties":{
                "path":{"type":"string", "description":"Path of the document; relative paths resolve against the server's working directory."}
            }}
        }
    ]})
}

fn parse_call(name: &str, arguments: &Value) -> Result<Call, String> {
    let path = arguments["path"].as_str().filter(|p| !p.is_empty()).ok_or("Missing required argument: path")?;
    let tool = if name == "review_status" {
        Tool::Status
    } else {
        let points = parse_points(arguments)?;
        if name == "open_document" {
            Tool::Open(points)
        } else if points.is_empty() {
            return Err("Missing required argument: points".into());
        } else {
            Tool::Add(points)
        }
    };
    Ok(Call { path: path.into(), tool })
}

fn parse_points(arguments: &Value) -> Result<Vec<review::AgentPoint>, String> {
    let Some(raw) = arguments.get("points") else { return Ok(Vec::new()); };
    let list = raw.as_array().filter(|list| list.iter().all(Value::is_object))
        .ok_or("points must be an array of point objects")?;
    if list.len() > wire::MAX_POINTS {
        return Err(format!("At most {} review points, got {}", wire::MAX_POINTS, list.len()));
    }
    let provenance = |key: &str| arguments[key].as_str().filter(|s| !s.is_empty()).map(str::to_owned);
    list.iter().map(|item| {
        let quote = item["quote"].as_str().filter(|s| !s.is_empty()).ok_or("Each review point needs a non-empty quote")?;
        if !wire::quote_fits(quote) {
            return Err("Review point quotes are limited to 500 characters".into());
        }
        Ok(review::AgentPoint {
            quote: quote.into(),
            heading: item["heading"].as_str().map(str::to_owned),
            note: item["note"].as_str().map(str::to_owned),
            agent: provenance("agent"),
            session: provenance("session"),
        })
    }).collect()
}

fn respond(request: &Value) -> Outcome {
    let id = request.get("id");
    let method = request["method"].as_str();
    // Responses, matched ping responses included, never get a reply of any kind.
    if request.get("method").is_none() && (request.get("result").is_some() || request.get("error").is_some()) {
        return Outcome::Silent;
    }
    if request["jsonrpc"] != "2.0" || method.is_none()
        || id.is_some_and(|id| !id.is_string() && !id.is_i64() && !id.is_u64())
    {
        return Outcome::Reply(error(Value::Null, -32600, "Invalid Request"));
    }
    let Some(id) = id else {
        // Notifications, including notifications/initialized, have no reply.
        let initialized = method == Some("notifications/initialized")
            && request.get("params").is_none_or(Value::is_object);
        return if initialized { Outcome::Initialized } else { Outcome::Silent };
    };
    let id = id.clone();
    let params = &request["params"];
    if request.get("params").is_some_and(|p| !p.is_object()) {
        return Outcome::Reply(error(id, -32602, "Invalid params"));
    }
    let result = match method.unwrap() {
        "initialize" => {
            let version = match params["protocolVersion"].as_str() {
                Some(version @ ("2024-11-05" | "2025-03-26" | "2025-06-18" | "2025-11-25")) => version,
                _ => PROTOCOL_VERSION,
            };
            json!({
                "protocolVersion": version,
                "capabilities": {"tools": {}},
                "serverInfo": {"name": "kissmark", "version": "0.4.0"}
            })
        }
        "ping" => json!({}),
        "tools/list" => tools(),
        "tools/call" => {
            let Some(name @ ("open_document" | "add_review_points" | "review_status")) = params["name"].as_str() else {
                return Outcome::Reply(error(id, -32602, "Unknown tool"));
            };
            return match parse_call(name, &params["arguments"]) {
                Ok(call) => Outcome::Deliver(id, call),
                Err(message) => Outcome::Reply(tool_result(id, &message, true)),
            };
        }
        _ => return Outcome::Reply(error(id, -32601, "Method not found")),
    };
    let reply = json!({"jsonrpc":"2.0", "id":id, "result":result});
    if method == Some("initialize") { Outcome::Initialize(reply) } else { Outcome::Reply(reply) }
}

#[cfg(windows)]
fn deliver(call: Call) -> Result<String, Reason> {
    use std::{env, sync::atomic::{AtomicU64, Ordering}, time::Duration};
    static REQUEST_ID: AtomicU64 = AtomicU64::new(1);

    let cwd = env::current_dir().map_err(|_| Reason::InvalidPath)?;
    let path = document_path::from_helper(&call.path, &cwd)?;
    let open = matches!(&call.tool, Tool::Open(_));
    let points = match call.tool {
        Tool::Open(points) | Tool::Add(points) => points,
        Tool::Status => return review_status(&review_data_dir()?, &cwd, &path),
    };
    let count = points.len();
    let id = REQUEST_ID.fetch_add(1, Ordering::Relaxed);
    let path = path.into_os_string().into_string().map_err(|_| Reason::InvalidPath)?;
    let request = wire::encode(&wire::OpenRequest::with_points(id, path, open, points)).ok_or(Reason::RequestTooLarge)?;
    let response = connect_or_start()?.exchange(&request, wire::OPEN_TIME + Duration::from_secs(5))
        .map_err(|error| if error.kind() == io::ErrorKind::TimedOut { Reason::TimedOut } else { Reason::PipeUnavailable })?;
    let reply: wire::OpenReply = wire::decode(&response).filter(|reply: &wire::OpenReply| reply.matches(id))
        .ok_or(Reason::InvalidReply)?;
    if reply.reason != Reason::Accepted { return Err(reply.reason); }
    if count == 0 { return Ok("Delivered to Kissmark.".into()); }
    let added = reply.added.filter(|&added| added <= count).ok_or(Reason::InvalidReply)?;
    let prefix = if open { "Opened in Kissmark. " } else { "" };
    Ok(format!("{prefix}Added {added} of {count} review point(s)."))
}

#[cfg(windows)]
fn review_data_dir() -> Result<std::path::PathBuf, Reason> {
    use std::path::PathBuf;
    if let Some(dir) = review::test_data_dir() { return Ok(dir); }
    let config: Value = serde_json::from_str(include_str!("../../tauri.conf.json")).map_err(|_| Reason::ReviewUnavailable)?;
    let identifier = config["identifier"].as_str().ok_or(Reason::ReviewUnavailable)?;
    std::env::var_os("APPDATA").map(PathBuf::from).filter(|path| path.is_absolute())
        .map(|dir| dir.join(identifier)).ok_or(Reason::ReviewUnavailable)
}

#[cfg(windows)]
fn review_status(dir: &std::path::Path, cwd: &std::path::Path, path: &std::path::Path) -> Result<String, Reason> {
    // The working project's Git root matches the Mac's project default. An ordinary Folder uses cwd.
    let cwd = dunce::canonicalize(cwd).map_err(|_| Reason::InvalidPath)?;
    let project = cwd.ancestors().find(|dir| dir.join(".git").exists()).unwrap_or(&cwd);
    if !path.starts_with(project) { return Err(Reason::OutsideReviewProject); }
    let shown_path = path.to_str().ok_or(Reason::InvalidPath)?;
    let status = review::read_canonical_status(dir, path).map_err(|_| Reason::ReviewUnavailable)?;
    let points: Vec<_> = status.points.into_iter().map(|point| json!({
        "id":point.id, "source":point.source, "kind":point.kind, "heading":point.heading,
        "quote":point.quote, "note":point.note, "agent":point.agent, "comment":point.comment,
        "checked_at":point.checked_at.and_then(iso_time), "checked_by":point.checked_by,
    })).collect();
    Ok(json!({"path":shown_path, "completed_at":status.completed_at.and_then(iso_time), "points":points}).to_string())
}

#[cfg(windows)]
fn iso_time(ms: i64) -> Option<String> {
    use windows_sys::Win32::Foundation::{FILETIME, SYSTEMTIME};
    #[link(name = "kernel32", kind = "raw-dylib")]
    extern "system" { fn FileTimeToSystemTime(file: *const FILETIME, time: *mut SYSTEMTIME) -> i32; }

    // FILETIME uses 100 ns ticks since 1601-01-01, unlike the store's Unix milliseconds.
    const UNIX_EPOCH_MS: i64 = 11_644_473_600_000;
    let ticks = ms.checked_add(UNIX_EPOCH_MS)?.checked_mul(10_000)? as u64;
    let file = FILETIME { dwLowDateTime: ticks as u32, dwHighDateTime: (ticks >> 32) as u32 };
    let mut time = SYSTEMTIME::default();
    (unsafe { FileTimeToSystemTime(&file, &mut time) } != 0).then(|| format!(
        "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}Z",
        time.wYear, time.wMonth, time.wDay, time.wHour, time.wMinute, time.wSecond
    ))
}

#[cfg(not(windows))]
fn deliver(_: Call) -> Result<String, Reason> {
    Err(Reason::PipeUnavailable)
}

#[cfg(windows)]
fn connect_or_start() -> Result<transport::Connection, Reason> {
    use std::{thread, time::{Duration, Instant}};
    use windows_sys::Win32::Foundation::ERROR_FILE_NOT_FOUND;
    const START_TIME: Duration = Duration::from_secs(10);

    let deadline = Instant::now() + START_TIME;
    let mut start = true;
    loop {
        match transport::connect() {
            Ok(pipe) => return Ok(pipe),
            Err(error) if transport::is_busy(&error) => return Err(Reason::Busy),
            Err(error) => match error.raw_os_error().map(|code| code as u32) {
                Some(ERROR_FILE_NOT_FOUND) if start => {
                    start_app()?;
                    start = false;
                }
                Some(ERROR_FILE_NOT_FOUND) => (),
                _ => return Err(Reason::PipeUnavailable),
            },
        }
        if Instant::now() >= deadline { return Err(Reason::TimedOut); }
        thread::sleep(Duration::from_millis(75));
    }
}

#[cfg(windows)]
fn start_app() -> Result<(), Reason> {
    use std::{env, os::windows::{io::AsRawHandle, process::CommandExt}, path::{Path, PathBuf}, process::{Command, Stdio}};
    use windows_sys::Win32::Foundation::{SetHandleInformation, HANDLE_FLAG_INHERIT, INVALID_HANDLE_VALUE};
    use windows_sys::Win32::System::RemoteDesktop::WTSGetActiveConsoleSessionId;

    let session = transport::current_session().map_err(|_| Reason::InactiveConsoleSession)?;
    require_console_session(session, unsafe { WTSGetActiveConsoleSessionId() })?;

    let helper = env::current_exe().map_err(|_| Reason::AppMissing)?;
    let sibling = helper.with_file_name("kissmark.exe");
    let installed = || {
        env::var_os("LOCALAPPDATA").map(PathBuf::from).filter(|path| path.is_absolute())
            .map(|path| path.join("Kissmark").join("kissmark.exe"))
    };
    let test_app = if cfg!(debug_assertions) {
        env::var_os("KISSMARK_TEST_APP").map(PathBuf::from)
    } else {
        None
    };
    let app = test_app.or_else(|| if sibling.is_file() { Some(sibling) } else { installed() })
        .filter(|path| path.is_absolute() && path.is_file())
        .ok_or(Reason::AppMissing)?;
    let parent = app.parent().unwrap_or(Path::new("."));
    // The app uses NUL for its stdio. Do not also inherit the agent's handles:
    // a duplicate stdout write handle would keep the MCP stream open past EOF.
    for handle in [io::stdin().as_raw_handle(), io::stdout().as_raw_handle(), io::stderr().as_raw_handle()] {
        if !handle.is_null() && handle != INVALID_HANDLE_VALUE
            && unsafe { SetHandleInformation(handle, HANDLE_FLAG_INHERIT, 0) } == 0
        {
            return Err(Reason::LaunchFailed);
        }
    }
    let mut command = Command::new(&app);
    command.current_dir(parent).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
    spawn_app(|flags| command.creation_flags(flags).spawn()).map_err(|_| Reason::LaunchFailed)?;
    Ok(())
}

#[cfg(windows)]
fn require_console_session(session: u32, console: u32) -> Result<(), Reason> {
    if session == 0 || console == u32::MAX || session != console {
        return Err(Reason::InactiveConsoleSession);
    }
    Ok(())
}

#[cfg(windows)]
fn spawn_app<T>(mut spawn: impl FnMut(u32) -> io::Result<T>) -> io::Result<T> {
    use windows_sys::Win32::Foundation::{ERROR_ACCESS_DENIED, ERROR_INVALID_PARAMETER, ERROR_NOT_SUPPORTED};
    use windows_sys::Win32::System::Threading::{CREATE_BREAKAWAY_FROM_JOB, CREATE_NEW_PROCESS_GROUP};

    match spawn(CREATE_BREAKAWAY_FROM_JOB | CREATE_NEW_PROCESS_GROUP) {
        Err(error) if matches!(error.raw_os_error().map(|code| code as u32),
            Some(ERROR_ACCESS_DENIED | ERROR_INVALID_PARAMETER | ERROR_NOT_SUPPORTED)) => spawn(0),
        result => result,
    }
}

#[cfg(test)]
mod tests;
