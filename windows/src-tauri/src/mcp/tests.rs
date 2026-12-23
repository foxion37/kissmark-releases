use super::*;
use crate::presence::{Link, Timing};
use crate::wire::{ProbeReply, ProbeRequest, RegisterReply, RegisterStatus, Registration};
use serde::{de::DeserializeOwned, Serialize};
use std::io::{BufReader, Cursor, Read};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::mpsc::{Receiver, RecvTimeoutError, Sender};
use std::thread::JoinHandle;
use std::time::Duration;

/// Only bounds a failing test; passing tests wait on events, not on this.
const WAIT: Duration = Duration::from_secs(10);
/// A ping timeout the tests never reach.
const PATIENT: u64 = 60_000;

fn timing(ping_ms: u64) -> Timing {
    Timing {
        ping: Duration::from_millis(ping_ms),
        pipe: WAIT,
        retry: Duration::from_millis(5),
        poll: Duration::from_millis(5),
    }
}

/// Presence whose app is never running.
fn idle() -> Presence {
    Presence::new(|| Err(io::ErrorKind::NotFound.into()), timing(PATIENT))
}

// ---- stdio ----

#[test]
fn stdio_keeps_newline_frames_and_request_ids() {
    let input = br#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18"}}
{"jsonrpc":"2.0","method":"notifications/initialized"}
{"jsonrpc":"2.0","id":"probe","method":"ping"}
{"jsonrpc":"2.0","id":2,"method":"tools/list"}
"#;
    let responses = serve(input, |_| unreachable!());
    assert_eq!(responses.len(), 3);
    assert_eq!(responses[0]["result"]["protocolVersion"], "2025-06-18");
    assert_eq!(responses[1], json!({"jsonrpc":"2.0","id":"probe","result":{}}));
    let tools = responses[2]["result"]["tools"].as_array().unwrap();
    assert_eq!(tools.iter().map(|tool| tool["name"].as_str().unwrap()).collect::<Vec<_>>(),
        ["open_document", "add_review_points", "review_status", "wait_for_review", "reply_to_comment"]);
    assert_eq!(tools[4]["inputSchema"]["required"], json!(["path", "point_id", "body"]));
    assert_eq!(tools[0]["inputSchema"]["properties"]["points"]["items"]["properties"]["quote"]["description"],
        "Exact sentence from the document (1-500 characters).");
    assert_eq!(tools[1]["inputSchema"]["required"], json!(["path", "points"]));
    assert_eq!(tools[2]["inputSchema"]["required"], json!(["path"]));
    assert_eq!(tools[3]["inputSchema"]["properties"]["until"]["enum"], json!(["completed", "any_change"]));
}

// ---- wait_for_review ----

#[test]
fn wait_arguments_default_clamp_and_refuse() {
    let spec = |arguments: Value| parse_wait(&arguments);
    assert_eq!(spec(json!({})).unwrap(), WaitSpec { timeout: Duration::from_secs(WAIT_DEFAULT_SECS), until: Until::Completed });
    assert_eq!(spec(json!({"timeout_seconds":0, "until":"any_change"})).unwrap(),
        WaitSpec { timeout: Duration::from_secs(1), until: Until::AnyChange });
    assert_eq!(spec(json!({"timeout_seconds":99_999})).unwrap().timeout, Duration::from_secs(WAIT_MAX_SECS));
    assert!(spec(json!({"until":"soon"})).is_err());
    assert!(spec(json!({"timeout_seconds":"long"})).is_err());
    assert!(parse_call("wait_for_review", &json!({})).is_err(), "path is required");
}

fn point(id: u32, checked_at: Option<i64>, comment: Option<&str>) -> review::Point {
    review::Point {
        id, source: review::Source::Agent, kind: "agent".into(), heading: None, quote: format!("q{id}"), note: None,
        agent: None, checked_at, checked_by: checked_at.map(|_| review::CheckedBy::User), comment: comment.map(str::to_owned),
        created_at: 1, replies: Vec::new(), resolved: false,
    }
}

#[test]
fn a_wait_returns_on_completion_on_any_change_or_at_its_timeout() {
    let reads = |statuses: Vec<review::Status>| {
        let statuses = Mutex::new(statuses.into_iter());
        move || -> Result<review::Status, Reason> { Ok(statuses.lock().unwrap().next().expect("no more reads")) }
    };
    let open = review::Status { points: vec![point(1, None, None), point(2, None, None)], completed_at: None, waiting: false };
    let checked = review::Status { points: vec![point(1, Some(10), Some("ok")), point(2, None, None)], completed_at: None, waiting: false };
    let completed = review::Status { points: vec![point(1, Some(10), Some("ok")), point(2, Some(20), None)], completed_at: Some(20), waiting: false };
    // New unchecked rule points (a disk change) are not the person's activity.
    let regenerated = review::Status { points: vec![point(1, None, None), point(3, None, None)], completed_at: None, waiting: false };
    let spec = |until| WaitSpec { timeout: Duration::from_secs(5), until };
    let never = || false;

    let (status, event) = poll_review(reads(vec![open.clone(), regenerated.clone(), checked.clone(), completed.clone()]),
        spec(Until::Completed), Duration::ZERO, &never).unwrap().unwrap();
    assert_eq!((event, status.completed_at), ("completed", Some(20)));

    let (status, event) = poll_review(reads(vec![open.clone(), regenerated.clone(), checked.clone()]),
        spec(Until::AnyChange), Duration::ZERO, &never).unwrap().unwrap();
    assert_eq!((event, status.points[0].comment.as_deref()), ("changed", Some("ok")));

    // A completion that was already there when the wait started is not news.
    let short = WaitSpec { timeout: Duration::from_millis(30), until: Until::Completed };
    let same = || -> Result<review::Status, Reason> { Ok(completed.clone()) };
    let (_, event) = poll_review(same, short, Duration::from_millis(5), &never).unwrap().unwrap();
    assert_eq!(event, "timeout");

    let cancelled = || true;
    assert!(poll_review(|| Ok(open.clone()), spec(Until::Completed), Duration::ZERO, &cancelled).unwrap().is_none());
    assert_eq!(poll_review(|| Err(Reason::ReviewUnavailable), spec(Until::Completed), Duration::ZERO, &never).unwrap_err(),
        Reason::ReviewUnavailable);
}

#[test]
fn a_wait_shows_its_marker_and_only_a_timeout_leaves_it() {
    let folder = tempfile::tempdir().unwrap();
    let file = folder.path().join("a.md");
    std::fs::write(&file, "x").unwrap();
    let path = dunce::canonicalize(file).unwrap();
    let files = Mutex::new(files::State::default());
    files.lock().unwrap().pins.push(files::Grant::from_saved(&path).unwrap());
    files::refresh_pending_pins(&files, std::iter::once(path.to_str().unwrap()));
    files.lock().unwrap().open_document(path.to_str().unwrap()).unwrap();
    let data = tempfile::tempdir().unwrap();
    let dir = data.path();
    let mut state = review::ReviewState::default();
    let id = state.open(dir, &path, "x").unwrap().document_id;
    let act = |action| { state.apply(dir, &files, id, action).unwrap().unwrap() };
    let markers = || std::fs::read_dir(dir.join("waits")).unwrap().flatten()
        .flat_map(|key| std::fs::read_dir(key.path()).unwrap().flatten()).count();
    // `during` runs at the first poll, while the marker must be there; its result cancels.
    let wait = |until, timeout, during: &dyn Fn() -> bool| {
        let cancelled = || { assert_eq!(markers(), 1); during() };
        marked_wait(dir, &path, WaitSpec { timeout: Duration::from_millis(timeout), until }, Duration::from_millis(1), &cancelled)
    };

    let changed = wait(Until::AnyChange, 5000, &|| {
        act(review::Action::AddUser { quote: "q".into(), comment: "c".into(), heading: None });
        false
    });
    assert_eq!((changed.unwrap().unwrap().1, markers()), ("changed", 0));
    let completed = wait(Until::Completed, 5000, &|| { act(review::Action::Complete { text: "x".into() }); false });
    assert_eq!((completed.unwrap().unwrap().1, markers()), ("completed", 0));
    assert_eq!((wait(Until::Completed, 5000, &|| true).unwrap(), markers()), (None, 0));
    assert_eq!((wait(Until::Completed, 5, &|| false).unwrap().unwrap().1, markers()), ("timeout", 1));

    // A review that cannot be read: the record of another Document under this one's name.
    let record = std::fs::read_dir(dir.join("reviews")).unwrap().flatten().next().unwrap().path();
    std::fs::write(record, r#"{"version":1,"path":"elsewhere"}"#).unwrap();
    assert_eq!((wait(Until::Completed, 5000, &|| false), markers()), (Err(Reason::ReviewUnavailable), 0));
}

fn entry(author: review::Author, body: Option<&str>, resolved: Option<bool>) -> review::Reply {
    review::Reply { author, agent: None, body: body.map(str::to_owned), resolved, comment: None, created_at: 5 }
}

#[test]
fn a_wait_wakes_for_the_persons_entry_but_not_for_an_agents() {
    let status = |replies| review::Status {
        points: vec![review::Point { replies, ..point(1, Some(10), Some("why?")) }], completed_at: None, waiting: false,
    };
    let baseline = ReviewSignature::of(&status(vec![]));
    let answered = entry(review::Author::Agent, Some("done"), Some(true));
    let reopened = entry(review::Author::User, None, Some(false));
    assert_eq!(ReviewSignature::of(&status(vec![answered.clone()])).event(&baseline, Until::AnyChange), None);
    let after = ReviewSignature::of(&status(vec![answered, reopened]));
    assert_eq!(after.event(&baseline, Until::AnyChange), Some("changed"));
    assert_eq!(after.event(&baseline, Until::Completed), None);
}

// ---- reply_to_comment ----

#[test]
fn reply_arguments_are_cleaned_and_limited() {
    let parse = |extra: Value| {
        let mut arguments = json!({"path":"a.md", "point_id":3, "body":" ok \n"});
        arguments.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
        parse_call("reply_to_comment", &arguments).map(|call| match call.tool {
            Tool::Reply(point, reply) => (point, reply),
            _ => panic!("expected a reply"),
        })
    };
    let (point, reply) = parse(json!({"agent":format!(" a\u{7}{}", "b".repeat(80)), "resolved":true})).unwrap();
    assert_eq!((point, reply.body.as_deref(), reply.resolved), (3, Some("ok"), Some(true)));
    assert_eq!(reply.agent, Some(format!("a{}", "b".repeat(63))));
    let (_, reply) = parse(json!({"agent":" \n"})).unwrap();
    assert_eq!((reply.agent, reply.resolved), (None, None));
    assert!(parse(json!({"body":"한".repeat(MAX_REPLY)})).is_ok());
    for bad in [
        json!({"body":"한".repeat(MAX_REPLY + 1)}), json!({"body":" \n"}), json!({"body":4}),
        json!({"resolved":"true"}), json!({"resolved":null}), json!({"point_id":"3"}), json!({"point_id":1.5}),
    ] {
        assert!(parse(bad.clone()).is_err(), "{bad}");
    }
}

#[test]
fn replies_are_validated_saved_once_and_reported() {
    let dir = tempfile::tempdir().unwrap();
    let project = tempfile::tempdir().unwrap();
    let file = project.path().join("a.md");
    std::fs::write(&file, "x").unwrap();
    let path = dunce::canonicalize(file).unwrap();
    let files = Mutex::new(files::State::default());
    files.lock().unwrap().pins.push(files::Grant::from_saved(&path).unwrap());
    files::refresh_pending_pins(&files, std::iter::once(path.to_str().unwrap()));
    files.lock().unwrap().open_document(path.to_str().unwrap()).unwrap();
    let mut state = review::ReviewState::default();
    let opened = state.open(dir.path(), &path, "## Decision\nA sentence.").unwrap();
    let rule = i64::from(opened.status.points[0].id);
    let after = state.apply(dir.path(), &files, opened.document_id, review::Action::AddUser {
        quote: "sentence".into(), comment: String::new(), heading: None,
    }).unwrap().unwrap();
    let mine = i64::from(after.points.last().unwrap().id);
    let send = |point, body: &str, resolved| {
        reply_to_comment(dir.path(), project.path(), &path, point, entry(review::Author::Agent, Some(body), resolved))
    };
    let report = || -> Value {
        serde_json::from_str(&review_status(dir.path(), project.path(), &path).unwrap()).unwrap()
    };

    assert_eq!(send(rule, "a", None), Err(Reason::NotAComment));
    assert_eq!(send(99, "a", None), Err(Reason::UnknownPoint));
    assert_eq!(send(-1, "a", None), Err(Reason::UnknownPoint));
    let outside = tempfile::tempdir().unwrap();
    assert_eq!(reply_to_comment(dir.path(), outside.path(), &path, mine, entry(review::Author::Agent, Some("a"), None)),
        Err(Reason::OutsideReviewProject));
    assert_eq!(report()["unresolved_comments"], 1);
    assert_eq!(report()["points"][0]["replies"], json!([]));

    assert_eq!(send(mine, "0", Some(true)).unwrap(), "Reply saved.");
    assert_eq!(send(mine, "0", Some(true)).unwrap(), "Reply saved.");
    let parsed = report();
    let point = &parsed["points"][1];
    assert_eq!((&parsed["unresolved_comments"], &point["resolved"]), (&json!(0), &json!(true)));
    assert_eq!(point["replies"].as_array().unwrap().len(), 1, "a repeated reply writes nothing");
    let reply = &point["replies"][0];
    assert_eq!((&reply["author"], &reply["agent"], &reply["body"], &reply["resolved"]),
        (&json!("agent"), &Value::Null, &json!("0"), &json!(true)));
    assert!(reply["created_at"].as_str().unwrap().ends_with('Z'));

    for n in 1..MAX_REPLIES {
        send(mine, &n.to_string(), None).unwrap();
    }
    assert_eq!(send(mine, "one more", None), Err(Reason::TooManyReplies));
    assert_eq!(send(mine, "49", None).unwrap(), "Reply saved.", "a retry of the last one is still safe");
    let parsed = report();
    let bodies: Vec<_> = parsed["points"][1]["replies"].as_array().unwrap().iter().map(|r| r["body"].as_str().unwrap().to_string()).collect();
    assert_eq!(bodies, (0..MAX_REPLIES).map(|n| n.to_string()).collect::<Vec<_>>());
    assert_eq!(parsed["points"][1]["resolved"], true, "an entry that does not set it keeps it");
}

#[test]
fn iso_time_is_utc_across_leap_days_and_the_epoch() {
    for (ms, expected) in [
        (0, "1970-01-01T00:00:00Z"), (-1, "1969-12-31T23:59:59Z"), (951_782_400_000, "2000-02-29T00:00:00Z"),
        (1_709_251_199_999, "2024-02-29T23:59:59Z"), (4_107_542_400_000, "2100-03-01T00:00:00Z"),
    ] {
        assert_eq!(iso_time(ms).as_deref(), Some(expected));
    }
    assert_eq!(iso_time(i64::MAX), None);
}

fn held_or_done(call: Call, cancelled: &dyn Fn() -> bool) -> Result<Option<String>, Reason> {
    let Tool::Wait(spec) = call.tool else { panic!("expected a wait") };
    if call.path.ends_with("done.md") {
        assert_eq!(spec, WaitSpec { timeout: Duration::from_secs(5), until: Until::AnyChange });
        return Ok(Some("reviewed".into()));
    }
    while !cancelled() {
        thread::sleep(Duration::from_millis(2));
    }
    Ok(None)
}

#[test]
fn review_waits_run_beside_other_calls_and_end_without_a_reply_at_eof() {
    let input = br#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18"}}
{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"wait_for_review","arguments":{"path":"C:\\p\\held.md"}}}
{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"wait_for_review","arguments":{"path":"C:\\p\\done.md","until":"any_change","timeout_seconds":5}}}
{"jsonrpc":"2.0","id":4,"method":"ping"}
{"jsonrpc":"2.0","id":5,"method":"tools/call","params":{"name":"wait_for_review","arguments":{"path":"C:\\p\\held.md","until":"soon"}}}
"#;
    let (frames, output) = mpsc::channel();
    serve_stdio_with(Cursor::new(input.to_vec()), ChannelWriter(frames), |_| unreachable!(), Arc::new(held_or_done), &idle())
        .unwrap();
    let responses: Vec<Value> = output.try_iter().map(|frame| serde_json::from_slice(&frame).unwrap()).collect();
    let by_id = |id: i64| responses.iter().find(|r| r["id"] == id).cloned();
    assert_eq!(by_id(3).unwrap()["result"], json!({"content":[{"type":"text", "text":"reviewed"}], "isError":false}));
    assert_eq!(by_id(4).unwrap()["result"], json!({}));
    assert_eq!(by_id(5).unwrap()["result"]["isError"], true);
    assert!(by_id(2).is_none(), "EOF ends a pending wait without a reply: {responses:?}");
    assert_eq!(responses.len(), 4);
}

#[test]
fn a_cancelled_wait_stops_while_the_session_goes_on() {
    let (input, lines) = mpsc::channel::<Vec<u8>>();
    let (frames, output) = mpsc::channel();
    let (stopped_tx, stopped) = mpsc::channel();
    let stopped_tx = Mutex::new(stopped_tx);
    let wait: Arc<WaitFn> = Arc::new(move |_: Call, cancelled: &dyn Fn() -> bool| {
        while !cancelled() {
            thread::sleep(Duration::from_millis(2));
        }
        stopped_tx.lock().unwrap().send(()).unwrap();
        Ok(None)
    });
    let server = thread::spawn(move || {
        let reader = BufReader::new(ChannelReader { lines, chunk: Vec::new(), at: 0 });
        serve_stdio_with(reader, ChannelWriter(frames), |_| unreachable!(), wait, &idle())
    });
    let send = |message: Value| input.send(format!("{message}\n").into_bytes()).unwrap();
    send(json!({"jsonrpc":"2.0", "id":"w", "method":"tools/call",
        "params":{"name":"wait_for_review", "arguments":{"path":"C:\\p\\a.md"}}}));
    send(json!({"jsonrpc":"2.0", "method":"notifications/cancelled", "params":{"requestId":"w"}}));
    stopped.recv_timeout(WAIT).expect("the cancelled wait stopped before EOF");
    send(json!({"jsonrpc":"2.0", "id":9, "method":"ping"}));
    let reply: Value = serde_json::from_slice(&output.recv_timeout(WAIT).unwrap()).unwrap();
    assert_eq!(reply, json!({"jsonrpc":"2.0", "id":9, "result":{}}), "no reply was sent for the cancelled wait");
    drop(input);
    server.join().unwrap().unwrap();
}

#[test]
fn malformed_and_oversized_lines_do_not_consume_the_next_request() {
    let mut input = b"{malformed}\n".to_vec();
    input.extend(std::iter::repeat_n(b'x', MAX_STDIO_BYTES + 1));
    input.extend_from_slice(b"\n{\"jsonrpc\":\"2.0\",\"id\":4,\"method\":\"ping\"}\r\n");
    let responses = serve(&input, |_| unreachable!());
    assert_eq!(responses.len(), 3);
    assert_eq!(responses[0]["error"]["code"], -32700);
    assert_eq!(responses[1]["error"]["code"], -32700);
    assert_eq!(responses[2]["id"], 4);
    assert_eq!(responses[2]["result"], json!({}));
}

#[test]
fn rpc_rejects_invalid_requests_and_unknown_methods() {
    let input = br#"[]
{"id":1,"method":"ping"}
{"jsonrpc":"2.0","id":true,"method":"ping"}
{"jsonrpc":"2.0","id":2,"method":"unknown"}
{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"unknown"}}
"#;
    let responses = serve(input, |_| unreachable!());
    assert_eq!(responses.len(), 5);
    for response in &responses[..3] {
        assert_eq!(response["error"]["code"], -32600);
    }
    assert_eq!(responses[3]["error"]["code"], -32601);
    assert_eq!(responses[4]["error"]["code"], -32602);
}

#[test]
fn responses_from_the_agent_are_never_answered() {
    let input = br#"{"jsonrpc":"2.0","id":"stale","result":{}}
{"jsonrpc":"2.0","id":9,"error":{"code":-32601,"message":"no"}}
{"id":"stale","result":{}}
{"jsonrpc":"2.0","id":null,"error":{"code":-32700,"message":"Parse error"}}
{"jsonrpc":"2.0","id":3,"method":"ping"}
"#;
    assert_eq!(serve(input, |_| unreachable!()), [json!({"jsonrpc":"2.0","id":3,"result":{}})]);
}

#[test]
fn validation_never_dispatches_a_malformed_review_request() {
    let path = "example.md";
    for (points, expected) in [
        (Value::Null, "points must be an array of point objects"),
        (json!([4]), "points must be an array of point objects"),
        (json!([{"quote":""}]), "Each review point needs a non-empty quote"),
        (json!([{"quote":4}]), "Each review point needs a non-empty quote"),
        (json!([{"quote":"한".repeat(501)}]), "Review point quotes are limited to 500 characters"),
        (json!(vec![json!({"quote":"q"}); 21]), "At most 20 review points, got 21"),
        (json!([]), "Missing required argument: points"),
    ] {
        let input = json!({"jsonrpc":"2.0", "id":1, "method":"tools/call", "params":{
            "name":"add_review_points", "arguments":{"path":path, "points":points}
        }});
        let replies = serve(input.to_string().as_bytes(), |_| unreachable!());
        assert_eq!(replies[0]["result"]["isError"], true);
        assert_eq!(replies[0]["result"]["content"][0]["text"], expected);
    }
}

#[cfg(windows)]
#[test]
fn tool_passes_valid_points_and_propagates_app_rejection() {
    let quote = "e\u{301}".repeat(500);
    assert!(!wire::quote_fits(&format!("{quote}e\u{301}")));
    let input = json!({"jsonrpc":"2.0", "id":7, "method":"tools/call", "params":{
        "name":"open_document", "arguments":{"path":"example.md", "agent":"test", "points":
            vec![json!({"quote":quote, "heading":42, "note":"설명"}); 20]}
    }});
    let replies = serve_calls(input.to_string().as_bytes(), |call| {
        assert_eq!(call.path, "example.md");
        let Tool::Open(points) = call.tool else { panic!("expected open") };
        assert_eq!(points.len(), 20);
        assert_eq!(points[0].quote, "e\u{301}".repeat(500));
        assert_eq!(points[0].heading, None);
        assert_eq!(points[0].note.as_deref(), Some("설명"));
        assert_eq!(points[0].agent.as_deref(), Some("test"));
        Err(Reason::Cancelled)
    });
    assert_eq!(replies[0]["id"], 7);
    assert_eq!(replies[0]["result"]["isError"], true);
    assert!(replies[0]["result"]["content"][0]["text"].as_str().unwrap().contains("cancelled"));
}

#[cfg(windows)]
#[test]
fn status_works_without_an_app_and_never_exposes_the_snapshot() {
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("reviewed.md");
    std::fs::write(&file, "## Decision\nA public review sentence.").unwrap();
    let path = dunce::canonicalize(file).unwrap();
    {
        let files = Mutex::new(files::State::default());
        files.lock().unwrap().pins.push(files::Grant::from_saved(&path).unwrap());
        files::refresh_pending_pins(&files, std::iter::once(path.to_str().unwrap()));
        let doc = files.lock().unwrap().open_document(path.to_str().unwrap()).unwrap();
        let mut review = review::ReviewState::default();
        let opened = review.open(dir.path(), &path, &doc.text).unwrap();
        review.apply(dir.path(), &files, opened.document_id, review::Action::Comment {
            id: opened.status.points[0].id, comment: "Checked it".into(),
        }).unwrap().unwrap();
        review.apply(dir.path(), &files, opened.document_id, review::Action::Complete {
            text: "PRIVATE SNAPSHOT BODY".into(),
        }).unwrap().unwrap();
    }
    let project = path.parent().unwrap();
    std::fs::write(project.join(".git"), "gitdir: fixture\n").unwrap();
    let working_dir = project.join("nested");
    std::fs::create_dir(&working_dir).unwrap();
    let outside = tempfile::tempdir().unwrap();
    assert_eq!(review_status(dir.path(), outside.path(), &path), Err(Reason::OutsideReviewProject));
    let text = review_status(dir.path(), &working_dir, &path).unwrap();
    assert!(!text.contains("PRIVATE SNAPSHOT BODY"));
    let parsed: Value = serde_json::from_str(&text).unwrap();
    assert!(parsed["completed_at"].as_str().unwrap().ends_with('Z'));
    assert_eq!(parsed["points"][0]["checked_by"], "user");
    assert_eq!(parsed["points"][0]["comment"], "Checked it");
    assert!(parsed["points"][0]["checked_at"].as_str().unwrap().ends_with('Z'));
    assert_eq!(iso_time(0).as_deref(), Some("1970-01-01T00:00:00Z"));
}

#[test]
fn deliveries_beyond_the_queue_are_refused_as_busy_without_blocking_the_reader() {
    let (deliver, started, release) = blocking();
    let mut session = Session::start(idle(), deliver);
    session.send(call(1, "a.md"));
    started.recv_timeout(WAIT).unwrap();
    let last = MAX_QUEUED_CALLS as u64 + 1;
    for id in 2..=last {
        session.send(call(id, "a.md"));
    }
    session.send(call(last + 1, "a.md"));
    let refused = session.next();
    assert_eq!(refused["id"], last + 1);
    assert_eq!(refused["result"]["isError"], true);
    assert!(refused["result"]["content"][0]["text"].as_str().unwrap().contains("busy"));

    drop(release);
    let done: Vec<u64> = (1..=last).map(|_| session.next()["id"].as_u64().unwrap()).collect();
    assert_eq!(done, (1..=last).collect::<Vec<_>>());
    session.finish().unwrap();
}

/// Writes one byte at a time, so a frame that is not written under one lock gets interleaved.
struct Trickle(Arc<Mutex<Vec<u8>>>);

impl Write for Trickle {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        self.0.lock().unwrap().push(buf[0]);
        thread::yield_now();
        Ok(1)
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

#[test]
fn frames_from_the_reader_and_the_worker_are_never_interleaved() {
    let mut input = Vec::new();
    for id in 0..200u64 {
        let line = if id % 2 == 0 { json!({"jsonrpc":"2.0","id":id,"method":"ping"}) } else { call(id, "a.md") };
        input.extend_from_slice(line.to_string().as_bytes());
        input.push(b'\n');
    }
    let bytes = Arc::new(Mutex::new(Vec::new()));
    serve_stdio(Cursor::new(input), Trickle(bytes.clone()), |_| Err(Reason::Cancelled), &idle()).unwrap();
    let bytes = bytes.lock().unwrap();
    let frames: Vec<Value> = bytes
        .split(|byte| *byte == b'\n')
        .filter(|line| !line.is_empty())
        .map(|line| serde_json::from_slice(line).unwrap())
        .collect();
    assert_eq!(frames.len(), 200);
}

// ---- presence ----

#[test]
fn presence_starts_once_after_a_written_initialize_response_and_initialized() {
    let presence = idle();
    let send = |_: &Value| -> io::Result<()> { Ok(()) };
    assert!(!presence.did_initialize(send));
    presence.did_respond_to_initialize(&agent());
    assert!(presence.did_initialize(send));
    assert!(!presence.did_initialize(send));
    presence.stop();
    presence.join();
    assert!(!presence.did_initialize(send));
}

#[test]
fn an_initialize_error_never_starts_presence() {
    let connects = Arc::new(AtomicUsize::new(0));
    let counter = connects.clone();
    let presence = Presence::new(
        move || {
            counter.fetch_add(1, Ordering::SeqCst);
            Err(io::ErrorKind::NotFound.into())
        },
        timing(PATIENT),
    );
    let input = br#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":[]}
{"jsonrpc":"2.0","method":"notifications/initialized"}
{"jsonrpc":"2.0","id":2,"method":"ping"}
"#;
    let (frames, output) = mpsc::channel();
    serve_stdio(Cursor::new(input.to_vec()), ChannelWriter(frames), |_| unreachable!(), &presence).unwrap();
    let first: Value = serde_json::from_slice(&output.try_recv().unwrap()).unwrap();
    assert_eq!(first["error"]["code"], -32602);
    assert_eq!(connects.load(Ordering::SeqCst), 0);
}

#[test]
fn initialized_with_non_object_params_does_not_start_presence() {
    let malformed = json!({"jsonrpc":"2.0","method":"notifications/initialized","params":[]});
    assert!(matches!(respond(&malformed), Outcome::Silent));
}

#[test]
fn presence_registers_this_process_and_answers_a_correlated_probe() {
    let (mut session, app, registration) = connect(PATIENT, agent(), |_| unreachable!());
    let instance = &registration.instance;
    assert_eq!(registration.validate(std::process::id()), RegisterStatus::Accepted);
    assert_eq!((instance.client_name.as_str(), instance.client_version.as_str()), ("Test Agent", "1.2.3"));
    assert_eq!(instance.working_directory, std::env::current_dir().unwrap().to_string_lossy().into_owned());

    let prefix = format!("kissmark-ping-{}-", instance.id);
    for (sequence, probe) in [(1, 7), (2, 8)] {
        app.probe(probe);
        let id = session.ping();
        assert_eq!(id, format!("{prefix}{sequence}"));
        session.respond(&id, json!({}));
        let reply = app.reply();
        assert!(reply.matches(probe) && reply.succeeded);
    }
    session.finish().unwrap();
    app.closed();
}

#[test]
fn registration_fits_unusual_client_info_to_the_wire_limits() {
    let name = format!("{}\u{7}", "x".repeat(1000));
    let (mut session, app, registration) = connect(PATIENT, json!({"clientInfo":{"name":name,"version":"  "}}), |_| unreachable!());
    assert_eq!(registration.validate(std::process::id()), RegisterStatus::Accepted);
    assert_eq!(registration.instance.client_name.len(), 256);
    assert_eq!(registration.instance.client_version, "unknown");
    session.finish().unwrap();
    app.closed();

    let (mut session, app, registration) = connect(PATIENT, json!({}), |_| unreachable!());
    assert_eq!(registration.validate(std::process::id()), RegisterStatus::Accepted);
    assert_eq!(registration.instance.client_name, "unknown");
    session.finish().unwrap();
    app.closed();
}

#[test]
fn only_a_matching_success_response_satisfies_a_probe() {
    let (mut session, app, _) = connect(PATIENT, agent(), |_| unreachable!());
    // An error, a non-object result and no result at all fail the probe at once, even though a
    // success for another id arrived first and must not count.
    let failures: [fn(&str) -> Value; 3] = [
        |id| json!({"jsonrpc":"2.0","id":id,"error":{"code":-32601,"message":"Method not found"}}),
        |id| json!({"jsonrpc":"2.0","id":id,"result":"pong"}),
        |id| json!({"jsonrpc":"2.0","id":id}),
    ];
    for (n, failure) in failures.iter().enumerate() {
        let probe = n as u64 + 1;
        app.probe(probe);
        let id = session.ping();
        session.respond("other", json!({}));
        session.send(failure(&id));
        let reply = app.reply();
        assert!(reply.matches(probe) && !reply.succeeded);
    }
    app.probe(9);
    let id = session.ping();
    session.respond(&id, json!({}));
    let reply = app.reply();
    assert!(reply.matches(9) && reply.succeeded);
    assert_no_stray_output(&session);
    session.finish().unwrap();
}

#[test]
fn a_probe_without_a_matching_response_times_out_and_late_replies_are_ignored() {
    let (mut session, app, _) = connect(100, agent(), |_| unreachable!());
    app.probe(1);
    let stale = session.ping();
    let reply = app.reply();
    assert!(reply.matches(1) && !reply.succeeded);
    session.respond(&stale, json!({})); // late, nothing pending

    app.probe(2);
    let fresh = session.ping();
    assert_ne!(stale, fresh);
    session.respond(&stale, json!({})); // late, another probe pending
    session.send(json!({"id":fresh,"result":{}})); // not JSON-RPC 2.0
    let reply = app.reply();
    assert!(reply.matches(2) && !reply.succeeded);
    assert_no_stray_output(&session);
    session.finish().unwrap();
}

#[test]
fn a_blocked_delivery_does_not_stop_probe_responses() {
    let (deliver, started, release) = blocking();
    let (mut session, app, _) = connect(PATIENT, agent(), deliver);
    session.send(call(5, "a.md"));
    assert_eq!(started.recv_timeout(WAIT).unwrap(), "a.md");
    app.probe(1);
    let id = session.ping();
    session.respond(&id, json!({}));
    assert!(app.reply().succeeded);

    drop(release);
    let result = session.next();
    assert_eq!(result["id"], 5);
    assert_eq!(result["result"]["isError"], false);
    session.finish().unwrap();
    app.closed();
}

#[test]
fn stdio_eof_closes_presence_while_a_delivery_still_runs() {
    let (deliver, started, release) = blocking();
    let (mut session, app, _) = connect(PATIENT, agent(), deliver);
    session.send(call(5, "a.md"));
    started.recv_timeout(WAIT).unwrap();
    session.close_input();
    app.closed(); // the delivery is still blocked

    drop(release);
    session.finish().unwrap();
    assert_eq!(session.next()["id"], 5); // an accepted delivery is still answered
}

#[test]
fn stdio_eof_closes_presence_and_abandons_a_pending_probe() {
    let (mut session, app, _) = connect(PATIENT, agent(), |_| unreachable!());
    app.probe(1);
    session.ping(); // the helper now waits for the agent
    session.finish().unwrap();
    app.closed();
    assert!(app.from_helper.try_recv().is_err()); // no reply: the closed pipe is the answer
}

#[test]
fn a_stdout_failure_closes_presence() {
    let (mut session, app, _) = connect(PATIENT, agent(), |_| unreachable!());
    session.break_stdout();
    session.send(json!({"jsonrpc":"2.0","id":1,"method":"ping"}));
    app.closed();
    assert!(session.finish().is_err());
}

#[test]
fn presence_reconnects_with_the_same_id_and_a_continuing_ping_sequence() {
    let ((first_app, first), (second_app, second), (third_app, third)) = (pair(), pair(), pair());
    let mut session = Session::start(Presence::new(connector(vec![first, second, third]), timing(PATIENT)), |_| unreachable!());
    session.send(initialize(agent()));
    session.next();
    session.send(initialized());

    // A refused registration is retried on a new connection.
    let refused: Registration = first_app.frame();
    first_app.send(&RegisterReply::new(RegisterStatus::DuplicateId));
    first_app.closed();

    let registration = second_app.accept();
    assert_eq!(registration.instance.id, refused.instance.id);
    second_app.probe(1);
    let id = session.ping();
    assert!(id.ends_with("-1"));
    session.respond(&id, json!({}));
    assert!(second_app.reply().succeeded);

    // A probe request the helper cannot use ends the connection, which is retried again.
    second_app.probe(0);
    second_app.closed();

    let registration = third_app.accept();
    assert_eq!(registration.instance.id, refused.instance.id);
    third_app.probe(2);
    let id = session.ping();
    assert!(id.ends_with("-2"));
    session.respond(&id, json!({}));
    assert!(third_app.reply().succeeded);
    session.finish().unwrap();
    third_app.closed();
}

// ---- test doubles ----

fn serve(input: &[u8], deliver: impl FnMut(&str) -> Result<(), Reason> + Send + 'static) -> Vec<Value> {
    let mut deliver = deliver;
    serve_calls(input, move |call| deliver(&call.path).map(|()| "Delivered".into()))
}

fn serve_calls(input: &[u8], deliver: impl FnMut(Call) -> Result<String, Reason> + Send + 'static) -> Vec<Value> {
    let (frames, output) = mpsc::channel();
    serve_stdio(Cursor::new(input.to_vec()), ChannelWriter(frames), deliver, &idle()).unwrap();
    output.try_iter().map(|frame| serde_json::from_slice(&frame).unwrap()).collect()
}

fn agent() -> Value {
    json!({"protocolVersion":"2025-06-18", "capabilities":{}, "clientInfo":{"name":"Test Agent", "version":"1.2.3"}})
}

fn initialize(params: Value) -> Value {
    json!({"jsonrpc":"2.0", "id":1, "method":"initialize", "params":params})
}

fn initialized() -> Value {
    json!({"jsonrpc":"2.0", "method":"notifications/initialized"})
}

fn call(id: u64, path: &str) -> Value {
    json!({"jsonrpc":"2.0", "id":id, "method":"tools/call",
        "params":{"name":"open_document", "arguments":{"path":path}}})
}

/// A delivery that blocks until `release` is dropped; `started` reports each path.
fn blocking() -> (impl FnMut(Call) -> Result<String, Reason> + Send + 'static, Receiver<String>, Sender<()>) {
    let (started, started_rx) = mpsc::channel();
    let (release, release_rx) = mpsc::channel::<()>();
    let deliver = move |call: Call| -> Result<String, Reason> {
        let _ = started.send(call.path);
        let _ = release_rx.recv();
        Ok("Delivered".into())
    };
    (deliver, started_rx, release)
}

/// The helper, the agent and the app: a started session whose presence is registered.
fn connect(
    ping_ms: u64,
    params: Value,
    deliver: impl FnMut(Call) -> Result<String, Reason> + Send + 'static,
) -> (Session, App, Registration) {
    let (app, link) = pair();
    let session = Session::start(Presence::new(connector(vec![link]), timing(ping_ms)), deliver);
    session.send(initialize(params));
    assert_eq!(session.next()["id"], 1);
    session.send(initialized());
    let registration = app.accept();
    (session, app, registration)
}

/// Everything the helper wrote so far was consumed; a ping answers next, so no earlier frame
/// (such as an error for a response) is left over.
fn assert_no_stray_output(session: &Session) {
    session.send(json!({"jsonrpc":"2.0", "id":"sentinel", "method":"ping"}));
    assert_eq!(session.next(), json!({"jsonrpc":"2.0", "id":"sentinel", "result":{}}));
}

/// `serve_stdio` on its own thread, stdin and stdout as channels.
struct Session {
    input: Option<Sender<Vec<u8>>>,
    output: Receiver<Vec<u8>>,
    thread: Option<JoinHandle<io::Result<()>>>,
}

impl Session {
    fn start(presence: Presence, deliver: impl FnMut(Call) -> Result<String, Reason> + Send + 'static) -> Session {
        let (input, lines) = mpsc::channel();
        let (frames, output) = mpsc::channel();
        let thread = thread::spawn(move || {
            let input = BufReader::new(ChannelReader { lines, chunk: Vec::new(), at: 0 });
            serve_stdio(input, ChannelWriter(frames), deliver, &presence)
        });
        Session { input: Some(input), output, thread: Some(thread) }
    }

    fn send(&self, message: Value) {
        let mut line = message.to_string().into_bytes();
        line.push(b'\n');
        self.input.as_ref().unwrap().send(line).unwrap();
    }

    fn next(&self) -> Value {
        serde_json::from_slice(&self.output.recv_timeout(WAIT).expect("stdout frame")).unwrap()
    }

    /// The next frame must be the helper's ping request. Returns its id.
    fn ping(&self) -> String {
        let ping = self.next();
        assert_eq!(ping["jsonrpc"], "2.0");
        assert_eq!(ping["method"], "ping");
        ping["id"].as_str().unwrap().to_owned()
    }

    fn respond(&self, id: &str, result: Value) {
        self.send(json!({"jsonrpc":"2.0", "id":id, "result":result}));
    }

    fn close_input(&mut self) {
        self.input = None;
    }

    fn break_stdout(&mut self) {
        self.output = mpsc::channel::<Vec<u8>>().1;
    }

    /// EOF on stdin; waits for `serve_stdio` to return.
    fn finish(&mut self) -> io::Result<()> {
        self.close_input();
        self.thread.take().unwrap().join().unwrap()
    }
}

struct ChannelReader {
    lines: Receiver<Vec<u8>>,
    chunk: Vec<u8>,
    at: usize,
}

impl Read for ChannelReader {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        if self.at == self.chunk.len() {
            match self.lines.recv() {
                Ok(chunk) => (self.chunk, self.at) = (chunk, 0),
                Err(_) => return Ok(0),
            }
        }
        let len = buf.len().min(self.chunk.len() - self.at);
        buf[..len].copy_from_slice(&self.chunk[self.at..self.at + len]);
        self.at += len;
        Ok(len)
    }
}

/// One channel message per written frame.
struct ChannelWriter(Sender<Vec<u8>>);

impl Write for ChannelWriter {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        self.0.send(buf.to_vec()).map_err(|_| io::Error::from(io::ErrorKind::BrokenPipe))?;
        Ok(buf.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

/// The app's end of a presence connection.
struct App {
    to_helper: Sender<Vec<u8>>,
    from_helper: Receiver<Vec<u8>>,
    closed: Receiver<()>,
}

/// The helper's end. Dropping it, which is what closing the pipe means, reports to `App::closed`.
struct AppLink {
    inbox: Mutex<Receiver<Vec<u8>>>,
    outbox: Sender<Vec<u8>>,
    closed: Sender<()>,
}

fn pair() -> (App, AppLink) {
    let (to_helper, inbox) = mpsc::channel();
    let (outbox, from_helper) = mpsc::channel();
    let (closed_tx, closed) = mpsc::channel();
    (App { to_helper, from_helper, closed }, AppLink { inbox: Mutex::new(inbox), outbox, closed: closed_tx })
}

/// Hands out `links` one per connection attempt; later attempts find no app.
fn connector(links: Vec<AppLink>) -> impl FnMut() -> io::Result<Box<dyn Link>> + Send + 'static {
    let mut links = links.into_iter();
    move || {
        links
            .next()
            .map(|link| Box::new(link) as Box<dyn Link>)
            .ok_or_else(|| io::Error::from(io::ErrorKind::NotFound))
    }
}

impl Link for AppLink {
    fn send(&self, frame: &[u8], _: Duration) -> io::Result<()> {
        self.outbox.send(frame.to_vec()).map_err(|_| io::Error::from(io::ErrorKind::BrokenPipe))
    }

    fn receive(&self, timeout: Option<Duration>) -> io::Result<Vec<u8>> {
        let inbox = self.inbox.lock().unwrap();
        let frame = match timeout {
            Some(timeout) => inbox.recv_timeout(timeout).map_err(|error| match error {
                RecvTimeoutError::Timeout => io::ErrorKind::TimedOut,
                RecvTimeoutError::Disconnected => io::ErrorKind::BrokenPipe,
            }),
            None => inbox.recv().map_err(|_| io::ErrorKind::BrokenPipe),
        };
        frame.map_err(io::Error::from)
    }
}

impl Drop for AppLink {
    fn drop(&mut self) {
        let _ = self.closed.send(());
    }
}

impl App {
    fn frame<T: DeserializeOwned>(&self) -> T {
        wire::decode(&self.from_helper.recv_timeout(WAIT).expect("frame from the helper")).expect("decodable frame")
    }

    fn send<T: Serialize>(&self, message: &T) {
        self.to_helper.send(wire::encode(message).unwrap()).unwrap();
    }

    /// Reads the registration and accepts it.
    fn accept(&self) -> Registration {
        let registration = self.frame();
        self.send(&RegisterReply::new(RegisterStatus::Accepted));
        registration
    }

    fn probe(&self, id: u64) {
        self.send(&ProbeRequest::new(id));
    }

    fn reply(&self) -> ProbeReply {
        self.frame()
    }

    fn closed(&self) {
        self.closed.recv_timeout(WAIT).expect("presence connection closed");
    }
}

// ---- Windows launch ----

#[cfg(windows)]
#[test]
fn a_cold_start_requires_the_active_nonzero_console_session() {
    for (session, console) in [(0, 0), (0, 1), (2, 1), (1, u32::MAX)] {
        let error = require_console_session(session, console).unwrap_err();
        assert_eq!(error.code(), "inactive_console_session");
    }
    assert_eq!(require_console_session(1, 1), Ok(()));
}

#[cfg(windows)]
#[test]
fn app_spawn_tries_breakaway_and_group_before_the_ordinary_spawn() {
    use windows_sys::Win32::Foundation::{ERROR_ACCESS_DENIED, ERROR_FILE_NOT_FOUND};
    use windows_sys::Win32::System::Threading::{CREATE_BREAKAWAY_FROM_JOB, CREATE_NEW_PROCESS_GROUP};

    let preferred = CREATE_BREAKAWAY_FROM_JOB | CREATE_NEW_PROCESS_GROUP;
    let mut tried = Vec::new();
    assert_eq!(spawn_app(|flags| { tried.push(flags); Ok(1) }).unwrap(), 1);
    assert_eq!(tried, [preferred]);

    tried.clear();
    assert_eq!(spawn_app(|flags| {
        tried.push(flags);
        if flags == 0 { Ok(2) } else { Err(io::Error::from_raw_os_error(ERROR_ACCESS_DENIED as i32)) }
    }).unwrap(), 2);
    assert_eq!(tried, [preferred, 0]);

    tried.clear();
    assert_eq!(spawn_app::<()>(|flags| {
        tried.push(flags);
        Err(io::Error::from_raw_os_error(ERROR_FILE_NOT_FOUND as i32))
    }).unwrap_err().raw_os_error(), Some(ERROR_FILE_NOT_FOUND as i32));
    assert_eq!(tried, [preferred]);
}
