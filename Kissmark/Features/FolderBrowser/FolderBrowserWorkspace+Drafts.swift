import Foundation
import Observation
#if os(macOS)
import AppKit
#else
import UIKit
#endif

extension FolderBrowserWorkspace {
    /// An open draft (no file yet) holding text the user would lose.
    var isUnsavedDraft: Bool {
        guard let session else { return false }
        return session.sourceURL == nil && session.isDirty
    }

    /// Runs `action` now, or parks it behind 저장 / 저장 안 함 / 취소 while a draft
    /// with text would be replaced.
    func afterDraftDecision(_ action: @escaping () -> Void) {
        guard isUnsavedDraft else {
            action()
            return
        }
        pendingDraftAction = action
        pendingConfirmation = .saveDraft
    }

    func saveDraftAndContinue() {
        pendingConfirmation = nil
        let action = pendingDraftAction
        pendingDraftAction = nil
        if saveDraft() { action?() }
    }

    func discardDraftAndContinue() {
        pendingConfirmation = nil
        let action = pendingDraftAction
        pendingDraftAction = nil
        session = nil
        syncTitleDraft()
        refreshReview()
        action?()
    }

    func dismissDraftPrompt() {
        if pendingConfirmation == .saveDraft { pendingConfirmation = nil }
    }

    /// 새 문서: an empty draft in Edit Mode. Nothing reaches the disk until its first
    /// 저장, which names the file after the filename field.
    func newDraft(undoManager: UndoManager? = nil) {
        commitTitle(undoManager: undoManager)
        guard !folder.isSingleFile else {
            errorMessage = String.kissmarkLocalized("상위 폴더를 열어야 새 문서를 만들 수 있습니다.")
            return
        }
        afterDraftDecision { [weak self] in self?.openDraft() }
    }

    private func openDraft() {
        session?.flushToDisk()
        reportMirrorFailures(mirror(session: session))
        pendingMirrorPreviousURL = nil
        externalDocumentAccess?.release()
        externalDocumentAccess = nil
        session = DocumentSession()
        selectedDocumentURL = nil
        syncTitleDraft()
        refreshReview()
        titleFocusRequest += 1
    }

    /// A draft's first 저장: writes `<title>.md` into the browsed root (numbered when
    /// the name is taken) and turns the draft into an ordinary Document.
    @discardableResult
    func saveDraft() -> Bool {
        guard let session, session.sourceURL == nil else { return false }
        do {
            let snapshot = try FolderBrowserStore().createDocument(
                named: session.title,
                text: session.text,
                in: folder.rootURL,
                within: folder.rootURL
            )
            session.adopt(snapshot)
            installLockedWriteMirror(on: session)
            selectedDocumentURL = snapshot.url
            refreshChildren(of: folder.rootURL)
            memory?.recordOpen(url: snapshot.url, text: session.text)
            memory?.recordSeen(url: snapshot.url, text: session.text)
            refreshRecents()
            syncTitleDraft()
            refreshReview()
            reportMirrorFailures(mirror(session: session))
            return true
        } catch let error as FolderBrowserError {
            // Only the name validation blames the name; a disk failure must say so.
            errorMessage = error == .invalidDocumentName
                ? String.kissmarkLocalized("새 문서 이름을 다시 확인하세요.")
                : String.kissmarkLocalized("폴더 안에 문서를 만들 수 없습니다.")
            return false
        } catch {
            errorMessage = String.kissmarkLocalized("새 문서를 만들지 못했습니다. 폴더에 쓸 수 있는지 확인하세요.")
            return false
        }
    }
}
