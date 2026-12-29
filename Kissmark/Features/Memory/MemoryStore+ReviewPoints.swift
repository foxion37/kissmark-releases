import Foundation
import os
import SQLite3

extension MemoryStore {
    func completeReview(url: URL, text: String, at: Date = .now) {
        guard db != nil else { return }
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

                // 검토 완료 acknowledges the text on screen: the next open compares against it.
                try upsertSeen(path: path, text: text, at: at)
            }
        } catch {
            logger.error("memory: completeReview failed: \(error.localizedDescription, privacy: .private)")
        }
    }

    func checkPoint(id: Int64, comment: String?, at: Date = .now) {
        guard db != nil else { return }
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
            logger.error("memory: checkPoint failed: \(error.localizedDescription, privacy: .private)")
        }
    }

    func reviewPoints(for url: URL) -> [ReviewPoint] {
        guard db != nil else { return [] }
        do {
            return try query("SELECT id, source, kind, heading, quote, note, checked_at, comment, created_at FROM review_points WHERE path = ? ORDER BY created_at, id") {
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
                    comment: row[7],
                    createdAt: Date(timeIntervalSince1970: row[8].flatMap { Double($0) } ?? 0)
                )
            }
        } catch {
            logger.error("memory: reviewPoints failed: \(error.localizedDescription, privacy: .private)")
            return []
        }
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
            logger.error("memory: uncheckPoint failed: \(error.localizedDescription, privacy: .private)")
        }
    }

    func reviewCompletion(for url: URL) -> Date? {
        guard db != nil else { return nil }
        let rows = try? query("SELECT completed_at FROM review_completions WHERE path = ?") {
            self.bind($0, 1, self.normalize(url))
        }
        return rows?.first?.first.flatMap { $0 }.flatMap { Double($0) }.map { Date(timeIntervalSince1970: $0) }
    }
}
