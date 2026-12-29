import Foundation

// The Folder types are nonisolated so the sidebar can list Folders off the main actor.
nonisolated struct FolderBrowserItem: Identifiable, Equatable {
    nonisolated enum Kind: Equatable { case folder, document }
    let url: URL
    let kind: Kind
    var id: URL { url }
    var name: String { url.lastPathComponent }
}

/// Tree node for the sidebar. Documents use `children == nil` (leaf). Folders always
/// have a non-nil array, empty until the workspace has loaded that Folder.
nonisolated struct FolderTreeNode: Identifiable, Hashable {
    let url: URL
    let kind: FolderBrowserItem.Kind
    var children: [FolderTreeNode]?
    var id: URL { url }
    var name: String {
        kind == .document ? url.deletingPathExtension().lastPathComponent : url.lastPathComponent
    }
}

nonisolated enum FolderBrowserError: Error, Equatable { case outsideSelectedFolder, invalidDocumentName }

nonisolated struct FolderBrowserStore {
    /// Lowercased path extensions that make a file a Markdown Document.
    static let documentExtensions: Set<String> = ["md", "markdown"]

    private let fileManager: FileManager
    init(fileManager: FileManager = .default) { self.fileManager = fileManager }

    /// `downloadPlaceholders` starts fetching evicted iCloud Documents as the sidebar lists them;
    /// a search passes false so typing a query does not download the whole tree.
    func contents(of directory: URL, within root: URL, downloadPlaceholders: Bool = true) throws -> [FolderBrowserItem] {
        guard contains(directory, within: root) else { throw FolderBrowserError.outsideSelectedFolder }
        let urls = try fileManager.contentsOfDirectory(
            at: directory,
            includingPropertiesForKeys: [.isDirectoryKey, .isRegularFileKey, .isSymbolicLinkKey],
            options: [.skipsHiddenFiles]
        )
        return try urls.compactMap { url in
            let values = try url.resourceValues(forKeys: [.isDirectoryKey, .isRegularFileKey, .isSymbolicLinkKey])
            guard values.isSymbolicLink != true else { return nil }
            if values.isDirectory == true { return FolderBrowserItem(url: url, kind: .folder) }
            let isPlaceholder = url.pathExtension.lowercased() == "icloud"
            if isPlaceholder && downloadPlaceholders {
                try? fileManager.startDownloadingUbiquitousItem(at: url)
            }
            let documentURL = isPlaceholder ? url.deletingPathExtension() : url
            guard values.isRegularFile == true || isPlaceholder else { return nil }
            guard Self.documentExtensions.contains(documentURL.pathExtension.lowercased()) else { return nil }
            return FolderBrowserItem(url: documentURL, kind: .document)
        }.sorted { lhs, rhs in
            if lhs.kind != rhs.kind { return lhs.kind == .folder }
            return lhs.name.localizedStandardCompare(rhs.name) == .orderedAscending
        }
    }

    /// Direct children of one Folder as sidebar nodes. Child Folders are not read; each one
    /// is listed on its own when the sidebar expands it.
    func children(of directory: URL, within root: URL) throws -> [FolderTreeNode] {
        try contents(of: directory, within: root).map { item in
            FolderTreeNode(url: item.url, kind: item.kind, children: item.kind == .folder ? [] : nil)
        }
    }

    /// Writes a new Document. A taken name gets a number (`Note 2.md`) instead of
    /// overwriting the existing file.
    @MainActor
    func createDocument(named name: String, text: String = "", in directory: URL, within root: URL) throws -> DocumentFileSnapshot {
        let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
        let base = trimmed.lowercased().hasSuffix(".md") ? String(trimmed.dropLast(3)) : trimmed
        guard !base.isEmpty, !base.contains("/"), !base.contains("\\") else { throw FolderBrowserError.invalidDocumentName }
        var url = directory.appendingPathComponent("\(base).md")
        var number = 1
        while fileManager.fileExists(atPath: url.path) {
            number += 1
            url = directory.appendingPathComponent("\(base) \(number).md")
        }
        guard contains(url, within: root) else { throw FolderBrowserError.outsideSelectedFolder }
        return try DocumentFileStore(fileManager: fileManager).saveAs(text, to: url)
    }

    private func contains(_ url: URL, within root: URL) -> Bool {
        let rootPath = root.standardizedFileURL.path.hasSuffix("/") ? root.standardizedFileURL.path : root.standardizedFileURL.path + "/"
        let path = url.standardizedFileURL.path
        return path == String(rootPath.dropLast()) || path.hasPrefix(rootPath)
    }
}
