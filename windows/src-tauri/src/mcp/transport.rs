//! Per-user named pipe transport between `kissmark.exe` (server) and `kissmark-mcp.exe` (client).
//!
//! Included by both binaries as `crate::transport` (`#[cfg(windows)]`, `#[path]`); the app only
//! uses `serve`, the helper only `connect` and the error classifiers, so unused items are fine.
//!
//! Contract
//! - One connection carries exactly one request and one reply, each a single pipe message of
//!   1..=`crate::wire::MAX_FRAME_BYTES` bytes. What the bytes mean is the caller's business.
//! - After the reply the client sends a 1 byte ack so the server never closes the pipe while the
//!   reply is still unread (closing or `DisconnectNamedPipe` discards unread data). The server
//!   waits for the ack (or the client closing) only for `ACK_TIMEOUT`.
//! - Every read and write on both sides is overlapped with a deadline and cancelled when it
//!   passes. The only unbounded wait is the server waiting for a client to connect.
//! - Name: `\\.\pipe\kissmark-<user SID>-<logon session id>`. The server claims the first
//!   instance with `FILE_FLAG_FIRST_PIPE_INSTANCE`, preserving at least one owned handle
//!   while replenishing listeners. It cannot claim a name another process bound first.
//!   The pipe rejects remote clients and its protected DACL admits only the current user SID.
//! - The server checks the client process token (user SID and session) and the client checks the
//!   server process token the same way before it sends anything. The client opens the pipe at
//!   `SECURITY_IDENTIFICATION`, so a server cannot impersonate it.
//! - A server that refuses a client, or has no reply, closes without writing; the client then
//!   sees `ERROR_BROKEN_PIPE`.
//!
//! Status for callers (`io::Error::raw_os_error`): `is_not_running` is `ERROR_FILE_NOT_FOUND`
//! (no app listening); `is_busy` is `ERROR_PIPE_BUSY` (no instance could be opened within
//! `BUSY_WAIT`, the last attempt still busy);
//! `ErrorKind::TimedOut` is a missed deadline;
//! `ErrorKind::PermissionDenied` is a peer that is not this user in this session;
//! `ErrorKind::InvalidData` is an oversize or empty frame from the peer.
//!
//! Presence endpoint (`serve_presence` / `connect_presence`)
//! - A second pipe, `<name above>-presence`, for long-lived connections. Same DACL, remote
//!   denial, token checks, `SECURITY_IDENTIFICATION` and first-instance rule; instance cap is
//!   `MAX_PRESENCE_INSTANCES` (live connections plus the next listener). The open endpoint and its
//!   exchange/ack contract are untouched and independent.
//! - A presence `Connection` carries any number of frames in either direction, each a single pipe
//!   message of 1..=`MAX_FRAME_BYTES` bytes, via `send` and `receive`. Both may run concurrently
//!   from different threads; concurrent calls of the same kind are serialized.
//! - `receive(None)` waits until a frame arrives or the peer disconnects (`ERROR_BROKEN_PIPE`).
//!   An `InvalidData` result (oversize or empty frame) leaves the stream unusable: drop the
//!   connection. A `TimedOut` send may have been cancelled mid-write: treat it as fatal too.
//! - The handler runs on its own thread per connection, after the peer was verified, and owns the
//!   connection until it returns; dropping it closes the pipe. With all instances taken the next
//!   connected client waits unserved until one connection ends.
#![allow(dead_code)]

use std::ffi::c_void;
use std::io;
use std::iter::once;
use std::ptr::{null, null_mut};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use windows_sys::Win32::Foundation::{
    CloseHandle, LocalFree, ERROR_ACCESS_DENIED, ERROR_FILE_NOT_FOUND, ERROR_INSUFFICIENT_BUFFER,
    ERROR_IO_PENDING, ERROR_MORE_DATA, ERROR_OPERATION_ABORTED, ERROR_PIPE_BUSY,
    ERROR_PIPE_CONNECTED, GENERIC_READ, GENERIC_WRITE, HANDLE, INVALID_HANDLE_VALUE, WAIT_OBJECT_0,
    WAIT_TIMEOUT,
};
use windows_sys::Win32::Security::Authorization::{
    ConvertSidToStringSidW, ConvertStringSecurityDescriptorToSecurityDescriptorW, SDDL_REVISION_1,
};
use windows_sys::Win32::Security::{
    GetLengthSid, GetTokenInformation, TokenSessionId, TokenUser, SECURITY_ATTRIBUTES, TOKEN_QUERY,
    TOKEN_USER,
};
use windows_sys::Win32::Storage::FileSystem::{
    CreateFileW, ReadFile, WriteFile, FILE_FLAG_FIRST_PIPE_INSTANCE, FILE_FLAG_OVERLAPPED,
    OPEN_EXISTING, PIPE_ACCESS_DUPLEX, SECURITY_IDENTIFICATION, SECURITY_SQOS_PRESENT,
};
use windows_sys::Win32::System::Pipes::{
    ConnectNamedPipe, CreateNamedPipeW, GetNamedPipeClientProcessId, GetNamedPipeServerProcessId,
    SetNamedPipeHandleState, PIPE_READMODE_MESSAGE, PIPE_REJECT_REMOTE_CLIENTS,
    PIPE_TYPE_MESSAGE, PIPE_WAIT, WaitNamedPipeW,
};
use windows_sys::Win32::System::Threading::{
    CreateEventW, GetCurrentProcess, OpenProcess, OpenProcessToken, WaitForSingleObject, INFINITE,
    PROCESS_QUERY_LIMITED_INFORMATION,
};
use windows_sys::Win32::System::IO::{CancelIoEx, GetOverlappedResult, OVERLAPPED};

use crate::wire::MAX_FRAME_BYTES;

/// Server: time for a connected client to deliver its request, and to take the reply.
const SERVER_IO_TIMEOUT: Duration = Duration::from_secs(5);
/// Server: wait for the client's ack after the reply was written.
const ACK_TIMEOUT: Duration = Duration::from_secs(2);
/// Upper bound for a caller supplied timeout.
const MAX_TIMEOUT: Duration = Duration::from_secs(3600);
/// Active workers plus the next listener are bounded by the pipe instance limit.
const MAX_INSTANCES: u32 = 4;
/// Presence connections are long-lived, so the bound is larger than the open pipe's.
const MAX_PRESENCE_INSTANCES: u32 = 32;
/// Client: wait for a free instance while all are busy, e.g. in the gap between another client
/// connecting and the server creating its next listener.
const BUSY_WAIT: Duration = Duration::from_secs(2);
const ACK: u8 = 0x06;

pub(crate) fn is_not_running(e: &io::Error) -> bool {
    e.raw_os_error() == Some(ERROR_FILE_NOT_FOUND as i32)
}

pub(crate) fn is_busy(e: &io::Error) -> bool {
    e.raw_os_error() == Some(ERROR_PIPE_BUSY as i32)
}

/// Retry a failed bind or instance creation with capped exponential backoff.
pub(crate) fn retry_pipe<T>(mut attempt: impl FnMut() -> io::Result<T>) -> T {
    let mut delay = Duration::from_millis(100);
    loop {
        if let Ok(result) = attempt() {
            return result;
        }
        thread::sleep(delay);
        delay = (delay * 2).min(Duration::from_secs(2));
    }
}

/// Fails if the initial bind fails. After binding, serves several connections concurrently.
/// A slow handler leaves room for another connection to receive its own reply.
pub(crate) fn serve(handler: impl Fn(&[u8]) -> Option<Vec<u8>> + Sync) -> io::Result<()> {
    let me = Identity::current()?;
    Server::bind(&pipe_name(&me), me)?.run(handler)
}

/// Opens the pipe of the current user and verifies that its server is this user in this session.
pub(crate) fn connect() -> io::Result<Connection> {
    let me = Identity::current()?;
    connect_to(&pipe_name(&me), &me)
}

/// Like `serve` for the presence endpoint: calls `handler(connection, client pid)` on a thread per
/// verified client; the connection lives until the handler returns or drops it.
pub(crate) fn serve_presence(handler: impl Fn(Connection, u32) + Sync) -> io::Result<()> {
    let me = Identity::current()?;
    Server::bind_with(&presence_name(&me), me, MAX_PRESENCE_INSTANCES)?.run_presence(handler)
}

/// Like `connect` for the presence endpoint.
pub(crate) fn connect_presence() -> io::Result<Connection> {
    let me = Identity::current()?;
    connect_to(&presence_name(&me), &me)
}

/// One pipe connection: a single `exchange` (open endpoint) or any number of `send`/`receive`
/// (presence endpoint).
pub(crate) struct Connection {
    pipe: Mutex<Option<Arc<Handle>>>,
    used: AtomicBool,
    send_turn: Mutex<()>,
    receive_turn: Mutex<()>,
}

impl Connection {
    fn new(pipe: Handle) -> Connection {
        Connection {
            pipe: Mutex::new(Some(Arc::new(pipe))),
            used: AtomicBool::new(false),
            send_turn: Mutex::new(()),
            receive_turn: Mutex::new(()),
        }
    }

    fn pipe(&self) -> io::Result<Arc<Handle>> {
        self.pipe.lock().unwrap().clone().ok_or(io::ErrorKind::BrokenPipe.into())
    }

    /// Stop a helper presence link even while its stdio writer is blocked. In-flight operations
    /// retain the handle until their overlapped I/O ends.
    pub(crate) fn close(&self) {
        if let Some(pipe) = self.pipe.lock().unwrap().take() {
            unsafe { CancelIoEx(pipe.0, null()) };
        }
    }

    fn run_io(
        &self, deadline: Option<Instant>, issue: impl FnOnce(HANDLE, *mut OVERLAPPED) -> io::Result<bool>,
    ) -> io::Result<u32> {
        wait_io(deadline, |ov| {
            // Serialize submission with close so cancellation cannot run before ReadFile/WriteFile.
            let open = self.pipe.lock().unwrap();
            let pipe = open.as_ref().ok_or(io::ErrorKind::BrokenPipe)?;
            let pending = issue(pipe.0, ov)?;
            Ok((pipe.0, pending, pipe.clone()))
        })
    }

    /// Sends `frame`, returns the reply. `timeout` bounds the whole exchange.
    pub(crate) fn exchange(&self, frame: &[u8], timeout: Duration) -> io::Result<Vec<u8>> {
        check_frame(frame)?;
        if self.used.swap(true, Ordering::SeqCst) {
            return Err(invalid_input("connection already used"));
        }
        let deadline = Some(deadline_in(timeout));
        let pipe = self.pipe()?;
        write_message(pipe.0, frame, deadline)?;
        let reply = read_message(pipe.0, deadline)?;
        // The reply is already ours; a failed ack only means the server stopped waiting.
        let _ = write_message(pipe.0, &[ACK], Some(Instant::now() + ACK_TIMEOUT));
        Ok(reply)
    }

    /// Sends one frame; `timeout` bounds the write.
    pub(crate) fn send(&self, frame: &[u8], timeout: Duration) -> io::Result<()> {
        check_frame(frame)?;
        let _turn = self.send_turn.lock().unwrap_or_else(|e| e.into_inner());
        let written = self.run_io(Some(deadline_in(timeout)), |pipe, ov| {
            io_pending(unsafe { WriteFile(pipe, frame.as_ptr(), frame.len() as u32, null_mut(), ov) })
        })?;
        complete_write(written, frame.len())
    }

    /// Receives one frame. `None` waits until a frame arrives or the peer disconnects.
    pub(crate) fn receive(&self, timeout: Option<Duration>) -> io::Result<Vec<u8>> {
        let _turn = self.receive_turn.lock().unwrap_or_else(|e| e.into_inner());
        read_frame(|buf| self.run_io(timeout.map(deadline_in), |pipe, ov| {
            io_pending(unsafe { ReadFile(pipe, buf.as_mut_ptr(), buf.len() as u32, null_mut(), ov) })
        }))
    }
}

fn check_frame(frame: &[u8]) -> io::Result<()> {
    if frame.is_empty() || frame.len() > MAX_FRAME_BYTES {
        return Err(invalid_input("frame size out of range"));
    }
    Ok(())
}

fn deadline_in(timeout: Duration) -> Instant {
    Instant::now() + timeout.min(MAX_TIMEOUT)
}

struct Server {
    name: Vec<u16>,
    me: Identity,
    sa: SecurityAttributes,
    listener: Handle,
    max: u32,
}

impl Server {
    /// Creates the first pipe instance of the open endpoint; fails if the name is already taken.
    fn bind(name: &str, me: Identity) -> io::Result<Server> {
        Server::bind_with(name, me, MAX_INSTANCES)
    }

    /// Creates the first pipe instance with an instance cap of `max`.
    fn bind_with(name: &str, me: Identity, max: u32) -> io::Result<Server> {
        let name = wide(name);
        let sa = SecurityAttributes::only(&me)?;
        let listener = create_instance(&name, &sa, max, true).map_err(|e| match e.raw_os_error() {
            Some(code) if code == ERROR_ACCESS_DENIED as i32 || code == ERROR_PIPE_BUSY as i32 => {
                io::Error::new(
                    io::ErrorKind::AddrInUse,
                    "the Kissmark pipe is already owned by another process",
                )
            }
            _ => e,
        })?;
        Ok(Server {
            name,
            me,
            sa,
            listener,
            max,
        })
    }

    fn run(self, handler: impl Fn(&[u8]) -> Option<Vec<u8>> + Sync) -> io::Result<()> {
        let max = self.max;
        self.run_with(handler, move |name, sa| create_instance(name, sa, max, false))
    }

    fn run_with(
        self,
        handler: impl Fn(&[u8]) -> Option<Vec<u8>> + Sync,
        next_instance: impl FnMut(&[u16], &SecurityAttributes) -> io::Result<Handle>,
    ) -> io::Result<()> {
        self.accept(next_instance, |peer, identity| {
            let _ = Self::serve_one(&peer, identity, &handler);
        })
    }

    fn run_presence(self, handler: impl Fn(Connection, u32) + Sync) -> io::Result<()> {
        let max = self.max;
        self.accept(
            move |name, sa| create_instance(name, sa, max, false),
            |peer, identity| {
                if let Ok(pid) = verified_client(peer.0, identity) {
                    handler(Connection::new(peer), pid);
                }
            },
        )
    }

    /// Accepts clients forever, running `work` on a thread per connected pipe instance.
    fn accept(
        mut self,
        mut next_instance: impl FnMut(&[u16], &SecurityAttributes) -> io::Result<Handle>,
        work: impl Fn(Handle, &Identity) + Sync,
    ) -> io::Result<()> {
        let identity = &self.me;
        let work = &work;
        thread::scope(|workers| loop {
            let connected = connect_instance(self.listener.0);
            // Keep the current handle until its successor exists, even during retries.
            let next = retry_pipe(|| next_instance(&self.name, &self.sa));
            let peer = std::mem::replace(&mut self.listener, next);
            if connected.is_ok() {
                let _ = thread::Builder::new().spawn_scoped(workers, move || work(peer, identity));
            }
        })
    }

    fn serve_one(peer: &Handle, identity: &Identity, handler: &impl Fn(&[u8]) -> Option<Vec<u8>>) -> io::Result<()> {
        let pipe = peer.0;
        verified_client(pipe, identity)?;

        let request = read_message(pipe, Some(Instant::now() + SERVER_IO_TIMEOUT))?;
        let Some(reply) = handler(&request) else {
            return Ok(());
        };
        if reply.is_empty() || reply.len() > MAX_FRAME_BYTES {
            return Err(invalid_input("reply size out of range"));
        }
        write_message(pipe, &reply, Some(Instant::now() + SERVER_IO_TIMEOUT))?;
        // Keep the pipe open until the client has read the reply (it acks, or just closes).
        let mut buf = [0u8; 16];
        let _ = run(pipe, Some(Instant::now() + ACK_TIMEOUT), |ov| unsafe {
            ReadFile(pipe, buf.as_mut_ptr(), buf.len() as u32, null_mut(), ov)
        });
        Ok(())
    }
}

/// The pid of the client on `pipe`, if that process is this user in this session.
fn verified_client(pipe: HANDLE, identity: &Identity) -> io::Result<u32> {
    let mut pid = 0u32;
    check(unsafe { GetNamedPipeClientProcessId(pipe, &mut pid) })?;
    verify_peer(pid, identity)?;
    Ok(pid)
}

fn create_instance(name: &[u16], sa: &SecurityAttributes, max: u32, first: bool) -> io::Result<Handle> {
    let open_mode = PIPE_ACCESS_DUPLEX
        | FILE_FLAG_OVERLAPPED
        | if first {
            FILE_FLAG_FIRST_PIPE_INSTANCE
        } else {
            0
        };
    let mode = PIPE_TYPE_MESSAGE | PIPE_READMODE_MESSAGE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS;
    let h = unsafe {
        CreateNamedPipeW(
            name.as_ptr(),
            open_mode,
            mode,
            max,
            MAX_FRAME_BYTES as u32,
            MAX_FRAME_BYTES as u32,
            0,
            &sa.0,
        )
    };
    Handle::checked(h, INVALID_HANDLE_VALUE)
}

/// Waits (unbounded: this is the listening wait) for a client on `pipe`.
fn connect_instance(pipe: HANDLE) -> io::Result<()> {
    match run(pipe, None, |ov| unsafe { ConnectNamedPipe(pipe, ov) }) {
        Err(e) if e.raw_os_error() == Some(ERROR_PIPE_CONNECTED as i32) => Ok(()),
        other => other.map(drop),
    }
}

fn connect_to(name: &str, me: &Identity) -> io::Result<Connection> {
    let name = wide(name);
    let deadline = deadline_in(BUSY_WAIT);
    let pipe = loop {
        let h = unsafe {
            CreateFileW(
                name.as_ptr(),
                GENERIC_READ | GENERIC_WRITE,
                0,
                null(),
                OPEN_EXISTING,
                FILE_FLAG_OVERLAPPED | SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION,
                null_mut(),
            )
        };
        match Handle::checked(h, INVALID_HANDLE_VALUE) {
            Err(e) if is_busy(&e) => {
                let left = deadline.saturating_duration_since(Instant::now());
                if left.is_zero() {
                    return Err(e);
                }
                // 0 would mean the pipe's default timeout; the next CreateFileW reports the outcome.
                unsafe { WaitNamedPipeW(name.as_ptr(), left.as_millis().clamp(1, u32::MAX as u128) as u32) };
            }
            other => break other?,
        }
    };
    let mut pid = 0u32;
    check(unsafe { GetNamedPipeServerProcessId(pipe.0, &mut pid) })?;
    verify_peer(pid, me)?;
    let mode = PIPE_READMODE_MESSAGE;
    check(unsafe { SetNamedPipeHandleState(pipe.0, &mode, null(), null()) })?;
    Ok(Connection::new(pipe))
}

// ---- messages ----

fn write_message(pipe: HANDLE, data: &[u8], deadline: Option<Instant>) -> io::Result<()> {
    let n = run(pipe, deadline, |ov| unsafe {
        WriteFile(pipe, data.as_ptr(), data.len() as u32, null_mut(), ov)
    })?;
    complete_write(n, data.len())
}

fn complete_write(n: u32, len: usize) -> io::Result<()> {
    if n as usize == len {
        Ok(())
    } else {
        Err(io::Error::new(io::ErrorKind::WriteZero, "short pipe write"))
    }
}

/// Reads one message. One byte more than the limit is requested so an oversize message is seen.
fn read_message(pipe: HANDLE, deadline: Option<Instant>) -> io::Result<Vec<u8>> {
    read_frame(|buf| run(pipe, deadline, |ov| unsafe {
        ReadFile(pipe, buf.as_mut_ptr(), buf.len() as u32, null_mut(), ov)
    }))
}

fn read_frame(read: impl FnOnce(&mut [u8]) -> io::Result<u32>) -> io::Result<Vec<u8>> {
    let mut buf = vec![0u8; MAX_FRAME_BYTES + 1];
    let n = read(&mut buf);
    match n {
        Ok(n) if n == 0 || n as usize > MAX_FRAME_BYTES => Err(invalid_data()),
        Ok(n) => {
            buf.truncate(n as usize);
            Ok(buf)
        }
        Err(e) if e.raw_os_error() == Some(ERROR_MORE_DATA as i32) => Err(invalid_data()),
        Err(e) => Err(e),
    }
}

/// Runs one overlapped operation to completion or `deadline` (None: wait forever). On timeout
/// the operation is cancelled and awaited, so `ov` and the buffers outlive the kernel's use.
fn run(
    pipe: HANDLE,
    deadline: Option<Instant>,
    issue: impl FnOnce(*mut OVERLAPPED) -> i32,
) -> io::Result<u32> {
    wait_io(deadline, |ov| Ok((pipe, io_pending(issue(ov))?, ())))
}

fn io_pending(result: i32) -> io::Result<bool> {
    if result != 0 { return Ok(false); }
    let error = io::Error::last_os_error();
    if error.raw_os_error() == Some(ERROR_IO_PENDING as i32) { Ok(true) } else { Err(error) }
}

fn wait_io<T>(
    deadline: Option<Instant>,
    start: impl FnOnce(*mut OVERLAPPED) -> io::Result<(HANDLE, bool, T)>,
) -> io::Result<u32> {
    let event = Handle::checked(unsafe { CreateEventW(null(), 1, 0, null()) }, null_mut())?;
    let mut overlapped: OVERLAPPED = unsafe { std::mem::zeroed() };
    overlapped.hEvent = event.0;
    let ov: *mut OVERLAPPED = &mut overlapped;
    let mut n = 0u32;

    let (pipe, pending, _keep_alive) = start(ov)?;
    if pending {
        let ms = match deadline {
            None => INFINITE,
            Some(d) => d
                .saturating_duration_since(Instant::now())
                .as_millis()
                .min(0xFFFF_FFFE) as u32,
        };
        match unsafe { WaitForSingleObject(event.0, ms) } {
            WAIT_OBJECT_0 => {}
            WAIT_TIMEOUT => {
                unsafe { CancelIoEx(pipe, ov) };
                // Wait for the cancel to land; an operation that finished first still counts.
                if unsafe { GetOverlappedResult(pipe, ov, &mut n, 1) } != 0 {
                    return Ok(n);
                }
                let e = io::Error::last_os_error();
                return Err(
                    if e.raw_os_error() == Some(ERROR_OPERATION_ABORTED as i32) {
                        io::Error::new(io::ErrorKind::TimedOut, "pipe operation timed out")
                    } else {
                        e
                    },
                );
            }
            _ => {
                let error = io::Error::last_os_error();
                unsafe {
                    CancelIoEx(pipe, ov);
                    GetOverlappedResult(pipe, ov, &mut n, 1);
                }
                return Err(error);
            }
        }
    }
    check(unsafe { GetOverlappedResult(pipe, ov, &mut n, 0) })?;
    Ok(n)
}

// ---- identity ----

fn process_token() -> io::Result<Handle> {
    let mut token = null_mut();
    check(unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) })?;
    Ok(Handle(token))
}

pub(crate) fn current_session() -> io::Result<u32> {
    let token = process_token()?;
    let session = token_info(token.0, TokenSessionId)?;
    // SAFETY: TokenSessionId returns a DWORD and token_info provides an aligned buffer.
    Ok(unsafe { *(session.as_ptr() as *const u32) })
}

/// A process owner: token user SID and logon session.
struct Identity {
    sid: Vec<u8>,
    sid_string: String,
    session: u32,
}

impl Identity {
    fn current() -> io::Result<Identity> {
        Identity::of_token(&process_token()?)
    }

    fn of_pid(pid: u32) -> io::Result<Identity> {
        let process = Handle::checked(
            unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) },
            null_mut(),
        )?;
        let mut token = null_mut();
        check(unsafe { OpenProcessToken(process.0, TOKEN_QUERY, &mut token) })?;
        Identity::of_token(&Handle(token))
    }

    fn of_token(token: &Handle) -> io::Result<Identity> {
        let user = token_info(token.0, TokenUser)?;
        let session = token_info(token.0, TokenSessionId)?;
        // SAFETY: both buffers hold what the class promises and are 8-byte aligned.
        unsafe {
            let psid = (*(user.as_ptr() as *const TOKEN_USER)).User.Sid;
            let sid =
                std::slice::from_raw_parts(psid as *const u8, GetLengthSid(psid) as usize).to_vec();
            let mut text: *mut u16 = null_mut();
            check(ConvertSidToStringSidW(psid, &mut text))?;
            let len = (0..).take_while(|&i| *text.add(i) != 0).count();
            let sid_string = String::from_utf16_lossy(std::slice::from_raw_parts(text, len));
            LocalFree(text as *mut c_void);
            Ok(Identity {
                sid,
                sid_string,
                session: *(session.as_ptr() as *const u32),
            })
        }
    }

    fn same_as(&self, other: &Identity) -> bool {
        self.sid == other.sid && self.session == other.session
    }
}

fn token_info(token: HANDLE, class: i32) -> io::Result<Vec<u64>> {
    let mut len = 0u32;
    unsafe { GetTokenInformation(token, class, null_mut(), 0, &mut len) };
    let e = io::Error::last_os_error();
    if len == 0 || e.raw_os_error() != Some(ERROR_INSUFFICIENT_BUFFER as i32) {
        return Err(e);
    }
    let mut buf = vec![0u64; (len as usize).div_ceil(8)];
    check(unsafe {
        GetTokenInformation(token, class, buf.as_mut_ptr() as *mut c_void, len, &mut len)
    })?;
    Ok(buf)
}

/// The process behind the pipe end must be this user in this session.
fn verify_peer(pid: u32, me: &Identity) -> io::Result<()> {
    match Identity::of_pid(pid) {
        Ok(peer) if peer.same_as(me) => Ok(()),
        Ok(_) => Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "pipe peer is another user or session",
        )),
        Err(e) => Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            format!("cannot identify pipe peer: {e}"),
        )),
    }
}

fn pipe_name(me: &Identity) -> String {
    format!(r"\\.\pipe\kissmark-{}-{}", me.sid_string, me.session)
}

fn presence_name(me: &Identity) -> String {
    format!("{}-presence", pipe_name(me))
}

// ---- small RAII and conversion helpers ----

struct Handle(HANDLE);

impl Handle {
    /// Wraps `h` unless it equals the API's failure value `bad`.
    fn checked(h: HANDLE, bad: HANDLE) -> io::Result<Handle> {
        if h == bad {
            Err(io::Error::last_os_error())
        } else {
            Ok(Handle(h))
        }
    }
}

impl Drop for Handle {
    fn drop(&mut self) {
        if !self.0.is_null() && self.0 != INVALID_HANDLE_VALUE {
            unsafe { CloseHandle(self.0) };
        }
    }
}

// SAFETY: a kernel handle is just an id; the kernel serializes its use.
unsafe impl Send for Handle {}
unsafe impl Sync for Handle {}

/// Protected DACL with a single full-access ACE for the user SID, and nothing else.
struct SecurityAttributes(SECURITY_ATTRIBUTES, SecurityDescriptor);

struct SecurityDescriptor(*mut c_void);

// SAFETY: the descriptor is immutable after creation and freed once, on drop.
unsafe impl Send for SecurityAttributes {}

impl Drop for SecurityDescriptor {
    fn drop(&mut self) {
        unsafe { LocalFree(self.0) };
    }
}

impl SecurityAttributes {
    fn only(me: &Identity) -> io::Result<SecurityAttributes> {
        let sddl = wide(&format!("D:P(A;;FA;;;{})", me.sid_string));
        let mut sd = null_mut();
        check(unsafe {
            ConvertStringSecurityDescriptorToSecurityDescriptorW(
                sddl.as_ptr(),
                SDDL_REVISION_1,
                &mut sd,
                null_mut(),
            )
        })?;
        let sd = SecurityDescriptor(sd);
        let sa = SECURITY_ATTRIBUTES {
            nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32,
            lpSecurityDescriptor: sd.0,
            bInheritHandle: 0,
        };
        Ok(SecurityAttributes(sa, sd))
    }
}

fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(once(0)).collect()
}

fn check(b: i32) -> io::Result<()> {
    if b == 0 {
        Err(io::Error::last_os_error())
    } else {
        Ok(())
    }
}

fn invalid_input(msg: &'static str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidInput, msg)
}

fn invalid_data() -> io::Error {
    io::Error::new(
        io::ErrorKind::InvalidData,
        "pipe message empty or larger than the frame limit",
    )
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU32, AtomicUsize};
    use std::sync::Arc;
    use std::thread;

    const T: Duration = Duration::from_secs(5);

    fn unique_name() -> String {
        static N: AtomicUsize = AtomicUsize::new(0);
        format!(
            r"\\.\pipe\kissmark-test-{}-{}",
            std::process::id(),
            N.fetch_add(1, Ordering::SeqCst)
        )
    }

    /// Binds on this thread (so the name exists on return) and serves on a detached thread.
    fn start(handler: impl Fn(&[u8]) -> Option<Vec<u8>> + Send + Sync + 'static) -> String {
        let name = unique_name();
        let server = Server::bind(&name, Identity::current().unwrap()).unwrap();
        thread::spawn(move || server.run(handler));
        name
    }

    pub(crate) fn client(name: &str) -> io::Result<Connection> {
        connect_to(name, &Identity::current().unwrap())
    }

    #[test]
    fn request_reply_roundtrip_and_connection_is_single_use() {
        let name = start(|req| Some(req.iter().rev().copied().collect()));
        let c = client(&name).unwrap();
        assert_eq!(c.exchange(b"abc", T).unwrap(), b"cba");
        assert_eq!(
            c.exchange(b"abc", T).unwrap_err().kind(),
            io::ErrorKind::InvalidInput
        );
        // The server keeps serving.
        assert_eq!(client(&name).unwrap().exchange(b"xy", T).unwrap(), b"yx");
    }

    #[test]
    fn maximum_size_frames_pass_both_ways_and_larger_are_refused() {
        let name = start(|req| Some(req.to_vec()));
        let max = vec![7u8; MAX_FRAME_BYTES];
        assert_eq!(client(&name).unwrap().exchange(&max, T).unwrap(), max);

        {
            let c = client(&name).unwrap();
            for bad in [&[][..], &vec![1u8; MAX_FRAME_BYTES + 1][..]] {
                assert_eq!(
                    c.exchange(bad, T).unwrap_err().kind(),
                    io::ErrorKind::InvalidInput
                );
            }
        }
        // An oversize message that bypasses the client check gets no reply.
        for len in [MAX_FRAME_BYTES + 1, MAX_FRAME_BYTES + 100] {
            let raw = client(&name).unwrap();
            let pipe = raw.pipe().unwrap();
            let _ = write_message(pipe.0, &vec![1u8; len], Some(Instant::now() + T));
            assert!(read_message(pipe.0, Some(Instant::now() + T)).is_err());
        }
        assert_eq!(client(&name).unwrap().exchange(b"ok", T).unwrap(), b"ok");
    }

    #[test]
    fn no_server_is_not_running_status() {
        let err = client(&unique_name()).err().unwrap();
        assert!(is_not_running(&err) && !is_busy(&err));
    }

    #[test]
    fn second_server_on_the_same_name_is_refused() {
        let name = start(|_| None);
        let err = Server::bind(&name, Identity::current().unwrap())
            .err()
            .unwrap();
        assert_eq!(err.kind(), io::ErrorKind::AddrInUse);
    }

    #[test]
    fn handler_without_reply_closes_instead_of_hanging() {
        let seen = Arc::new(AtomicUsize::new(0));
        let counter = seen.clone();
        let name = start(move |_| {
            counter.fetch_add(1, Ordering::SeqCst);
            None
        });
        let err = client(&name).unwrap().exchange(b"x", T).unwrap_err();
        assert_eq!(
            err.raw_os_error(),
            Some(windows_sys::Win32::Foundation::ERROR_BROKEN_PIPE as i32)
        );
        assert_eq!(seen.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn slow_server_makes_the_client_time_out_on_time() {
        let name = start(|_| {
            thread::sleep(Duration::from_secs(2));
            Some(b"late".to_vec())
        });
        let started = Instant::now();
        let err = client(&name)
            .unwrap()
            .exchange(b"x", Duration::from_millis(200))
            .unwrap_err();
        assert_eq!(err.kind(), io::ErrorKind::TimedOut);
        assert!(started.elapsed() < Duration::from_millis(1500));
    }

    #[test]
    fn silent_client_cannot_delay_another_clients_reply() {
        let name = start(|req| Some(req.to_vec()));
        let _silent = client(&name).unwrap();
        let second = client(&name).unwrap();
        assert_eq!(second.exchange(b"hi", Duration::from_secs(2)).unwrap(), b"hi");
    }

    #[test]
    fn busy_client_waits_for_the_next_listener_and_gives_up_after_the_wait() {
        let me = Identity::current().unwrap();
        let name = unique_name();
        let wide_name = wide(&name);
        let sa = SecurityAttributes::only(&me).unwrap();
        let _first_instance = create_instance(&wide_name, &sa, 2, true).unwrap();
        let _first = client(&name).unwrap();
        // The second instance appears only after the second client found every instance busy.
        let listener = thread::spawn(move || {
            thread::sleep(Duration::from_millis(300));
            let next = create_instance(&wide_name, &sa, 2, false).unwrap();
            connect_instance(next.0).unwrap();
            next
        });
        let _second = client(&name).unwrap();
        let _second_instance = listener.join().unwrap();

        let started = Instant::now();
        let err = client(&name).err().unwrap();
        assert!(is_busy(&err), "{err}");
        let waited = started.elapsed();
        assert!(waited >= BUSY_WAIT - Duration::from_millis(100), "{waited:?}");
        assert!(waited < BUSY_WAIT + Duration::from_secs(2), "{waited:?}");
    }

    #[test]
    fn serves_after_next_instance_creation_fails_once() {
        let name = unique_name();
        let server = Server::bind(&name, Identity::current().unwrap()).unwrap();
        thread::spawn(move || {
            let mut first = true;
            server.run_with(|frame| Some(frame.to_vec()), |name, sa| {
                if std::mem::take(&mut first) {
                    return Err(io::Error::other("first creation failed"));
                }
                create_instance(name, sa, MAX_INSTANCES, false)
            })
        });
        assert_eq!(client(&name).unwrap().exchange(b"retry", T).unwrap(), b"retry");
    }

    #[test]
    fn starts_serving_after_initial_bind_failure() {
        let name = unique_name();
        let mut blocker = Some(Server::bind(&name, Identity::current().unwrap()).unwrap());
        let server = retry_pipe(|| {
            let result = Server::bind(&name, Identity::current()?);
            if blocker.is_some() {
                assert_eq!(result.as_ref().err().unwrap().kind(), io::ErrorKind::AddrInUse);
                drop(blocker.take());
            }
            result
        });
        thread::spawn(move || server.run(|frame| Some(frame.to_vec())));
        assert_eq!(client(&name).unwrap().exchange(b"bound", T).unwrap(), b"bound");
    }

    #[test]
    fn peer_of_another_user_or_session_is_refused() {
        let me = Identity::current().unwrap();
        assert!(verify_peer(std::process::id(), &me).is_ok());
        let mut other_user = Identity {
            sid: me.sid.clone(),
            sid_string: String::new(),
            session: me.session,
        };
        *other_user.sid.last_mut().unwrap() ^= 1; // different RID
        let err = verify_peer(std::process::id(), &other_user).unwrap_err();
        assert_eq!(err.kind(), io::ErrorKind::PermissionDenied);
        let other_session = Identity {
            sid: me.sid.clone(),
            sid_string: String::new(),
            session: me.session + 1,
        };
        assert_eq!(
            verify_peer(std::process::id(), &other_session)
                .unwrap_err()
                .kind(),
            io::ErrorKind::PermissionDenied
        );
    }

    #[test]
    fn pipe_name_has_user_sid_and_session() {
        let me = Identity::current().unwrap();
        let name = pipe_name(&me);
        assert!(name.starts_with(r"\\.\pipe\kissmark-S-1-5-"), "{name}");
        assert!(name.ends_with(&format!("-{}", me.session)), "{name}");
    }

    pub(crate) fn start_presence(handler: impl Fn(Connection, u32) + Send + Sync + 'static) -> String {
        let name = unique_name();
        let server =
            Server::bind_with(&name, Identity::current().unwrap(), MAX_PRESENCE_INSTANCES).unwrap();
        thread::spawn(move || server.run_presence(handler));
        name
    }

    fn wait_for(what: &str, done: impl Fn() -> bool) {
        let end = Instant::now() + T;
        while !done() {
            assert!(Instant::now() < end, "timed out waiting for {what}");
            thread::sleep(Duration::from_millis(10));
        }
    }

    #[test]
    fn presence_carries_sustained_traffic_both_ways_until_disconnect() {
        let seen_pid = Arc::new(AtomicU32::new(0));
        let ended = Arc::new(AtomicBool::new(false));
        let (pid, end) = (seen_pid.clone(), ended.clone());
        let name = start_presence(move |c, peer| {
            pid.store(peer, Ordering::SeqCst);
            while let Ok(frame) = c.receive(None) {
                if c.send(&frame, T).is_err() {
                    break;
                }
            }
            end.store(true, Ordering::SeqCst);
        });
        {
            let c = client(&name).unwrap();
            let idle = c.receive(Some(Duration::from_millis(50))).unwrap_err();
            assert_eq!(idle.kind(), io::ErrorKind::TimedOut);
            // A reader blocked in `receive` must not stop another thread from sending.
            thread::scope(|s| {
                let reader = s.spawn(|| (0..20).map(|_| c.receive(Some(T)).unwrap()).collect::<Vec<_>>());
                for i in 0..20u8 {
                    c.send(&[i; 100], T).unwrap();
                }
                for (i, frame) in reader.join().unwrap().iter().enumerate() {
                    assert_eq!(frame, &vec![i as u8; 100]);
                }
            });
            assert_eq!(seen_pid.load(Ordering::SeqCst), std::process::id());
            c.close();
            // Even if the helper retains a Connection, the app's receive ends on close.
            wait_for("handler to see the disconnect", || ended.load(Ordering::SeqCst));
            assert_eq!(c.receive(Some(T)).unwrap_err().kind(), io::ErrorKind::BrokenPipe);
        }
    }

    #[test]
    fn closing_presence_cancels_an_outstanding_read_without_waiting_for_its_deadline() {
        let (eof, observed) = std::sync::mpsc::channel();
        let (serving, served) = std::sync::mpsc::channel();
        let name = start_presence(move |pipe, _| {
            serving.send(()).unwrap();
            assert!(pipe.receive(None).is_err());
            eof.send(()).unwrap();
        });
        let c = client(&name).unwrap();
        // A client gone before the server verified it never reaches the handler.
        served.recv_timeout(T).unwrap();
        let (submitted, pending) = std::sync::mpsc::channel();
        thread::scope(|scope| {
            let pipe = &c;
            let reader = scope.spawn(move || {
                let mut byte = 0u8;
                pipe.run_io(Some(deadline_in(T)), |handle, ov| {
                    let pending = io_pending(unsafe { ReadFile(handle, &mut byte, 1, null_mut(), ov) })?;
                    assert!(pending);
                    let _ = submitted.send(());
                    Ok(pending)
                })
            });
            pending.recv_timeout(T).unwrap();
            c.close();
            observed.recv_timeout(Duration::from_secs(1)).unwrap();
            assert_eq!(reader.join().unwrap().unwrap_err().raw_os_error(), Some(ERROR_OPERATION_ABORTED as i32));
        });
    }

    #[test]
    fn presence_enforces_the_frame_size_limit() {
        let last = Arc::new(Mutex::new(None));
        let seen = last.clone();
        let name = start_presence(move |c, _| {
            let kind = loop {
                match c.receive(None) {
                    Ok(frame) => {
                        if c.send(&frame, T).is_err() {
                            break None;
                        }
                    }
                    Err(e) => break Some(e.kind()),
                }
            };
            *seen.lock().unwrap() = Some(kind);
        });
        let c = client(&name).unwrap();
        let max = vec![7u8; MAX_FRAME_BYTES];
        c.send(&max, T).unwrap();
        assert_eq!(c.receive(Some(T)).unwrap(), max);
        for bad in [&[][..], &vec![1u8; MAX_FRAME_BYTES + 1][..]] {
            assert_eq!(c.send(bad, T).unwrap_err().kind(), io::ErrorKind::InvalidInput);
        }
        // An oversize message that bypasses the sender check is refused by the receiver.
        let _ = write_message(c.pipe().unwrap().0, &vec![1u8; MAX_FRAME_BYTES + 1], Some(Instant::now() + T));
        wait_for("handler to refuse the frame", || last.lock().unwrap().is_some());
        assert_eq!(*last.lock().unwrap(), Some(Some(io::ErrorKind::InvalidData)));
    }

    #[test]
    fn presence_endpoint_is_separate_and_first_instance_is_exclusive() {
        let me = Identity::current().unwrap();
        assert_ne!(presence_name(&me), pipe_name(&me));
        assert!(presence_name(&me).starts_with(&pipe_name(&me)));
        let name = start_presence(|_, _| {});
        let again = Server::bind_with(&name, Identity::current().unwrap(), MAX_PRESENCE_INSTANCES);
        assert_eq!(again.err().unwrap().kind(), io::ErrorKind::AddrInUse);
    }
}
