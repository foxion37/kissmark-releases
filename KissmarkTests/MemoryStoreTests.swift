import Foundation
#if os(macOS)
import KissmarkConnections
#endif
import SQLite3
import Testing

@testable import Kissmark

struct MemoryStoreTests {
    let root: URL

    init() throws {
        root = FileManager.default.temporaryDirectory
            .appendingPathComponent("MemoryStoreTests-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: root.appendingPathComponent("queue", isDirectory: true), withIntermediateDirectories: true)
    }

    private func makeStore() -> MemoryStore {
        MemoryStore(directory: root)
    }

    private func query(_ sql: String) throws -> [[String?]] {
        var db: OpaquePointer?
        try SQLiteCheck.__check(sqlite3_open_v2(root.appendingPathComponent("memory.sqlite").path, &db, SQLITE_OPEN_READONLY, nil))
        defer { sqlite3_close(db) }
        var statement: OpaquePointer?
        try SQLiteCheck.__check(sqlite3_prepare_v2(db, sql, -1, &statement, nil))
        defer { sqlite3_finalize(statement) }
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

    /// Returns the first row as a flat string tuple; empty for no rows.
    private func scalar(_ sql: String) throws -> [String?] {
        try query(sql).first ?? []
    }

    private func writeQueueEntry(name: String, path: String, age: TimeInterval? = nil, body: String? = nil) throws {
        let entry = """
        {"version": 1, "kind": "open", "path": "\(path)", "requested_at": 0, \
        "project": "proj", "host": "claude-code", "agent": "omp", "session": "s1"}
        """
        let file = root.appendingPathComponent("queue", isDirectory: true).appendingPathComponent(name)
        try (body ?? entry).data(using: .utf8)!.write(to: file)
        if let age {
            try FileManager.default.setAttributes(
                [.modificationDate: Date(timeInterval: -age, since: .now)], ofItemAtPath: file.path
            )
        }
    }

    struct TestPoint: Encodable {
        let heading: String?
        let quote: String
        let note: String?
    }

    struct TestEntry: Encodable {
        let version = 1
        let kind: String
        let path: String
        let requested_at = 0.0
        let host = "claude-code"
        let agent = "omp"
        let session = "s1"
        let points: [TestPoint]?
    }

    private func writeEntry(name: String, path: String, kind: String, points: [TestPoint]?, age: TimeInterval? = nil) throws {
        let data = try JSONEncoder().encode(TestEntry(kind: kind, path: path, points: points))
        let file = root.appendingPathComponent("queue", isDirectory: true).appendingPathComponent(name)
        try data.write(to: file)
        if let age {
            try FileManager.default.setAttributes(
                [.modificationDate: Date(timeInterval: -age, since: .now)], ofItemAtPath: file.path
            )
        }
    }

    @Test func schemaHasUserVersionFive() throws {
        _ = makeStore()
        #expect(try scalar("PRAGMA user_version") == ["5"])
        #expect(try scalar("SELECT count(*) FROM pragma_table_info('documents') WHERE name = 'bookmark'") == ["1"])
        #expect(try scalar("SELECT count(*) FROM pragma_table_info('documents') WHERE name = 'pinned_at'") == ["1"])
        #expect(try scalar("SELECT count(*) FROM pragma_table_info('review_points') WHERE name = 'checked_by'") == ["1"])
        #expect(try scalar("SELECT count(*) FROM pragma_table_info('review_points') WHERE name = 'body'") == ["1"])
    }

    @Test func v2StoreGainsBookmarkAndPinnedAtColumnsWithDataKept() throws {
        let database = root.appendingPathComponent("memory.sqlite")
        var db: OpaquePointer?
        try SQLiteCheck.__check(sqlite3_open_v2(database.path, &db, SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE, nil))
        try SQLiteCheck.__check(sqlite3_exec(db, """
        CREATE TABLE documents (path TEXT PRIMARY KEY, title TEXT NOT NULL, first_opened_at REAL NOT NULL, last_opened_at REAL NOT NULL, open_count INTEGER NOT NULL DEFAULT 0);
        PRAGMA user_version = 2;
        INSERT INTO documents (path, title, first_opened_at, last_opened_at, open_count) VALUES ('/old/노트.md', '노트', 1, 2, 3);
        """, nil, nil, nil))
        sqlite3_close(db)
        _ = makeStore()
        _ = makeStore()  // second open must not re-add columns
        #expect(try scalar("PRAGMA user_version") == ["5"])
        #expect(try scalar("SELECT path, open_count, bookmark IS NULL, pinned_at IS NULL FROM documents") == ["/old/노트.md", "3", "1", "1"])
    }

    @Test func v3StoreGainsPinnedAtColumnWithDataKept() throws {
        let database = root.appendingPathComponent("memory.sqlite")
        var db: OpaquePointer?
        try SQLiteCheck.__check(sqlite3_open_v2(database.path, &db, SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE, nil))
        try SQLiteCheck.__check(sqlite3_exec(db, """
        CREATE TABLE documents (path TEXT PRIMARY KEY, title TEXT NOT NULL, first_opened_at REAL NOT NULL, last_opened_at REAL NOT NULL, open_count INTEGER NOT NULL DEFAULT 0, bookmark BLOB);
        PRAGMA user_version = 3;
        INSERT INTO documents (path, title, first_opened_at, last_opened_at, open_count) VALUES ('/old/메모.md', '메모', 10, 20, 5);
        """, nil, nil, nil))
        sqlite3_close(db)
        _ = makeStore()
        #expect(try scalar("PRAGMA user_version") == ["5"])
        #expect(try scalar("SELECT path, open_count, pinned_at IS NULL FROM documents") == ["/old/메모.md", "5", "1"])
    }

    @Test func v4StoreGainsCheckedByWithReviewDataKept() throws {
        let database = root.appendingPathComponent("memory.sqlite")
        var db: OpaquePointer?
        try SQLiteCheck.__check(sqlite3_open_v2(database.path, &db, SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE, nil))
        try SQLiteCheck.__check(sqlite3_exec(db, """
        CREATE TABLE documents (path TEXT PRIMARY KEY, title TEXT NOT NULL, first_opened_at REAL NOT NULL, last_opened_at REAL NOT NULL, open_count INTEGER NOT NULL DEFAULT 0, bookmark BLOB, pinned_at REAL);
        CREATE TABLE review_points (id INTEGER PRIMARY KEY, path TEXT NOT NULL, source TEXT NOT NULL, kind TEXT NOT NULL, heading TEXT, quote TEXT NOT NULL, note TEXT, created_at REAL NOT NULL, checked_at REAL, comment TEXT, host TEXT, agent TEXT, session TEXT);
        PRAGMA user_version = 4;
        INSERT INTO documents (path, title, first_opened_at, last_opened_at, open_count) VALUES ('/old/노트.md', '노트', 1, 2, 3);
        INSERT INTO review_points (path, source, kind, quote, created_at, checked_at, comment) VALUES ('/old/노트.md', 'agent', 'agent', '확인함', 5, 6, '봤음');
        INSERT INTO review_points (path, source, kind, quote, created_at) VALUES ('/old/노트.md', 'rule', 'task', '대기', 7);
        """, nil, nil, nil))
        sqlite3_close(db)
        _ = makeStore()
        _ = makeStore()  // second open must not re-add the column
        #expect(try scalar("PRAGMA user_version") == ["5"])
        // Old rows keep their data; an old check has no `checked_by` and reads as the person's own.
        #expect(try query("SELECT quote, checked_at IS NOT NULL, comment, checked_by IS NULL FROM review_points ORDER BY id") == [
            ["확인함", "1", "봤음", "1"],
            ["대기", "0", nil, "1"],
        ])
    }

    @Test func pinnedDocumentsPersistAcrossRecentsLimitAndReopens() throws {
        let store = makeStore()
        let pinnedURL = root.appendingPathComponent("상시문서.md")
        try "고정".write(to: pinnedURL, atomically: true, encoding: .utf8)
        store.setPinned(true, url: pinnedURL, at: Date(timeIntervalSince1970: 50))
        #expect(store.isPinned(url: pinnedURL))

        for index in 1...10 {
            let url = root.appendingPathComponent("최근\(index).md")
            try "본문".write(to: url, atomically: true, encoding: .utf8)
            store.recordOpen(url: url, text: "본문", at: Date(timeIntervalSince1970: Double(100 + index)))
        }
        // Reopening a pinned document preserves its pinned state and pin timestamp.
        store.recordOpen(url: pinnedURL, text: "고정 업데이트", at: Date(timeIntervalSince1970: 500))

        let pinned = store.pinnedDocuments()
        #expect(pinned.map(\.title) == ["상시문서"])
        #expect(pinned.first?.pinnedAt == Date(timeIntervalSince1970: 50))
        #expect(pinned.first?.bookmark != nil)

        let unpinnedRecents = store.recentDocuments(limit: 8, excludingPinned: true)
        #expect(unpinnedRecents.count == 8)
        #expect(!unpinnedRecents.contains(where: { $0.title == "상시문서" }))

        let renamedURL = root.appendingPathComponent("상시문서-변경.md")
        try FileManager.default.moveItem(at: pinnedURL, to: renamedURL)
        store.migratePinnedDocument(from: pinnedURL, to: renamedURL)
        #expect(!store.isPinned(url: pinnedURL))
        #expect(store.isPinned(url: renamedURL))
        #expect(store.pinnedDocuments().map(\.title) == ["상시문서-변경"])

        store.setPinned(false, url: renamedURL)
        #expect(store.pinnedDocuments().isEmpty)
    }

    @Test func movedOrTrashedDocumentsAreNotExistingEvenThoughTheirBookmarkFollowsThem() throws {
        let store = makeStore()
        let url = root.appendingPathComponent("옮길문서.md")
        try "본문".write(to: url, atomically: true, encoding: .utf8)
        store.recordOpen(url: url, text: "본문")
        store.setPinned(true, url: url)
        #expect(store.recentDocuments(limit: 8, existingOnly: true).count == 1)
        #expect(store.pinnedDocuments(existingOnly: true).count == 1)

        let folder = root.appendingPathComponent("하위", isDirectory: true)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        let movedURL = folder.appendingPathComponent("옮길문서.md")
        try FileManager.default.moveItem(at: url, to: movedURL)

        #expect(store.recentDocuments(limit: 8, existingOnly: true).isEmpty)
        #expect(store.pinnedDocuments(existingOnly: true).isEmpty)
        #expect(store.recentDocuments(limit: 8).count == 1, "the record stays")

        // Opened again at the new path (an in-app rename does this), it is listed.
        store.recordOpen(url: movedURL, text: "본문")
        #expect(store.recentDocuments(limit: 8, existingOnly: true).map(\.title) == ["옮길문서"])
    }

    @Test func rowsWithoutABookmarkStayListedWhileTheirFileExists() throws {
        let store = makeStore()
        let present = root.appendingPathComponent("있는문서.md")
        try "본문".write(to: present, atomically: true, encoding: .utf8)
        store.setPinned(true, path: present.path, bookmark: nil, at: Date(timeIntervalSince1970: 1))
        store.setPinned(true, path: root.appendingPathComponent("없는문서.md").path, bookmark: nil, at: Date(timeIntervalSince1970: 2))

        var asked = 0
        let held = {
            asked += 1
            return [SelectedFolder(url: self.root, bookmarkData: Data())]
        }
        #expect(store.pinnedDocuments(existingOnly: true, heldFolders: held).map(\.title) == ["있는문서"])
        #expect(asked == 1, "held Folders are consulted once, and only for a row not found by path")
    }

    @Test func titleSearchMatchesDecomposedKoreanFilename() throws {
        let document = root.appendingPathComponent("배포노트".decomposedStringWithCanonicalMapping + ".md")
        try "Title-only search fixture".write(to: document, atomically: true, encoding: .utf8)
        makeStore().recordOpen(url: document, text: "Title-only search fixture")

        #expect(try scalar("SELECT title FROM documents WHERE title LIKE '%배포노트%'") == ["배포노트"])
    }

    @Test func recordOpenStoresBookmarkAndUncheckClearsPoint() throws {
        let document = root.appendingPathComponent("노트.md")
        try "본문".write(to: document, atomically: true, encoding: .utf8)
        let store = makeStore()
        store.recordOpen(url: document, text: "## 경고\n조심")
        let recent = try #require(store.recentDocuments(limit: 8).first)
        #expect(recent.bookmark != nil)
        let point = try #require(store.reviewPoints(for: document).first)
        store.checkPoint(id: point.id, comment: "확인함")
        store.uncheckPoint(id: point.id)
        let after = try #require(store.reviewPoints(for: document).first)
        #expect(after.checkedAt == nil)
        #expect(after.comment == nil)
    }

    @Test func reviewCompletionReturnsDateOrNil() throws {
        let document = root.appendingPathComponent("노트.md")
        try "본문".write(to: document, atomically: true, encoding: .utf8)
        let store = makeStore()
        store.recordOpen(url: document, text: "본문")
        #expect(store.reviewCompletion(for: document) == nil)
        let when = Date(timeIntervalSince1970: 1_000_000)
        store.completeReview(url: document, text: "본문", at: when)
        #expect(store.reviewCompletion(for: document) == when)
    }

    @Test func recentDocumentsNewestFirstLimitedWithLatestOpener() throws {
        let store = makeStore()
        var urls: [URL] = []
        for name in ["a", "b", "c"] {
            let url = root.appendingPathComponent("\(name).md")
            try "본문".write(to: url, atomically: true, encoding: .utf8)
            urls.append(url)
        }
        store.recordOpen(url: urls[0], text: "본문", at: Date(timeIntervalSince1970: 100))
        store.recordOpen(url: urls[1], text: "본문", at: Date(timeIntervalSince1970: 200))
        store.recordOpen(url: urls[2], text: "본문", at: Date(timeIntervalSince1970: 300))
        try writeQueueEntry(name: "1-a.json", path: urls[0].resolvingSymlinksInPath().path)
        store.recordOpen(url: urls[0], text: "본문", at: Date(timeIntervalSince1970: 400))
        let recent = store.recentDocuments(limit: 2)
        #expect(recent.map(\.title) == ["a", "c"])
        #expect(recent.map(\.opener) == ["agent", "user"])
        #expect(recent[0].lastOpenedAt == Date(timeIntervalSince1970: 400))
        #expect(recent[0].path == urls[0].resolvingSymlinksInPath().path)
    }

    @Test func v1StoreMigratesWithDataKept() throws {
        let database = root.appendingPathComponent("memory.sqlite")
        var db: OpaquePointer?
        try SQLiteCheck.__check(sqlite3_open_v2(database.path, &db, SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE, nil))
        try SQLiteCheck.__check(sqlite3_exec(db, """
        CREATE TABLE documents (path TEXT PRIMARY KEY, title TEXT NOT NULL, first_opened_at REAL NOT NULL, last_opened_at REAL NOT NULL, open_count INTEGER NOT NULL DEFAULT 0);
        CREATE TABLE opens (id INTEGER PRIMARY KEY, path TEXT NOT NULL REFERENCES documents(path), opened_at REAL NOT NULL, opener TEXT NOT NULL CHECK (opener IN ('agent', 'user')), project TEXT, host TEXT, agent TEXT, session TEXT);
        CREATE VIRTUAL TABLE document_text USING fts5(path UNINDEXED, title, body, tokenize = 'trigram');
        PRAGMA user_version = 1;
        INSERT INTO documents (path, title, first_opened_at, last_opened_at, open_count) VALUES ('/old/노트.md', '노트', 1, 2, 3);
        """, nil, nil, nil))
        sqlite3_close(db)
        _ = makeStore()
        #expect(try scalar("PRAGMA user_version") == ["5"])
        #expect(try scalar("SELECT path, title, open_count FROM documents") == ["/old/노트.md", "노트", "3"])
    }

    @Test func oldCheckStoreIsRebuiltToAcceptUserPoints() throws {
        let database = root.appendingPathComponent("memory.sqlite")
        var db: OpaquePointer?
        try SQLiteCheck.__check(sqlite3_open_v2(database.path, &db, SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE, nil))
        // The v5 schema as shipped before 내 코멘트: CHECKs without 'user'.
        try SQLiteCheck.__check(sqlite3_exec(db, """
        CREATE TABLE documents (path TEXT PRIMARY KEY, title TEXT NOT NULL, first_opened_at REAL NOT NULL, last_opened_at REAL NOT NULL, open_count INTEGER NOT NULL DEFAULT 0, bookmark BLOB, pinned_at REAL);
        CREATE TABLE review_points (
          id INTEGER PRIMARY KEY,
          path TEXT NOT NULL REFERENCES documents(path),
          source TEXT NOT NULL CHECK (source IN ('agent', 'rule')),
          kind TEXT NOT NULL CHECK (kind IN ('agent', 'decision', 'warning', 'failure', 'next', 'task', 'changed')),
          heading TEXT, quote TEXT NOT NULL, note TEXT,
          created_at REAL NOT NULL, checked_at REAL, comment TEXT,
          host TEXT, agent TEXT, session TEXT, checked_by TEXT
        );
        CREATE INDEX review_points_path ON review_points(path, checked_at);
        PRAGMA user_version = 5;
        INSERT INTO documents (path, title, first_opened_at, last_opened_at, open_count) VALUES ('/old/노트.md', '노트', 1, 2, 3);
        INSERT INTO review_points (id, path, source, kind, heading, quote, note, created_at, checked_at, comment, host, agent, session, checked_by)
          VALUES (7, '/old/노트.md', 'agent', 'agent', '제목', '확인함', '메모', 5, 6, '봤음', 'h', 'a', 's', 'user');
        INSERT INTO review_points (id, path, source, kind, quote, created_at) VALUES (9, '/old/노트.md', 'rule', 'task', '대기', 7);
        """, nil, nil, nil))
        sqlite3_close(db)

        _ = makeStore()
        _ = makeStore()  // second open must not rebuild again
        #expect(try scalar("PRAGMA user_version") == ["5"])
        #expect(try query("SELECT id, source, kind, heading, quote, note, created_at, checked_at, comment, host, agent, session, checked_by FROM review_points ORDER BY id") == [
            ["7", "agent", "agent", "제목", "확인함", "메모", "5.0", "6.0", "봤음", "h", "a", "s", "user"],
            ["9", "rule", "task", nil, "대기", nil, "7.0", nil, nil, nil, nil, nil, nil],
        ])
        #expect(try scalar("SELECT count(*) FROM sqlite_master WHERE type = 'index' AND name = 'review_points_path' AND tbl_name = 'review_points'") == ["1"])
        #expect(try scalar("SELECT count(*) FROM sqlite_master WHERE name = 'review_points_widened'") == ["0"])
        #expect(try scalar("SELECT sql LIKE '%''user''%' FROM sqlite_master WHERE type = 'table' AND name = 'review_points'") == ["1"])

        try makeStore().addUserPoint(url: URL(fileURLWithPath: "/old/노트.md"), quote: "고른 글", comment: "내 생각", heading: nil)
        #expect(try scalar("SELECT count(*) FROM review_points WHERE source = 'user' AND kind = 'user'") == ["1"])
    }

    @Test func userPointIsStoredCheckedAndSurvivesRegeneration() throws {
        let document = root.appendingPathComponent("노트.md")
        try "본문".write(to: document, atomically: true, encoding: .utf8)
        let store = makeStore()
        store.recordOpen(url: document, text: "## 경고\n조심\n\n고른 글이 있는 문단")
        try store.addUserPoint(
            url: document, quote: "  고른 글  ", comment: "  내 생각  ", heading: "경고",
            at: Date(timeIntervalSince1970: 2_000_000_000)
        )
        try store.addUserPoint(url: document, quote: "코멘트 없이", comment: "   ", heading: nil, at: Date(timeIntervalSince1970: 2_000_000_001))

        let mine = store.reviewPoints(for: document).filter { $0.source == "user" }
        #expect(mine.map(\.kind) == ["user", "user"])
        #expect(mine.map(\.quote) == ["고른 글", "코멘트 없이"])
        #expect(mine.map(\.comment) == ["내 생각", nil])
        #expect(mine.map(\.heading) == ["경고", nil])
        #expect(mine.allSatisfy { $0.checkedAt != nil && $0.note == nil })
        #expect(try query("SELECT checked_by, checked_at = created_at FROM review_points WHERE source = 'user'") == [["user", "1"], ["user", "1"]])

        // Rule regeneration and 검토 완료 leave user points and their comments alone.
        store.recordOpen(url: document, text: "## 경고\n다른 경고")
        store.recordDiskChange(url: document, text: "## 결정\n선택")
        store.completeReview(url: document, text: "## 결정\n선택")
        #expect(store.reviewPoints(for: document).filter { $0.source == "user" }.map(\.comment) == ["내 생각", nil])

        // Uncheck behaves like any point: the check and the comment go, the row stays.
        store.uncheckPoint(id: mine[0].id)
        let unchecked = store.reviewPoints(for: document).first { $0.id == mine[0].id }
        #expect(unchecked?.checkedAt == nil)
        #expect(unchecked?.comment == nil)

        // An unchecked user point is still not a rule point: regeneration keeps it.
        store.recordDiskChange(url: document, text: "## 경고\n또 다른 경고")
        #expect(store.reviewPoints(for: document).filter { $0.source == "user" }.count == 2)
    }

    @Test func userPointRejectsEmptyQuoteAndStopsAtFifty() throws {
        let document = root.appendingPathComponent("노트.md")
        try "본문".write(to: document, atomically: true, encoding: .utf8)
        let other = root.appendingPathComponent("다른.md")
        try "본문".write(to: other, atomically: true, encoding: .utf8)
        let store = makeStore()
        store.recordOpen(url: document, text: "본문")
        store.recordOpen(url: other, text: "본문")
        #expect(throws: (any Error).self) {
            try store.addUserPoint(url: document, quote: "  \n ", comment: "x", heading: nil)
        }
        for index in 0..<MemoryStore.userPointLimit {
            try store.addUserPoint(url: document, quote: "고른 글 \(index)", comment: nil, heading: nil)
        }
        #expect(throws: (any Error).self) {
            try store.addUserPoint(url: document, quote: "쉰한 번째", comment: nil, heading: nil)
        }
        #expect(try scalar("SELECT count(*) FROM review_points WHERE source = 'user'") == ["50"])
        // The bound is per Document.
        try store.addUserPoint(url: other, quote: "다른 문서", comment: nil, heading: nil)

        // Long input is cut to the wire limits.
        let oldest = try #require(store.reviewPoints(for: document).first { $0.source == "user" })
        store.removeUserPoint(id: oldest.id)
        try store.addUserPoint(
            url: document, quote: String(repeating: "가", count: 600),
            comment: String(repeating: "나", count: 2100), heading: nil
        )
        #expect(try scalar("SELECT max(length(quote)), max(length(comment)) FROM review_points WHERE source = 'user'") == ["500", "2000"])
    }

    @Test func removeUserPointDeletesOnlyUserPoints() throws {
        let document = root.appendingPathComponent("노트.md")
        try "본문".write(to: document, atomically: true, encoding: .utf8)
        let store = makeStore()
        store.recordOpen(url: document, text: "## 경고\n조심")
        try store.addUserPoint(url: document, quote: "조심", comment: "왜?", heading: "경고")
        let points = store.reviewPoints(for: document)
        let rule = try #require(points.first { $0.source == "rule" })
        let mine = try #require(points.first { $0.source == "user" })

        store.removeUserPoint(id: rule.id)
        #expect(store.reviewPoints(for: document).count == 2, "a rule point is not the reader's to delete")
        store.removeUserPoint(id: mine.id)
        #expect(store.reviewPoints(for: document).map(\.source) == ["rule"])
    }

    #if os(macOS)
    @Test func removeUserPointDeletesItsRepliesOnly() throws {
        let document = root.appendingPathComponent("노트.md")
        try "본문".write(to: document, atomically: true, encoding: .utf8)
        let store = makeStore()
        store.recordOpen(url: document, text: "본문")
        // A fractional time: the app reads the column back as text.
        let createdAt = 2_000_000_000.123456
        try store.addUserPoint(url: document, quote: "지울 글", comment: "왜?", heading: nil, at: Date(timeIntervalSince1970: createdAt))
        try store.addUserPoint(url: document, quote: "남길 글", comment: "왜?", heading: nil, at: Date(timeIntervalSince1970: createdAt + 1))
        try store.addUserPoint(url: document, quote: "답글 없는 글", comment: nil, heading: nil)
        let points = store.reviewPoints(for: document)
        let removed = try #require(points.first { $0.quote == "지울 글" })
        let kept = try #require(points.first { $0.quote == "남길 글" })
        let bare = try #require(points.first { $0.quote == "답글 없는 글" })
        store.removeUserPoint(id: bare.id)
        #expect(store.reviewPoints(for: document).count == 2, "a store without a replies folder works")

        let path = store.normalize(document)
        for (point, time) in [(removed, createdAt), (removed, createdAt), (kept, createdAt + 1)] {
            try ReviewReply(path: path, point: point.id, pointCreatedAt: time, author: .agent,
                            agent: "omp", body: "고쳤습니다", resolved: true, comment: "왜?").append(store: root)
        }
        #expect(try ReviewReply.entries(store: root, path: path).count == 3)

        store.removeUserPoint(id: removed.id)
        #expect(try ReviewReply.entries(store: root, path: path).map(\.point) == [kept.id])
    }
    #endif

    #if os(macOS)
    @Test func aWaitMarkerExpiresOnItsOwn() {
        func waiting(_ after: TimeInterval) -> Bool { ReviewWaitMarker.isWaiting(store: root, path: "/a.md", now: Date() + after) }
        let marker = ReviewWaitMarker(store: root, path: "/a.md")
        #expect(!waiting(0))
        marker.begin()
        #expect(waiting(0) && waiting(4))
        #expect(!waiting(6), "a killed helper stops showing")
        #expect(!ReviewWaitMarker.isWaiting(store: root, path: "/b.md"))
        marker.timedOut()
        #expect(waiting(0) && waiting(28), "held while the agent calls again")
        #expect(!waiting(32))
        #expect(!waiting(-60), "dated too far ahead")
        marker.begin()
        #expect(!waiting(6), "the next wait beats normally again")
        marker.end()
        #expect(!waiting(0))
    }

    @Test func theReaderResolvesAndReopensAComment() throws {
        let document = root.appendingPathComponent("노트.md")
        try "본문".write(to: document, atomically: true, encoding: .utf8)
        let store = makeStore()
        store.recordOpen(url: document, text: "## 경고\n조심")
        try store.addUserPoint(url: document, quote: "고른 글", comment: "왜?", heading: nil, at: Date(timeIntervalSince1970: 2_000_000_000.123456))
        let points = store.reviewPoints(for: document)
        let comment = try #require(points.first { $0.source == "user" })
        let rule = try #require(points.first { $0.source == "rule" })
        #expect(store.repliesVersion(for: document) == nil)
        func resolved() -> Bool { ReviewReply.isResolved(store.reviewReplies(for: document) ?? [], comment: "왜?") }

        store.setResolved(url: document, id: rule.id, resolved: true)
        store.setResolved(url: document, id: comment.id, resolved: false)
        #expect(store.reviewReplies(for: document)?.isEmpty == true, "not a comment, and already open")
        store.setResolved(url: document, id: comment.id, resolved: true)
        store.setResolved(url: document, id: comment.id, resolved: true)
        #expect(resolved())
        #expect(store.repliesVersion(for: document) != nil)
        store.setResolved(url: document, id: comment.id, resolved: false)
        #expect(!resolved())
        #expect(store.reviewReplies(for: document)?.map(\.author) == [.user, .user])
    }
    #endif

    @Test func userPointsDoNotCountTowardTheAgentCap() throws {
        let document = root.appendingPathComponent("노트.md")
        try "본문".write(to: document, atomically: true, encoding: .utf8)
        let store = makeStore()
        store.recordOpen(url: document, text: "기존 문단")
        store.completeReview(url: document, text: "기존 문단")
        for index in 0..<30 {
            try store.addUserPoint(url: document, quote: "고른 글 \(index)", comment: nil, heading: nil)
        }
        store.recordDiskChange(url: document, text: "기존 문단\n\n새 문단")
        #expect(store.reviewPoints(for: document).contains { $0.kind == "changed" && $0.quote == "새 문단" })
    }

    @Test func seenTextRoundTripsAndFollowsARename() throws {
        let document = root.appendingPathComponent("노트.md")
        let renamed = root.appendingPathComponent("새 이름.md")
        let store = makeStore()
        #expect(store.seenText(for: document) == nil)

        store.recordSeen(url: document, text: "# 처음\r\n", at: Date(timeIntervalSince1970: 10))
        #expect(store.seenText(for: document) == "# 처음\r\n", "the raw text is stored")
        store.recordSeen(url: document, text: "# 처음\r\n", at: Date(timeIntervalSince1970: 20))
        #expect(try scalar("SELECT seen_at FROM document_seen") == ["10.0"], "an identical text is not rewritten")
        store.recordSeen(url: document, text: "# 다음", at: Date(timeIntervalSince1970: 30))
        #expect(try scalar("SELECT text, seen_at FROM document_seen") == ["# 다음", "30.0"])

        store.recordSeen(url: renamed, text: "덮어쓰일 글")
        store.migrateSeen(from: document, to: renamed)
        #expect(store.seenText(for: document) == nil)
        #expect(store.seenText(for: renamed) == "# 다음")
        #expect(makeStore().seenText(for: renamed) == "# 다음", "survives a relaunch")
    }

    @Test func completeReviewRecordsSeenText() throws {
        let document = root.appendingPathComponent("노트.md")
        try "본문".write(to: document, atomically: true, encoding: .utf8)
        let store = makeStore()
        store.recordOpen(url: document, text: "처음 본 글")
        store.recordSeen(url: document, text: "처음 본 글")
        store.completeReview(url: document, text: "검토한 글")
        #expect(store.seenText(for: document) == "검토한 글")
    }

    @Test func openEntryPointsStoredWithProvenanceAndFileDeleted() throws {
        let document = root.appendingPathComponent("노트.md")
        try "본문".write(to: document, atomically: true, encoding: .utf8)
        try writeEntry(name: "1-a.json", path: document.path, kind: "open", points: [
            TestPoint(heading: "위험", quote: "디스크를 포맷한다", note: "조심")
        ])
        makeStore().recordOpen(url: document, text: "본문")
        let row = try scalar("SELECT source, kind, heading, quote, note, host, agent, session FROM review_points")
        #expect(row == ["agent", "agent", "위험", "디스크를 포맷한다", "조심", "claude-code", "omp", "s1"])
        let queueFiles = try FileManager.default.contentsOfDirectory(at: root.appendingPathComponent("queue"), includingPropertiesForKeys: nil)
        #expect(queueFiles.isEmpty)
    }

    @Test func reviewOnlyRequestKeepsRecentAgentIdentity() throws {
        let document = root.appendingPathComponent("노트.md")
        try "본문".write(to: document, atomically: true, encoding: .utf8)
        let path = document.resolvingSymlinksInPath().path
        let store = makeStore()
        try writeQueueEntry(name: "open.json", path: path)
        store.recordOpen(url: document, text: "본문")
        try writeEntry(name: "review.json", path: path, kind: "review_points", points: [
            TestPoint(heading: nil, quote: "본문", note: nil)
        ])

        store.recordOpen(url: document, text: "본문")

        #expect(store.recentDocuments(limit: 1).first?.opener == "agent")
    }

    @Test func reviewPointsEntriesConsumedOpenKeptProvenance() throws {
        let document = root.appendingPathComponent("노트.md")
        try "본문".write(to: document, atomically: true, encoding: .utf8)
        try writeEntry(name: "1-a.json", path: document.path, kind: "review_points", points: [
            TestPoint(heading: nil, quote: "첫 문장", note: nil)
        ])
        try writeEntry(name: "2-b.json", path: document.path, kind: "review_points", points: [
            TestPoint(heading: "결정", quote: "둘째 문장", note: "메모")
        ])
        try writeEntry(name: "3-c.json", path: document.path, kind: "open", points: nil)
        try writeEntry(name: "4-d.json", path: root.appendingPathComponent("다른.md").path, kind: "review_points", points: [])
        makeStore().recordOpen(url: document, text: "본문")
        let rows = try query("SELECT source, kind, quote FROM review_points ORDER BY id")
        #expect(rows.map { [$0[0] ?? "", $0[1] ?? "", $0[2] ?? ""] } == [
            ["agent", "agent", "첫 문장"],
            ["agent", "agent", "둘째 문장"],
        ])
        let openRow = try scalar("SELECT opener, host FROM opens")
        #expect(openRow == ["agent", "claude-code"])
        let files = try FileManager.default.contentsOfDirectory(at: root.appendingPathComponent("queue"), includingPropertiesForKeys: nil)
        #expect(files.map(\.lastPathComponent) == ["4-d.json"])
    }

    @Test func rulePointsForKindsTasksSkipFrontmatterFenceAndContext() throws {
        let document = root.appendingPathComponent("노트.md")
        try "본문".write(to: document, atomically: true, encoding: .utf8)
        let text = """
        ---
        title: 메모
        ---

        ## 결정
        - SQLite를 쓴다

        ### context
        이건 다음이 아니다

        ```
        ## 경고
        코드 안이므로 무시
        ```

        ## Warning
        Caution advised here

        ## 다음
        1. 테스트를 돌린다

        ## 할 일
        - [ ] 우유를 사온다
        - [x] 끝낸 일
        """
        makeStore().recordOpen(url: document, text: text)
        let points = makeStore().reviewPoints(for: document)
        #expect(points.map { [$0.source, $0.kind, $0.quote] } == [
            ["rule", "warning", "Caution advised here"],
            ["rule", "decision", "SQLite를 쓴다"],
            ["rule", "next", "테스트를 돌린다"],
            ["rule", "task", "우유를 사온다"],
        ])
        #expect(points.map(\.heading) == ["Warning", "결정", "다음", "할 일"])
    }

    @Test func agentPointsSuppressRulePoints() throws {
        let document = root.appendingPathComponent("노트.md")
        try "본문".write(to: document, atomically: true, encoding: .utf8)
        try writeEntry(name: "1-a.json", path: document.path, kind: "open", points: [
            TestPoint(heading: nil, quote: "에이전트가 찾은 문장", note: nil)
        ])
        makeStore().recordOpen(url: document, text: "## 경고\n조심")
        let points = makeStore().reviewPoints(for: document)
        #expect(points.map { [$0.source, $0.kind, $0.quote] } == [["agent", "agent", "에이전트가 찾은 문장"]])
    }

    @Test func checkedRulePointNotRegenerated() throws {
        let document = root.appendingPathComponent("노트.md")
        try "본문".write(to: document, atomically: true, encoding: .utf8)
        let store = makeStore()
        store.recordOpen(url: document, text: "## 경고\n첫 경고\n## 결정\n첫 결정")
        let first = store.reviewPoints(for: document)
        #expect(first.count == 2)
        store.checkPoint(id: first[0].id, comment: nil)
        store.recordOpen(url: document, text: "## 경고\n첫 경고\n## 결정\n첫 결정")
        let second = store.reviewPoints(for: document)
        // The checked warning point stays; the unchecked decision point is regenerated.
        #expect(second.map { [$0.kind, $0.checkedAt == nil ? "open" : "checked"] } == [["warning", "checked"], ["decision", "open"]])
    }

    @Test func completeReviewStoresSnapshotAndChecksPoints() throws {
        let document = root.appendingPathComponent("노트.md")
        try "본문".write(to: document, atomically: true, encoding: .utf8)
        let store = makeStore()
        store.recordOpen(url: document, text: "## 경고\n조심")
        store.completeReview(url: document, text: "## 경고\n조심")
        let points = store.reviewPoints(for: document)
        #expect(points.count == 1)
        #expect(points[0].checkedAt != nil)
        #expect(try scalar("SELECT snapshot, completed_at IS NOT NULL FROM review_completions") == ["## 경고\n조심", "1"])
    }

    @Test func changedParagraphsSinceCompletion() throws {
        let document = root.appendingPathComponent("노트.md")
        try "본문".write(to: document, atomically: true, encoding: .utf8)
        let store = makeStore()
        store.recordOpen(url: document, text: "기존 문단")
        store.completeReview(url: document, text: "기존 문단")
        store.recordOpen(url: document, text: "기존 문단\n\n새로 추가된 문단")
        let points = store.reviewPoints(for: document).filter { $0.kind == "changed" && $0.checkedAt == nil }
        #expect(points.map(\.quote) == ["새로 추가된 문단"])
        // Once checked, the changed point is not regenerated on reopen.
        store.checkPoint(id: try #require(points.first).id, comment: nil)
        store.recordOpen(url: document, text: "기존 문단\n\n새로 추가된 문단")
        #expect(store.reviewPoints(for: document).filter { $0.kind == "changed" && $0.checkedAt == nil }.isEmpty)
    }

    @Test func aParagraphEditedAgainBelowItsFirstLineComesBack() throws {
        let document = root.appendingPathComponent("노트.md")
        try "본문".write(to: document, atomically: true, encoding: .utf8)
        let store = makeStore()
        func open() -> [ReviewPoint] { store.reviewPoints(for: document).filter { $0.kind == "changed" && $0.checkedAt == nil } }
        store.recordOpen(url: document, text: "기존 문단")
        store.completeReview(url: document, text: "기존 문단", at: Date(timeIntervalSince1970: 1000))
        store.recordDiskChange(url: document, text: "첫 줄\n1차 수정")
        store.checkPoint(id: try #require(open().first).id, comment: nil, at: Date(timeIntervalSince1970: 2000))
        store.recordDiskChange(url: document, text: "첫 줄\n1차 수정")
        #expect(open().isEmpty)
        // Checked one by one, no 검토 완료 since.
        store.recordDiskChange(url: document, text: "첫 줄\n2차 수정")
        #expect(open().map(\.quote) == ["첫 줄"])
        // Checked by 검토 완료: the next edit, even back to a paragraph checked earlier, is a change again.
        store.completeReview(url: document, text: "첫 줄\n2차 수정", at: Date(timeIntervalSince1970: 3000))
        store.recordDiskChange(url: document, text: "첫 줄\n2차 수정")
        #expect(open().isEmpty)
        store.recordDiskChange(url: document, text: "첫 줄\n1차 수정")
        #expect(open().map(\.quote) == ["첫 줄"])
    }

    @Test func aCheckedChangeStoredWithoutItsParagraphHidesItUntilTheNextCompletion() throws {
        let document = root.appendingPathComponent("노트.md")
        try "본문".write(to: document, atomically: true, encoding: .utf8)
        let store = makeStore()
        func open() -> [ReviewPoint] { store.reviewPoints(for: document).filter { $0.kind == "changed" && $0.checkedAt == nil } }
        store.recordOpen(url: document, text: "기존 문단")
        store.completeReview(url: document, text: "기존 문단", at: Date(timeIntervalSince1970: 1000))
        store.recordDiskChange(url: document, text: "첫 줄\n1차 수정")
        store.checkPoint(id: try #require(open().first).id, comment: nil, at: Date(timeIntervalSince1970: 2000))
        #expect(store.exec("UPDATE review_points SET body = NULL"))
        store.recordDiskChange(url: document, text: "첫 줄\n1차 수정")
        #expect(open().isEmpty)
        store.completeReview(url: document, text: "첫 줄\n1차 수정", at: Date(timeIntervalSince1970: 3000))
        store.recordDiskChange(url: document, text: "첫 줄\n2차 수정")
        #expect(open().map(\.quote) == ["첫 줄"])
    }

    @Test func diskChangeRefreshesChangedPointsWithoutCountingAnOpen() throws {
        let document = root.appendingPathComponent("노트.md")
        try "본문".write(to: document, atomically: true, encoding: .utf8)
        let store = makeStore()
        store.recordOpen(url: document, text: "기존 문단")
        store.completeReview(url: document, text: "기존 문단")
        store.recordDiskChange(url: document, text: "기존 문단\n\n에이전트가 고친 문단")
        let points = store.reviewPoints(for: document).filter { $0.kind == "changed" && $0.checkedAt == nil }
        #expect(points.map(\.quote) == ["에이전트가 고친 문단"])
        #expect(try scalar("SELECT open_count FROM documents") == ["1"])
        #expect(try scalar("SELECT COUNT(*) FROM opens") == ["1"])
        #expect(try scalar("SELECT body FROM document_text") == ["기존 문단\n\n에이전트가 고친 문단"])
    }

    @Test func diskChangeIgnoresAPathMemoryNeverRecorded() throws {
        let document = root.appendingPathComponent("처음.md")
        let store = makeStore()
        store.recordDiskChange(url: document, text: "## 경고\n조심")
        #expect(store.reviewPoints(for: document).isEmpty)
        #expect(try scalar("SELECT COUNT(*) FROM document_text") == ["0"])
    }

    @Test func agentPointsKeepChangedParagraphsButSuppressOtherRules() throws {
        let document = root.appendingPathComponent("노트.md")
        try "본문".write(to: document, atomically: true, encoding: .utf8)
        let base = "기존 문단\n\n## 경고\n조심"
        let store = makeStore()
        store.recordOpen(url: document, text: "기존 문단")
        store.completeReview(url: document, text: base)
        try writeEntry(name: "1-a.json", path: document.path, kind: "open", points: [
            TestPoint(heading: nil, quote: "에이전트가 찾은 문장", note: nil)
        ])
        store.recordOpen(url: document, text: base + "\n\n새로 추가된 문단")
        let open = store.reviewPoints(for: document).filter { $0.checkedAt == nil }
        // The warning rule point stays replaced; the paragraph changed since 검토 완료 is added.
        #expect(open.map { [$0.source, $0.kind, $0.quote] } == [
            ["agent", "agent", "에이전트가 찾은 문장"],
            ["rule", "changed", "새로 추가된 문단"],
        ])
        // Reopening regenerates nothing twice.
        store.recordOpen(url: document, text: base + "\n\n새로 추가된 문단")
        #expect(store.reviewPoints(for: document).filter { $0.checkedAt == nil }.count == 2)
    }

    @Test func changedParagraphOverlappingAnAgentQuoteIsNotAddedTwice() throws {
        let document = root.appendingPathComponent("노트.md")
        try "본문".write(to: document, atomically: true, encoding: .utf8)
        let store = makeStore()
        store.recordOpen(url: document, text: "기존 문단")
        store.completeReview(url: document, text: "기존 문단")
        try writeEntry(name: "1-a.json", path: document.path, kind: "open", points: [
            TestPoint(heading: nil, quote: "겹치는 문단입니다.", note: nil)
        ])
        store.recordOpen(url: document, text: "기존 문단\n\n겹치는 **문단**입니다. 뒤 문장.\n\n겹치지 않는 문단")
        let open = store.reviewPoints(for: document).filter { $0.checkedAt == nil }
        #expect(open.map { [$0.source, $0.quote] } == [["agent", "겹치는 문단입니다."], ["rule", "겹치지 않는 문단"]])
    }

    @Test func changedPointsFillOnlyTheSlotsAgentPointsLeaveUnderTheCap() throws {
        let document = root.appendingPathComponent("노트.md")
        try "본문".write(to: document, atomically: true, encoding: .utf8)
        let store = makeStore()
        store.recordOpen(url: document, text: "기존 문단")
        store.completeReview(url: document, text: "기존 문단")
        try writeEntry(name: "1-a.json", path: document.path, kind: "open", points: (1...18).map {
            TestPoint(heading: nil, quote: "에이전트 문장 \($0)", note: nil)
        })
        let changed = (1...5).map { "바뀐 문단 \($0)" }.joined(separator: "\n\n")
        store.recordOpen(url: document, text: "기존 문단\n\n" + changed)
        let open = store.reviewPoints(for: document).filter { $0.checkedAt == nil }
        #expect(open.count == 20)
        #expect(open.filter { $0.source == "agent" }.count == 18)
        #expect(open.filter { $0.kind == "changed" }.map(\.quote) == ["바뀐 문단 1", "바뀐 문단 2"])
    }

    @Test func completionChecksRemainingPointsAsBulkAndIndividualChecksStayTheirOwn() throws {
        let document = root.appendingPathComponent("노트.md")
        try "본문".write(to: document, atomically: true, encoding: .utf8)
        let store = makeStore()
        store.recordOpen(url: document, text: "## 경고\n조심\n## 결정\n선택")
        let points = store.reviewPoints(for: document)
        #expect(points.map(\.kind) == ["warning", "decision"])
        store.checkPoint(id: points[0].id, comment: "봤음", at: Date(timeIntervalSince1970: 100))
        store.completeReview(url: document, text: "## 경고\n조심\n## 결정\n선택", at: Date(timeIntervalSince1970: 1000))
        #expect(try query("SELECT kind, checked_by FROM review_points ORDER BY id") == [["warning", "user"], ["decision", "completion"]])

        // Commenting on a bulk-checked point makes it the person's own check without moving its time.
        let bulkTime = try scalar("SELECT checked_at FROM review_points WHERE id = \(points[1].id)")
        store.checkPoint(id: points[1].id, comment: "나중에 확인", at: Date(timeIntervalSince1970: 2000))
        #expect(try scalar("SELECT checked_by, checked_at, comment FROM review_points WHERE id = \(points[1].id)") == ["user", bulkTime[0], "나중에 확인"])

        store.uncheckPoint(id: points[1].id)
        #expect(try scalar("SELECT checked_at IS NULL, checked_by IS NULL FROM review_points WHERE id = \(points[1].id)") == ["1", "1"])
    }

    @Test func checkPointStoresComment() throws {
        let document = root.appendingPathComponent("노트.md")
        try "본문".write(to: document, atomically: true, encoding: .utf8)
        let store = makeStore()
        store.recordOpen(url: document, text: "## 경고\n조심")
        let point = try #require(store.reviewPoints(for: document).first)
        store.checkPoint(id: point.id, comment: "확인함")
        let checked = try #require(store.reviewPoints(for: document).first)
        #expect(checked.checkedAt != nil)
        #expect(checked.comment == "확인함")
    }

    @Test func rulePointsCappedAtTwentyInPriorityOrder() throws {
        let document = root.appendingPathComponent("노트.md")
        try "본문".write(to: document, atomically: true, encoding: .utf8)
        let tasks = (1...25).map { "- [ ] 항목 \($0)" }.joined(separator: "\n")
        makeStore().recordOpen(url: document, text: "## 경고\n조심\n## 할 일\n\(tasks)")
        let points = makeStore().reviewPoints(for: document)
        #expect(points.count == 20)
        #expect(points[0].kind == "warning")
        #expect(points.dropFirst().allSatisfy { $0.kind == "task" })
        #expect(points[1].quote == "항목 1")
    }

    @Test func firstOpenCreatesDocumentAsUser() throws {
        let document = root.appendingPathComponent("노트.md")
        try "본문".write(to: document, atomically: true, encoding: .utf8)
        makeStore().recordOpen(url: document, text: "본문")
        let row = try scalar("SELECT title, open_count, (SELECT opener FROM opens), (SELECT body FROM document_text) FROM documents")
        #expect(row == ["노트", "1", "user", "본문"])
    }

    @Test func secondOpenBumpsCountAndReplacesBody() throws {
        let document = root.appendingPathComponent("노트.md")
        try "첫".write(to: document, atomically: true, encoding: .utf8)
        let store = makeStore()
        store.recordOpen(url: document, text: "첫")
        store.recordOpen(url: document, text: "둘째 본문")
        let row = try scalar("SELECT open_count, (SELECT body FROM document_text), (SELECT count(*) FROM documents) FROM documents")
        #expect(row == ["2", "둘째 본문", "1"])
    }

    @Test func matchingQueueEntryMakesAgentOpenAndIsDeleted() throws {
        let document = root.appendingPathComponent("노트.md")
        try "본문".write(to: document, atomically: true, encoding: .utf8)
        try writeQueueEntry(name: "1-a.json", path: document.path)
        makeStore().recordOpen(url: document, text: "본문")
        let row = try scalar("SELECT opener, project, host, agent, session FROM opens")
        #expect(row == ["agent", "proj", "claude-code", "omp", "s1"])
        let queueFiles = try FileManager.default.contentsOfDirectory(at: root.appendingPathComponent("queue"), includingPropertiesForKeys: nil)
        #expect(queueFiles.isEmpty)
    }

    @Test func nonMatchingFreshEntryStays() throws {
        let document = root.appendingPathComponent("노트.md")
        let other = root.appendingPathComponent("다른.md")
        try "본문".write(to: document, atomically: true, encoding: .utf8)
        try writeQueueEntry(name: "1-a.json", path: other.path)
        makeStore().recordOpen(url: document, text: "본문")
        let files = try FileManager.default.contentsOfDirectory(at: root.appendingPathComponent("queue"), includingPropertiesForKeys: nil)
        #expect(files.map(\.lastPathComponent) == ["1-a.json"])
    }

    @Test func staleAndUnparseableEntriesAreDeletedTmpIsIgnored() throws {
        let document = root.appendingPathComponent("노트.md")
        try "본문".write(to: document, atomically: true, encoding: .utf8)
        try writeQueueEntry(name: "1-stale.json", path: document.path, age: 601)
        try writeQueueEntry(name: "2-bad.json", path: document.path, body: "{not json")
        try writeQueueEntry(name: "3-kept.json.tmp", path: document.path, body: "{}")
        makeStore().recordOpen(url: document, text: "본문")
        let files = try FileManager.default.contentsOfDirectory(at: root.appendingPathComponent("queue"), includingPropertiesForKeys: nil)
        #expect(files.map(\.lastPathComponent) == ["3-kept.json.tmp"])
    }

    @Test func symlinkedPathRecordsUnderResolvedPath() throws {
        let real = root.appendingPathComponent("실제")
        try FileManager.default.createDirectory(at: real, withIntermediateDirectories: true)
        let document = real.appendingPathComponent("노트.md")
        try "본문".write(to: document, atomically: true, encoding: .utf8)
        let link = root.appendingPathComponent("링크")
        try FileManager.default.createSymbolicLink(at: link, withDestinationURL: real)
        try writeQueueEntry(name: "1-a.json", path: document.standardizedFileURL.resolvingSymlinksInPath().path)
        makeStore().recordOpen(url: link.appendingPathComponent("노트.md"), text: "본문")
        let row = try scalar("SELECT path, (SELECT opener FROM opens) FROM documents")
        #expect(row == [document.standardizedFileURL.resolvingSymlinksInPath().path, "agent"])
    }

    @Test func textlessOpenReordersRecentsAndKeepsIndexedBody() throws {
        let document = root.appendingPathComponent("노트.md")
        try "본문".write(to: document, atomically: true, encoding: .utf8)
        let other = root.appendingPathComponent("다른.md")
        try "다른 본문".write(to: other, atomically: true, encoding: .utf8)
        let store = makeStore()
        store.recordOpen(url: document, text: "본문", at: Date(timeIntervalSince1970: 1))
        store.recordOpen(url: other, text: "다른 본문", at: Date(timeIntervalSince1970: 2))

        // A load failed after the open: the request still counts and moves to the top.
        store.recordOpen(url: document, text: nil, at: Date(timeIntervalSince1970: 3))

        // The earlier indexed body survives the textless re-open.
        let bodies = try query("SELECT path, body FROM document_text")
        let noteBody = bodies.first { ($0[0] ?? "").hasSuffix("노트.md") }?[1]
        #expect(noteBody == "본문")
        let row = try scalar("SELECT open_count FROM documents WHERE path LIKE '%노트.md'")
        #expect(row == ["2"])
        #expect(store.recentDocuments(limit: 8).map(\.title) == ["노트", "다른"])
    }

    @Test func textlessFirstOpenRecordsDocumentWithoutIndexedBody() throws {
        let document = root.appendingPathComponent("구름.md")
        try "# 구름\n".write(to: document, atomically: true, encoding: .utf8)
        makeStore().recordOpen(url: document, text: nil)
        let row = try scalar("SELECT (SELECT count(*) FROM document_text), open_count FROM documents")
        #expect(row == ["0", "1"])
        #expect(makeStore().recentDocuments(limit: 8).map(\.title) == ["구름"])
    }
}

private enum SQLiteCheck {
    static func __check(_ code: Int32) throws {
        #expect(code == SQLITE_OK)
        if code != SQLITE_OK { throw MemoryStoreTestError() }
    }

    struct MemoryStoreTestError: Error {}
}
