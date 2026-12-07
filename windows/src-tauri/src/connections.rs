use crate::{discovery, transport::{self, Connection}, wire::{self, InstanceInfo, ProbeReply, ProbeRequest, RegisterReply, RegisterStatus, Registration}};
use serde::Serialize;
use std::{
    collections::BTreeMap,
    io,
    sync::{atomic::{AtomicU64, Ordering}, Arc, Condvar, Mutex},
    time::{Duration, Instant},
};
use wire::{FRESHNESS, PIPE_TIMEOUT};

const MAX_DISCONNECTED: usize = 64;

#[derive(Default)]
struct RegistryState {
    entries: Mutex<BTreeMap<String, Arc<Instance>>>,
    scan: Mutex<()>,
}

#[derive(Clone, Default)]
pub(crate) struct Registry(Arc<RegistryState>);

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
enum ConnectionState {
    NeedsProbe,
    Connected,
    Disconnected,
}

#[derive(Serialize)]
pub(crate) struct InstanceSnapshot {
    #[serde(flatten)]
    info: InstanceInfo,
    state: ConnectionState,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
enum ProbeFailure {
    UnknownInstance,
    Disconnected,
    Busy,
    TimedOut,
    PeerUnconfirmed,
    PipeUnavailable,
}

#[derive(Serialize)]
pub(crate) struct ProbeOutcome {
    instance: Option<InstanceSnapshot>,
    reason: Option<ProbeFailure>,
}

struct Pending {
    id: u64,
    deadline: Instant,
    answer: Option<bool>,
}

#[derive(Default)]
struct Live {
    channel: Option<Arc<Connection>>,
    pending: Option<Pending>,
    last_success: Option<Instant>,
    disconnected_at: Option<Instant>,
}

impl Live {
    fn state(&self, now: Instant) -> ConnectionState {
        if self.disconnected_at.is_some() {
            ConnectionState::Disconnected
        } else if self.last_success.is_some_and(|at| now.duration_since(at) < FRESHNESS) {
            ConnectionState::Connected
        } else {
            ConnectionState::NeedsProbe
        }
    }

    fn begin(&mut self, id: u64, now: Instant) -> Result<Instant, ProbeFailure> {
        if self.disconnected_at.is_some() { return Err(ProbeFailure::Disconnected); }
        if self.pending.is_some() { return Err(ProbeFailure::Busy); }
        let deadline = now + PIPE_TIMEOUT;
        self.last_success = None;
        self.pending = Some(Pending { id, deadline, answer: None });
        Ok(deadline)
    }

    fn accept(&mut self, reply: ProbeReply, now: Instant) -> bool {
        let Some(pending) = self.pending.as_mut() else { return false; };
        if self.disconnected_at.is_some() || now >= pending.deadline
            || pending.answer.is_some() || !reply.matches(pending.id)
        {
            return false;
        }
        pending.answer = Some(reply.succeeded);
        if reply.succeeded { self.last_success = Some(now); }
        true
    }

    fn finish(&mut self) -> Result<(), ProbeFailure> {
        let answer = self.pending.take().and_then(|p| p.answer);
        if self.disconnected_at.is_some() { return Err(ProbeFailure::Disconnected); }
        match answer {
            Some(true) => Ok(()),
            Some(false) => Err(ProbeFailure::PeerUnconfirmed),
            None => Err(ProbeFailure::TimedOut),
        }
    }

    fn disconnect(&mut self, now: Instant) -> Option<Arc<Connection>> {
        self.last_success = None;
        self.pending = None;
        self.disconnected_at.get_or_insert(now);
        self.channel.take()
    }
}

struct Instance {
    info: InstanceInfo,
    live: Mutex<Live>,
    changed: Condvar,
}

impl Instance {
    fn new(info: InstanceInfo, channel: Option<Arc<Connection>>) -> Self {
        Self { info, live: Mutex::new(Live { channel, ..Live::default() }), changed: Condvar::new() }
    }

    fn snapshot(&self, now: Instant) -> InstanceSnapshot {
        InstanceSnapshot { info: self.info.clone(), state: self.live.lock().unwrap().state(now) }
    }

    fn disconnect(&self) {
        let channel = self.live.lock().unwrap().disconnect(Instant::now());
        if let Some(channel) = channel { channel.close(); }
        self.changed.notify_all();
    }

    fn probe(&self, send: impl FnOnce(&Connection, &[u8], Duration) -> io::Result<()>) -> Result<(), ProbeFailure> {
        static NEXT_ID: AtomicU64 = AtomicU64::new(1);
        let id = NEXT_ID.fetch_add(1, Ordering::Relaxed);
        let frame = wire::encode(&ProbeRequest::new(id)).expect("bounded probe request");
        let (channel, deadline) = {
            let mut live = self.live.lock().unwrap();
            let channel = live.channel.clone().ok_or(ProbeFailure::Disconnected)?;
            (channel, live.begin(id, Instant::now())?)
        };
        if send(&channel, &frame, deadline.saturating_duration_since(Instant::now())).is_err() {
            self.disconnect();
            return Err(ProbeFailure::PipeUnavailable);
        }
        let mut live = self.live.lock().unwrap();
        while live.disconnected_at.is_none()
            && live.pending.as_ref().is_some_and(|p| p.answer.is_none())
        {
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() { break; }
            (live, _) = self.changed.wait_timeout(live, remaining).unwrap();
        }
        live.finish()
    }
}

impl Registry {
    fn register(
        &self,
        instance: Arc<Instance>,
        acknowledge: impl FnOnce() -> io::Result<()>,
    ) -> io::Result<RegisterStatus> {
        let mut entries = self.0.entries.lock().unwrap();
        if entries.get(&instance.info.id).is_some_and(|existing| {
            existing.live.lock().unwrap().disconnected_at.is_none()
        }) {
            return Ok(RegisterStatus::DuplicateId);
        }
        if entries.values().any(|existing| {
            existing.info.pid == instance.info.pid && existing.live.lock().unwrap().disconnected_at.is_none()
        }) {
            return Ok(RegisterStatus::DuplicatePid);
        }
        // Publish after the acknowledgment so it cannot be overtaken by a probe.
        acknowledge()?;
        entries.insert(instance.info.id.clone(), instance);
        Ok(RegisterStatus::Accepted)
    }

    fn snapshots(&self) -> Vec<InstanceSnapshot> {
        let mut entries = self.0.entries.lock().unwrap();
        let now = Instant::now();
        entries.retain(|_, item| item.live.lock().unwrap().disconnected_at
            .is_none_or(|closed| now.duration_since(closed) < FRESHNESS));
        entries.values().map(|item| item.snapshot(now)).collect()
    }

    fn probe(&self, id: &str) -> ProbeOutcome {
        let instance = self.0.entries.lock().unwrap().get(id).cloned();
        let Some(instance) = instance else {
            return ProbeOutcome { instance: None, reason: Some(ProbeFailure::UnknownInstance) };
        };
        let reason = instance.probe(Connection::send).err();
        ProbeOutcome { instance: Some(instance.snapshot(Instant::now())), reason }
    }

    fn disconnect(&self, instance: &Instance) {
        instance.disconnect();
        let mut entries = self.0.entries.lock().unwrap();
        if entries.len() <= MAX_DISCONNECTED { return; }
        let mut disconnected: Vec<_> = entries.iter().filter_map(|(id, item)| {
            item.live.lock().unwrap().disconnected_at.map(|at| (at, id.clone()))
        }).collect();
        if disconnected.len() > MAX_DISCONNECTED {
            disconnected.sort_unstable();
            for (_, id) in disconnected.iter().take(disconnected.len() - MAX_DISCONNECTED) {
                entries.remove(id);
            }
        }
    }

    fn handle(&self, channel: Connection, peer_pid: u32) -> io::Result<()> {
        let frame = channel.receive(Some(PIPE_TIMEOUT))?;
        let Some(registration) = wire::decode::<Registration>(&frame) else {
            return send_registration(&channel, RegisterStatus::InvalidRegistration);
        };
        let status = registration.validate(peer_pid);
        if status != RegisterStatus::Accepted {
            return send_registration(&channel, status);
        }
        let channel = Arc::new(channel);
        let instance = Arc::new(Instance::new(registration.instance, Some(channel.clone())));
        let status = self.register(instance.clone(), || send_registration(&channel, RegisterStatus::Accepted))?;
        if status != RegisterStatus::Accepted {
            return send_registration(&channel, status);
        }
        while let Ok(frame) = channel.receive(None) {
            if let Some(reply) = wire::decode::<ProbeReply>(&frame) {
                if instance.live.lock().unwrap().accept(reply, Instant::now()) {
                    instance.changed.notify_all();
                }
            }
        }
        self.disconnect(&instance);
        Ok(())
    }
}

fn send_registration(channel: &Connection, status: RegisterStatus) -> io::Result<()> {
    let reply = wire::encode(&RegisterReply::new(status)).expect("bounded registration reply");
    channel.send(&reply, PIPE_TIMEOUT)?;
    if status != RegisterStatus::Accepted {
        // Closing the server too early may discard a rejection the client has yet to read.
        let _ = channel.receive(Some(PIPE_TIMEOUT));
    }
    Ok(())
}

pub(crate) fn start(registry: Registry) -> io::Result<()> {
    std::thread::Builder::new().name("kissmark-presence".into()).spawn(move || {
        transport::retry_pipe(|| {
            transport::serve_presence(|channel, pid| { let _ = registry.handle(channel, pid); })
                .inspect_err(|error| eprintln!("Kissmark presence pipe: {:?}", error.kind()))
        })
    })?;
    Ok(())
}

#[tauri::command]
pub(crate) fn list_connection_instances(registry: tauri::State<'_, Registry>) -> Vec<InstanceSnapshot> {
    registry.snapshots()
}

#[tauri::command]
pub(crate) async fn probe_connection_instance(
    registry: tauri::State<'_, Registry>, id: String,
) -> Result<ProbeOutcome, &'static str> {
    let registry = registry.inner().clone();
    tauri::async_runtime::spawn_blocking(move || registry.probe(&id)).await.map_err(|_| "unavailable")
}

#[tauri::command]
pub(crate) async fn discover_connection_clients(
    registry: tauri::State<'_, Registry>,
) -> Result<Vec<discovery::ProviderOutcome>, &'static str> {
    let registry = registry.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let _scan = registry.0.scan.try_lock().map_err(|error| match error {
            std::sync::TryLockError::WouldBlock => "busy",
            std::sync::TryLockError::Poisoned(_) => "unavailable",
        })?;
        Ok(discovery::scan())
    }).await.map_err(|_| "unavailable")?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_fresh_correlated_probe_success_is_connected() {
        let mut live = Live::default();
        let now = Instant::now();
        assert_eq!(live.state(now), ConnectionState::NeedsProbe);
        let deadline = live.begin(7, now).unwrap();
        assert_eq!(live.begin(8, now), Err(ProbeFailure::Busy));
        assert!(!live.accept(ProbeReply::new(6, true), now));
        assert_eq!(live.state(now), ConnectionState::NeedsProbe);
        assert!(live.accept(ProbeReply::new(7, true), now));
        assert!(!live.accept(ProbeReply::new(7, false), now));
        assert_eq!(live.finish(), Ok(()));
        assert_eq!(live.state(deadline), ConnectionState::Connected);
        assert_eq!(live.state(now + FRESHNESS), ConnectionState::NeedsProbe);

        let deadline = live.begin(8, now).unwrap();
        assert_eq!(live.state(now), ConnectionState::NeedsProbe);
        assert!(!live.accept(ProbeReply::new(8, true), deadline));
        assert_eq!(live.finish(), Err(ProbeFailure::TimedOut));
        assert!(!live.accept(ProbeReply::new(8, true), deadline));
        assert_eq!(live.state(deadline), ConnectionState::NeedsProbe);

        live.begin(9, now).unwrap();
        assert!(live.accept(ProbeReply::new(9, false), now));
        assert_eq!(live.finish(), Err(ProbeFailure::PeerUnconfirmed));
        assert_eq!(live.state(now), ConnectionState::NeedsProbe);
        live.begin(10, now).unwrap();
        live.disconnect(now);
        assert_eq!(live.finish(), Err(ProbeFailure::Disconnected));
        assert_eq!(live.state(now), ConnectionState::Disconnected);
    }

    #[test]
    fn duplicate_registration_cannot_displace_live_instance_and_reconnect_needs_probe() {
        let registry = Registry::default();
        let info = InstanceInfo {
            id: "0123456789abcdef0123456789abcdef".into(),
            pid: 12,
            client_name: "test agent".into(),
            client_version: "1.0.0".into(),
            working_directory: r"C:\project".into(),
        };
        let instance = Arc::new(Instance::new(info.clone(), None));
        assert_eq!(registry.register(instance.clone(), || Ok(())).unwrap(), RegisterStatus::Accepted);
        let duplicate = Arc::new(Instance::new(InstanceInfo { pid: 13, ..info }, None));
        assert_eq!(registry.register(duplicate.clone(), || panic!("duplicate acknowledged")).unwrap(), RegisterStatus::DuplicateId);
        assert_eq!(registry.snapshots()[0].info.pid, 12);
        registry.disconnect(&instance);
        assert_eq!(registry.snapshots()[0].state, ConnectionState::Disconnected);
        let broken = || Err(io::Error::from(io::ErrorKind::BrokenPipe));
        assert!(registry.register(duplicate.clone(), broken).is_err());
        assert_eq!(registry.snapshots()[0].info.pid, 12);
        assert_eq!(registry.register(duplicate, || Ok(())).unwrap(), RegisterStatus::Accepted);
        let rows = registry.snapshots();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].info.pid, 13);
        assert_eq!(rows[0].state, ConnectionState::NeedsProbe);
    }

    #[test]
    fn a_second_id_for_a_live_pid_is_rejected_until_eof() {
        let registry = Registry::default();
        let original = InstanceInfo {
            id: "11111111111111111111111111111111".into(),
            pid: 42,
            client_name: "test".into(),
            client_version: "1".into(),
            working_directory: r"C:\project".into(),
        };
        let same_pid = InstanceInfo { id: "22222222222222222222222222222222".into(), ..original.clone() };
        let first = Arc::new(Instance::new(original, None));
        let second = Arc::new(Instance::new(same_pid, None));
        assert_eq!(registry.register(first.clone(), || Ok(())).unwrap(), RegisterStatus::Accepted);
        assert_eq!(registry.register(second.clone(), || panic!("duplicate acknowledged")).unwrap(), RegisterStatus::DuplicatePid);
        let rows = registry.snapshots();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].info.id, first.info.id);
        registry.disconnect(&first);
        assert_eq!(registry.register(second.clone(), || Ok(())).unwrap(), RegisterStatus::Accepted);
        let rows = registry.snapshots();
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0].state, ConnectionState::Disconnected);
        assert_eq!(rows[1].state, ConnectionState::NeedsProbe);
    }

    #[test]
    fn probe_write_timeout_closes_the_pipe_and_returns_a_disconnected_instance() {
        let (accepted, app_end) = std::sync::mpsc::channel();
        let name = transport::tests::start_presence(move |pipe, _| {
            accepted.send(pipe).unwrap();
        });
        let peer = transport::tests::client(&name).unwrap();
        // Opening the client handle can finish before the server accepts and verifies it.
        // Give the instance the accepted server end, as the app does in production.
        let channel = Arc::new(app_end.recv_timeout(PIPE_TIMEOUT).expect("server did not accept the peer"));
        let info = InstanceInfo {
            id: "33333333333333333333333333333333".into(),
            pid: 42,
            client_name: "test".into(),
            client_version: "1".into(),
            working_directory: r"C:\project".into(),
        };
        let instance = Instance::new(info, Some(channel.clone()));
        let reason = instance.probe(|_, _, _| Err(io::ErrorKind::TimedOut.into())).err();
        let error = peer.receive(Some(PIPE_TIMEOUT)).unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::BrokenPipe, "{error}");
        let result = ProbeOutcome { instance: Some(instance.snapshot(Instant::now())), reason };
        let json = serde_json::to_value(result).unwrap();
        assert_eq!(json["reason"], "pipeUnavailable");
        assert_eq!(json["instance"]["state"], "disconnected");
    }
}
