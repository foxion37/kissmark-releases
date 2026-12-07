use crate::{document_path, files, review, transport, wire::{self, OpenReply, OpenRequest, Reason}};
use serde::Serialize;
use std::{
    path::Path,
    sync::{atomic::{AtomicU64, Ordering}, mpsc, Mutex},
    time::Instant,
};
use tauri::{AppHandle, Emitter, Manager};

const WAKE_EVENT: &str = "external-open";

type Delivery = Result<Option<usize>, Reason>;
#[derive(Default)]
pub(crate) struct ExternalOpen {
    sequence: AtomicU64,
    in_flight: Mutex<()>,
    pending: Mutex<Option<Pending>>,
}

impl ExternalOpen {
    fn try_open(&self, open: impl FnOnce() -> Delivery) -> Delivery {
        let _guard = match self.in_flight.try_lock() {
            Ok(guard) => guard,
            Err(std::sync::TryLockError::WouldBlock) => return Err(Reason::Busy),
            Err(std::sync::TryLockError::Poisoned(error)) => error.into_inner(),
        };
        open()
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Stage {
    Waiting,
    Claimed,
    Opened,
}

struct Pending {
    request: ExternalRequest,
    stage: Stage,
    review_id: Option<u32>,
    points: Vec<review::AgentPoint>,
    deadline: Instant,
    reply: mpsc::Sender<Delivery>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ExternalRequest {
    ticket: String,
    path: String,
    open: bool,
    has_points: bool,
}

pub(crate) fn start(app: AppHandle) -> std::io::Result<()> {
    std::thread::Builder::new().name("kissmark-pipe".into()).spawn(move || {
        transport::retry_pipe(|| {
            transport::serve(|frame| {
                let request: OpenRequest = wire::decode(frame)?;
                let id = request.id;
                let outcome = if request.supported() {
                    let state = app.state::<ExternalOpen>();
                    state.try_open(|| dispatch(&app, &state, request))
                } else {
                    Err(Reason::UnsupportedVersion)
                };
                let reply = match outcome {
                    Ok(added) => {
                        let mut reply = OpenReply::new(id, Reason::Accepted);
                        reply.added = added;
                        reply
                    }
                    Err(reason) => OpenReply::new(id, reason),
                };
                wire::encode(&reply)
            }).inspect_err(|error| eprintln!("Kissmark named pipe: {:?}", error.kind()))
        })
    })?;
    Ok(())
}

fn dispatch(app: &AppHandle, state: &ExternalOpen, request: OpenRequest) -> Delivery {
    let open = request.opens_document();
    let has_points = !request.points.is_empty();
    if (!open && !has_points) || !wire::valid_points(&request.points) {
        return Err(Reason::InvalidPoints);
    }
    let canonical = document_path::validate_absolute(Path::new(&request.path))?;
    let path = canonical.into_os_string().into_string().map_err(|_| Reason::InvalidPath)?;
    let review_id = if open {
        None
    } else {
        let review = app.state::<Mutex<review::ReviewState>>();
        let files = app.state::<Mutex<files::State>>();
        let review = review.lock().unwrap_or_else(|e| e.into_inner());
        Some(current_review(&review, &files, Path::new(&path))?)
    };
    let ticket = state.sequence.fetch_add(1, Ordering::Relaxed).to_string();
    let (reply, result) = mpsc::channel();
    let deadline = Instant::now() + wire::OPEN_TIME;
    {
        let mut pending = state.pending.lock().unwrap_or_else(|e| e.into_inner());
        *pending = Some(Pending {
            request: ExternalRequest { ticket: ticket.clone(), path, open, has_points },
            stage: Stage::Waiting,
            review_id,
            points: request.points,
            deadline,
            reply,
        });
    }
    if open {
        if let Some(window) = app.get_webview_window("main") {
            let _ = window.unminimize();
            let _ = window.set_focus();
        }
    }
    let outcome = if app.emit_to("main", WAKE_EVENT, ()).is_ok() {
        result.recv_timeout(deadline.saturating_duration_since(Instant::now())).unwrap_or(Err(Reason::TimedOut))
    } else {
        Err(Reason::OpenFailed)
    };
    let mut pending = state.pending.lock().unwrap_or_else(|e| e.into_inner());
    if pending.as_ref().is_some_and(|open| open.request.ticket == ticket) {
        *pending = None;
    }
    outcome
}

fn current_review(review: &review::ReviewState, files: &Mutex<files::State>, path: &Path) -> Result<u32, Reason> {
    review.current_document_id(files).filter(|&id| review.path_of(id) == Some(path)).ok_or(Reason::DocumentNotOpen)
}

#[tauri::command]
pub(crate) fn take_external_open(state: tauri::State<'_, ExternalOpen>) -> Option<ExternalRequest> {
    let mut slot = state.pending.lock().unwrap_or_else(|e| e.into_inner());
    let pending = slot.as_mut()?;
    if pending.stage != Stage::Waiting || Instant::now() >= pending.deadline { return None; }
    pending.stage = Stage::Claimed;
    Some(pending.request.clone())
}

// The webview can accept or decline the ticket. The path comes only from the
// authenticated local pipe; the command cannot grant a path from the webview.
#[tauri::command]
pub(crate) async fn finish_external_open(
    state: tauri::State<'_, ExternalOpen>,
    files: tauri::State<'_, Mutex<files::State>>,
    ticket: String,
    accept: bool,
) -> Result<Option<files::DocFile>, tauri::ipc::InvokeError> {
    let mut slot = state.pending.lock().unwrap_or_else(|e| e.into_inner());
    let Some(pending) = slot.as_mut().filter(|open| {
        open.request.ticket == ticket && open.stage != Stage::Waiting && Instant::now() < open.deadline
    }) else {
        return if accept { Err(serde_json::json!({"code": "externalOpenExpired"}).into()) } else { Ok(None) };
    };
    if !accept {
        let pending = slot.take().unwrap();
        let reason = if pending.request.open && pending.stage == Stage::Claimed { Reason::Cancelled } else { Reason::DocumentSwitched };
        let _ = pending.reply.send(Err(reason));
        return Ok(None);
    }
    if !pending.request.open || pending.stage != Stage::Claimed {
        return Err(serde_json::json!({"code": "externalOpenExpired"}).into());
    }
    let result = open_granted(&files, &pending.request.path, pending.deadline);
    if result.is_ok() && pending.request.has_points {
        // Wait for the shell to install the Document and attach its review ID.
        pending.stage = Stage::Opened;
    } else {
        let pending = slot.take().unwrap();
        let outcome = match &result {
            Ok(_) => Ok(None),
            Err(files::FileError::NotFound) => Err(Reason::NotFound),
            Err(files::FileError::NotUtf8) => Err(Reason::NotUtf8),
            Err(files::FileError::OutsideFolder) => Err(Reason::InvalidPath),
            Err(_) => Err(Reason::OpenFailed),
        };
        let _ = pending.reply.send(outcome);
    }
    result.map(Some).map_err(Into::into)
}

#[tauri::command]
pub(crate) async fn finish_external_review(
    app: AppHandle,
    state: tauri::State<'_, ExternalOpen>,
    files: tauri::State<'_, Mutex<files::State>>,
    review: tauri::State<'_, Mutex<review::ReviewState>>,
    ticket: String,
    document_id: Option<u32>,
    text: String,
) -> Result<Option<review::Status>, files::FileError> {
    let mut slot = state.pending.lock().unwrap_or_else(|e| e.into_inner());
    if !slot.as_ref().is_some_and(|p| p.request.ticket == ticket && p.ready_for_points()) {
        return Ok(None);
    }
    let mut pending = slot.take().unwrap();
    let result = review::app_data(&app).and_then(|dir| {
        let review = review.lock().unwrap_or_else(|e| e.into_inner());
        pending.attach(&dir, &files, &review, document_id, &text)
    });
    let outcome = match &result {
        Ok(Some((_, added))) => Ok(Some(*added)),
        Ok(None) => Err(Reason::DocumentSwitched),
        Err(_) => Err(Reason::ReviewUnavailable),
    };
    let _ = pending.reply.send(outcome);
    result.map(|status| status.map(|(status, _)| status))
}

impl Pending {
    fn ready_for_points(&self) -> bool {
        self.request.has_points && Instant::now() < self.deadline &&
            self.stage == if self.request.open { Stage::Opened } else { Stage::Claimed }
    }

    fn attach(
        &mut self,
        dir: &Path,
        files: &Mutex<files::State>,
        review: &review::ReviewState,
        document_id: Option<u32>,
        text: &str,
    ) -> Result<Option<(review::Status, usize)>, files::FileError> {
        let Some(id) = document_id.filter(|id| self.review_id.is_none_or(|expected| expected == *id)) else {
            return Ok(None);
        };
        if !self.ready_for_points() || review.path_of(id) != Some(Path::new(&self.request.path)) {
            return Ok(None);
        }
        review.add_agent_points(dir, files, id, text, std::mem::take(&mut self.points))
    }
}

fn open_granted(files: &Mutex<files::State>, path: &str, deadline: Instant) -> Result<files::DocFile, files::FileError> {
    use files::FileError;
    let canonical = document_path::validate_absolute(Path::new(path)).map_err(|reason| match reason {
        Reason::NotFound => FileError::NotFound,
        _ => FileError::OutsideFolder,
    })?;
    if canonical.as_os_str() != path { return Err(FileError::OutsideFolder); }
    let grant = files::Grant::from_saved(&canonical).ok_or(FileError::OutsideFolder)?;
    // Bind this one trusted file using T19e's existing file identity rules. The
    // temporary grant lives only in working state, invisible to other invokes.
    let mut staging = files::State::default();
    staging.pins.push(grant);
    let staging = Mutex::new(staging);
    files::refresh_pending_pins(&staging, std::iter::once(path));
    let grant = staging.into_inner().unwrap().pins.pop().unwrap();

    let mut state = files.lock().unwrap_or_else(|e| e.into_inner());
    if Instant::now() >= deadline { return Err(FileError::NotFound); }
    let mut next = state.clone();
    next.pins.push(grant);
    let document = next.open_document(path)?;
    if document.path != path { return Err(FileError::OutsideFolder); }
    if Instant::now() >= deadline { return Err(FileError::NotFound); }
    let _ = next.pins.pop();
    *state = next;
    Ok(document)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{fs, time::Duration};

    #[test]
    fn a_pending_open_refuses_a_second_and_accepts_after_completion() {
        let opens = ExternalOpen::default();
        let (entered, busy) = mpsc::channel();
        let (release, done) = mpsc::channel();
        std::thread::scope(|scope| {
            let first = scope.spawn(|| opens.try_open(move || {
                entered.send(()).unwrap();
                done.recv_timeout(Duration::from_secs(2)).unwrap();
                Ok(None)
            }));
            busy.recv_timeout(Duration::from_secs(2)).unwrap();
            let second = opens.try_open(|| unreachable!("the second open must not dispatch"));
            release.send(()).unwrap();
            assert_eq!(second, Err(Reason::Busy));
            assert_eq!(first.join().unwrap(), Ok(None));
        });
        assert_eq!(opens.try_open(|| Err(Reason::Cancelled)), Err(Reason::Cancelled));
    }

    #[test]
    fn external_open_grants_only_the_document_until_close() {
        let dir = tempfile::tempdir().unwrap();
        let incoming = dir.path().join("event.md");
        let peer = dir.path().join("other.md");
        fs::write(&incoming, "# One").unwrap();
        fs::write(&peer, "# Two").unwrap();
        let path = dunce::canonicalize(&incoming).unwrap().into_os_string().into_string().unwrap();
        let state = Mutex::new(files::State::default());
        let file = open_granted(&state, &path, Instant::now() + Duration::from_secs(2)).unwrap();
        assert_eq!(file.text, "# One");
        assert_eq!(file.relative, None);
        let mut state = state.lock().unwrap();
        assert_eq!(state.read_document(&path).unwrap().text, "# One");
        assert_eq!(state.read_document(peer.to_str().unwrap()), Err(files::FileError::OutsideFolder));
        assert_eq!(state.list_dir(dir.path().to_str().unwrap()), Err(files::FileError::OutsideFolder));
        assert!(state.pins.is_empty());
        state.close_document();
        assert_eq!(state.read_document(&path), Err(files::FileError::OutsideFolder));
    }

    #[test]
    fn points_only_commit_after_open_is_confirmed() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("event.md");
        fs::write(&file, "Incoming quote.").unwrap();
        let path = dunce::canonicalize(file).unwrap();
        let files = Mutex::new(files::State::default());
        let deadline = Instant::now() + wire::OPEN_TIME;
        let doc = open_granted(&files, path.to_str().unwrap(), deadline).unwrap();
        let mut review = review::ReviewState::default();
        let id = review.open(dir.path(), &path, &doc.text).unwrap().document_id;
        let mut pending = review_request(path.to_str().unwrap(), true, None);
        assert_eq!(pending.attach(dir.path(), &files, &review, Some(id), &doc.text).unwrap(), None);
        assert!(review::read_canonical_status(dir.path(), &path).unwrap().points.is_empty());
        pending.stage = Stage::Opened;
        let (status, added) = pending.attach(dir.path(), &files, &review, Some(id), &doc.text).unwrap().unwrap();
        assert_eq!(added, 1);
        assert_eq!(status.points[0].quote, "Incoming quote.");
    }

    #[test]
    fn a_late_add_is_refused_even_after_the_original_document_reopens() {
        let dir = tempfile::tempdir().unwrap();
        let path = |name| {
            let file = dir.path().join(name);
            fs::write(&file, "Incoming quote.").unwrap();
            dunce::canonicalize(file).unwrap()
        };
        let (a, b) = (path("a.md"), path("b.md"));
        let files = Mutex::new(files::State::default());
        let mut review = review::ReviewState::default();
        let mut open = |path: &Path| {
            let doc = open_granted(&files, path.to_str().unwrap(), Instant::now() + wire::OPEN_TIME).unwrap();
            review.open(dir.path(), path, &doc.text).unwrap().document_id
        };
        let first = open(&a);
        let mut pending = review_request(a.to_str().unwrap(), false, Some(first));
        let second = open(&b);
        assert_ne!(second, first);
        assert_eq!(current_review(&review, &files, &a), Err(Reason::DocumentNotOpen));
        assert_eq!(pending.attach(dir.path(), &files, &review, Some(first), "Incoming quote.").unwrap(), None);
        let doc = open_granted(&files, a.to_str().unwrap(), Instant::now() + wire::OPEN_TIME).unwrap();
        let reopened = review.open(dir.path(), &a, &doc.text).unwrap().document_id;
        assert_eq!(pending.attach(dir.path(), &files, &review, Some(reopened), &doc.text).unwrap(), None);
        assert!(review::read_canonical_status(dir.path(), &a).unwrap().points.is_empty());
    }

    fn review_request(path: &str, open: bool, review_id: Option<u32>) -> Pending {
        Pending {
            request: ExternalRequest { ticket: "test".into(), path: path.into(), open, has_points: true },
            stage: Stage::Claimed,
            review_id,
            points: vec![review::AgentPoint {
                quote: "Incoming quote.".into(), heading: None, note: None, agent: None, session: None,
            }],
            deadline: Instant::now() + wire::OPEN_TIME,
            reply: mpsc::channel().0,
        }
    }

    #[test]
    fn declined_by_timeout_does_not_replace_open_grant() {
        let dir = tempfile::tempdir().unwrap();
        let path = |file: &str| {
            let path = dir.path().join(file);
            fs::write(&path, "text").unwrap();
            dunce::canonicalize(path).unwrap().into_os_string().into_string().unwrap()
        };
        let old = path("old.md");
        let new = path("new.md");
        let state = Mutex::new(files::State::default());
        open_granted(&state, &old, Instant::now() + Duration::from_secs(2)).unwrap();
        assert_eq!(open_granted(&state, &new, Instant::now()), Err(files::FileError::NotFound));
        let state = state.lock().unwrap();
        assert!(state.read_document(&old).is_ok());
        assert_eq!(state.read_document(&new), Err(files::FileError::OutsideFolder));
    }
}
