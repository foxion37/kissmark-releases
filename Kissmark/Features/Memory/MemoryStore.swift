import Foundation
import os
import SQLite3

/// A stored review point (ADR 0028 round 2).
struct ReviewPoint: Equatable {
    let id: Int64
    let source: String
    let kind: String
    let heading: String?
    let quote: String
    let note: String?
    let checkedAt: Date?
    let comment: String?
}

/// A Document from the recents or pinned list (ADR 0028 round 3).
struct RecentDocument: Equatable {
    let path: String
    let title: String
    let lastOpenedAt: Date
    /// Opener of the latest open: `agent` or `user`.
    let opener: String
    let bookmark: Data?
    let pinnedAt: Date?

    var isPinned: Bool { pinnedAt != nil }

    init(
        path: String,
        title: String,
        lastOpenedAt: Date,
        opener: String,
        bookmark: Data?,
        pinnedAt: Date? = nil
    ) {
        self.path = path
        self.title = title
        self.lastOpenedAt = lastOpenedAt
        self.opener = opener
        self.bookmark = bookmark
        self.pinnedAt = pinnedAt
    }
}

/// SQLite record of every Document the app shows (ADR 0028).
/// Failures are logged and swallowed: memory never blocks opening a Document.
final class MemoryStore {
    static let live = MemoryStore(
        directory: FileManager.default
            .urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
            .appendingPathComponent("Kissmark", isDirectory: true)
    )

    private let logger = Logger(subsystem: Bundle.main.bundleIdentifier ?? "Kissmark", category: "memory")
    private let db: OpaquePointer?
    private let queueDirectory: URL

    init(directory: URL) {
        queueDirectory = directory.appendingPathComponent("queue", isDirectory: true)
        try? FileManager.default.createDirectory(at: queueDirectory, withIntermediateDirectories: true)
        try? FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        var dbPointer: OpaquePointer?
        let databasePath = directory.appendingPathComponent("memory.sqlite").path
        guard sqlite3_open_v2(databasePath, &dbPointer, SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE | SQLITE_OPEN_FULLMUTEX, nil) == SQLITE_OK else {
            logger.error("memory: cannot open \(databasePath, privacy: .public)")
            db = nil
            return
        }
        db = dbPointer
        exec("""
        PRAGMA journal_mode = WAL;
        CREATE TABLE IF NOT EXISTS documents (
          path TEXT PRIMARY KEY,
          title TEXT NOT NULL,
          first_opened_at REAL NOT NULL,
          last_opened_at REAL NOT NULL,
          open_count INTEGER NOT NULL DEFAULT 0,
          bookmark BLOB,
          pinned_at REAL
        );
        CREATE TABLE IF NOT EXISTS opens (
          id INTEGER PRIMARY KEY,
          path TEXT NOT NULL REFERENCES documents(path),
          opened_at REAL NOT NULL,
          opener TEXT NOT NULL CHECK (opener IN ('agent', 'user')),
          project TEXT,
          host TEXT,
          agent TEXT,
          session TEXT
        );
        CREATE INDEX IF NOT EXISTS opens_path_time ON opens(path, opened_at DESC);
        CREATE VIRTUAL TABLE IF NOT EXISTS document_text
          USING fts5(path UNINDEXED, title, body, tokenize = 'trigram');
        CREATE TABLE IF NOT EXISTS review_points (
          id INTEGER PRIMARY KEY,
          path TEXT NOT NULL REFERENCES documents(path),
          source TEXT NOT NULL CHECK (source IN ('agent', 'rule')),
          kind TEXT NOT NULL CHECK (kind IN ('agent', 'decision', 'warning', 'failure', 'next', 'task', 'changed')),
          heading TEXT,
          quote TEXT NOT NULL,
          note TEXT,
          created_at REAL NOT NULL,
          checked_at REAL,
          comment TEXT,
          host TEXT,
          agent TEXT,
          session TEXT,
          checked_by TEXT
        );
        CREATE INDEX IF NOT EXISTS review_points_path ON review_points(path, checked_at);
        CREATE TABLE IF NOT EXISTS review_completions (
          path TEXT PRIMARY KEY REFERENCES documents(path),
          completed_at REAL NOT NULL,
          snapshot TEXT NOT NULL
        );
        PRAGMA user_version = 5;
        """)
        let hasBookmark = ((try? query("SELECT 1 FROM pragma_table_info('documents') WHERE name = 'bookmark'")) ?? []).isEmpty == false
        if !hasBookmark { exec("ALTER TABLE documents ADD COLUMN bookmark BLOB") }
        let hasPinnedAt = ((try? query("SELECT 1 FROM pragma_table_info('documents') WHERE name = 'pinned_at'")) ?? []).isEmpty == false
        if !hasPinnedAt { exec("ALTER TABLE documents ADD COLUMN pinned_at REAL") }
        // `checked_by`: 'user' for an individual check, 'completion' for a point 검토 완료 checked in
        // bulk; NULL on a checked row is a check from before the column existed (read as 'user').
        let hasCheckedBy = ((try? query("SELECT 1 FROM pragma_table_info('review_points') WHERE name = 'checked_by'")) ?? []).isEmpty == false
        if !hasCheckedBy { exec("ALTER TABLE review_points ADD COLUMN checked_by TEXT") }
    }

    deinit {
        if let db { sqlite3_close(db) }
    }

    /// `text` is the loaded body; `nil` records the open without rewriting the indexed
    /// text (a Document whose load failed, e.g. a not-yet-downloaded iCloud copy), so
    /// the open still lands in the recents list and earlier indexed text survives.
    func recordOpen(url: URL, text: String?, at: Date = .now) {
        guard let db else { return }
        do {
            let path = normalize(url)
            let title = url.deletingPathExtension().lastPathComponent.precomposedStringWithCanonicalMapping
            let drained = drainQueue(path: path)
            let bookmark = Self.makeBookmark(for: url)
            try run {
                try upsertDocument(path: path, title: title, at: at, bookmark: bookmark)
                try insertOpen(path: path, at: at, provenance: drained.provenance)
                if let text {
                    try replaceText(path: path, title: title, body: text)
                }
                for point in drained.points {
                    try insertPoint(
                        path: path, source: "agent", kind: "agent",
                        heading: point.heading, quote: point.quote, note: point.note,
                        at: at, host: point.host, agent: point.agent, session: point.session
                    )
                }
                if let text {
                    try refreshRulePoints(path: path, text: text, at: at)
                }
            }
            // Only after the commit: a failed write leaves the entries for the next open.
            for file in drained.consumed {
                try? FileManager.default.removeItem(at: file)
            }
        } catch {
            logger.error("memory: recordOpen failed: \(error.localizedDescription, privacy: .public)")
        }
    }

    func completeReview(url: URL, text: String, at: Date = .now) {
        guard let db else { return }
        do {
            let path = normalize(url)
            try run {
                let upsert = try prepare("INSERT INTO review_completions (path, completed_at, snapshot) VALUES (?, ?, ?) ON CONFLICT(path) DO UPDATE SET completed_at = excluded.completed_at, snapshot = excluded.snapshot")
                defer { sqlite3_finalize(upsert) }
                bind(upsert, 1, path)
                sqlite3_bind_double(upsert, 2, at.timeIntervalSince1970)
                bind(upsert, 3, text)
                try step(upsert)

                let check = try prepare("UPDATE review_points SET checked_at = ?, checked_by = 'completion' WHERE path = ? AND checked_at IS NULL")
                defer { sqlite3_finalize(check) }
                sqlite3_bind_double(check, 1, at.timeIntervalSince1970)
                bind(check, 2, path)
                try step(check)
            }
        } catch {
            logger.error("memory: completeReview failed: \(error.localizedDescription, privacy: .public)")
        }
    }

    func checkPoint(id: Int64, comment: String?, at: Date = .now) {
        guard let db else { return }
        do {
            try run {
                // A re-check (adding a comment) keeps the first check time and makes it the person's own check.
                let statement = try prepare("UPDATE review_points SET checked_at = COALESCE(checked_at, ?), checked_by = 'user', comment = ? WHERE id = ?")
                defer { sqlite3_finalize(statement) }
                sqlite3_bind_double(statement, 1, at.timeIntervalSince1970)
                bind(statement, 2, comment)
                sqlite3_bind_int64(statement, 3, id)
                try step(statement)
            }
        } catch {
            logger.error("memory: checkPoint failed: \(error.localizedDescription, privacy: .public)")
        }
    }

    func reviewPoints(for url: URL) -> [ReviewPoint] {
        guard let db else { return [] }
        do {
            return try query("SELECT id, source, kind, heading, quote, note, checked_at, comment FROM review_points WHERE path = ? ORDER BY created_at, id") {
                self.bind($0, 1, self.normalize(url))
            }.map { row in
                ReviewPoint(
                    id: row[0].flatMap { Int64($0) } ?? 0,
                    source: row[1] ?? "",
                    kind: row[2] ?? "",
                    heading: row[3],
                    quote: row[4] ?? "",
                    note: row[5],
                    checkedAt: row[6].flatMap { Double($0) }.map { Date(timeIntervalSince1970: $0) },
                    comment: row[7]
                )
            }
        } catch {
            logger.error("memory: reviewPoints failed: \(error.localizedDescription, privacy: .public)")
            return []
        }
    }

    // MARK: - Steps

    struct IngestedPoint {
        let heading: String?
        let quote: String
        let note: String?
        let host: String?
        let agent: String?
        let session: String?
    }

    private struct Drained {
        var provenance: (project: String?, host: String?, agent: String?, session: String?)?
        var points: [IngestedPoint] = []
        /// Matching queue files, deleted once their contents are committed.
        var consumed: [URL] = []
    }

    private func drainQueue(path: String) -> Drained {
        let files = (try? FileManager.default.contentsOfDirectory(
            at: queueDirectory, includingPropertiesForKeys: [.contentModificationDateKey]
        )) ?? []
        var drained = Drained()
        var newest: (date: Date, entry: QueueEntry, file: URL)?
        var newestReviewDate: Date?
        for file in files where file.lastPathComponent.hasSuffix(".json") {
            let modified = (try? file.resourceValues(forKeys: [.contentModificationDateKey]))?.contentModificationDate ?? .distantPast
            let stale = modified < Date(timeInterval: -600, since: .now)
            guard let data = try? Data(contentsOf: file), let entry = try? JSONDecoder().decode(QueueEntry.self, from: data) else {
                try? FileManager.default.removeItem(at: file)  // unparseable
                continue
            }
            if stale {
                try? FileManager.default.removeItem(at: file)
                continue
            }
            guard entry.path == path else { continue }
            if entry.kind == "review_points" {
                drained.points.append(contentsOf: (entry.points ?? []).map {
                    IngestedPoint(heading: $0.heading, quote: $0.quote, note: $0.note,
                                  host: entry.host, agent: entry.agent, session: entry.session)
                })
                drained.consumed.append(file)
                if newestReviewDate == nil || modified > newestReviewDate! {
                    newestReviewDate = modified
                    drained.provenance = (entry.project, entry.host, entry.agent, entry.session)
                }
                continue
            }
            if newest == nil || modified > newest!.date {
                newest = (modified, entry, file)
            }
        }
        guard let newest else { return drained }
        drained.consumed.append(newest.file)
        drained.provenance = (newest.entry.project, newest.entry.host, newest.entry.agent, newest.entry.session)
        drained.points.append(contentsOf: (newest.entry.points ?? []).map {
            IngestedPoint(heading: $0.heading, quote: $0.quote, note: $0.note,
                          host: newest.entry.host, agent: newest.entry.agent, session: newest.entry.session)
        })
        return drained
    }

    private struct QueuedPoint: Decodable {
        let heading: String?
        let quote: String
        let note: String?
    }

    private struct QueueEntry: Decodable {
        let kind: String?
        let path: String
        let project: String?
        let host: String?
        let agent: String?
        let session: String?
        let points: [QueuedPoint]?
    }

    private func upsertDocument(path: String, title: String, at: Date, bookmark: Data?) throws {
        let statement = try prepare("INSERT INTO documents (path, title, first_opened_at, last_opened_at, open_count, bookmark) VALUES (?, ?, ?, ?, 1, ?) ON CONFLICT(path) DO UPDATE SET title = excluded.title, last_opened_at = excluded.last_opened_at, open_count = open_count + 1, bookmark = COALESCE(excluded.bookmark, bookmark)")
        defer { sqlite3_finalize(statement) }
        let seconds = at.timeIntervalSince1970
        sqlite3_bind_text(statement, 1, path, -1, unsafeBitCast(-1, to: sqlite3_destructor_type.self))
        sqlite3_bind_text(statement, 2, title, -1, unsafeBitCast(-1, to: sqlite3_destructor_type.self))
        sqlite3_bind_double(statement, 3, seconds)
        sqlite3_bind_double(statement, 4, seconds)
        if let bookmark {
            _ = bookmark.withUnsafeBytes { sqlite3_bind_blob(statement, 5, $0.baseAddress, Int32($0.count), unsafeBitCast(-1, to: sqlite3_destructor_type.self)) }
        } else {
            sqlite3_bind_null(statement, 5)
        }
        try step(statement)
    }

    func uncheckPoint(id: Int64) {
        guard db != nil else { return }
        do {
            try run {
                let statement = try prepare("UPDATE review_points SET checked_at = NULL, checked_by = NULL, comment = NULL WHERE id = ?")
                defer { sqlite3_finalize(statement) }
                sqlite3_bind_int64(statement, 1, id)
                try step(statement)
            }
        } catch {
            logger.error("memory: uncheckPoint failed: \(error.localizedDescription, privacy: .public)")
        }
    }

    func reviewCompletion(for url: URL) -> Date? {
        guard db != nil else { return nil }
        let rows = try? query("SELECT completed_at FROM review_completions WHERE path = ?") {
            self.bind($0, 1, self.normalize(url))
        }
        return rows?.first?.first.flatMap { $0 }.flatMap { Double($0) }.map { Date(timeIntervalSince1970: $0) }
    }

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
            logger.error("memory: pinnedDocuments failed: \(error.localizedDescription, privacy: .public)")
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
            logger.error("memory: recentDocuments failed: \(error.localizedDescription, privacy: .public)")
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
            logger.error("memory: setPinned failed: \(error.localizedDescription, privacy: .public)")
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
            logger.error("memory: updateBookmark failed: \(error.localizedDescription, privacy: .public)")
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

    private static func makeBookmark(for url: URL) -> Data? {
        let didStart = url.startAccessingSecurityScopedResource()
        defer { if didStart { url.stopAccessingSecurityScopedResource() } }
        #if os(macOS)
        return try? url.bookmarkData(options: .withSecurityScope, includingResourceValuesForKeys: nil, relativeTo: nil)
        #else
        return try? url.bookmarkData(options: [], includingResourceValuesForKeys: nil, relativeTo: nil)
        #endif
    }

    /// Previously opened Documents whose title or stored body contains `query` (literal,
    /// case-insensitive, canonically equivalent), newest open first. `project` / `agent` are
    /// exact filters over any open of the Document, like MCP `fetchDocuments`; `agent`
    /// also matches the `host`. Empty filters are ignored. Unlike the recents list, a missing
    /// or unreadable database throws. Matching runs in Swift, not SQL LIKE, so `%`/`_` are
    /// plain characters and Unicode case/normalization is Foundation's; filters are bound.
    /// ponytail: scans every stored body once; add an FTS pre-filter if stores get huge.
    func searchDocuments(query: String, project: String = "", agent: String = "") throws -> [DocumentSearchResult] {
        guard let db else { throw MemoryStoreError(.kissmarkLocalized("메모리를 사용할 수 없습니다.")) }
        let query = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !query.isEmpty else { return [] }
        var sql = """
        SELECT d.path, d.title, d.last_opened_at, d.bookmark, o.project, o.host, o.agent, t.body
        FROM documents d
        LEFT JOIN opens o ON o.id = (SELECT id FROM opens WHERE path = d.path ORDER BY opened_at DESC, id DESC LIMIT 1)
        LEFT JOIN document_text t ON t.path = d.path
        WHERE 1=1
        """
        var bindings: [String] = []
        let project = project.trimmingCharacters(in: .whitespacesAndNewlines)
        let agent = agent.trimmingCharacters(in: .whitespacesAndNewlines)
        if !project.isEmpty {
            sql += " AND EXISTS (SELECT 1 FROM opens p WHERE p.path = d.path AND p.project = ?)"
            bindings.append(project)
        }
        if !agent.isEmpty {
            sql += " AND EXISTS (SELECT 1 FROM opens p WHERE p.path = d.path AND (p.agent = ? OR p.host = ?))"
            bindings += [agent, agent]
        }
        sql += " ORDER BY d.last_opened_at DESC, d.path"
        let statement = try prepare(sql)
        defer { sqlite3_finalize(statement) }
        for (offset, value) in bindings.enumerated() { bind(statement, Int32(offset + 1), value) }

        var seen = Set<String>()
        var results: [DocumentSearchResult] = []
        while true {
            let code = sqlite3_step(statement)
            if code == SQLITE_DONE { break }
            guard code == SQLITE_ROW else {
                throw MemoryStoreError(sqlite3_errmsg(db).map(String.init(cString:)) ?? "search failed")
            }
            let text = { (index: Int32) in sqlite3_column_text(statement, index).map { String(cString: $0) } }
            let path = text(0) ?? ""
            let title = text(1) ?? ""
            let body = text(7) ?? ""
            guard DocumentSearchResult.match(of: query, in: title) != nil
                    || DocumentSearchResult.match(of: query, in: body) != nil,
                  seen.insert(path).inserted else { continue }
            let bytes = sqlite3_column_bytes(statement, 3)
            results.append(DocumentSearchResult(
                path: path, title: title,
                snippet: DocumentSearchResult.snippet(of: query, in: body),
                lastOpenedAt: Date(timeIntervalSince1970: sqlite3_column_double(statement, 2)),
                bookmark: bytes > 0 ? sqlite3_column_blob(statement, 3).map { Data(bytes: $0, count: Int(bytes)) } : nil,
                project: text(4),
                agent: text(6) ?? text(5)
            ))
        }
        return results
    }


    private func insertOpen(path: String, at: Date, provenance: (project: String?, host: String?, agent: String?, session: String?)?) throws {
        let statement = try prepare("INSERT INTO opens (path, opened_at, opener, project, host, agent, session) VALUES (?, ?, ?, ?, ?, ?, ?)")
        defer { sqlite3_finalize(statement) }
        sqlite3_bind_text(statement, 1, path, -1, unsafeBitCast(-1, to: sqlite3_destructor_type.self))
        sqlite3_bind_double(statement, 2, at.timeIntervalSince1970)
        sqlite3_bind_text(statement, 3, provenance == nil ? "user" : "agent", -1, unsafeBitCast(-1, to: sqlite3_destructor_type.self))
        sqlite3_bind_text(statement, 4, provenance?.project, -1, unsafeBitCast(-1, to: sqlite3_destructor_type.self))
        sqlite3_bind_text(statement, 5, provenance?.host, -1, unsafeBitCast(-1, to: sqlite3_destructor_type.self))
        sqlite3_bind_text(statement, 6, provenance?.agent, -1, unsafeBitCast(-1, to: sqlite3_destructor_type.self))
        sqlite3_bind_text(statement, 7, provenance?.session, -1, unsafeBitCast(-1, to: sqlite3_destructor_type.self))
        try step(statement)
    }

    private func replaceText(path: String, title: String, body: String) throws {
        let delete = try prepare("DELETE FROM document_text WHERE path = ?")
        defer { sqlite3_finalize(delete) }
        sqlite3_bind_text(delete, 1, path, -1, unsafeBitCast(-1, to: sqlite3_destructor_type.self))
        try step(delete)

        let insert = try prepare("INSERT INTO document_text (path, title, body) VALUES (?, ?, ?)")
        defer { sqlite3_finalize(insert) }
        sqlite3_bind_text(insert, 1, path, -1, unsafeBitCast(-1, to: sqlite3_destructor_type.self))
        sqlite3_bind_text(insert, 2, title, -1, unsafeBitCast(-1, to: sqlite3_destructor_type.self))
        sqlite3_bind_text(insert, 3, body, -1, unsafeBitCast(-1, to: sqlite3_destructor_type.self))
        try step(insert)
    }

    private func insertPoint(
        path: String, source: String, kind: String,
        heading: String?, quote: String, note: String?, at: Date,
        host: String?, agent: String?, session: String?
    ) throws {
        let statement = try prepare("INSERT INTO review_points (path, source, kind, heading, quote, note, created_at, host, agent, session) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
        defer { sqlite3_finalize(statement) }
        bind(statement, 1, path)
        bind(statement, 2, source)
        bind(statement, 3, kind)
        bind(statement, 4, heading)
        bind(statement, 5, quote)
        bind(statement, 6, note)
        sqlite3_bind_double(statement, 7, at.timeIntervalSince1970)
        bind(statement, 8, host)
        bind(statement, 9, agent)
        bind(statement, 10, session)
        try step(statement)
    }

    /// Deletes the path's unchecked rule points and regenerates them from `text`. While unchecked
    /// agent points exist only `changed` points are regenerated: those whose paragraph no agent
    /// quote covers, in the slots the agent points leave under the cap. Checked (kind, heading,
    /// quote) triples are never regenerated.
    private func refreshRulePoints(path: String, text: String, at: Date) throws {
        let delete = try prepare("DELETE FROM review_points WHERE path = ? AND source = 'rule' AND checked_at IS NULL")
        defer { sqlite3_finalize(delete) }
        bind(delete, 1, path)
        try step(delete)

        let agentQuotes = try query("SELECT quote FROM review_points WHERE path = ? AND source = 'agent' AND checked_at IS NULL") {
            self.bind($0, 1, path)
        }.compactMap { $0[0] }
        let snapshot = try query("SELECT snapshot FROM review_completions WHERE path = ?") {
            self.bind($0, 1, path)
        }.first?.first.flatMap { $0 }
        let checked = try query("SELECT kind, heading, quote FROM review_points WHERE path = ? AND checked_at IS NOT NULL") {
            self.bind($0, 1, path)
        }.compactMap { row in
            row[0].map { ReviewRules.Point(kind: $0, heading: row[1], quote: row[2] ?? "") }
        }
        var points = ReviewRules.points(in: text, snapshot: snapshot, checked: checked, covering: agentQuotes)
        if !agentQuotes.isEmpty {
            points = Array(points.filter { $0.kind == "changed" }.prefix(max(0, ReviewRules.cap - agentQuotes.count)))
        }
        for point in points {
            try insertPoint(
                path: path, source: "rule", kind: point.kind,
                heading: point.heading, quote: point.quote, note: nil,
                at: at, host: nil, agent: nil, session: nil
            )
        }
    }

    private func query(_ sql: String, bind: (OpaquePointer?) -> Void = { _ in }) throws -> [[String?]] {
        let statement = try prepare(sql)
        defer { sqlite3_finalize(statement) }
        bind(statement)
        var rows: [[String?]] = []
        while sqlite3_step(statement) == SQLITE_ROW {
            var row: [String?] = []
            for index in 0..<sqlite3_column_count(statement) {
                row.append(sqlite3_column_text(statement, index).map { String(cString: $0) })
            }
            rows.append(row)
        }
        return rows
    }

    private func bind(_ statement: OpaquePointer?, _ index: Int32, _ value: String?) {
        if let value {
            sqlite3_bind_text(statement, index, value, -1, unsafeBitCast(-1, to: sqlite3_destructor_type.self))
        } else {
            sqlite3_bind_null(statement, index)
        }
    }

    // MARK: - SQLite plumbing

    private func normalize(_ url: URL) -> String { Self.normalizedPath(url) }

    private static func normalizedPath(_ url: URL) -> String {
        // NFC: symlink resolution can return decomposed Hangul; the helper normalizes the same way.
        url.standardizedFileURL.resolvingSymlinksInPath().path.precomposedStringWithCanonicalMapping
    }

    private func exec(_ sql: String) {
        var error: UnsafeMutablePointer<CChar>?
        guard sqlite3_exec(db, sql, nil, nil, &error) == SQLITE_OK else {
            let message = error.map { String(cString: $0) } ?? "unknown"
            sqlite3_free(error)
            logger.error("memory: schema failed: \(message, privacy: .public)")
            return
        }
    }

    private func prepare(_ sql: String) throws -> OpaquePointer? {
        var statement: OpaquePointer?
        guard sqlite3_prepare_v2(db, sql, -1, &statement, nil) == SQLITE_OK else {
            throw MemoryStoreError(sqlite3_errmsg(db).map(String.init(cString:)) ?? "prepare failed")
        }
        return statement
    }

    private func step(_ statement: OpaquePointer?) throws {
        guard sqlite3_step(statement) == SQLITE_DONE else {
            throw MemoryStoreError(sqlite3_errmsg(db).map(String.init(cString:)) ?? "step failed")
        }
    }

    private func run(_ body: () throws -> Void) throws {
        exec("BEGIN IMMEDIATE TRANSACTION")
        do {
            try body()
            exec("COMMIT")
        } catch {
            exec("ROLLBACK")
            throw error
        }
    }

    private struct MemoryStoreError: Error, LocalizedError {
        let message: String
        init(_ message: String?) { self.message = message ?? "unknown" }
        var errorDescription: String? { message }
    }
}
