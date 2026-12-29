import Foundation
import Observation
#if os(macOS)
import AppKit
#else
import UIKit
#endif

extension FolderBrowserWorkspace {
    /// Pins or unpins the currently open Document.
    func togglePinCurrentDocument() {
        guard let url = session?.sourceURL else { return }
        togglePin(url: url)
    }

    /// 경로 복사. The copy itself is invisible, so the notice repeats the path: the user
    /// learns both that it worked and where the Document actually lives.
    func copyDocumentPath() {
        guard let url = session?.sourceURL else { return }
        DocumentPathClipboard.copy(url)
        notice = WorkspaceNotice(
            title: String.kissmarkLocalized("경로 복사"),
            message: String(format: String.kissmarkLocalized("클립보드에 복사했습니다: %@"), url.path)
        )
    }

    /// Pins or unpins a Document by URL (Folder tree or active session).
    func togglePin(url: URL) {
        guard let memory else { return }
        if isDocumentPinned(url) {
            unpin(matching: MemoryStore.normalizedPath(url), memory: memory)
        } else {
            memory.setPinned(true, url: url)
        }
        refreshRecents()
    }

    /// Pins or unpins a row from 고정됨 / 최근.
    func togglePin(recent: RecentDocument) {
        guard let memory else { return }
        let url = URL(fileURLWithPath: recent.path)
        if isDocumentPinned(url) {
            unpin(matching: MemoryStore.normalizedPath(url), memory: memory)
        } else {
            memory.setPinned(true, path: recent.path, bookmark: recent.bookmark ?? bookmarkForReadablePath(recent.path))
        }
        refreshRecents()
    }

    /// Clears every pinned record that normalizes to `path`, under its stored spelling.
    private func unpin(matching path: String, memory: MemoryStore) {
        for record in pinnedDocuments where MemoryStore.normalizedPath(URL(fileURLWithPath: record.path)) == path {
            memory.setPinned(false, path: record.path)
        }
    }

    /// Opens a pinned Document directly in the detail pane regardless of the currently
    /// browsed Folder path, preserving the Folder tree.
    func openPinned(_ pinned: RecentDocument, undoManager: UndoManager? = nil) {
        if openIfInsideRoot(path: pinned.path, undoManager: undoManager) { return }
        let url = URL(fileURLWithPath: pinned.path)

        if let data = pinned.bookmark {
            var isStale = false
            if let resolved = try? URL(
                resolvingBookmarkData: data,
                options: SelectedFolder.resolutionOptions,
                relativeTo: nil,
                bookmarkDataIsStale: &isStale
            ) {
                let resolvedAccess = SelectedFolder(url: resolved, bookmarkData: data).acquire()
                if FileManager.default.fileExists(atPath: resolved.path) {
                    selectDocument(resolved, undoManager: undoManager, externalAccess: resolvedAccess)
                    return
                }
                resolvedAccess.release()
                errorMessage = String.kissmarkLocalized("파일을 찾을 수 없습니다.")
                return
            }
        }

        if let holder = bookmarks.holder(containing: url) {
            let holderAccess = holder.acquire()
            if FileManager.default.fileExists(atPath: url.path) {
                if let refreshed = try? SelectedFolder.make(fromPicked: url).bookmarkData {
                    memory?.updateBookmark(refreshed, forPath: pinned.path)
                }
                selectDocument(url, undoManager: undoManager, externalAccess: holderAccess)
                return
            }
            holderAccess.release()
            errorMessage = String.kissmarkLocalized("파일을 찾을 수 없습니다.")
            return
        }

        guard FileManager.default.isReadableFile(atPath: url.path) else {
            errorMessage = String.kissmarkLocalized("파일을 찾을 수 없습니다.")
            return
        }
        selectDocument(url, undoManager: undoManager)
    }

    /// The contract tap rule: inside the browsed root opens in place; anywhere else
    /// resolves the stored bookmark and hands the file to the app model.
    func openRecent(_ recent: RecentDocument, undoManager: UndoManager? = nil) {
        if openIfInsideRoot(path: recent.path, undoManager: undoManager) { return }
        var isStale = false
        guard let data = recent.bookmark,
              let resolved = try? URL(resolvingBookmarkData: data, options: SelectedFolder.resolutionOptions, relativeTo: nil, bookmarkDataIsStale: &isStale)
        else {
            errorMessage = String.kissmarkLocalized("파일을 찾을 수 없습니다.")
            return
        }
        // The opened selection re-acquires its own grant; this one only covers the handoff.
        let didStart = resolved.startAccessingSecurityScopedResource()
        defer { if didStart { resolved.stopAccessingSecurityScopedResource() } }
        guard FileManager.default.fileExists(atPath: resolved.path) else {
            errorMessage = String.kissmarkLocalized("파일을 찾을 수 없습니다.")
            return
        }
        openOutside(resolved)
    }

    /// A `path` inside the browsed root opens in place (or reports the missing file).
    /// `false` when it is outside and the caller still has to reach it.
    private func openIfInsideRoot(path: String, undoManager: UndoManager?) -> Bool {
        let root = MemoryStore.normalizedPath(folder.rootURL)
        guard path.hasPrefix(root.hasSuffix("/") ? root : root + "/") else { return false }
        let url = URL(fileURLWithPath: path)
        guard FileManager.default.fileExists(atPath: url.path) else {
            errorMessage = String.kissmarkLocalized("파일을 찾을 수 없습니다.")
            return true
        }
        selectDocument(url, undoManager: undoManager)
        return true
    }

    func refreshRecents() {
        shownRecentCount = KissmarkRecentCount.value(in: defaults)
        // A row whose bookmark is missing or fails stays listed while a held Folder still reaches its file.
        let held = { FolderBookmarkKind.held.compactMap { try? self.bookmarks.load($0) } }
        pinnedDocuments = memory?.pinnedDocuments(existingOnly: true, heldFolders: held) ?? []
        pinnedPaths = Set(pinnedDocuments.map { MemoryStore.normalizedPath(URL(fileURLWithPath: $0.path)) })
        recentDocuments = memory?.recentDocuments(limit: shownRecentCount, excludingPinned: true, existingOnly: true, heldFolders: held) ?? []
    }

    private func bookmarkForReadablePath(_ path: String) -> Data? {
        let url = URL(fileURLWithPath: path)
        guard FileManager.default.fileExists(atPath: url.path) else { return nil }
        return try? SelectedFolder.make(fromPicked: url).bookmarkData
    }
}
