import Foundation
import Observation
#if os(macOS)
import AppKit
#else
import UIKit
#endif

extension FolderBrowserWorkspace {
    /// Commits the filename field. Read Mode and blank drafts revert to the current title.
    func commitTitle(undoManager: UndoManager? = nil) {
        guard let session else {
            titleDraft = Self.noDocumentTitle
            return
        }
        guard session.mode == .edit else {
            titleDraft = session.title
            return
        }
        let trimmed = titleDraft.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, trimmed != session.title else {
            titleDraft = session.title
            return
        }

        let previousTitle = session.title
        guard let renamedURL = renameDocument(to: trimmed) else {
            titleDraft = session.title
            return
        }
        titleDraft = session.title

        undoManager?.registerUndo(withTarget: self) { target in
            MainActor.assumeIsolated {
                guard target.session?.sourceURL == renamedURL else { return }
                _ = target.renameDocument(to: previousTitle)
                target.syncTitleDraft()
            }
        }
        undoManager?.setActionName(String.kissmarkLocalized("이름 바꾸기"))
    }

    func archive(undoManager: UndoManager? = nil) {
        let noticeBefore = notice
        commitTitle(undoManager: undoManager)
        // 보관 copies what is on disk, so a draft gets its file first.
        if let session, session.sourceURL == nil, !saveDraft() { return }
        if session != nil, (try? bookmarks.load(.archive)) == nil {
            // `chooseArchiveFolder` archives again once a folder is picked.
            isArchiveFolderPickerPresented = true
            return
        }
        // A mirror failure from the rename just committed must survive the Archive notice.
        let renameNotice = notice != noticeBefore ? notice?.message : nil
        let message = [archiveMessage(), renameNotice].compactMap { $0 }.joined(separator: "\n")
        notice = WorkspaceNotice(title: String.kissmarkLocalized("보관"), message: message)
        reportMirrorFailures(mirror(session: session))
    }

    /// The 보관 폴더 picked from the 보관 prompt; the open Document is archived right away.
    func chooseArchiveFolder(_ result: Result<[URL], any Error>) {
        guard ManagedFolderConfiguration.apply(result, for: .archive, store: bookmarks) else {
            errorMessage = String.kissmarkLocalized("폴더를 저장하지 못했습니다. 다시 선택해 주세요.")
            return
        }
        archive()
    }

    func dismissNotice() {
        notice = nil
    }

    private func archiveMessage() -> String {
        guard let session else { return String.kissmarkLocalized("열린 문서가 없습니다.") }
        session.flushToDisk()
        guard let source = session.sourceURL else {
            return String.kissmarkLocalized("이 문서는 아직 디스크에 없습니다.")
        }

        do {
            guard let archiveFolder = try bookmarks.load(.archive) else {
                return String.kissmarkLocalized("설정에서 보관 폴더를 먼저 고르세요.")
            }
            // The path names the real copy location: without it an archive success is
            // indistinguishable from a failure, and the copy is buried in Inbox/Kissmark.
            let copied = try archiveFolder.withAccess { try ArchiveStore.copy(source, into: $0) }
            return String(format: String.kissmarkLocalized("보관 폴더로 복사했습니다: %@"), copied.path)
        } catch {
            return String.kissmarkLocalized("문서를 보관하지 못했습니다.")
        }
    }

    func syncTitleDraft() {
        titleDraft = session?.title ?? Self.noDocumentTitle
    }

    @discardableResult
    func renameDocument(to title: String) -> URL? {
        guard let session else { return nil }
        let previousURL = session.sourceURL
        guard session.rename(to: title) else { return nil }
        guard let newURL = session.sourceURL else { return nil }

        if newURL != previousURL {
            if let previousURL {
                memory?.migratePinnedDocument(from: previousURL, to: newURL)
                memory?.migrateSeen(from: previousURL, to: newURL)
            }
            // The renamed file takes the old row's place in 최근: the old path is gone from disk.
            memory?.recordOpen(url: newURL, text: session.text)
            refreshRecents()
            selectedDocumentURL = newURL
            refreshChildren(of: newURL.deletingLastPathComponent())
            if session.isDirty {
                // The rename outran the flush; the next successful mirror still has to drop the old copy.
                pendingMirrorPreviousURL = pendingMirrorPreviousURL ?? previousURL
            } else {
                reportMirrorFailures(mirror(session: session, previousURL: previousURL))
            }
        }
        return newURL
    }
}
