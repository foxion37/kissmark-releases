import Foundation
#if os(macOS)
import KissmarkConnections
#endif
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
            logger.error("memory: addUserPoint failed: \(error.localizedDescription, privacy: .private)")
            throw error
        }
    }

    /// Deletes a point only when the reader added it (`source` 'user'); any other id is ignored.
    /// The replies to it (ADR 0028) go with it.
    func removeUserPoint(id: Int64) {
        guard db != nil else { return }
        do {
            #if os(macOS)
            let point = try query("SELECT path, created_at FROM review_points WHERE id = ? AND source = 'user'") {
                sqlite3_bind_int64($0, 1, id)
            }.first
            #endif
            try run {
                let statement = try prepare("DELETE FROM review_points WHERE id = ? AND source = 'user'")
                defer { sqlite3_finalize(statement) }
                sqlite3_bind_int64(statement, 1, id)
                try step(statement)
            }
            // Only the Mac has an MCP helper that writes replies.
            #if os(macOS)
            if let point, let path = point[0], let createdAt = point[1].flatMap(Double.init) {
                try ReviewReply.delete(store: replyStore, path: path,
                                       point: id, pointCreatedAt: createdAt)
            }
            #endif
        } catch {
            logger.error("memory: removeUserPoint failed: \(error.localizedDescription, privacy: .private)")
        }
    }

    #if os(macOS)
    // MARK: - Replies (ADR 0028)

    private var replyStore: URL { queueDirectory.deletingLastPathComponent() }

    /// Every reply under the Document's comments, oldest first; nil when they could not be read.
    func reviewReplies(for url: URL) -> [ReviewReply]? {
        do {
            return try ReviewReply.entries(store: replyStore, path: normalize(url))
        } catch {
            logger.error("memory: reviewReplies failed: \(error.localizedDescription, privacy: .private)")
            return nil
        }
    }

    /// Changes when a reply arrives or goes; cheap enough to ask every second.
    func repliesVersion(for url: URL) -> Date? {
        ReviewReply.folderVersion(store: replyStore, path: normalize(url))
    }

    /// Whether an agent waits for the review of this Document right now.
    func isAgentWaiting(for url: URL) -> Bool {
        ReviewWaitMarker.isWaiting(store: replyStore, path: normalize(url))
    }

    /// The reader resolves or reopens a comment: one `user` entry, unless it is in that state already.
    func setResolved(url: URL, id: Int64, resolved: Bool) {
        guard let point = reviewPoints(for: url).first(where: { $0.id == id }),
              point.source == "user" || point.comment?.isEmpty == false else { return }
        let createdAt = point.createdAt.timeIntervalSince1970
        do {
            let path = normalize(url)
            let replies = try ReviewReply.entries(store: replyStore, path: path)
                .filter { $0.belongs(to: id, createdAt: createdAt) }
            guard ReviewReply.isResolved(replies, comment: point.comment) != resolved else { return }
            try ReviewReply(path: path, point: id, pointCreatedAt: createdAt, author: .user, agent: nil, body: nil,
                            resolved: resolved, comment: point.comment,
                            createdAt: ReviewReply.nextTime(after: replies)).append(store: replyStore)
        } catch {
            logger.error("memory: setResolved failed: \(error.localizedDescription, privacy: .private)")
        }
    }
    #endif
}
