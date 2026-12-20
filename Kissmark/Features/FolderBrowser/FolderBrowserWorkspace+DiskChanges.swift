import Foundation
import Observation
#if os(macOS)
import AppKit
#else
import UIKit
#endif

extension FolderBrowserWorkspace {
    // MARK: Disk changes

    /// How often the open Document's file is checked for an outside write.
    static let diskPollInterval: Duration = .seconds(1)

    /// Checks the open Document's file once (ADR 0028, Updates). In Read Mode with nothing unsaved
    /// an outside write (an agent rewriting the file) shows in place, without ⌘R, and its changed
    /// paragraphs become 검토 후 변경 points. With unsaved edits or in Edit Mode the user's text
    /// stays, one notice says why, and the next save reports the conflict as before.
    func checkDiskChange() {
        guard let session, let url = session.sourceURL, let known = session.version,
              let disk = try? DocumentFileStore().currentVersion(of: url) else { return }
        switch DocumentDiskChange.decide(
            sessionVersion: known, diskVersion: disk, mode: session.mode, isDirty: session.isDirty
        ) {
        case .unchanged:
            heldDiskVersion = nil
        case .reload:
            reloadFromDisk(session)
        case .keepEdits:
            guard heldDiskVersion != disk else { return }
            heldDiskVersion = disk
            notice = WorkspaceNotice(
                title: String.kissmarkLocalized("문서 변경"),
                message: String.kissmarkLocalized("다른 곳에서 이 문서가 바뀌었습니다. 수정 중이어서 화면을 새로고침하지 않았습니다.")
            )
        }
    }

    /// A normal open: when the stored seen text differs from the opened text the Document opens
    /// with 변경 표시 on against it and the 지난번 본 뒤 바뀐 곳 notice. Otherwise (nothing stored, the
    /// same text, or a source-only Document, where no highlight is drawn) the opened text
    /// becomes the seen text.
    func compareWithSeen(_ session: DocumentSession) {
        guard let memory, let url = session.sourceURL else { return }
        if let seen = memory.seenText(for: url), !session.isSourceOnly,
           DocumentSession.normalizedForSeen(seen) != DocumentSession.normalizedForSeen(session.text) {
            session.showChanges(since: seen)
        } else {
            memory.recordSeen(url: url, text: session.text)
        }
    }

    /// 본 것으로 표시: the text on screen becomes the seen text and the new baseline; 변경 표시 turns off.
    func markChangesSeen() {
        guard let session else { return }
        session.markChangesSeen()
        if let url = session.sourceURL { memory?.recordSeen(url: url, text: session.text) }
    }

    private func reloadFromDisk(_ session: DocumentSession) {
        guard let url = session.sourceURL,
              let snapshot = try? DocumentFileStore().load(from: url) else { return }
        let textChanged = snapshot.text != session.text
        // A rendered Document that grew past the source-only limit reopens in 코드 보기 (see `sourceOnlyByteLimit`).
        let bom = snapshot.text.unicodeScalars.first == "\u{FEFF}" ? 3 : 0
        if !session.isSourceOnly, snapshot.text.utf8.count - bom > DocumentSession.sourceOnlyByteLimit {
            let reopened = DocumentSession(snapshot: snapshot)
            installLockedWriteMirror(on: reopened)
            self.session = reopened
        } else {
            guard session.replaceFromDisk(snapshot) else { return }
        }
        heldDiskVersion = nil
        if textChanged {
            memory?.recordDiskChange(url: url, text: snapshot.text)
            refreshReview()
        }
    }

    /// ⌘R gate: the window is about to be rebuilt from disk. Unsaved edits win: a dirty
    /// Document refuses, because re-reading would drop them and saving first would
    /// overwrite changes an agent made on disk.
    func prepareReload(undoManager: UndoManager? = nil) -> Bool {
        commitTitle(undoManager: undoManager)
        guard let session, session.isDirty else { return true }
        notice = WorkspaceNotice(
            title: String.kissmarkLocalized("새로고침"),
            message: String.kissmarkLocalized("저장되지 않은 변경이 있어 새로고침하지 않았습니다.")
        )
        return false
    }
}
