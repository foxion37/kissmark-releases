import Foundation
import os
import SQLite3

extension MemoryStore {
    /// `existingOnly` drops records whose file is gone from disk; the record stays in memory (ADR 0028).
    /// `heldFolders` is asked at most once, only when a row is not visible by path (sandbox).
    func pinnedDocuments(existingOnly: Bool = false, heldFolders: () -> [SelectedFolder] = { [] }) -> [RecentDocument] {
        guard db != nil else { return [] }
        let sql = """
        SELECT path, title, last_opened_at,
          COALESCE((SELECT opener FROM opens WHERE opens.path = documents.path ORDER BY opened_at DESC, id DESC LIMIT 1), 'user'),
          bookmark, pinned_at
        FROM documents
        WHERE pinned_at IS NOT NULL
        ORDER BY pinned_at DESC
        """
        do {
            let statement = try prepare(sql)
            defer { sqlite3_finalize(statement) }
            return readRecentDocuments(from: statement, limit: nil, existingOnly: existingOnly, heldFolders: heldFolders)
        } catch {
            logger.error("memory: pinnedDocuments failed: \(error.localizedDescription, privacy: .private)")
            return []
        }
    }

    /// Up to `limit` rows; with `existingOnly` the missing files are skipped before the limit applies.
    func recentDocuments(
        limit: Int,
        excludingPinned: Bool = false,
        existingOnly: Bool = false,
        heldFolders: () -> [SelectedFolder] = { [] }
    ) -> [RecentDocument] {
        guard db != nil, limit > 0 else { return [] }
        let filter = excludingPinned ? "WHERE pinned_at IS NULL" : ""
        let sql = """
        SELECT path, title, last_opened_at,
          COALESCE((SELECT opener FROM opens WHERE opens.path = documents.path ORDER BY opened_at DESC, id DESC LIMIT 1), 'user'),
          bookmark, pinned_at
        FROM documents
        \(filter)
        ORDER BY last_opened_at DESC LIMIT ?
        """
        do {
            let statement = try prepare(sql)
            defer { sqlite3_finalize(statement) }
            // Swift stops at `limit` after the existence check, so SQL scans a bounded multiple of it.
            // ponytail: more than `scanFactor` x `limit` missing rows at the top hide older existing ones; page the scan if that ever shows.
            sqlite3_bind_int64(statement, 1, Int64(existingOnly ? limit * Self.scanFactor : limit))
            return readRecentDocuments(from: statement, limit: limit, existingOnly: existingOnly, heldFolders: heldFolders)
        } catch {
            logger.error("memory: recentDocuments failed: \(error.localizedDescription, privacy: .private)")
            return []
        }
    }

    func isPinned(url: URL) -> Bool {
        isPinned(path: normalize(url))
    }

    func isPinned(path: String) -> Bool {
        guard db != nil else { return false }
        let rows = try? query("SELECT 1 FROM documents WHERE path = ? AND pinned_at IS NOT NULL") {
            self.bind($0, 1, path)
        }
        return rows?.isEmpty == false
    }

    func setPinned(_ pinned: Bool, url: URL, at: Date = .now) {
        let path = normalize(url)
        let bookmark = pinned ? Self.makeBookmark(for: url) : nil
        setPinned(pinned, path: path, bookmark: bookmark, at: at)
    }

    /// Pins or unpins by stored path. The path is normalized like `recordOpen`; unpinning also
    /// clears a row stored under the raw spelling so an older record can never stay pinned.
    func setPinned(_ pinned: Bool, path: String, bookmark: Data? = nil, at: Date = .now) {
        guard db != nil else { return }
        let normalizedPath = normalize(URL(fileURLWithPath: path))
        do {
            try run {
                if pinned {
                    let title = URL(fileURLWithPath: normalizedPath)
                        .deletingPathExtension()
                        .lastPathComponent
                        .precomposedStringWithCanonicalMapping
                    let seconds = at.timeIntervalSince1970
                    let statement = try prepare("""
                    INSERT INTO documents (path, title, first_opened_at, last_opened_at, open_count, bookmark, pinned_at)
                    VALUES (?, ?, ?, ?, 0, ?, ?)
                    ON CONFLICT(path) DO UPDATE SET
                      title = excluded.title,
                      bookmark = COALESCE(excluded.bookmark, bookmark),
                      pinned_at = COALESCE(pinned_at, excluded.pinned_at)
                    """)
                    defer { sqlite3_finalize(statement) }
                    bind(statement, 1, normalizedPath)
                    bind(statement, 2, title)
                    sqlite3_bind_double(statement, 3, seconds)
                    sqlite3_bind_double(statement, 4, seconds)
                    bindBlob(statement, 5, bookmark)
                    sqlite3_bind_double(statement, 6, seconds)
                    try step(statement)
                } else {
                    let statement = try prepare("UPDATE documents SET pinned_at = NULL WHERE path = ? OR path = ?")
                    defer { sqlite3_finalize(statement) }
                    bind(statement, 1, normalizedPath)
                    bind(statement, 2, path)
                    try step(statement)
                }
            }
        } catch {
            logger.error("memory: setPinned failed: \(error.localizedDescription, privacy: .private)")
        }
    }

    func updateBookmark(_ bookmark: Data, forPath path: String) {
        guard db != nil else { return }
        let normalizedPath = path.precomposedStringWithCanonicalMapping
        do {
            try run {
                let statement = try prepare("UPDATE documents SET bookmark = ? WHERE path = ?")
                defer { sqlite3_finalize(statement) }
                bindBlob(statement, 1, bookmark)
                bind(statement, 2, normalizedPath)
                try step(statement)
            }
        } catch {
            logger.error("memory: updateBookmark failed: \(error.localizedDescription, privacy: .private)")
        }
    }

    /// Carries a pin forward when the open Document is renamed inside Kissmark.
    func migratePinnedDocument(from oldURL: URL, to newURL: URL) {
        guard db != nil else { return }
        let oldPath = normalize(oldURL)
        let newPath = normalize(newURL)
        guard oldPath != newPath else { return }
        let rows = try? query("SELECT pinned_at FROM documents WHERE path = ? AND pinned_at IS NOT NULL") {
            self.bind($0, 1, oldPath)
        }
        guard let rawPinnedAt = rows?.first?.first.flatMap({ $0 }).flatMap(Double.init) else { return }
        let pinnedDate = Date(timeIntervalSince1970: rawPinnedAt)
        setPinned(true, path: newPath, bookmark: Self.makeBookmark(for: newURL), at: pinnedDate)
        setPinned(false, path: oldPath)
    }

    private static let scanFactor = 8

    private func readRecentDocuments(
        from statement: OpaquePointer?, limit: Int?, existingOnly: Bool, heldFolders: () -> [SelectedFolder]
    ) -> [RecentDocument] {
        var result: [RecentDocument] = []
        var held: [SelectedFolder]?
        func heldOnce() -> [SelectedFolder] {
            if let held { return held }
            let loaded = heldFolders()
            held = loaded
            return loaded
        }
        while sqlite3_step(statement) == SQLITE_ROW {
            if let limit, result.count >= limit { break }
            let text = { (index: Int32) in sqlite3_column_text(statement, index).map { String(cString: $0) } ?? "" }
            let bytes = sqlite3_column_bytes(statement, 4)
            let pinnedAt = sqlite3_column_type(statement, 5) == SQLITE_NULL
                ? nil
                : Date(timeIntervalSince1970: sqlite3_column_double(statement, 5))
            let document = RecentDocument(
                path: text(0),
                title: text(1),
                lastOpenedAt: Date(timeIntervalSince1970: sqlite3_column_double(statement, 2)),
                opener: text(3),
                bookmark: bytes > 0 ? sqlite3_column_blob(statement, 4).map { Data(bytes: $0, count: Int(bytes)) } : nil,
                pinnedAt: pinnedAt
            )
            if existingOnly, !Self.fileExists(document, heldFolders: heldOnce) { continue }
            result.append(document)
        }
        return result
    }

    /// On disk, an evicted iCloud placeholder, inside a held Folder's grant, or reachable through its
    /// bookmark. A bookmark that resolves to another path means the file was moved or trashed: not there.
    private static func fileExists(_ document: RecentDocument, heldFolders: () -> [SelectedFolder]) -> Bool {
        let url = URL(fileURLWithPath: document.path)
        if onDisk(url) { return true }
        if heldFolders().contains(where: { $0.contains(url) && $0.withAccess { _ in onDisk(url) } }) { return true }
        var isStale = false
        guard let data = document.bookmark,
              let resolved = try? URL(resolvingBookmarkData: data, options: existenceResolutionOptions, relativeTo: nil, bookmarkDataIsStale: &isStale),
              normalizedPath(resolved) == normalizedPath(url)
        else { return false }
        let scoped = resolved.startAccessingSecurityScopedResource()
        defer { if scoped { resolved.stopAccessingSecurityScopedResource() } }
        return onDisk(resolved)
    }

    private static func onDisk(_ url: URL) -> Bool {
        let manager = FileManager.default
        let placeholder = url.deletingLastPathComponent().appendingPathComponent(".\(url.lastPathComponent).icloud")
        return manager.fileExists(atPath: url.path) || manager.fileExists(atPath: placeholder.path)
    }

    /// Never prompts and never mounts a volume: this runs on every refresh.
    private static var existenceResolutionOptions: URL.BookmarkResolutionOptions {
        #if os(macOS)
        [.withSecurityScope, .withoutUI, .withoutMounting]
        #else
        [.withoutUI, .withoutMounting]
        #endif
    }

    private func bindBlob(_ statement: OpaquePointer?, _ index: Int32, _ data: Data?) {
        if let data {
            _ = data.withUnsafeBytes {
                sqlite3_bind_blob(statement, index, $0.baseAddress, Int32($0.count), unsafeBitCast(-1, to: sqlite3_destructor_type.self))
            }
        } else {
            sqlite3_bind_null(statement, index)
        }
    }

    static func makeBookmark(for url: URL) -> Data? {
        let didStart = url.startAccessingSecurityScopedResource()
        defer { if didStart { url.stopAccessingSecurityScopedResource() } }
        #if os(macOS)
        return try? url.bookmarkData(options: .withSecurityScope, includingResourceValuesForKeys: nil, relativeTo: nil)
        #else
        return try? url.bookmarkData(options: [], includingResourceValuesForKeys: nil, relativeTo: nil)
        #endif
    }
}
