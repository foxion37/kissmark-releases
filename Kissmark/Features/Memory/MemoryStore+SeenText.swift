import Foundation
import os
import SQLite3

extension MemoryStore {
    // MARK: - Seen text (지난번 본 뒤 바뀐 곳)

    /// The full text the reader last acknowledged for this Document, or `nil` when none is stored.
    func seenText(for url: URL) -> String? {
        guard db != nil else { return nil }
        let rows = try? query("SELECT text FROM document_seen WHERE path = ?") {
            self.bind($0, 1, self.normalize(url))
        }
        return rows?.first?.first ?? nil
    }

    /// Stores `text` as what the reader last saw; an identical stored text is left untouched.
    func recordSeen(url: URL, text: String, at: Date = .now) {
        guard db != nil else { return }
        do {
            let path = normalize(url)
            try run { try upsertSeen(path: path, text: text, at: at) }
        } catch {
            logger.error("memory: recordSeen failed: \(error.localizedDescription, privacy: .private)")
        }
    }

    /// Carries the seen text along when the open Document is renamed inside Kissmark.
    func migrateSeen(from oldURL: URL, to newURL: URL) {
        guard db != nil else { return }
        let oldPath = normalize(oldURL)
        let newPath = normalize(newURL)
        guard oldPath != newPath else { return }
        do {
            try run {
                let statement = try prepare("UPDATE OR REPLACE document_seen SET path = ? WHERE path = ?")
                defer { sqlite3_finalize(statement) }
                bind(statement, 1, newPath)
                bind(statement, 2, oldPath)
                try step(statement)
            }
        } catch {
            logger.error("memory: migrateSeen failed: \(error.localizedDescription, privacy: .private)")
        }
    }

    func upsertSeen(path: String, text: String, at: Date) throws {
        let statement = try prepare("INSERT INTO document_seen (path, text, seen_at) VALUES (?, ?, ?) ON CONFLICT(path) DO UPDATE SET text = excluded.text, seen_at = excluded.seen_at WHERE document_seen.text IS NOT excluded.text")
        defer { sqlite3_finalize(statement) }
        bind(statement, 1, path)
        bind(statement, 2, text)
        sqlite3_bind_double(statement, 3, at.timeIntervalSince1970)
        try step(statement)
    }
}
