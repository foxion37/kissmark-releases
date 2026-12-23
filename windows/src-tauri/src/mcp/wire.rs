// The app and helper compile this module and use opposite sides of the wire.
#![allow(dead_code)]

use crate::review::AgentPoint;
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use std::time::Duration;

pub(crate) const MAX_FRAME_BYTES: usize = 65_536;
const VERSION: u16 = 1;
pub(crate) const OPEN_TIME: Duration = Duration::from_secs(45);
pub(crate) const PING_TIMEOUT: Duration = Duration::from_secs(2);
pub(crate) const PIPE_TIMEOUT: Duration = Duration::from_secs(3);
pub(crate) const FRESHNESS: Duration = Duration::from_secs(15);
pub(crate) const MAX_CLIENT_BYTES: usize = 256;
pub(crate) const MAX_DIRECTORY_BYTES: usize = 32_768;
pub(crate) const MAX_POINTS: usize = 20;
const MAX_QUOTE: usize = 500;

pub(crate) fn valid_points(points: &[AgentPoint]) -> bool {
    points.len() <= MAX_POINTS && points.iter().all(|p| !p.quote.is_empty() && quote_fits(&p.quote))
}

pub(crate) fn quote_fits(quote: &str) -> bool {
    // Swift String.count counts graphemes. A quote within the scalar limit needs no segmentation.
    quote.chars().nth(MAX_QUOTE).is_none() || graphemes_fit(quote)
}

#[cfg(windows)]
fn graphemes_fit(quote: &str) -> bool {
    use std::{ffi::{c_char, c_void}, mem::transmute, sync::LazyLock};
    use windows_sys::Win32::Foundation::{FARPROC, HANDLE, HMODULE};
    type Open = unsafe extern "C" fn(i32, *const c_char, *const u16, i32, *mut i32) -> *mut c_void;
    type Next = unsafe extern "C" fn(*mut c_void) -> i32;
    type Close = unsafe extern "C" fn(*mut c_void);
    #[link(name = "kernel32", kind = "raw-dylib")]
    extern "system" {
        fn LoadLibraryExW(name: *const u16, file: HANDLE, flags: u32) -> HMODULE;
        fn GetProcAddress(module: HMODULE, name: *const u8) -> FARPROC;
        fn FreeLibrary(module: HMODULE) -> i32;
    }
    static ICU: LazyLock<Option<(Open, Next, Close)>> = LazyLock::new(|| unsafe {
        // LOAD_LIBRARY_SEARCH_SYSTEM32: never resolve ICU from the agent's working directory.
        let module = LoadLibraryExW(windows_sys::w!("icu.dll"), std::ptr::null_mut(), 0x800);
        if module.is_null() { return None; }
        match (
            GetProcAddress(module, c"ubrk_open".as_ptr().cast()),
            GetProcAddress(module, c"ubrk_next".as_ptr().cast()),
            GetProcAddress(module, c"ubrk_close".as_ptr().cast()),
        ) {
            // These ICU C exports have the signatures above. Keep the module alive with the pointers.
            (Some(open), Some(next), Some(close)) => Some((
                transmute::<_, Open>(open), transmute::<_, Next>(next), transmute::<_, Close>(close),
            )),
            _ => { FreeLibrary(module); None }
        }
    });
    let Some((open, next, close)) = *ICU else { return false; };
    let text: Vec<u16> = quote.encode_utf16().collect();
    let Ok(len) = i32::try_from(text.len()) else { return false; };
    let mut status = 0;
    // ICU borrows the UTF-16 buffer until the iterator is closed below.
    let iter = unsafe { open(0, c"".as_ptr(), text.as_ptr(), len, &mut status) };
    if iter.is_null() { return false; }
    let fits = status <= 0 && (0..=MAX_QUOTE).any(|_| unsafe { next(iter) } < 0);
    unsafe { close(iter) };
    fits
}

#[cfg(not(windows))]
fn graphemes_fit(_: &str) -> bool { false }

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum Reason {
    Accepted,
    Cancelled,
    InvalidPath,
    NotMarkdown,
    NotFound,
    NotUtf8,
    OpenFailed,
    AppMissing,
    LaunchFailed,
    InactiveConsoleSession,
    Busy,
    PipeUnavailable,
    TimedOut,
    InvalidReply,
    UnsupportedVersion,
    InvalidPoints,
    DocumentNotOpen,
    DocumentSwitched,
    ReviewUnavailable,
    RequestTooLarge,
    OutsideReviewProject,
    UnknownPoint,
    NotAComment,
    TooManyReplies,
}

impl Reason {
    pub(crate) fn code(self) -> &'static str {
        match self {
            Self::Accepted => "accepted",
            Self::Cancelled => "cancelled",
            Self::InvalidPath => "invalid_path",
            Self::NotMarkdown => "not_markdown",
            Self::NotFound => "not_found",
            Self::NotUtf8 => "not_utf8",
            Self::OpenFailed => "open_failed",
            Self::AppMissing => "app_missing",
            Self::LaunchFailed => "launch_failed",
            Self::InactiveConsoleSession => "inactive_console_session",
            Self::Busy => "busy",
            Self::PipeUnavailable => "pipe_unavailable",
            Self::TimedOut => "timed_out",
            Self::InvalidReply => "invalid_reply",
            Self::UnsupportedVersion => "unsupported_version",
            Self::InvalidPoints => "invalid_points",
            Self::DocumentNotOpen => "document_not_open",
            Self::DocumentSwitched => "document_switched",
            Self::ReviewUnavailable => "review_unavailable",
            Self::RequestTooLarge => "request_too_large",
            Self::OutsideReviewProject => "outside_review_project",
            Self::UnknownPoint => "unknown_point",
            Self::NotAComment => "not_a_comment",
            Self::TooManyReplies => "too_many_replies",
        }
    }
}

#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
enum Operation {
    Open,
    AddReviewPoints,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct OpenRequest {
    version: u16,
    pub(crate) id: u64,
    #[serde(rename = "type")]
    operation: Operation,
    pub(crate) path: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub(crate) points: Vec<AgentPoint>,
}

impl OpenRequest {
    pub(crate) fn new(id: u64, path: String) -> Self {
        Self::with_points(id, path, true, Vec::new())
    }

    pub(crate) fn with_points(id: u64, path: String, open: bool, points: Vec<AgentPoint>) -> Self {
        let operation = if open { Operation::Open } else { Operation::AddReviewPoints };
        Self { version: VERSION, id, operation, path, points }
    }

    pub(crate) fn opens_document(&self) -> bool {
        matches!(self.operation, Operation::Open)
    }

    pub(crate) fn supported(&self) -> bool {
        self.version == VERSION && self.id != 0
    }
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct OpenReply {
    version: u16,
    id: u64,
    pub(crate) reason: Reason,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) added: Option<usize>,
}

impl OpenReply {
    pub(crate) fn new(id: u64, reason: Reason) -> Self {
        Self { version: VERSION, id, reason, added: None }
    }

    pub(crate) fn matches(&self, id: u64) -> bool {
        self.version == VERSION && self.id == id
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(crate) struct InstanceInfo {
    pub(crate) id: String,
    pub(crate) pid: u32,
    pub(crate) client_name: String,
    pub(crate) client_version: String,
    pub(crate) working_directory: String,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Registration {
    version: u16,
    pub(crate) instance: InstanceInfo,
}

impl Registration {
    pub(crate) fn new(instance: InstanceInfo) -> Self {
        Self { version: VERSION, instance }
    }

    pub(crate) fn validate(&self, peer_pid: u32) -> RegisterStatus {
        if self.version != VERSION {
            return RegisterStatus::UnsupportedVersion;
        }
        let info = &self.instance;
        let text = |value: &str, max| {
            !value.trim().is_empty() && value.len() <= max && !value.chars().any(char::is_control)
        };
        if peer_pid == 0 || info.pid != peer_pid
            || info.id.len() != 32
            || !info.id.bytes().all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
            || !text(&info.client_name, MAX_CLIENT_BYTES) || !text(&info.client_version, MAX_CLIENT_BYTES)
            || !text(&info.working_directory, MAX_DIRECTORY_BYTES)
        {
            return RegisterStatus::InvalidRegistration;
        }
        RegisterStatus::Accepted
    }
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum RegisterStatus {
    Accepted,
    DuplicateId,
    DuplicatePid,
    InvalidRegistration,
    UnsupportedVersion,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct RegisterReply {
    version: u16,
    status: RegisterStatus,
}

impl RegisterReply {
    pub(crate) fn new(status: RegisterStatus) -> Self {
        Self { version: VERSION, status }
    }

    pub(crate) fn accepted(&self) -> bool {
        self.version == VERSION && self.status == RegisterStatus::Accepted
    }
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct ProbeRequest {
    version: u16,
    pub(crate) id: u64,
}

impl ProbeRequest {
    pub(crate) fn new(id: u64) -> Self {
        Self { version: VERSION, id }
    }

    pub(crate) fn supported(&self) -> bool {
        self.version == VERSION && self.id != 0
    }
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct ProbeReply {
    version: u16,
    id: u64,
    pub(crate) succeeded: bool,
}

impl ProbeReply {
    pub(crate) fn new(id: u64, succeeded: bool) -> Self {
        Self { version: VERSION, id, succeeded }
    }

    pub(crate) fn matches(&self, id: u64) -> bool {
        self.version == VERSION && self.id == id
    }
}

pub(crate) fn decode<T: DeserializeOwned>(frame: &[u8]) -> Option<T> {
    if frame.len() > MAX_FRAME_BYTES { return None; }
    serde_json::from_slice(frame).ok()
}

pub(crate) fn encode<T: Serialize>(message: &T) -> Option<Vec<u8>> {
    let frame = serde_json::to_vec(message).ok()?;
    (frame.len() <= MAX_FRAME_BYTES).then_some(frame)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_pipe_only_accepts_versioned_open_messages() {
        let request: OpenRequest = decode(br#"{"version":1,"id":3,"type":"open","path":"C:\\doc.md"}"#).unwrap();
        assert!(request.supported());
        assert_eq!(request.path, r"C:\doc.md");
        for bad in [
            r#"{"version":1,"id":3,"type":"write","path":"x.md"}"#,
            r#"{"version":1,"type":"open","path":"x.md"}"#,
            r#"{"version":1,"id":3,"type":"open","path":"x.md","points":[{"quote":4}]}"#,
            r#"{"version":1,"id":3,"type":"open","path":"x.md","path":"y.md"}"#,
        ] {
            assert!(decode::<OpenRequest>(bad.as_bytes()).is_none());
        }
        let future: OpenRequest = decode(br#"{"version":2,"id":3,"type":"open","path":"x.md"}"#).unwrap();
        assert!(!future.supported());
        let invalid: OpenRequest = decode(br#"{"version":1,"id":0,"type":"open","path":"x.md"}"#).unwrap();
        assert!(!invalid.supported());
    }

    #[test]
    fn reply_matches_both_version_and_id() {
        let reply: OpenReply = decode(&encode(&OpenReply::new(5, Reason::Cancelled)).unwrap()).unwrap();
        assert!(reply.matches(5));
        assert!(!reply.matches(6));
        let future: OpenReply = decode(br#"{"version":2,"id":5,"reason":"accepted"}"#).unwrap();
        assert!(!future.matches(5));
    }

    #[test]
    fn message_limit_counts_encoded_bytes_in_both_directions() {
        let mut frame = encode(&OpenRequest::new(1, "x.md".to_string())).unwrap();
        frame.resize(MAX_FRAME_BYTES, b' ');
        assert!(decode::<OpenRequest>(&frame).is_some());
        frame.push(b' ');
        assert!(decode::<OpenRequest>(&frame).is_none());
        assert!(encode(&OpenRequest::new(1, "한".repeat(MAX_FRAME_BYTES / 2))).is_none());
    }

    #[test]
    fn presence_registration_is_bounded_and_tied_to_the_pipe_peer_and_version() {
        let instance = InstanceInfo {
            id: "0123456789abcdef0123456789abcdef".into(),
            pid: 42,
            client_name: "test client".into(),
            client_version: "1.2.3".into(),
            working_directory: r"C:\project".into(),
        };
        let registration = Registration::new(instance);
        let bytes = encode(&registration).unwrap();
        let mut decoded: Registration = decode(&bytes).unwrap();
        assert_eq!(decoded.validate(42), RegisterStatus::Accepted);
        assert_eq!(decoded.validate(41), RegisterStatus::InvalidRegistration);
        decoded.instance.id.make_ascii_uppercase();
        assert_eq!(decoded.validate(42), RegisterStatus::InvalidRegistration);
        decoded.version += 1;
        assert_eq!(decoded.validate(42), RegisterStatus::UnsupportedVersion);
        let mut oversized = bytes;
        oversized.resize(MAX_FRAME_BYTES + 1, b' ');
        assert!(decode::<Registration>(&oversized).is_none());
        assert!(!RegisterReply::new(RegisterStatus::DuplicateId).accepted());
    }

    #[test]
    fn presence_registration_reasons_use_camel_case() {
        let reply = RegisterReply::new(RegisterStatus::DuplicatePid);
        assert_eq!(serde_json::to_value(reply).unwrap(), serde_json::json!({"version": VERSION, "status": "duplicatePid"}));
        assert!(!decode::<RegisterReply>(br#"{"version":1,"status":"unsupportedVersion"}"#).unwrap().accepted());
    }
}
