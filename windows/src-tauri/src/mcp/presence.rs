//! Live presence of this stdio helper for the app.
//!
//! Once the agent's `initialize` response was written and `notifications/initialized` arrived, a
//! thread keeps one presence connection to the app for as long as the process lives. It registers
//! this instance (id, pid, client, working directory) and then answers the app's probes: a probe
//! writes a JSON-RPC `ping` with a fresh string id to the agent and reports success only for the
//! matching, well-formed success response that arrives before the deadline. Registration, a
//! running process or an older response never count.
//!
//! The app may be absent: the thread retries after a fixed delay and never launches it. Stopping
//! (stdio EOF or error, or stdout failing) wakes every wait here, closes the connection and ends
//! the thread without answering a probe that is still waiting: the pipe closing is the signal.

use serde_json::{json, Value};
use std::io;
use std::sync::{Arc, Condvar, Mutex, MutexGuard, PoisonError};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use crate::wire::{self, InstanceInfo, ProbeReply, ProbeRequest, RegisterReply, Registration};

type CloseLink = Box<dyn FnOnce() + Send>;

/// One presence connection. `TimedOut` from `receive` means nothing arrived and the stream is
/// intact; any other error ends the connection.
pub(crate) trait Link {
    fn send(&self, frame: &[u8], timeout: Duration) -> io::Result<()>;
    fn receive(&self, timeout: Option<Duration>) -> io::Result<Vec<u8>>;
    fn close_link(&self) -> Option<CloseLink> { None }
}

#[cfg(windows)]
impl Link for Arc<crate::transport::Connection> {
    fn send(&self, frame: &[u8], timeout: Duration) -> io::Result<()> {
        crate::transport::Connection::send(self, frame, timeout)
    }

    fn receive(&self, timeout: Option<Duration>) -> io::Result<Vec<u8>> {
        crate::transport::Connection::receive(self, timeout)
    }

    fn close_link(&self) -> Option<CloseLink> {
        let channel = self.clone();
        Some(Box::new(move || channel.close()))
    }
}

#[derive(Clone, Copy)]
pub(crate) struct Timing {
    /// How long a probe waits for the agent's ping response.
    pub(crate) ping: Duration,
    /// Bound for one pipe write and for the app's registration reply.
    pub(crate) pipe: Duration,
    /// Fixed wait before reconnecting.
    pub(crate) retry: Duration,
    /// How often a waiting receive wakes to notice a stop.
    pub(crate) poll: Duration,
}

impl Timing {
    pub(crate) const REAL: Timing = Timing {
        ping: wire::PING_TIMEOUT,
        pipe: wire::PIPE_TIMEOUT,
        retry: Duration::from_secs(5),
        poll: Duration::from_secs(2),
    };
}

type Connect = Box<dyn FnMut() -> io::Result<Box<dyn Link>> + Send>;

struct Shared {
    id: String,
    timing: Timing,
    connect: Mutex<Option<Connect>>,
    state: Mutex<State>,
    changed: Condvar,
    thread: Mutex<Option<JoinHandle<()>>>,
}

#[derive(Default)]
struct State {
    /// A valid `initialize` response was written.
    ready: bool,
    started: bool,
    stopped: bool,
    /// `clientInfo` name and version from `initialize`.
    client: (String, String),
    /// Numbers pings across reconnects, so no two ping ids of one instance are equal.
    sequence: u64,
    pending: Option<Pending>,
    close_link: Option<CloseLink>,
}

struct Pending {
    id: String,
    deadline: Instant,
    outcome: Option<bool>,
}

#[derive(Clone)]
pub(crate) struct Presence(Arc<Shared>);

impl Presence {
    pub(crate) fn new(
        connect: impl FnMut() -> io::Result<Box<dyn Link>> + Send + 'static,
        timing: Timing,
    ) -> Presence {
        let id = random_id();
        let connect: Connect = Box::new(connect);
        Presence(Arc::new(Shared {
            timing,
            // Without a random id presence stays off; the tools still work.
            state: Mutex::new(State { stopped: id.is_none(), ..State::default() }),
            id: id.unwrap_or_default(),
            connect: Mutex::new(Some(connect)),
            changed: Condvar::new(),
            thread: Mutex::new(None),
        }))
    }

    /// Presence over the app's real pipe.
    pub(crate) fn real() -> Presence {
        Presence::new(connect_app, Timing::REAL)
    }

    /// The `initialize` response was written. Remembers `params.clientInfo`.
    pub(crate) fn did_respond_to_initialize(&self, params: &Value) {
        let info = &params["clientInfo"];
        let client = (text(info["name"].as_str(), wire::MAX_CLIENT_BYTES), text(info["version"].as_str(), wire::MAX_CLIENT_BYTES));
        let mut state = self.state();
        if !state.started && !state.stopped {
            state.client = client;
            state.ready = true;
        }
    }

    /// `notifications/initialized` arrived. Starts presence once, and only after an `initialize`
    /// response was written. `send` writes one JSON-RPC message to the agent. True if started.
    pub(crate) fn did_initialize(&self, send: impl Fn(&Value) -> io::Result<()> + Send + 'static) -> bool {
        let (client_name, client_version) = {
            let mut state = self.state();
            if !state.ready || state.started || state.stopped {
                return false;
            }
            state.started = true;
            state.client.clone()
        };
        let directory = std::env::current_dir().map(|dir| dir.to_string_lossy().into_owned()).ok();
        let instance = InstanceInfo {
            id: self.0.id.clone(),
            pid: std::process::id(),
            client_name,
            client_version,
            working_directory: text(directory.as_deref(), wire::MAX_DIRECTORY_BYTES),
        };
        let Some(registration) = wire::encode(&Registration::new(instance)) else { return false };
        let Some(mut connect) = self.0.connect.lock().unwrap_or_else(PoisonError::into_inner).take() else {
            return false;
        };
        let presence = self.clone();
        let handle = thread::spawn(move || presence.run(&mut connect, &send, &registration));
        *self.0.thread.lock().unwrap_or_else(PoisonError::into_inner) = Some(handle);
        true
    }

    /// Offers a message from the agent to the pending probe. True if it was the response to the
    /// current ping id, in time or late: such a message is consumed and never answered. Only a
    /// success before the deadline counts; an error or malformed result fails the probe now.
    pub(crate) fn receive_response(&self, message: &Value) -> bool {
        let Some(id) = message["id"].as_str() else { return false };
        if message["jsonrpc"] != "2.0" || message.get("method").is_some() {
            return false;
        }
        let mut state = self.state();
        let Some(pending) = state.pending.as_mut().filter(|pending| pending.id == id) else {
            return false;
        };
        if pending.outcome.is_none() && Instant::now() < pending.deadline {
            pending.outcome = Some(message.get("error").is_none() && message["result"].is_object());
            self.0.changed.notify_all();
        }
        true
    }

    /// Ends presence: wakes every wait, and the thread closes its connection and ends.
    pub(crate) fn stop(&self) {
        let close = {
            let mut state = self.state();
            state.stopped = true;
            state.close_link.take()
        };
        if let Some(close) = close { close(); }
        self.0.changed.notify_all();
    }

    /// Waits for the presence thread. Call after `stop`.
    pub(crate) fn join(&self) {
        let handle = self.0.thread.lock().unwrap_or_else(PoisonError::into_inner).take();
        if let Some(handle) = handle {
            let _ = handle.join();
        }
    }

    fn state(&self) -> MutexGuard<'_, State> {
        self.0.state.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn run(&self, connect: &mut Connect, send: &dyn Fn(&Value) -> io::Result<()>, registration: &[u8]) {
        while !self.state().stopped {
            if let Ok(link) = connect() {
                {
                    let mut state = self.state();
                    if state.stopped { return; }
                    state.close_link = link.close_link();
                }
                // A refused registration, a protocol violation or any pipe error ends this
                // connection; dropping `link` closes it.
                let _ = self.serve(&*link, send, registration);
                self.state().close_link = None;
            }
            self.sleep(self.0.timing.retry);
        }
    }

    fn serve(&self, link: &dyn Link, send: &dyn Fn(&Value) -> io::Result<()>, registration: &[u8]) -> io::Result<()> {
        let timing = self.0.timing;
        link.send(registration, timing.pipe)?;
        let reply = self.receive(link, Some(Instant::now() + timing.pipe))?;
        if !wire::decode::<RegisterReply>(&reply).is_some_and(|reply| reply.accepted()) {
            return Err(io::ErrorKind::InvalidData.into());
        }
        loop {
            let frame = self.receive(link, None)?;
            let request = wire::decode::<ProbeRequest>(&frame)
                .filter(ProbeRequest::supported)
                .ok_or(io::ErrorKind::InvalidData)?;
            let Some(succeeded) = self.probe(send) else { return Ok(()) };
            let reply = wire::encode(&ProbeReply::new(request.id, succeeded)).ok_or(io::ErrorKind::InvalidData)?;
            link.send(&reply, timing.pipe)?;
        }
    }

    /// Waits for one frame in `poll` slices so a stop is noticed. `None` waits without a deadline.
    fn receive(&self, link: &dyn Link, deadline: Option<Instant>) -> io::Result<Vec<u8>> {
        loop {
            if self.state().stopped {
                return Err(io::ErrorKind::Interrupted.into());
            }
            let slice = match deadline {
                None => self.0.timing.poll,
                Some(deadline) => {
                    let left = deadline.saturating_duration_since(Instant::now());
                    if left.is_zero() {
                        return Err(io::ErrorKind::TimedOut.into());
                    }
                    left.min(self.0.timing.poll)
                }
            };
            match link.receive(Some(slice)) {
                Err(error) if error.kind() == io::ErrorKind::TimedOut => {}
                result => return result,
            }
        }
    }

    /// Pings the agent. `Some(true)` only for a matching success before the deadline, `Some(false)`
    /// for anything else, `None` once stopped.
    fn probe(&self, send: &dyn Fn(&Value) -> io::Result<()>) -> Option<bool> {
        let deadline = Instant::now() + self.0.timing.ping;
        let id = {
            let mut state = self.state();
            if state.stopped {
                return None;
            }
            state.sequence += 1;
            let id = format!("kissmark-ping-{}-{}", self.0.id, state.sequence);
            state.pending = Some(Pending { id: id.clone(), deadline, outcome: None });
            id
        };
        if send(&json!({"jsonrpc":"2.0", "id":id, "method":"ping"})).is_err() {
            self.stop(); // stdout is gone, and so is the agent
        }
        let mut state = self.state();
        let outcome = loop {
            if state.stopped {
                break None;
            }
            if let Some(outcome) = state.pending.as_ref().and_then(|pending| pending.outcome) {
                break Some(outcome);
            }
            let left = deadline.saturating_duration_since(Instant::now());
            if left.is_zero() {
                break Some(false);
            }
            state = self.0.changed.wait_timeout(state, left).unwrap_or_else(PoisonError::into_inner).0;
        };
        state.pending = None;
        outcome
    }

    fn sleep(&self, duration: Duration) {
        let deadline = Instant::now() + duration;
        let mut state = self.state();
        while !state.stopped {
            let left = deadline.saturating_duration_since(Instant::now());
            if left.is_zero() {
                return;
            }
            state = self.0.changed.wait_timeout(state, left).unwrap_or_else(PoisonError::into_inner).0;
        }
    }
}

/// Fits `value` to what the app accepts: no control characters, at most `max` bytes, never empty.
fn text(value: Option<&str>, max: usize) -> String {
    let cleaned: String = value.unwrap_or_default().chars().filter(|c| !c.is_control()).collect();
    let cleaned = cleaned.trim();
    let mut end = cleaned.len().min(max);
    while !cleaned.is_char_boundary(end) {
        end -= 1;
    }
    match cleaned[..end].trim_end() {
        "" => "unknown".to_owned(),
        fitted => fitted.to_owned(),
    }
}

#[cfg(windows)]
fn connect_app() -> io::Result<Box<dyn Link>> {
    Ok(Box::new(Arc::new(crate::transport::connect_presence()?)))
}

#[cfg(not(windows))]
fn connect_app() -> io::Result<Box<dyn Link>> {
    Err(io::ErrorKind::Unsupported.into())
}

/// 16 random bytes as 32 lower-case hex digits.
pub(crate) fn random_id() -> Option<String> {
    let mut bytes = [0u8; 16];
    fill_random(&mut bytes).then(|| bytes.iter().map(|byte| format!("{byte:02x}")).collect())
}

#[cfg(windows)]
fn fill_random(bytes: &mut [u8]) -> bool {
    use windows_sys::Win32::Security::Cryptography::{BCryptGenRandom, BCRYPT_USE_SYSTEM_PREFERRED_RNG};

    // NTSTATUS: negative values are failures.
    unsafe {
        BCryptGenRandom(std::ptr::null_mut(), bytes.as_mut_ptr(), bytes.len() as u32, BCRYPT_USE_SYSTEM_PREFERRED_RNG) >= 0
    }
}

#[cfg(not(windows))]
fn fill_random(bytes: &mut [u8]) -> bool {
    use std::io::Read;

    std::fs::File::open("/dev/urandom").and_then(|mut file| file.read_exact(bytes)).is_ok()
}
