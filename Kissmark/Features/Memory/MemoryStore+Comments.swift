import Foundation
import os
import SQLite3

extension MemoryStore {
    // MARK: - 내 코멘트 (reader comments on selected text)

    static let userPointLimit = 50
    static let userQuoteLimit = 500
    static let userCommentLimit = 2000

    /// Stores a reader comment as an already-checked point (`source`/`kind` 'user', `checked_by`
    /// 'user'). Throws for an empty quote or when the Document already holds `userPointLimit` of
    /// them. User points never count toward the agent cap and rule regeneration never deletes them.
    func addUserPoint(url: URL, quote: String, comment: String?, heading: String?, at: Date = .now) throws {
        guard db != nil else { throw MemoryStoreError("memory unavailable") }
        let quote = String(quote.trimmingCharacters(in: .whitespacesAndNewlines).prefix(Self.userQuoteLimit))
        let comment = String((comment ?? "").trimmingCharacters(in: .whitespacesAndNewlines).prefix(Self.userCommentLimit))
        let heading = heading?.trimmingCharacters(in: .whitespacesAndNewlines)
        do {
            guard !quote.isEmpty else { throw MemoryStoreError("empty quote") }
            let path = normalize(url)
            try run {
                let count = try query("SELECT count(*) FROM review_points WHERE path = ? AND source = 'user'") {
                    self.bind($0, 1, path)
                }.first?.first.flatMap { $0 }.flatMap { Int($0) } ?? 0
                guard count < Self.userPointLimit else { throw MemoryStoreError("too many user points") }
                let statement = try prepare("INSERT INTO review_points (path, source, kind, heading, quote, note, created_at, checked_at, comment, checked_by) VALUES (?, 'user', 'user', ?, ?, NULL, ?, ?, ?, 'user')")
                defer { sqlite3_finalize(statement) }
                bind(statement, 1, path)
                bind(statement, 2, heading?.isEmpty == false ? heading : nil)
                bind(statement, 3, quote)
                sqlite3_bind_double(statement, 4, at.timeIntervalSince1970)
                sqlite3_bind_double(statement, 5, at.timeIntervalSince1970)
                bind(statement, 6, comment.isEmpty ? nil : comment)
                try step(statement)
            }
        } catch {
            logger.error("memory: addUserPoint failed: \(error.localizedDescription, privacy: .public)")
            throw error
        }
    }

    /// Deletes a point only when the reader added it (`source` 'user'); any other id is ignored.
    func removeUserPoint(id: Int64) {
        guard db != nil else { return }
        do {
            try run {
                let statement = try prepare("DELETE FROM review_points WHERE id = ? AND source = 'user'")
                defer { sqlite3_finalize(statement) }
                sqlite3_bind_int64(statement, 1, id)
                try step(statement)
            }
        } catch {
            logger.error("memory: removeUserPoint failed: \(error.localizedDescription, privacy: .public)")
        }
    }
}
