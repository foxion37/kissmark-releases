// SQLite helpers for reading the app's memory store from kissmark-mcp.
import Foundation
import SQLite3

/// `%`-escapes a LIKE pattern and wraps it for a substring match.
func likePattern(_ query: String) -> String {
    let escaped = query
        .replacingOccurrences(of: "\\", with: "\\\\")
        .replacingOccurrences(of: "%", with: "\\%")
        .replacingOccurrences(of: "_", with: "\\_")
    return "%\(escaped)%"
}

/// Opens the app's memory store for reading. Read-write handle, query-only: a SQLITE_OPEN_READONLY
/// handle cannot open a WAL store whose -shm is missing (restored or copied stores). query_only
/// still guarantees this process never changes data; the app stays the only writer. The busy
/// timeout rides out the app's own writes and checkpoints instead of failing at once.
func openMemoryDatabase(_ dbPath: String) throws -> OpaquePointer {
    var db: OpaquePointer?
    guard sqlite3_open_v2(dbPath, &db, SQLITE_OPEN_READWRITE, nil) == SQLITE_OK, let db,
          sqlite3_busy_timeout(db, 2000) == SQLITE_OK,
          sqlite3_exec(db, "PRAGMA query_only = ON", nil, nil, nil) == SQLITE_OK else {
        sqlite3_close(db)
        throw ToolError.message("Could not open memory database: \(dbPath)")
    }
    return db
}

/// The error for a step that ended in neither a row nor done (busy, I/O, corruption), so a
/// failed read is never reported as "no data".
func stepFailure(_ db: OpaquePointer, _ code: Int32) -> ToolError {
    ToolError.message("Could not read memory database (code \(code)): \(String(cString: sqlite3_errmsg(db)))")
}

/// Up to 160 characters of body around the first (case-insensitive) match.
func snippet(body: String, query: String) -> String {
    guard let range = body.range(of: query, options: .caseInsensitive) else {
        return String(body.prefix(160))
    }
    let offset = body.distance(from: body.startIndex, to: range.lowerBound)
    let start = body.index(body.startIndex, offsetBy: max(0, offset - 48), limitedBy: body.endIndex) ?? body.endIndex
    let end = body.index(start, offsetBy: 160, limitedBy: body.endIndex) ?? body.endIndex
    return String(body[start..<end])
}
