import Foundation
import os
import SQLite3

extension MemoryStore {
    /// `text` is the loaded body; `nil` records the open without rewriting the indexed
    /// text (a Document whose load failed, e.g. a not-yet-downloaded iCloud copy), so
    /// the open still lands in the recents list and earlier indexed text survives.
    func recordOpen(url: URL, text: String?, at: Date = .now) {
        guard db != nil else { return }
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
            logger.error("memory: recordOpen failed: \(error.localizedDescription, privacy: .private)")
        }
    }

    /// An open Document changed on disk (an agent rewrote it) and the app now shows the new text:
    /// re-index it and refresh the rule points against the last 검토 완료 snapshot, so the changed
    /// paragraphs become `changed` points. Not an open: the history and open count stay as they are.
    /// A path memory has never recorded is left alone.
    func recordDiskChange(url: URL, text: String, at: Date = .now) {
        guard db != nil else { return }
        do {
            let path = normalize(url)
            let title = url.deletingPathExtension().lastPathComponent.precomposedStringWithCanonicalMapping
            try run {
                let known = try query("SELECT 1 FROM documents WHERE path = ?") { self.bind($0, 1, path) }
                guard !known.isEmpty else { return }
                try replaceText(path: path, title: title, body: text)
                try refreshRulePoints(path: path, text: text, at: at)
            }
        } catch {
            logger.error("memory: recordDiskChange failed: \(error.localizedDescription, privacy: .private)")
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
        host: String?, agent: String?, session: String?, body: String? = nil
    ) throws {
        let statement = try prepare("INSERT INTO review_points (path, source, kind, heading, quote, note, created_at, host, agent, session, body) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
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
        bind(statement, 11, body)
        try step(statement)
    }

    /// Deletes the path's unchecked rule points and regenerates them from `text`. While unchecked
    /// agent points exist only `changed` points are regenerated: those whose paragraph no agent
    /// quote covers, in the slots the agent points leave under the cap. Checked (kind, heading,
    /// quote) triples are never regenerated, except a `changed` one whose paragraph differs from the
    /// one checked, or that was checked by the last 검토 완료 or before: the snapshot is newer than it.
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
        let checked = try query("""
            SELECT kind, heading, quote, body FROM review_points WHERE path = ?1 AND checked_at IS NOT NULL
              AND (kind != 'changed' OR checked_at > COALESCE((SELECT completed_at FROM review_completions WHERE path = ?1), 0))
            """) {
            self.bind($0, 1, path)
        }.compactMap { row in
            row[0].map { ReviewRules.Point(kind: $0, heading: row[1], quote: row[2] ?? "", body: row[3]) }
        }
        var points = ReviewRules.points(in: text, snapshot: snapshot, checked: checked, covering: agentQuotes)
        if !agentQuotes.isEmpty {
            points = Array(points.filter { $0.kind == "changed" }.prefix(max(0, ReviewRules.cap - agentQuotes.count)))
        }
        for point in points {
            try insertPoint(
                path: path, source: "rule", kind: point.kind,
                heading: point.heading, quote: point.quote, note: nil,
                at: at, host: nil, agent: nil, session: nil, body: point.body
            )
        }
    }
}
