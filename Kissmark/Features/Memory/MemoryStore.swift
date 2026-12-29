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
    let createdAt: Date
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

    let logger = Logger(subsystem: Bundle.main.bundleIdentifier ?? "Kissmark", category: "memory")
    let db: OpaquePointer?
    let queueDirectory: URL

    init(directory: URL) {
        queueDirectory = directory.appendingPathComponent("queue", isDirectory: true)
        try? FileManager.default.createDirectory(at: queueDirectory, withIntermediateDirectories: true)
        try? FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        var dbPointer: OpaquePointer?
        let databasePath = directory.appendingPathComponent("memory.sqlite").path
        guard sqlite3_open_v2(databasePath, &dbPointer, SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE | SQLITE_OPEN_FULLMUTEX, nil) == SQLITE_OK else {
            logger.error("memory: cannot open \(databasePath, privacy: .private)")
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
        CREATE TABLE IF NOT EXISTS review_points \(Self.reviewPointsColumns);
        CREATE INDEX IF NOT EXISTS review_points_path ON review_points(path, checked_at);
        CREATE TABLE IF NOT EXISTS review_completions (
          path TEXT PRIMARY KEY REFERENCES documents(path),
          completed_at REAL NOT NULL,
          snapshot TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS document_seen (
          path TEXT PRIMARY KEY,
          text TEXT NOT NULL,
          seen_at REAL NOT NULL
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
        // `body`: the whole paragraph of a `changed` point (`ReviewRules.Point.body`).
        let hasBody = ((try? query("SELECT 1 FROM pragma_table_info('review_points') WHERE name = 'body'")) ?? []).isEmpty == false
        if !hasBody { exec("ALTER TABLE review_points ADD COLUMN body TEXT") }
        widenReviewPointChecksIfNeeded()
    }

    /// Column list of `review_points`, shared by the first CREATE and the CHECK-widening rebuild.
    /// `source` 'user' / `kind` 'user': a comment the reader left on selected text (내 코멘트).
    private static let reviewPointsColumns = """
    (
          id INTEGER PRIMARY KEY,
          path TEXT NOT NULL REFERENCES documents(path),
          source TEXT NOT NULL CHECK (source IN ('agent', 'rule', 'user')),
          kind TEXT NOT NULL CHECK (kind IN ('agent', 'decision', 'warning', 'failure', 'next', 'task', 'changed', 'user')),
          heading TEXT,
          quote TEXT NOT NULL,
          note TEXT,
          created_at REAL NOT NULL,
          checked_at REAL,
          comment TEXT,
          host TEXT,
          agent TEXT,
          session TEXT,
          checked_by TEXT,
          body TEXT
        )
    """

    /// A store created before 내 코멘트 has CHECKs that refuse `source`/`kind` 'user', and SQLite
    /// cannot alter a CHECK: rebuild the table once, in one transaction, keeping every row and id.
    /// Decided from the stored CREATE statement, not `user_version` (rewritten on every launch).
    private func widenReviewPointChecksIfNeeded() {
        guard let sql = ((try? query("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'review_points'")) ?? []).first?.first ?? nil,
              sql.contains("CHECK"), !sql.contains("'user'") else { return }
        let wanted = ["id", "path", "source", "kind", "heading", "quote", "note", "created_at", "checked_at", "comment", "host", "agent", "session", "checked_by", "body"]
        let existing = Set(((try? query("SELECT name FROM pragma_table_info('review_points')")) ?? []).compactMap { $0.first ?? nil })
        let columns = wanted.filter(existing.contains).joined(separator: ", ")
        guard !columns.isEmpty else { return }
        let migrated = exec("""
        BEGIN IMMEDIATE TRANSACTION;
        DROP TABLE IF EXISTS review_points_widened;
        CREATE TABLE review_points_widened \(Self.reviewPointsColumns);
        INSERT INTO review_points_widened (\(columns)) SELECT \(columns) FROM review_points;
        DROP TABLE review_points;
        ALTER TABLE review_points_widened RENAME TO review_points;
        CREATE INDEX IF NOT EXISTS review_points_path ON review_points(path, checked_at);
        COMMIT;
        """)
        // A failed statement leaves the transaction open: undo it so the old table stays whole.
        if !migrated { exec("ROLLBACK") }
    }

    deinit {
        if let db { sqlite3_close(db) }
    }
}
