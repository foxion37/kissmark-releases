import Foundation
import os
import SQLite3

extension MemoryStore {
    /// Previously opened Documents whose title or stored body contains `query` (literal,
    /// case-insensitive, canonically equivalent), newest open first. `project` / `agent` are
    /// exact filters over any open of the Document, like MCP `fetchDocuments`; `agent`
    /// also matches the `host`. Empty filters are ignored. Unlike the recents list, a missing
    /// or unreadable database throws. Matching runs in Swift, not SQL LIKE, so `%`/`_` are
    /// plain characters and Unicode case/normalization is Foundation's; filters are bound.
    /// ponytail: scans every stored body once; add an FTS pre-filter if stores get huge.
    ///
    /// `document_text.path` is UNINDEXED, so `documents LEFT JOIN document_text ON path` rescans the
    /// whole FTS table for every document (seconds at ~1,500 documents). The query drives from the
    /// FTS table instead (one scan, `documents` looked up by its primary key) and adds the documents
    /// that have no stored text with a NULL body; same rows, same order.
    func searchDocuments(query: String, project: String = "", agent: String = "") throws -> [DocumentSearchResult] {
        guard let db else { throw MemoryStoreError(.kissmarkLocalized("메모리를 사용할 수 없습니다.")) }
        let query = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !query.isEmpty else { return [] }
        var filters = ""
        var filterBindings: [String] = []
        let project = project.trimmingCharacters(in: .whitespacesAndNewlines)
        let agent = agent.trimmingCharacters(in: .whitespacesAndNewlines)
        if !project.isEmpty {
            filters += " AND EXISTS (SELECT 1 FROM opens p WHERE p.path = d.path AND p.project = ?)"
            filterBindings.append(project)
        }
        if !agent.isEmpty {
            filters += " AND EXISTS (SELECT 1 FROM opens p WHERE p.path = d.path AND (p.agent = ? OR p.host = ?))"
            filterBindings += [agent, agent]
        }
        let latestOpen = "LEFT JOIN opens o ON o.id = (SELECT id FROM opens WHERE path = d.path ORDER BY opened_at DESC, id DESC LIMIT 1)"
        let sql = """
        SELECT d.path, d.title, d.last_opened_at, d.bookmark, o.project, o.host, o.agent, t.body
        FROM document_text t CROSS JOIN documents d ON d.path = t.path
        \(latestOpen)
        WHERE 1=1\(filters)
        UNION ALL
        SELECT d.path, d.title, d.last_opened_at, d.bookmark, o.project, o.host, o.agent, NULL
        FROM documents d
        \(latestOpen)
        WHERE d.path NOT IN (SELECT path FROM document_text WHERE path IS NOT NULL)\(filters)
        ORDER BY 3 DESC, 1
        """
        let bindings = filterBindings + filterBindings
        let statement = try prepare(sql)
        defer { sqlite3_finalize(statement) }
        for (offset, value) in bindings.enumerated() { bind(statement, Int32(offset + 1), value) }

        var seen = Set<String>()
        var results: [DocumentSearchResult] = []
        while true {
            let code = sqlite3_step(statement)
            if code == SQLITE_DONE { break }
            guard code == SQLITE_ROW else {
                throw MemoryStoreError(sqlite3_errmsg(db).map(String.init(cString:)) ?? "search failed")
            }
            let text = { (index: Int32) in sqlite3_column_text(statement, index).map { String(cString: $0) } }
            let path = text(0) ?? ""
            let title = text(1) ?? ""
            let body = text(7) ?? ""
            guard DocumentSearchResult.match(of: query, in: title) != nil
                    || DocumentSearchResult.match(of: query, in: body) != nil,
                  seen.insert(path).inserted else { continue }
            let bytes = sqlite3_column_bytes(statement, 3)
            results.append(DocumentSearchResult(
                path: path, title: title,
                snippet: DocumentSearchResult.snippet(of: query, in: body),
                lastOpenedAt: Date(timeIntervalSince1970: sqlite3_column_double(statement, 2)),
                bookmark: bytes > 0 ? sqlite3_column_blob(statement, 3).map { Data(bytes: $0, count: Int(bytes)) } : nil,
                project: text(4),
                agent: text(6) ?? text(5)
            ))
        }
        return results
    }
}
