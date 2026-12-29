import Foundation
import os
import SQLite3

extension MemoryStore {
    func query(_ sql: String, bind: (OpaquePointer?) -> Void = { _ in }) throws -> [[String?]] {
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

    func bind(_ statement: OpaquePointer?, _ index: Int32, _ value: String?) {
        if let value {
            sqlite3_bind_text(statement, index, value, -1, unsafeBitCast(-1, to: sqlite3_destructor_type.self))
        } else {
            sqlite3_bind_null(statement, index)
        }
    }

    // MARK: - SQLite plumbing

    func normalize(_ url: URL) -> String { Self.normalizedPath(url) }

    static func normalizedPath(_ url: URL) -> String {
        // NFC: symlink resolution can return decomposed Hangul; the helper normalizes the same way.
        url.standardizedFileURL.resolvingSymlinksInPath().path.precomposedStringWithCanonicalMapping
    }

    @discardableResult
    func exec(_ sql: String) -> Bool {
        var error: UnsafeMutablePointer<CChar>?
        guard sqlite3_exec(db, sql, nil, nil, &error) == SQLITE_OK else {
            let message = error.map { String(cString: $0) } ?? "unknown"
            sqlite3_free(error)
            logger.error("memory: schema failed: \(message, privacy: .private)")
            return false
        }
        return true
    }

    func prepare(_ sql: String) throws -> OpaquePointer? {
        var statement: OpaquePointer?
        guard sqlite3_prepare_v2(db, sql, -1, &statement, nil) == SQLITE_OK else {
            throw MemoryStoreError(sqlite3_errmsg(db).map(String.init(cString:)) ?? "prepare failed")
        }
        return statement
    }

    func step(_ statement: OpaquePointer?) throws {
        guard sqlite3_step(statement) == SQLITE_DONE else {
            throw MemoryStoreError(sqlite3_errmsg(db).map(String.init(cString:)) ?? "step failed")
        }
    }

    func run(_ body: () throws -> Void) throws {
        exec("BEGIN IMMEDIATE TRANSACTION")
        do {
            try body()
            exec("COMMIT")
        } catch {
            exec("ROLLBACK")
            throw error
        }
    }

    struct MemoryStoreError: Error, LocalizedError {
        let message: String
        init(_ message: String?) { self.message = message ?? "unknown" }
        var errorDescription: String? { message }
    }
}
