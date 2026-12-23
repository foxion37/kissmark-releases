use serde_json::{json, Value};
use std::collections::HashSet;
use std::io::{self, BufRead, Write};
use std::sync::mpsc::{self, TrySendError};
use std::sync::{Arc, Mutex, PoisonError};
use std::thread;
use std::time::{Duration, Instant};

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
/// `wait_for_review` calls that may run at once, each on its own thread beside the delivery worker.
const MAX_WAITS: usize = 8;
const WAIT_DEFAULT_SECS: u64 = 600;
const WAIT_MAX_SECS: u64 = 3600;
/// Characters of a reply and of the agent name on it, and entries one point holds.
const MAX_REPLY: usize = 2000;
const MAX_REPLY_AGENT: usize = 64;
const MAX_REPLIES: usize = 50;
const WAIT_POLL: Duration = Duration::from_secs(1);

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
    input: impl BufRead,
    output: W,
    deliver: impl FnMut(Call) -> Result<String, Reason> + Send + 'static,
    presence: &Presence,
) -> io::Result<()> {
    serve_stdio_with(input, output, deliver, Arc::new(wait_for_review), presence)
}

/// `wait_for_review` for one call: `Ok(None)` when it was cancelled (no reply is sent then).
type WaitFn = dyn Fn(Call, &dyn Fn() -> bool) -> Result<Option<String>, Reason> + Send + Sync;

/// `serve_stdio` with the review wait passed in. Waits run on their own threads, so a pending review never holds up
/// a delivery, a status call or a ping. EOF means the client is gone: every wait stops without a reply.
fn serve_stdio_with<W: Write + Send + 'static>(
    mut input: impl BufRead,
    output: W,
    mut deliver: impl FnMut(Call) -> Result<String, Reason> + Send + 'static,
    wait: Arc<WaitFn>,
    presence: &Presence,
) -> io::Result<()> {
    let output = Arc::new(Output(Mutex::new(output)));
    let mut waits = Waits { run: wait, cancelled: Arc::default(), threads: Vec::new() };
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
    let result = serve_requests(&mut input, &output, &queue, &mut waits, presence);
    presence.stop();
    presence.join();
    drop(queue);
    waits.close();
    if result.is_ok() {
        let _ = worker.join();
        waits.join();
    }
    result
}

/// The running `wait_for_review` calls. A cancelled id (or EOF, which cancels all) ends its wait at the next poll.
struct Waits {
    run: Arc<WaitFn>,
    cancelled: Arc<Mutex<WaitCancels>>,
    threads: Vec<thread::JoinHandle<()>>,
}

#[derive(Default)]
struct WaitCancels {
    ids: HashSet<String>,
    all: bool,
}

impl Waits {
    fn start<W: Write + Send + 'static>(&mut self, id: Value, call: Call, output: &Arc<Output<W>>) -> io::Result<()> {
        self.threads.retain(|thread| !thread.is_finished());
        if self.threads.len() >= MAX_WAITS {
            return output.send(&tool_result(id, &refusal(Reason::Busy), true));
        }
        let (run, cancelled, output) = (self.run.clone(), self.cancelled.clone(), output.clone());
        self.threads.push(thread::spawn(move || {
            let key = id.to_string();
            let is_cancelled = || {
                let cancels = cancelled.lock().unwrap_or_else(PoisonError::into_inner);
                cancels.all || cancels.ids.contains(&key)
            };
            let reply = match run(call, &is_cancelled) {
                Ok(Some(text)) => Some(tool_result(id, &text, false)),
                Ok(None) => None,
                Err(reason) => Some(tool_result(id, &refusal(reason), true)),
            };
            cancelled.lock().unwrap_or_else(PoisonError::into_inner).ids.remove(&key);
            if let Some(reply) = reply {
                let _ = output.send(&reply);
            }
        }));
        Ok(())
    }

    fn cancel(&self, id: &Value) {
        if id.is_string() || id.is_number() {
            self.cancelled.lock().unwrap_or_else(PoisonError::into_inner).ids.insert(id.to_string());
        }
    }

    fn close(&self) {
        self.cancelled.lock().unwrap_or_else(PoisonError::into_inner).all = true;
    }

    fn join(self) {
        for thread in self.threads {
            let _ = thread.join();
        }
    }
}

fn serve_requests<W: Write + Send + 'static>(
    input: &mut impl BufRead,
    output: &Arc<Output<W>>,
    queue: &mpsc::SyncSender<(Value, Call)>,
    waits: &mut Waits,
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
        if request["method"] == "notifications/cancelled" && request.get("id").is_none() {
            waits.cancel(&request["params"]["requestId"]);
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
            Outcome::Deliver(id, call) if matches!(call.tool, Tool::Wait(_)) => waits.start(id, call, output)?,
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
        Reason::UnknownPoint => return "This document has no review point with that point_id; use an id from review_status (unknown_point).".into(),
        Reason::NotAComment => return "That review point has no comment from the person to answer (not_a_comment).".into(),
        Reason::TooManyReplies => return format!("That comment already has {MAX_REPLIES} replies, the most it can hold (too_many_replies)."),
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
    /// The point id and the entry; its comment and time are set when it is written.
    Reply(i64, review::Reply),
    Wait(WaitSpec),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct WaitSpec {
    timeout: Duration,
    until: Until,
}

/// `completed` returns on 검토 완료 only; `any_change` also on a point checked, unchecked or
/// commented, or on an entry of the person's under a comment.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Until {
    Completed,
    AnyChange,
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
                "remaining points, which does not show they looked at it individually. ",
                "Points with source \"user\" are ones the person added by selecting text in the document: quote is the selected text and comment is their remark. ",
                "replies is the conversation under a comment, oldest first; author is \"agent\" or \"user\", and body may be null when the person only reopened it. ",
                "resolved tells whether the comment has been handled, and unresolved_comments counts the comments that have not; answer them with reply_to_comment. ",
                "Read-only."),
            "inputSchema":{"type":"object", "required":["path"], "properties":{
                "path":{"type":"string", "description":"Path of the document; relative paths resolve against the server's working directory."}
            }}
        },
        {
            "name":"wait_for_review",
            "description":concat!("Wait until the person finishes reviewing a document in Kissmark, then return its review state: ",
                "the same report as review_status plus \"event\". Call it after open_document or add_review_points when you ",
                "should continue once the review is done, instead of polling review_status. event is \"completed\" when they ",
                "pressed Review complete after this call started, \"changed\" (only with until \"any_change\") when they checked, ",
                "unchecked or commented on a point, or replied to or reopened a comment, and \"timeout\" when timeout_seconds passed first; call it again to keep ",
                "waiting. Each point has replies and resolved, and unresolved_comments counts the comments still to handle; ",
                "a reply by an agent never ends the wait. Read-only."),
            "inputSchema":{"type":"object", "required":["path"], "properties":{
                "path":{"type":"string", "description":"Path of the document; relative paths resolve against the server's working directory."},
                "timeout_seconds":{"type":"integer", "description":format!("How long to wait before returning with event \"timeout\" (1-{WAIT_MAX_SECS}, default {WAIT_DEFAULT_SECS}).")},
                "until":{"type":"string", "enum":["completed", "any_change"], "description":"\"completed\" (default) returns when the person presses Review complete; \"any_change\" also returns when they check, uncheck or comment on a point, or reply to or reopen a comment."}
            }}
        },
        {
            "name":"reply_to_comment",
            "description":concat!("Answer a comment the person left on a document in Kissmark: a review point with a comment, or one they added. ",
                "Set resolved to true when the comment has been handled; the person can reopen it. ",
                "Does not open or focus the app, and works while it is closed."),
            "inputSchema":{"type":"object", "required":["path", "point_id", "body"], "properties":{
                "path":{"type":"string", "description":"Path of the document; relative paths resolve against the server's working directory."},
                "point_id":{"type":"integer", "description":"The id of the point, from review_status."},
                "body":{"type":"string", "description":format!("The reply (1-{MAX_REPLY} characters).")},
                "agent":{"type":"string", "description":"Name of the calling agent, shown with the reply."},
                "resolved":{"type":"boolean", "description":"true when the comment has been handled, false to mark it unresolved; leave it out to keep the current state."}
            }}
        }
    ]})
}

fn parse_call(name: &str, arguments: &Value) -> Result<Call, String> {
    let path = arguments["path"].as_str().filter(|p| !p.is_empty()).ok_or("Missing required argument: path")?;
    let tool = if name == "review_status" {
        Tool::Status
    } else if name == "wait_for_review" {
        Tool::Wait(parse_wait(arguments)?)
    } else if name == "reply_to_comment" {
        parse_reply(arguments)?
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

fn parse_reply(arguments: &Value) -> Result<Tool, String> {
    let point = match arguments.get("point_id") {
        None => return Err("Missing required argument: point_id".into()),
        Some(id) => id.as_i64().ok_or("point_id must be an integer")?,
    };
    let body = arguments["body"].as_str().map(str::trim).filter(|s| !s.is_empty()).ok_or("A reply needs a non-empty body")?;
    if body.chars().nth(MAX_REPLY).is_some() {
        return Err(format!("Replies are limited to {MAX_REPLY} characters"));
    }
    let agent = arguments["agent"].as_str().map(|s| {
        let clean: String = s.chars().filter(|c| !c.is_control()).collect();
        clean.trim().chars().take(MAX_REPLY_AGENT).collect::<String>().trim_end().to_string()
    });
    let resolved = arguments.get("resolved").map(|v| v.as_bool().ok_or("resolved must be true or false")).transpose()?;
    Ok(Tool::Reply(point, review::Reply {
        author: review::Author::Agent,
        agent: agent.filter(|s| !s.is_empty()),
        body: Some(body.into()),
        resolved,
        comment: None,
        created_at: 0,
    }))
}

fn parse_wait(arguments: &Value) -> Result<WaitSpec, String> {
    let until = match arguments.get("until").and_then(Value::as_str) {
        None | Some("completed") => Until::Completed,
        Some("any_change") => Until::AnyChange,
        Some(_) => return Err("until must be \"completed\" or \"any_change\"".into()),
    };
    let seconds = match arguments.get("timeout_seconds") {
        None | Some(Value::Null) => WAIT_DEFAULT_SECS,
        Some(value) => value.as_f64().filter(|n| n.is_finite()).ok_or("timeout_seconds must be a number")?
            .clamp(1.0, WAIT_MAX_SECS as f64) as u64,
    };
    Ok(WaitSpec { timeout: Duration::from_secs(seconds), until })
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
            let Some(name @ ("open_document" | "add_review_points" | "review_status" | "wait_for_review" | "reply_to_comment")) = params["name"].as_str() else {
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
        Tool::Reply(point, reply) => return reply_to_comment(&review_data_dir()?, &cwd, &path, point, reply),
        // serve_requests runs waits on their own threads; one never reaches the delivery worker.
        Tool::Wait(_) => return Err(Reason::InvalidReply),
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

/// Adds an agent's entry under a comment without the app. Repeating the newest entry writes nothing.
// ponytail: no lock between helpers, so replies sent at the same moment can pass the limit by a few.
#[cfg(any(windows, test))]
fn reply_to_comment(
    dir: &std::path::Path,
    cwd: &std::path::Path,
    path: &std::path::Path,
    point: i64,
    mut reply: review::Reply,
) -> Result<String, Reason> {
    const SAVED: &str = "Reply saved.";
    check_review_project(cwd, path)?;
    let status = review::read_canonical_status(dir, path).map_err(|_| Reason::ReviewUnavailable)?;
    let point = status.points.iter().find(|p| i64::from(p.id) == point).ok_or(Reason::UnknownPoint)?;
    if !point.answerable() { return Err(Reason::NotAComment); }
    reply.comment.clone_from(&point.comment);
    reply.created_at = review::now_ms();
    if let Some(last) = point.replies.last() {
        if *last == (review::Reply { created_at: last.created_at, ..reply.clone() }) { return Ok(SAVED.into()); }
    }
    if point.replies.len() >= MAX_REPLIES { return Err(Reason::TooManyReplies); }
    let uuid = presence::random_id().ok_or(Reason::ReviewUnavailable)?;
    review::save_reply(dir, path, point, reply, &uuid).map_err(|_| Reason::ReviewUnavailable)?;
    Ok(SAVED.into())
}

#[cfg(any(windows, test))]
fn review_status(dir: &std::path::Path, cwd: &std::path::Path, path: &std::path::Path) -> Result<String, Reason> {
    check_review_project(cwd, path)?;
    let status = review::read_canonical_status(dir, path).map_err(|_| Reason::ReviewUnavailable)?;
    status_json(path, status, None)
}

/// The working project's Git root matches the Mac's project default. An ordinary Folder uses cwd.
#[cfg(any(windows, test))]
fn check_review_project(cwd: &std::path::Path, path: &std::path::Path) -> Result<(), Reason> {
    let cwd = dunce::canonicalize(cwd).map_err(|_| Reason::InvalidPath)?;
    let project = cwd.ancestors().find(|dir| dir.join(".git").exists()).unwrap_or(&cwd);
    if !path.starts_with(project) { return Err(Reason::OutsideReviewProject); }
    Ok(())
}

/// The review_status report; `wait_for_review` adds its `event`.
#[cfg(any(windows, test))]
fn status_json(path: &std::path::Path, status: review::Status, event: Option<&str>) -> Result<String, Reason> {
    let shown_path = path.to_str().ok_or(Reason::InvalidPath)?;
    let unresolved = status.points.iter().filter(|p| p.answerable() && !p.resolved).count();
    let points: Vec<_> = status.points.into_iter().map(|point| json!({
        "resolved":point.resolved,
        "replies":point.replies.iter().map(|r| json!({
            "author":r.author, "agent":r.agent, "body":r.body, "resolved":r.resolved, "created_at":iso_time(r.created_at),
        })).collect::<Vec<_>>(),
        "id":point.id, "source":point.source, "kind":point.kind, "heading":point.heading,
        "quote":point.quote, "note":point.note, "agent":point.agent, "comment":point.comment,
        "checked_at":point.checked_at.and_then(iso_time), "checked_by":point.checked_by,
    })).collect();
    let mut report = json!({
        "path":shown_path, "completed_at":status.completed_at.and_then(iso_time), "points":points,
        "unresolved_comments":unresolved,
    });
    if let Some(event) = event { report["event"] = json!(event); }
    Ok(report.to_string())
}

#[cfg(windows)]
fn wait_for_review(call: Call, cancelled: &dyn Fn() -> bool) -> Result<Option<String>, Reason> {
    let Tool::Wait(spec) = call.tool else { return Err(Reason::InvalidReply) };
    let cwd = std::env::current_dir().map_err(|_| Reason::InvalidPath)?;
    let path = document_path::from_helper(&call.path, &cwd)?;
    check_review_project(&cwd, &path)?;
    let dir = review_data_dir()?;
    match marked_wait(&dir, &path, spec, WAIT_POLL, cancelled)? {
        Some((status, event)) => status_json(&path, status, Some(event)).map(Some),
        None => Ok(None),
    }
}

#[cfg(not(windows))]
fn wait_for_review(_: Call, _: &dyn Fn() -> bool) -> Result<Option<String>, Reason> {
    Err(Reason::PipeUnavailable)
}

/// `poll_review` on the stored review, with the marker that shows the wait on the card. Every ending deletes the
/// marker, except a timeout.
#[cfg(any(windows, test))]
fn marked_wait(
    dir: &std::path::Path,
    path: &std::path::Path,
    spec: WaitSpec,
    interval: Duration,
    cancelled: &dyn Fn() -> bool,
) -> Result<Option<(review::Status, &'static str)>, Reason> {
    let marker = review::WaitMarker::start(dir, path);
    let read = || {
        marker.touch();
        review::read_canonical_status(dir, path).map_err(|_| Reason::ReviewUnavailable)
    };
    let result = poll_review(read, spec, interval, cancelled);
    if matches!(result, Ok(Some((_, "timeout")))) { marker.hold(); }
    result
}

/// What `wait_for_review` compares between polls, as on the Mac: the completion time and every checked point's check
/// time, checker and comment, and the person's own entries under the comments (an agent's never count). Rule points a
/// disk change regenerates are unchecked, so they never count as activity.
#[derive(Debug, PartialEq, Eq)]
struct ReviewSignature {
    completed_at: Option<i64>,
    checks: Vec<(u32, i64, Option<review::CheckedBy>, Option<String>)>,
    user_replies: Vec<(u32, review::Reply)>,
}

impl ReviewSignature {
    fn of(status: &review::Status) -> Self {
        let mut checks: Vec<_> = status.points.iter()
            .filter_map(|p| p.checked_at.map(|at| (p.id, at, p.checked_by, p.comment.clone())))
            .collect();
        checks.sort_unstable_by_key(|check| check.0);
        let user_replies = status.points.iter()
            .flat_map(|p| p.replies.iter().filter(|r| r.author == review::Author::User).map(|r| (p.id, r.clone())))
            .collect();
        Self { completed_at: status.completed_at, checks, user_replies }
    }

    /// The event the change from `baseline` means, or `None` to keep waiting.
    fn event(&self, baseline: &Self, until: Until) -> Option<&'static str> {
        if self.completed_at.is_some() && self.completed_at != baseline.completed_at { return Some("completed"); }
        if until == Until::AnyChange && (&self.checks, &self.user_replies) != (&baseline.checks, &baseline.user_replies) {
            return Some("changed");
        }
        None
    }
}

/// Reads the review every `interval` until it reaches `spec.until` or `spec.timeout` passes (event `timeout`).
/// `Ok(None)` when cancelled.
fn poll_review(
    read: impl Fn() -> Result<review::Status, Reason>,
    spec: WaitSpec,
    interval: Duration,
    cancelled: &dyn Fn() -> bool,
) -> Result<Option<(review::Status, &'static str)>, Reason> {
    let start = Instant::now();
    let baseline = ReviewSignature::of(&read()?);
    loop {
        let remaining = spec.timeout.saturating_sub(start.elapsed());
        if !remaining.is_zero() { thread::sleep(remaining.min(interval)); }
        if cancelled() { return Ok(None); }
        let status = read()?;
        if let Some(event) = ReviewSignature::of(&status).event(&baseline, spec.until) {
            return Ok(Some((status, event)));
        }
        if start.elapsed() >= spec.timeout { return Ok(Some((status, "timeout"))); }
    }
}

/// Unix milliseconds as UTC, to the second.
#[cfg(any(windows, test))]
fn iso_time(ms: i64) -> Option<String> {
    let seconds = ms.div_euclid(1000);
    let (days, time) = (seconds.div_euclid(86_400), seconds.rem_euclid(86_400));
    // Days to a civil date, counted in 400-year eras from 0000-03-01 so the leap day ends a year.
    let days = days + 719_468;
    let (era, day) = (days.div_euclid(146_097), days.rem_euclid(146_097));
    let year = (day - day / 1460 + day / 36_524 - day / 146_096) / 365;
    let day = day - (365 * year + year / 4 - year / 100);
    let month = (5 * day + 2) / 153;
    let date = day - (153 * month + 2) / 5 + 1;
    let (month, next) = if month < 10 { (month + 3, 0) } else { (month - 9, 1) };
    let year = year + era * 400 + next;
    (0..=9999).contains(&year).then(|| format!(
        "{year:04}-{month:02}-{date:02}T{:02}:{:02}:{:02}Z", time / 3600, time / 60 % 60, time % 60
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
