import Foundation

/// A user-selected Folder plus the only place that touches security-scoped access.
struct SelectedFolder: Equatable {
    /// The granted URL: the Folder its bookmark covers, or a single Document file
    /// (single-file workspace).
    let url: URL
    let bookmarkData: Data
    /// Tree root when it differs from the granted URL. A Document picked inside an
    /// already-granted Folder's scope shows that Folder's subtree at the picked
    /// file's parent; `nil` browses `url` itself.
    let browseURL: URL?
    /// The grant covers one Document and nothing else: its parent Folder is not
    /// granted, so only that file is browsable. Never persisted.
    let isSingleFile: Bool

    var displayName: String { url.lastPathComponent }

    /// Root the Folder tree walks and new Documents are created in.
    var rootURL: URL { browseURL ?? url }

    init(url: URL, bookmarkData: Data, browseURL: URL? = nil, isSingleFile: Bool = false) {
        self.url = url
        self.bookmarkData = bookmarkData
        self.browseURL = browseURL
        self.isSingleFile = isSingleFile
    }

    /// Whether `url` is inside this grant, by path components only (no filesystem
    /// access, so it answers before the scope starts). A leading `/private` is dropped
    /// on both sides (`droppingPrivatePrefix`), because a pick and a resolved bookmark
    /// disagree on it for `/var` and `/tmp`.
    func contains(_ url: URL) -> Bool {
        let root = Self.droppingPrivatePrefix(self.url.standardizedFileURL.pathComponents)
        let parts = Self.droppingPrivatePrefix(url.standardizedFileURL.pathComponents)
        return parts.count >= root.count && Array(parts.prefix(root.count)) == root
    }

    /// Builds a bookmark from a URL the user just picked (fileImporter / open panel).
    /// Access is started around bookmark creation so sandboxed macOS can persist the scope.
    /// `isSingleFile` marks a picked Markdown Document granted on its own.
    static func make(fromPicked url: URL, isSingleFile: Bool = false) throws -> SelectedFolder {
        let didStart = url.startAccessingSecurityScopedResource()
        defer { if didStart { url.stopAccessingSecurityScopedResource() } }
        return SelectedFolder(url: url, bookmarkData: try Self.bookmarkData(for: url), isSingleFile: isSingleFile)
    }

    /// `parts` with a leading `/private` dropped when it wraps a symlinked system root
    /// (`var`, `tmp`, `etc`); e.g. `/private/var/tmp/X` → `/var/tmp/X`. Pure string rule,
    /// so `/private/Users/...` is left alone.
    static func droppingPrivatePrefix(_ parts: [String]) -> [String] {
        guard parts.count > 2, parts[1] == "private", ["var", "tmp", "etc"].contains(parts[2]) else {
            return parts
        }
        return [parts[0]] + parts.dropFirst(2)
    }

    /// Runs `body` with access held; balanced on every exit.
    func withAccess<T>(_ body: (URL) throws -> T) rethrows -> T {
        let didStart = url.startAccessingSecurityScopedResource()
        defer { if didStart { url.stopAccessingSecurityScopedResource() } }
        return try body(url)
    }

    /// Long-lived access (a browsing session). Release explicitly; deinit releases as a backstop.
    func acquire() -> FolderAccess {
        FolderAccess(url: url)
    }

    /// Security-scoped first; plain bookmark as fallback for URLs that are not scoped
    /// (temp folders in tests, the iCloud ubiquity container). The caller holds access.
    fileprivate static func bookmarkData(for url: URL) throws -> Data {
        if let scoped = try? url.bookmarkData(
            options: creationOptions,
            includingResourceValuesForKeys: nil,
            relativeTo: nil
        ) {
            return scoped
        }
        return try url.bookmarkData(
            options: [],
            includingResourceValuesForKeys: nil,
            relativeTo: nil
        )
    }

    private static var creationOptions: URL.BookmarkCreationOptions {
        #if os(macOS)
        [.withSecurityScope]
        #else
        []
        #endif
    }

    static var resolutionOptions: URL.BookmarkResolutionOptions {
        #if os(macOS)
        [.withSecurityScope]
        #else
        []
        #endif
    }
}

final class FolderAccess {
    let url: URL
    private var isActive: Bool

    fileprivate init(url: URL) {
        self.url = url
        isActive = url.startAccessingSecurityScopedResource()
    }

    func release() {
        guard isActive else { return }
        isActive = false
        url.stopAccessingSecurityScopedResource()
    }

    /// A second, independently released grant for the same item (the system counts them).
    func retained() -> FolderAccess { FolderAccess(url: url) }

    deinit { release() }
}

enum FolderBookmarkKind: Hashable {
    case main
    case inbox
    case archive
    case mirror(id: UUID)

    /// The Folders whose grant can cover a Document: current Folder, Inbox, then Archive.
    static let held: [FolderBookmarkKind] = [.main, .inbox, .archive]

    var key: String {
        switch self {
        case .main: "selected-folder-bookmark"
        case .inbox: "managed-folder-inbox"
        case .archive: "managed-folder-archive"
        case .mirror(let id): "mirror-folder-\(id.uuidString)"
        }
    }
}

/// Bookmark persistence for every Folder kind. Stale data is re-persisted fresh on
/// load; unresolvable data (unmounted disk, stopped File Provider) is kept.
struct FolderBookmarks {
    private let defaults: UserDefaults

    init(defaults: UserDefaults = KissmarkDefaults.app) {
        self.defaults = defaults
    }

    func save(_ folder: SelectedFolder, as kind: FolderBookmarkKind) {
        defaults.set(folder.bookmarkData, forKey: kind.key)
    }

    func remove(_ kind: FolderBookmarkKind) {
        defaults.removeObject(forKey: kind.key)
    }

    func load(_ kind: FolderBookmarkKind) throws -> SelectedFolder? {
        guard let data = defaults.data(forKey: kind.key) else { return nil }
        var stale = false
        do {
            let url = try URL(
                resolvingBookmarkData: data,
                options: SelectedFolder.resolutionOptions,
                relativeTo: nil,
                bookmarkDataIsStale: &stale
            )
            guard !stale else {
                // A stale bookmark still resolves (File Provider materialization and
                // renames mark it so). Keep the Folder and re-persist fresh data;
                // dropping it would silently switch the next launch to a fallback.
                if let fresh = Self.refreshedBookmarkData(for: url) {
                    defaults.set(fresh, forKey: kind.key)
                    return SelectedFolder(url: url, bookmarkData: fresh)
                }
                return SelectedFolder(url: url, bookmarkData: data)
            }
            return SelectedFolder(url: url, bookmarkData: data)
        } catch {
            return nil
        }
    }

    /// First held bookmark whose scope covers `url`, in `FolderBookmarkKind.held` order.
    func holder(containing url: URL) -> SelectedFolder? {
        for kind in FolderBookmarkKind.held {
            guard let folder = try? load(kind), folder.contains(url) else { continue }
            return folder
        }
        return nil
    }

    /// Fresh bookmark data for a resolved (stale) URL; nil when new data cannot be made.
    private static func refreshedBookmarkData(for url: URL) -> Data? {
        let didStart = url.startAccessingSecurityScopedResource()
        defer { if didStart { url.stopAccessingSecurityScopedResource() } }
        return try? SelectedFolder.bookmarkData(for: url)
    }
}
