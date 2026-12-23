// kissmark-mcp: stdio MCP server that lets an agent show a Markdown Document in
// Kissmark (ADR 0026) and list/search the app's document memory (ADR 0028).
// Newline-delimited JSON-RPC 2.0 on stdin/stdout.
// The file is handed over through LaunchServices (`open -b`), which also gives the
// sandboxed app access to that one file, exactly like a Finder double-click.
import Foundation
import KissmarkConnections
import SQLite3

let processEnvironment = ProcessInfo.processInfo.environment
if let code = DiscoveryServiceSetup.run(arguments: CommandLine.arguments, environment: processEnvironment)
    ?? ClientInstallation.run(arguments: CommandLine.arguments, environment: processEnvironment) {
    exit(code)
}

/// `KISSMARK_BUNDLE_ID` targets a differently stamped build (e.g. a local dev copy).
let bundleID = ProcessInfo.processInfo.environment["KISSMARK_BUNDLE_ID"] ?? "com.singandmong.kissmark"
let markdownExtensions: Set<String> = ["md", "markdown"]
/// `KISSMARK_STORE_DIR` overrides the whole store directory (tests, dev builds).
let storeOverride = ProcessInfo.processInfo.environment["KISSMARK_STORE_DIR"]
/// `host` provenance, captured from `initialize` `clientInfo.name`.
var clientHost: String?

private let SQLITE_TRANSIENT = unsafeBitCast(-1, to: sqlite3_destructor_type.self)

/// Schema of one review point, shared by `open_document` and `add_review_points`.
let reviewPointSchema: [String: Any] = [
    "type": "object",
    "properties": [
        "heading": ["type": "string", "description": "Heading the point belongs under."],
        "quote": ["type": "string", "description": "Exact sentence from the document (1-500 characters)."],
        "note": ["type": "string", "description": "Why the user should check this."]
    ],
    "required": ["quote"]
]

let openDocumentTool: [String: Any] = [
    "name": "open_document",
    "description": "Show a Markdown file in the Kissmark window. Use it to put an agent-written "
        + "document (plan, report, review) in front of the user.",
    "inputSchema": [
        "type": "object",
        "properties": [
            "path": [
                "type": "string",
                "description": "Path to a .md or .markdown file; relative paths resolve against the server's working directory."
            ],
            "project": [
                "type": "string",
                "description": "Project the open belongs to; defaults to the git root of the server's working directory."
            ],
            "agent": [
                "type": "string",
                "description": "Name of the calling agent, recorded as provenance."
            ],
            "session": [
                "type": "string",
                "description": "Session identifier, recorded as provenance."
            ],
            "points": [
                "type": "array",
                "description": "Up to 20 review points for the user to check. Each point: {heading?, quote, note?}; quote is an exact sentence from the document (max 500 characters).",
                "items": reviewPointSchema
            ]
        ],
        "required": ["path"]
    ]
]

let recentDocumentsTool: [String: Any] = [
    "name": "recent_documents",
    "description": "List documents Kissmark opened recently, newest first, one entry per path.",
    "inputSchema": [
        "type": "object",
        "properties": [
            "limit": [
                "type": "integer",
                "description": "Maximum number of documents (1-100, default 20)."
            ],
            "project": [
                "type": "string",
                "description": "Keep only documents with an open under this project."
            ],
            "agent": [
                "type": "string",
                "description": "Keep only documents with an open whose agent or host equals this."
            ]
        ]
    ]
]

let searchDocumentsTool: [String: Any] = [
    "name": "search_documents",
    "description": "Search document titles and bodies (case-insensitive for ASCII), newest first.",
    "inputSchema": [
        "type": "object",
        "properties": [
            "query": [
                "type": "string",
                "description": "Text to look for in titles and bodies."
            ],
            "limit": [
                "type": "integer",
                "description": "Maximum number of documents (1-100, default 20)."
            ],
            "project": [
                "type": "string",
                "description": "Keep only documents with an open under this project."
            ],
            "agent": [
                "type": "string",
                "description": "Keep only documents with an open whose agent or host equals this."
            ]
        ],
        "required": ["query"]
    ]
]

let addReviewPointsTool: [String: Any] = [
    "name": "add_review_points",
    "description": "Queue review points for a Markdown document and open it in Kissmark, where the user can check them.",
    "inputSchema": [
        "type": "object",
        "properties": [
            "path": [
                "type": "string",
                "description": "Path to a .md or .markdown file; relative paths resolve against the server's working directory."
            ],
            "points": [
                "type": "array",
                "description": "Up to 20 review points. Each point: {heading?, quote, note?}; quote is an exact sentence from the document (max 500 characters).",
                "items": reviewPointSchema
            ],
            "agent": [
                "type": "string",
                "description": "Name of the calling agent, recorded as provenance."
            ],
            "session": [
                "type": "string",
                "description": "Session identifier, recorded as provenance."
            ]
        ],
        "required": ["path", "points"]
    ]
]

let reviewStatusTool: [String: Any] = [
    "name": "review_status",
    "description": "Report the review state of a document: completion time and its review points in creation order. "
        + "A point's checked_at is null while it is unchecked. checked_by is \"user\" when the person checked that point "
        + "themselves (possibly with a comment) and \"completion\" when pressing Review complete checked it as one of the "
        + "remaining points, which does not show they looked at it individually. "
        + "Points with source \"user\" are ones the person added by selecting text in the document: quote is the "
        + "selected text and comment is their remark. "
        + "replies lists the answers to a point, oldest first (author is \"agent\" or \"user\"), and resolved says whether "
        + "it has been handled; the person can reopen it. unresolved_comments counts the points you can answer with "
        + "reply_to_comment that are not resolved. Read-only.",
    "inputSchema": [
        "type": "object",
        "properties": [
            "path": [
                "type": "string",
                "description": "Path of the document; relative paths resolve against the server's working directory."
            ]
        ],
        "required": ["path"]
    ]
]

let reviewWaitTimeoutRange = 1...3600
let reviewWaitDefaultTimeout = 600

let waitForReviewTool: [String: Any] = [
    "name": "wait_for_review",
    "description": "Wait until the person finishes reviewing a document in Kissmark, then return its review state: "
        + "the same report as review_status plus \"event\". Call it after open_document or add_review_points when you "
        + "should continue once the review is done, instead of polling review_status. event is \"completed\" when they "
        + "pressed Review complete after this call started, \"changed\" (only with until \"any_change\") when they checked, "
        + "unchecked, commented on or reopened a point (never for an agent's reply), and \"timeout\" when timeout_seconds passed first; call it again to keep "
        + "waiting. Answer the comments counted in unresolved_comments with reply_to_comment. Read-only.",
    "inputSchema": [
        "type": "object",
        "properties": [
            "path": [
                "type": "string",
                "description": "Path of the document; relative paths resolve against the server's working directory."
            ],
            "timeout_seconds": [
                "type": "integer",
                "description": "How long to wait before returning with event \"timeout\" (\(reviewWaitTimeoutRange.lowerBound)-\(reviewWaitTimeoutRange.upperBound), default \(reviewWaitDefaultTimeout))."
            ],
            "until": [
                "type": "string",
                "enum": ["completed", "any_change"],
                "description": "\"completed\" (default) returns when the person presses Review complete; \"any_change\" also returns when they check, uncheck, comment on or reopen a point."
            ]
        ],
        "required": ["path"]
    ]
]

let replyToCommentTool: [String: Any] = [
    "name": "reply_to_comment",
    "description": "Answer a comment the person left on a document in Kissmark: a point from review_status that has a "
        + "comment or has source \"user\". Set resolved to true when the comment has been handled; the person can reopen "
        + "it. Does not open or focus the app.",
    "inputSchema": [
        "type": "object",
        "properties": [
            "path": [
                "type": "string",
                "description": "Path of the document; relative paths resolve against the server's working directory."
            ],
            "point_id": [
                "type": "integer",
                "description": "The id of the point, from review_status."
            ],
            "body": [
                "type": "string",
                "description": "The answer (1-\(replyBodyLimit) characters)."
            ],
            "agent": [
                "type": "string",
                "description": "Name of the calling agent, shown with the answer (max \(replyAgentLimit) characters)."
            ],
            "resolved": [
                "type": "boolean",
                "description": "true when the comment has been handled, false to reopen it; omit to leave it as it is."
            ]
        ],
        "required": ["path", "point_id", "body"]
    ]
]

func storeDirectory() -> URL {
    if let override = storeOverride, !override.isEmpty {
        return URL(fileURLWithPath: override, isDirectory: true)
    }
    return FileManager.default.homeDirectoryForCurrentUser
        .appendingPathComponent("Library/Containers/\(bundleID)/Data/Library/Application Support/Kissmark",
                                isDirectory: true)
}

/// Writes the provenance queue entry the app consumes when it opens the file.
func writeQueueEntry(path: String, project: String?, agent: String?, session: String?,
                     kind: String = "open", points: [[String: Any]]? = nil) throws -> URL {
    let queue = storeDirectory().appendingPathComponent("queue", isDirectory: true)
    try FileManager.default.createDirectory(at: queue, withIntermediateDirectories: true)
    let name = "\(Int64(Date().timeIntervalSince1970 * 1000))-\(UUID().uuidString).json"
    var body: [String: Any] = [
        "version": 1,
        "kind": kind,
        "path": path,
        "requested_at": Date().timeIntervalSince1970,
        "project": jsonValue(project),
        "host": jsonValue(clientHost),
        "agent": jsonValue(agent),
        "session": jsonValue(session)
    ]
    if let points { body["points"] = points }
    let data = try JSONSerialization.data(withJSONObject: body, options: [.withoutEscapingSlashes])
    try data.write(to: queue.appendingPathComponent(name + ".tmp"))
    let target = queue.appendingPathComponent(name)
    try FileManager.default.moveItem(at: queue.appendingPathComponent(name + ".tmp"), to: target)
    return target
}

/// Resolves the path and checks it is an openable Markdown file.
func validatedMarkdownPath(_ rawPath: String) throws -> String {
    let path = normalizedPath(rawPath)
    var isDirectory: ObjCBool = false
    guard FileManager.default.fileExists(atPath: path, isDirectory: &isDirectory) else {
        throw ToolError.message("File not found: \(path)")
    }
    guard !isDirectory.boolValue, markdownExtensions.contains(URL(fileURLWithPath: path).pathExtension.lowercased()) else {
        throw ToolError.message("Not a Markdown file (.md or .markdown): \(path)")
    }
    return path
}

/// How long `/usr/bin/open` may take before the call fails instead of hanging.
let launchTimeout: TimeInterval = 15

/// Asks LaunchServices to open the file in Kissmark; throws when that fails.
func launchInKissmark(path: String) throws {
    let process = Process()
    process.executableURL = URL(fileURLWithPath: "/usr/bin/open")
    process.arguments = ["-b", bundleID, path]
    let stderr = Pipe()
    process.standardError = stderr
    process.standardOutput = FileHandle.nullDevice
    // `open` normally returns at once; a stalled LaunchServices must not hang this server, which
    // answers every request (and the app's presence pings) from one thread.
    let exited = DispatchSemaphore(value: 0)
    process.terminationHandler = { _ in exited.signal() }
    do {
        try process.run()
    } catch {
        throw ToolError.message("Could not launch /usr/bin/open: \(error)")
    }
    guard exited.wait(timeout: .now() + launchTimeout) == .success else {
        process.terminate()
        throw ToolError.message("Kissmark did not respond within \(Int(launchTimeout)) seconds. Is it busy or stuck?")
    }
    guard process.terminationStatus == 0 else {
        let detail = String(decoding: stderr.fileHandleForReading.readDataToEndOfFile(), as: UTF8.self)
            .trimmingCharacters(in: .whitespacesAndNewlines)
        throw ToolError.message("Kissmark could not open the file (is Kissmark installed?): \(detail)")
    }
}

let noPointsNudge = " No review points were given. Read the document and call add_review_points with up to 5 points "
    + "({heading, quote, note}) the user should check; quote must be an exact sentence from the document."

/// Resolves and checks the path, records provenance, then asks LaunchServices to open it.
func openDocument(_ rawPath: String, project: String?, agent: String?, session: String?,
                  points: [[String: Any]]?) throws -> String {
    let path = try validatedMarkdownPath(rawPath)
    let entry = try writeQueueEntry(path: path,
                                    project: project ?? derivedProject(),
                                    agent: agent,
                                    session: session,
                                    points: points)
    do {
        try launchInKissmark(path: path)
    } catch {
        try? FileManager.default.removeItem(at: entry)
        throw error
    }
    return "Opened \(path) in Kissmark." + (points == nil ? noPointsNudge : "")
}

/// Queues review points and opens the document so the app ingests them.
func addReviewPoints(_ rawPath: String, points: [[String: Any]], agent: String?, session: String?) throws -> String {
    let path = try validatedMarkdownPath(rawPath)
    let entry = try writeQueueEntry(path: path,
                                    project: nil,
                                    agent: agent,
                                    session: session,
                                    kind: "review_points",
                                    points: points)
    do {
        try launchInKissmark(path: path)
    } catch {
        try? FileManager.default.removeItem(at: entry)
        throw error
    }
    return "Queued \(points.count) review point(s) for \(path); Kissmark ingests them on the open. "
        + "To continue once the user finishes the review, call wait_for_review."
}

let documentColumns = "d.path, d.title, d.last_opened_at, o.opener, o.project, o.host, o.agent"
let latestOpenJoin = "JOIN opens o ON o.id = (SELECT id FROM opens WHERE path = d.path ORDER BY opened_at DESC, id DESC LIMIT 1)"

/// Shared by every reader: ISO8601DateFormatter is thread-safe and costly to create per row.
let isoFormatter = ISO8601DateFormatter()

/// Reads documents from the read-only memory database; missing DB means no history yet.
func fetchDocuments(searchQuery: String?, project: String?, agent: String?, limit: Int) throws -> [[String: Any]] {
    let dbPath = storeDirectory().appendingPathComponent("memory.sqlite").path
    guard FileManager.default.fileExists(atPath: dbPath) else { return [] }
    let db = try openMemoryDatabase(dbPath)
    defer { sqlite3_close(db) }

    var filters = ""
    var filterBindings: [String] = []
    if let project {
        filters += " AND EXISTS (SELECT 1 FROM opens p WHERE p.path = d.path AND p.project = ?)"
        filterBindings.append(project)
    }
    if let agent {
        filters += " AND EXISTS (SELECT 1 FROM opens p WHERE p.path = d.path AND (p.agent = ? OR p.host = ?))"
        filterBindings += [agent, agent]
    }
    // `document_text.path` is UNINDEXED: joining `documents` to it rescans the whole FTS table per
    // document (seconds at ~1,500 documents, with this server blocked). Recents need no body, and
    // search drives from one scan of the FTS table, adding title matches that have no stored text.
    let sql: String
    let bindings: [String]
    if let searchQuery {
        let pattern = likePattern(searchQuery)
        sql = """
            SELECT \(documentColumns), t.body
            FROM document_text t CROSS JOIN documents d ON d.path = t.path
            \(latestOpenJoin)
            WHERE (d.title LIKE ? ESCAPE '\\' OR t.body LIKE ? ESCAPE '\\')\(filters)
            UNION ALL
            SELECT \(documentColumns), NULL
            FROM documents d
            \(latestOpenJoin)
            WHERE d.path NOT IN (SELECT path FROM document_text WHERE path IS NOT NULL)
              AND d.title LIKE ? ESCAPE '\\'\(filters)
            ORDER BY 3 DESC, 1 LIMIT ?
            """
        bindings = [pattern, pattern] + filterBindings + [pattern] + filterBindings
    } else {
        sql = """
            SELECT \(documentColumns), NULL
            FROM documents d
            \(latestOpenJoin)
            WHERE 1=1\(filters)
            ORDER BY d.last_opened_at DESC, d.path LIMIT ?
            """
        bindings = filterBindings
    }

    var stmt: OpaquePointer?
    guard sqlite3_prepare_v2(db, sql, -1, &stmt, nil) == SQLITE_OK, let stmt else {
        throw ToolError.message("Could not read memory database \(dbPath): \(String(cString: sqlite3_errmsg(db)))")
    }
    defer { sqlite3_finalize(stmt) }
    for (offset, value) in bindings.enumerated() {
        sqlite3_bind_text(stmt, Int32(offset + 1), value, -1, SQLITE_TRANSIENT)
    }
    sqlite3_bind_int(stmt, Int32(bindings.count + 1), Int32(limit))

    var rows: [[String: Any]] = []
    while true {
        let code = sqlite3_step(stmt)
        if code == SQLITE_DONE { break }
        guard code == SQLITE_ROW else { throw stepFailure(db, code) }
        func text(_ column: Int32) -> String? {
            guard let cString = sqlite3_column_text(stmt, column) else { return nil }
            return String(cString: cString)
        }
        let title = text(1) ?? ""
        let body = text(7)
        var row: [String: Any] = [
            "path": text(0) ?? "",
            "title": title,
            "last_opened_at": isoFormatter.string(from: Date(timeIntervalSince1970: sqlite3_column_double(stmt, 2))),
            "opener": text(3) ?? "user",
            "project": jsonValue(text(4)),
            "host": jsonValue(text(5)),
            "agent": jsonValue(text(6))
        ]
        if let searchQuery, let body {
            row["snippet"] = snippet(body: body, query: searchQuery)
        }
        rows.append(row)
    }
    return rows
}

/// The review state of one document; missing store or pre-v2 store yields null/empty.
func fetchReviewStatus(_ rawPath: String) throws -> [String: Any] {
    let path = normalizedPath(rawPath)
    var status: [String: Any] = ["path": path, "completed_at": NSNull(), "points": [], "unresolved_comments": 0]
    let dbPath = storeDirectory().appendingPathComponent("memory.sqlite").path
    guard FileManager.default.fileExists(atPath: dbPath) else { return status }
    let db = try openMemoryDatabase(dbPath)
    defer { sqlite3_close(db) }

    func text(_ stmt: OpaquePointer, _ column: Int32) -> String? {
        guard let cString = sqlite3_column_text(stmt, column) else { return nil }
        return String(cString: cString)
    }
    func iso(_ stmt: OpaquePointer, _ column: Int32) -> String {
        isoFormatter.string(from: Date(timeIntervalSince1970: sqlite3_column_double(stmt, column)))
    }

    // A statement that fails to prepare means an older store without that table or column, which
    // reads as "nothing yet". A step that fails (busy, I/O) is an error, not an empty review:
    // wait_for_review would otherwise see every check disappear and report a change.
    if let stmt = try optionalStatement(db, "SELECT completed_at FROM review_completions WHERE path = ?", [path]) {
        defer { sqlite3_finalize(stmt) }
        let code = sqlite3_step(stmt)
        if code == SQLITE_ROW {
            status["completed_at"] = iso(stmt, 0)
        } else if code != SQLITE_DONE {
            throw stepFailure(db, code)
        }
    }
    // `checked_by` exists from store v5; an older store reads every check as the person's own.
    var hasCheckedBy = false
    if let stmt = try optionalStatement(db, "SELECT 1 FROM pragma_table_info('review_points') WHERE name = 'checked_by'", []) {
        defer { sqlite3_finalize(stmt) }
        let code = sqlite3_step(stmt)
        guard code == SQLITE_ROW || code == SQLITE_DONE else { throw stepFailure(db, code) }
        hasCheckedBy = code == SQLITE_ROW
    }
    let checkedBy = hasCheckedBy ? "COALESCE(checked_by, 'user')" : "'user'"
    if let stmt = try optionalStatement(db, """
        SELECT id, source, kind, heading, quote, note, checked_at, comment, agent,
               CASE WHEN checked_at IS NULL THEN NULL ELSE \(checkedBy) END, created_at
        FROM review_points WHERE path = ? ORDER BY created_at, id
        """, [path]) {
        defer { sqlite3_finalize(stmt) }
        let entries = try ReviewReply.entries(store: storeDirectory(), path: path)
        var points: [[String: Any]] = []
        var unresolvedComments = 0
        while true {
            let code = sqlite3_step(stmt)
            if code == SQLITE_DONE { break }
            guard code == SQLITE_ROW else { throw stepFailure(db, code) }
            let id = sqlite3_column_int64(stmt, 0)
            let source = text(stmt, 1) ?? ""
            let replies = entries.filter { $0.belongs(to: id, createdAt: sqlite3_column_double(stmt, 10)) }
            let resolved = ReviewReply.isResolved(replies, comment: text(stmt, 7))
            if !resolved, canReply(source: source, comment: text(stmt, 7)) { unresolvedComments += 1 }
            points.append([
                "id": Int(id),
                "source": source,
                "kind": text(stmt, 2) ?? "",
                "heading": jsonValue(text(stmt, 3)),
                "quote": text(stmt, 4) ?? "",
                "note": jsonValue(text(stmt, 5)),
                "checked_at": sqlite3_column_type(stmt, 6) == SQLITE_NULL ? NSNull() : iso(stmt, 6),
                "comment": jsonValue(text(stmt, 7)),
                "agent": jsonValue(text(stmt, 8)),
                "checked_by": jsonValue(text(stmt, 9)),
                "resolved": resolved,
                "replies": replies.map { reply -> [String: Any] in
                    ["author": reply.author.rawValue,
                     "agent": jsonValue(reply.agent),
                     "body": jsonValue(reply.body),
                     "resolved": reply.resolved ?? NSNull(),
                     "created_at": isoFormatter.string(from: Date(timeIntervalSince1970: reply.createdAt))]
                }
            ])
        }
        status["points"] = points
        status["unresolved_comments"] = unresolvedComments
    }
    return status
}

/// Points with a comment and points the person added can be answered.
func canReply(source: String, comment: String?) -> Bool {
    source == "user" || comment?.isEmpty == false
}

/// Stores an agent's answer to a comment as a reply file. Never touches the database, the queue or the app.
func replyToComment(_ rawPath: String, point: Int64, body: String, agent: String?, resolved: Bool?) throws -> String {
    let path = normalizedPath(rawPath)
    let unknownPoint = ToolError.message("No review point \(point) in \(path); use an id from review_status")
    let dbPath = storeDirectory().appendingPathComponent("memory.sqlite").path
    guard FileManager.default.fileExists(atPath: dbPath) else { throw unknownPoint }
    let db = try openMemoryDatabase(dbPath)
    defer { sqlite3_close(db) }
    guard let stmt = try optionalStatement(
        db, "SELECT source, comment, created_at FROM review_points WHERE path = ? AND id = \(point)", [path]
    ) else { throw unknownPoint }
    defer { sqlite3_finalize(stmt) }
    let code = sqlite3_step(stmt)
    if code == SQLITE_DONE { throw unknownPoint }
    guard code == SQLITE_ROW else { throw stepFailure(db, code) }
    let comment = sqlite3_column_text(stmt, 1).map { String(cString: $0) }
    guard canReply(source: sqlite3_column_text(stmt, 0).map { String(cString: $0) } ?? "", comment: comment) else {
        throw ToolError.message("Review point \(point) has no comment to answer")
    }
    let createdAt = sqlite3_column_double(stmt, 2)

    let store = storeDirectory()
    // ponytail: two servers replying at the same moment can pass the limit by one; lock the folder if that matters.
    let replies = try ReviewReply.entries(store: store, path: path).filter { $0.belongs(to: point, createdAt: createdAt) }
    // A retried call repeats the newest entry and adds nothing.
    if let newest = replies.last, newest.author == .agent,
       newest.body == body, newest.agent == agent, newest.resolved == resolved, newest.comment == comment { return "Reply saved." }
    guard replies.count < ReviewReply.limitPerPoint else {
        throw ToolError.message("Review point \(point) already has \(ReviewReply.limitPerPoint) replies")
    }
    try ReviewReply(path: path, point: point, pointCreatedAt: createdAt, author: .agent,
                    agent: agent, body: body, resolved: resolved, comment: comment,
                    createdAt: ReviewReply.nextTime(after: replies)).append(store: store)
    return "Reply saved."
}

/// Like `preparedStatement`, but nil when the SQL names a table or column an older store lacks
/// (SQLITE_ERROR). Busy, I/O and other failures still throw.
private func optionalStatement(_ db: OpaquePointer, _ sql: String, _ bindings: [String]) throws -> OpaquePointer? {
    do {
        return try preparedStatement(db, sql, bindings)
    } catch {
        if sqlite3_errcode(db) == SQLITE_ERROR { return nil }
        throw error
    }
}

/// Prepares a bound statement; throws when the SQL fails (e.g. pre-v2 store).
private func preparedStatement(_ db: OpaquePointer, _ sql: String, _ bindings: [String]) throws -> OpaquePointer {
    var stmt: OpaquePointer?
    guard sqlite3_prepare_v2(db, sql, -1, &stmt, nil) == SQLITE_OK, let stmt else {
        throw ToolError.message(String(cString: sqlite3_errmsg(db)))
    }
    for (offset, value) in bindings.enumerated() {
        sqlite3_bind_text(stmt, Int32(offset + 1), value, -1, SQLITE_TRANSIENT)
    }
    return stmt
}

let reviewWaits = ReviewWaits()

func startReviewWait(id: Any, params: [String: Any]) {
    let arguments = params["arguments"] as? [String: Any] ?? [:]
    let progressToken = (params["_meta"] as? [String: Any])?["progressToken"]
    let key = ReviewWaits.key(id)
    func reply(_ text: String, isError: Bool) {
        send(["jsonrpc": "2.0", "id": id, "result": toolResult(text, isError: isError)])
    }
    guard let path = arguments["path"] as? String, !path.isEmpty else {
        reply("Missing required argument: path", isError: true)
        return
    }
    let rawGoal = arguments["until"] as? String ?? ReviewWaitGoal.completed.rawValue
    guard let goal = ReviewWaitGoal(rawValue: rawGoal) else {
        reply("until must be \"completed\" or \"any_change\"", isError: true)
        return
    }
    let requested = (arguments["timeout_seconds"] as? NSNumber)?.intValue ?? reviewWaitDefaultTimeout
    let timeout = min(max(requested, reviewWaitTimeoutRange.lowerBound), reviewWaitTimeoutRange.upperBound)
    reviewWaits.group.enter()
    DispatchQueue.global(qos: .utility).async {
        defer {
            reviewWaits.finish(key)
            reviewWaits.group.leave()
        }
        do {
            guard let status = try waitForReview(
                path,
                timeout: TimeInterval(timeout),
                goal: goal,
                isCancelled: { reviewWaits.isCancelled(key) },
                progress: { elapsed in
                    guard let progressToken else { return }
                    send(["jsonrpc": "2.0", "method": "notifications/progress", "params": [
                        "progressToken": progressToken,
                        "progress": Int(elapsed),
                        "total": timeout,
                        "message": "Waiting for the review in Kissmark"
                    ]])
                }
            ) else { return }  // Cancelled: the client expects no reply.
            let json = try JSONSerialization.data(withJSONObject: status, options: [.withoutEscapingSlashes, .sortedKeys])
            reply(String(data: json, encoding: .utf8) ?? "{}", isError: false)
        } catch ToolError.message(let message) {
            reply(message, isError: true)
        } catch {
            reply("\(error)", isError: true)
        }
    }
}

/// Returns the JSON-RPC result, or an error object; nil means a notification (no reply).
func handle(method: String, params: [String: Any]) -> (result: Any?, error: [String: Any]?) {
    switch method {
    case "initialize":
        clientHost = (params["clientInfo"] as? [String: Any])?["name"] as? String
        let version = params["protocolVersion"] as? String ?? "2025-06-18"
        return ([
            "protocolVersion": version,
            "capabilities": ["tools": [String: Any]()],
            "serverInfo": ["name": "kissmark", "version": "0.4.0"]
        ], nil)
    case "ping":
        return ([String: Any](), nil)
    case "tools/list":
        return (["tools": [openDocumentTool, recentDocumentsTool, searchDocumentsTool,
                           addReviewPointsTool, reviewStatusTool, waitForReviewTool, replyToCommentTool]], nil)
    case "tools/call":
        let arguments = params["arguments"] as? [String: Any] ?? [:]
        switch params["name"] as? String {
        case "open_document":
            guard let path = arguments["path"] as? String, !path.isEmpty else {
                return (toolResult("Missing required argument: path", isError: true), nil)
            }
            do {
                let points = try pointsArgument(arguments)
                return (toolResult(try openDocument(path,
                                                    project: optionalArgument(arguments, "project"),
                                                    agent: optionalArgument(arguments, "agent"),
                                                    session: optionalArgument(arguments, "session"),
                                                    points: points),
                                    isError: false), nil)
            } catch ToolError.message(let message) {
                return (toolResult(message, isError: true), nil)
            } catch {
                return (toolResult("\(error)", isError: true), nil)
            }
        case "add_review_points":
            guard let path = arguments["path"] as? String, !path.isEmpty else {
                return (toolResult("Missing required argument: path", isError: true), nil)
            }
            do {
                guard let points = try pointsArgument(arguments) else {
                    return (toolResult("Missing required argument: points", isError: true), nil)
                }
                return (toolResult(try addReviewPoints(path,
                                                       points: points,
                                                       agent: optionalArgument(arguments, "agent"),
                                                       session: optionalArgument(arguments, "session")),
                                    isError: false), nil)
            } catch ToolError.message(let message) {
                return (toolResult(message, isError: true), nil)
            } catch {
                return (toolResult("\(error)", isError: true), nil)
            }
        case "review_status":
            guard let path = arguments["path"] as? String, !path.isEmpty else {
                return (toolResult("Missing required argument: path", isError: true), nil)
            }
            do {
                let json = try JSONSerialization.data(withJSONObject: try fetchReviewStatus(path),
                                                      options: [.withoutEscapingSlashes, .sortedKeys])
                return (toolResult(String(data: json, encoding: .utf8) ?? "{}", isError: false), nil)
            } catch ToolError.message(let message) {
                return (toolResult(message, isError: true), nil)
            } catch {
                return (toolResult("\(error)", isError: true), nil)
            }
        case "reply_to_comment":
            guard let path = arguments["path"] as? String, !path.isEmpty else {
                return (toolResult("Missing required argument: path", isError: true), nil)
            }
            do {
                let reply = try replyArguments(arguments)
                return (toolResult(try replyToComment(path, point: reply.point, body: reply.body,
                                                      agent: reply.agent, resolved: reply.resolved),
                                    isError: false), nil)
            } catch ToolError.message(let message) {
                return (toolResult(message, isError: true), nil)
            } catch {
                return (toolResult("\(error)", isError: true), nil)
            }
        case "recent_documents":
            do {
                return (documentsResult(try fetchDocuments(searchQuery: nil,
                                                           project: optionalArgument(arguments, "project"),
                                                           agent: optionalArgument(arguments, "agent"),
                                                           limit: limitArgument(arguments))), nil)
            } catch ToolError.message(let message) {
                return (toolResult(message, isError: true), nil)
            } catch {
                return (toolResult("\(error)", isError: true), nil)
            }
        case "search_documents":
            guard let query = arguments["query"] as? String, !query.isEmpty else {
                return (toolResult("Missing required argument: query", isError: true), nil)
            }
            do {
                return (documentsResult(try fetchDocuments(searchQuery: query,
                                                           project: optionalArgument(arguments, "project"),
                                                           agent: optionalArgument(arguments, "agent"),
                                                           limit: limitArgument(arguments))), nil)
            } catch ToolError.message(let message) {
                return (toolResult(message, isError: true), nil)
            } catch {
                return (toolResult("\(error)", isError: true), nil)
            }
        default:
            return (nil, ["code": -32602, "message": "Unknown tool: \(params["name"] ?? "")"])
        }
    default:
        return (nil, ["code": -32601, "message": "Method not found: \(method)"])
    }
}

let outputLock = NSLock()

func send(_ object: [String: Any]) {
    guard var data = try? JSONSerialization.data(withJSONObject: object, options: [.withoutEscapingSlashes]) else { return }
    data.append(0x0A)
    outputLock.lock()
    defer { outputLock.unlock() }
    FileHandle.standardOutput.write(data)
}

let connectionPresence = MCPConnectionPresence(environment: ProcessInfo.processInfo.environment, send: send)
defer { connectionPresence.stop() }

while let line = readLine() {
    guard let data = line.data(using: .utf8),
          let message = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
        if !line.trimmingCharacters(in: .whitespaces).isEmpty {
            send(["jsonrpc": "2.0", "id": NSNull(), "error": ["code": -32700, "message": "Parse error"]])
        }
        continue
    }
    if connectionPresence.receiveResponse(message) { continue }
    guard let method = message["method"] as? String else { continue }
    if method == "notifications/initialized" {
        connectionPresence.didInitialize()
        continue
    }
    if method == "notifications/cancelled" {
        if let requestID = (message["params"] as? [String: Any])?["requestId"] { reviewWaits.cancel(requestID) }
        continue
    }
    if method == "tools/call", let id = message["id"], !(id is NSNull),
       let params = message["params"] as? [String: Any], params["name"] as? String == "wait_for_review" {
        startReviewWait(id: id, params: params)
        continue
    }
    let (result, error) = handle(method: method, params: message["params"] as? [String: Any] ?? [:])
    // Notifications (no id) never get a reply.
    guard let id = message["id"], !(id is NSNull) else { continue }
    if let error {
        send(["jsonrpc": "2.0", "id": id, "error": error])
    } else {
        send(["jsonrpc": "2.0", "id": id, "result": result ?? [String: Any]()])
        if method == "initialize" {
            connectionPresence.didRespondToInitialize()
            ClientSetup.recordHandshake(
                clientID: ProcessInfo.processInfo.environment["KISSMARK_CLIENT_ID"],
                directory: storeDirectory()
            )
        }
    }
}
// EOF: the client is gone, so review waits still running stop (within a poll) without a reply.
reviewWaits.cancelAll()
reviewWaits.group.wait()
