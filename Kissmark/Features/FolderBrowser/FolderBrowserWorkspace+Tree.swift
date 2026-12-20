import Foundation
import Observation
#if os(macOS)
import AppKit
#else
import UIKit
#endif

extension FolderBrowserWorkspace {
    func toggleFolder(_ url: URL) {
        if expandedFolderURLs.contains(url) {
            expandedFolderURLs.remove(url)
        } else {
            expandedFolderURLs.insert(url)
            loadChildren(of: url)
        }
    }

    func isFolderExpanded(_ url: URL) -> Bool {
        expandedFolderURLs.contains(url)
    }

    /// Lists the root now, so the sidebar is filled when `start()` returns; that is one
    /// directory, never its subfolders. Folders still expanded from an earlier start reload
    /// in the background.
    func loadTree() {
        childrenByFolder = [:]
        // A single-file grant has no Folder to list; the tree holds just that Document.
        if folder.isSingleFile {
            childrenByFolder[folder.rootURL] = [FolderTreeNode(url: folder.url, kind: .document, children: nil)]
            refreshRecents()
            return
        }
        refreshChildren(of: folder.rootURL)
        for url in expandedFolderURLs {
            loadChildren(of: url)
        }
    }

    /// Re-lists one Folder synchronously after this workspace changed it (create, rename),
    /// and drops any background load for it that started earlier. Folders never listed stay
    /// unlisted; they read fresh when expanded.
    func refreshChildren(of changedDirectory: URL) {
        guard !folder.isSingleFile else { return }
        // Matched by path: a Document's parent URL and the listed Folder URL can differ by a trailing slash.
        let path = changedDirectory.standardizedFileURL.path
        let known = [folder.rootURL] + Array(childrenByFolder.keys) + Array(currentLoadIDs.keys)
        guard let directory = known.first(where: { $0.standardizedFileURL.path == path }) else { return }
        currentLoadIDs[directory] = nil
        defer { refreshRecents() }
        do {
            childrenByFolder[directory] = try FolderBrowserStore().children(of: directory, within: folder.rootURL)
        } catch {
            errorMessage = Self.readFailureMessage(error)
        }
    }

    /// Lists an expanded Folder's direct children off the main actor, once; later expansions use
    /// the cache. A failed load is not cached, so collapsing and expanding again retries.
    private func loadChildren(of directory: URL) {
        guard hasStarted, childrenByFolder[directory] == nil, currentLoadIDs[directory] == nil else { return }
        nextLoadID += 1
        let id = nextLoadID
        let root = folder.rootURL
        currentLoadIDs[directory] = id
        loadTasks[id] = Task {
            defer { loadTasks[id] = nil }
            let result = await Task.detached(priority: .userInitiated) {
                Result { try FolderBrowserStore().children(of: directory, within: root) }
            }.value
            // `stop()` or a synchronous refresh took this Folder over; success or failure, drop it.
            guard currentLoadIDs[directory] == id else { return }
            currentLoadIDs[directory] = nil
            switch result {
            case .success(let children):
                childrenByFolder[directory] = children
                refreshRecents()
            case .failure(let error):
                errorMessage = Self.readFailureMessage(error)
            }
        }
    }

    /// Resolves once every Folder load started so far, stale ones included, has finished.
    func folderLoadsSettled() async {
        while let task = loadTasks.values.first {
            await task.value
        }
    }

    private static func readFailureMessage(_ error: Error) -> String {
        String.kissmarkLocalized("이 폴더를 읽지 못했습니다. 폴더가 옮겨졌거나 접근 권한이 없을 수 있습니다.")
    }
}
