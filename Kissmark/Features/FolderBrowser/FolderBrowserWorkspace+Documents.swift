import Foundation
import Observation
#if os(macOS)
import AppKit
#else
import UIKit
#endif

extension FolderBrowserWorkspace {
    func dismissError() {
        errorMessage = nil
    }

    /// Memory search over previously opened Documents; throws without an injected memory store.
    func searchMemory(query: String, project: String = "", agent: String = "") throws -> [DocumentSearchResult] {
        struct Unavailable: Error, LocalizedError {
            nonisolated var errorDescription: String? { String.kissmarkLocalized("메모리를 사용할 수 없습니다.") }
        }
        guard let memory else { throw Unavailable() }
        return try memory.searchDocuments(query: query, project: project, agent: agent)
    }

    func selectDocument(_ url: URL, undoManager: UndoManager? = nil, recordsOpen: Bool = false) {
        selectDocument(url, undoManager: undoManager, recordsOpen: recordsOpen, externalAccess: nil)
    }

    func selectDocument(
        _ url: URL,
        undoManager: UndoManager? = nil,
        recordsOpen: Bool = false,
        externalAccess: FolderAccess?
    ) {
        var isDirectory: ObjCBool = false
        if FileManager.default.fileExists(atPath: url.path, isDirectory: &isDirectory),
           isDirectory.boolValue {
            externalAccess?.release()
            return
        }
        commitTitle(undoManager: undoManager)
        guard !isUnsavedDraft else {
            // The parked closure holds the grant until the prompt is answered.
            afterDraftDecision { [weak self] in
                self?.selectDocument(url, recordsOpen: recordsOpen, externalAccess: externalAccess)
            }
            return
        }
        guard session?.sourceURL != url else {
            externalAccess?.release()
            selectedDocumentURL = url
            // An agent that rewrote the file and opens it again expects its new text on screen
            // (and in memory) now, not at the next poll.
            checkDiskChange()
            // External request for the already-open Document still records an
            // open; a tree click on the selected Document does not.
            if recordsOpen, let session {
                memory?.recordOpen(url: url, text: session.text)
                refreshRecents()
                refreshReview()
            }
            return
        }

        session?.flushToDisk()
        reportMirrorFailures(mirror(session: session))
        pendingMirrorPreviousURL = nil
        // Release the outgoing external grant only after its edits have been flushed.
        externalDocumentAccess?.release()
        externalDocumentAccess = externalAccess
        do {
            let openedSession = try DocumentSession(
                snapshot: DocumentFileStore().load(from: url)
            )
            installLockedWriteMirror(on: openedSession)
            session = openedSession
            selectedDocumentURL = url
            memory?.recordOpen(url: url, text: openedSession.text)
            compareWithSeen(openedSession)
            refreshRecents()
        } catch UbiquitousFileAccessError.downloadInProgress {
            externalDocumentAccess?.release()
            externalDocumentAccess = nil
            session = nil
            selectedDocumentURL = nil
            errorMessage = String.kissmarkLocalized("iCloud에서 문서를 내려받는 중입니다.")
            recordFailedOpen(url)
        } catch {
            externalDocumentAccess?.release()
            externalDocumentAccess = nil
            session = nil
            selectedDocumentURL = nil
            errorMessage = String.kissmarkLocalized("이 문서를 열 수 없습니다.")
            recordFailedOpen(url)
        }
        syncTitleDraft()
        refreshReview()
    }

    /// An open request whose load failed (not-yet-downloaded iCloud copy, unreadable
    /// bytes) still counts as an open: the agent or the user asked for this file, so it
    /// stays at the top of the recents list and can be retried from there after the
    /// workspace is replaced.
    private func recordFailedOpen(_ url: URL) {
        guard FileManager.default.fileExists(atPath: url.path) else { return }
        memory?.recordOpen(url: url, text: nil)
        refreshRecents()
    }

    /// 수정 / 저장 — the single mode button.
    func toggleDocumentMode(undoManager: UndoManager? = nil) {
        if session?.mode == .read {
            editDocument(undoManager: undoManager)
        } else {
            saveDocument(undoManager: undoManager)
        }
    }

    /// 수정 (⌘E): Read Mode → Edit Mode.
    func editDocument(undoManager: UndoManager? = nil) {
        commitTitle(undoManager: undoManager)
        guard let session, session.mode == .read else { return }
        session.setMode(.edit)
        syncTitleDraft()
    }

    /// 저장 (⌘S): writes the Document now (a draft gets its file first), mirrors it,
    /// and returns to Read Mode. In Read Mode there is nothing left to write.
    func saveDocument(undoManager: UndoManager? = nil) {
        commitTitle(undoManager: undoManager)
        guard let session, session.mode == .edit else { return }
        if session.sourceURL == nil, !saveDraft() { return }
        session.setMode(.read)
        syncTitleDraft()
        reportMirrorFailures(mirror(session: session))
    }

    /// 코드 보기 / 렌더 보기. Read/Edit alone decides editability; this only picks the
    /// surface, and a newly opened Document starts rendered (a source-only one in source,
    /// where the toggle does nothing).
    func toggleDocumentViewMode(undoManager: UndoManager? = nil) {
        commitTitle(undoManager: undoManager)
        guard let session, !session.isSourceOnly else { return }
        session.viewMode = session.viewMode == .render ? .source : .render
    }

    /// 변경 표시 on/off. The baseline is the session's `changeBaseline` (the text when 수정 last started); a newly opened Document starts off
    /// unless it differs from what the reader last saw. The toggle changes neither the notice nor the seen text.
    func toggleDocumentChanges(undoManager: UndoManager? = nil) {
        commitTitle(undoManager: undoManager)
        guard let session else { return }
        session.showsChanges.toggle()
    }

    func requestClose(undoManager: UndoManager? = nil) {
        commitTitle(undoManager: undoManager)
        guard let session else { return }
        if session.sourceURL == nil {
            afterDraftDecision { [weak self] in self?.closeDocument() }
            return
        }
        switch session.requestClose() {
        case .close:
            closeDocument()
        case .confirmDiscard:
            pendingConfirmation = .discardChanges
        }
    }

    func confirmDiscard() {
        pendingConfirmation = nil
        session?.discardChanges()
        externalDocumentAccess?.release()
        externalDocumentAccess = nil
        session = nil
        selectedDocumentURL = nil
        pendingMirrorPreviousURL = nil
        syncTitleDraft()
        refreshReview()
    }

    func cancelConfirmation() {
        pendingConfirmation = nil
        pendingDraftAction = nil
    }

    func closeDocument() {
        session?.flushToDisk()
        reportMirrorFailures(mirror(session: session))
        externalDocumentAccess?.release()
        externalDocumentAccess = nil
        session = nil
        selectedDocumentURL = nil
        pendingMirrorPreviousURL = nil
        syncTitleDraft()
        refreshReview()
    }
}
