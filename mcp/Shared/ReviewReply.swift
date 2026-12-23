import Foundation

/// One answer to a reader comment, stored as `replies/<key>/<ms>-<uuid>.json` under the store
/// directory (ADR 0028, amendment of 2026-12-23). The app and kissmark-mcp both read these files;
/// they never enter the database.
public struct ReviewReply: Codable, Sendable {
    public enum Author: String, Codable, Sendable { case agent, user }

    public static let limitPerPoint = 50
    private static let currentVersion = 1

    private var version = Self.currentVersion
    public let path: String
    public let point: Int64
    /// The point's `created_at`: SQLite reuses the id of a deleted point, so the id alone is not enough.
    public let pointCreatedAt: Double
    public let author: Author
    public let agent: String?
    /// Null when the person only reopened the comment.
    public let body: String?
    /// Nil leaves the state as earlier entries set it.
    public let resolved: Bool?
    /// The comment this answered. `resolved` holds only while the person has not changed it.
    public let comment: String?
    /// Unix seconds.
    public let createdAt: Double

    private enum CodingKeys: String, CodingKey {
        case version, path, point, author, agent, body, resolved, comment
        case pointCreatedAt = "point_created_at", createdAt = "created_at"
    }

    public init(path: String, point: Int64, pointCreatedAt: Double, author: Author, agent: String?,
                body: String?, resolved: Bool?, comment: String?, createdAt: Double = Date().timeIntervalSince1970) {
        self.path = path
        self.point = point
        self.pointCreatedAt = pointCreatedAt
        self.author = author
        self.agent = agent
        self.body = body
        self.resolved = resolved
        self.comment = comment
        self.createdAt = createdAt
    }

    /// Written out because the synthesized version drops nil keys instead of writing null.
    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(version, forKey: .version)
        try container.encode(path, forKey: .path)
        try container.encode(point, forKey: .point)
        try container.encode(pointCreatedAt, forKey: .pointCreatedAt)
        try container.encode(author, forKey: .author)
        try container.encode(agent, forKey: .agent)
        try container.encode(body, forKey: .body)
        try container.encode(resolved, forKey: .resolved)
        try container.encode(comment, forKey: .comment)
        try container.encode(createdAt, forKey: .createdAt)
    }

    /// The creation time passes through JSON and SQLite text, so it is compared with a tolerance.
    public func belongs(to point: Int64, createdAt: Double) -> Bool {
        self.point == point && abs(pointCreatedAt - createdAt) < 0.0005
    }

    /// Whether the newest entry that sets it resolved `comment` as it reads now. `replies` are one point's, oldest first.
    public static func isResolved(_ replies: [ReviewReply], comment: String?) -> Bool {
        guard let newest = replies.last(where: { $0.resolved != nil }) else { return false }
        return newest.resolved == true && (newest.comment ?? "") == (comment ?? "")
    }

    /// The time of an entry written now. The newest entry decides `resolved`, so it must sort after
    /// `replies` (one point's, oldest first) even when the clock moved back.
    public static func nextTime(after replies: [ReviewReply]) -> Double {
        max(Date().timeIntervalSince1970, (replies.last?.createdAt ?? 0) + 0.001)
    }

    /// Changes whenever an entry of the Document is added or removed; nil while it has none.
    public static func folderVersion(store: URL, path: String) -> Date? {
        let attributes = try? FileManager.default.attributesOfItem(atPath: folder(store: store, path: path).path)
        return attributes?[.modificationDate] as? Date
    }

    /// Every readable entry of the Document at the normalized `path`, oldest first. A folder that
    /// exists but cannot be listed throws, so a failed read is never reported as "no replies".
    public static func entries(store: URL, path: String) throws -> [ReviewReply] {
        try files(store: store, path: path).map(\.reply)
    }

    public func append(store: URL) throws {
        let folder = Self.folder(store: store, path: path)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        guard let milliseconds = Int64(exactly: (createdAt * 1000).rounded()) else { throw CocoaError(.fileWriteInvalidFileName) }
        let name = "\(milliseconds)-\(UUID().uuidString).json"
        // `.atomic` writes a temporary file without the .json extension, then renames it.
        try JSONEncoder().encode(self).write(to: folder.appendingPathComponent(name), options: .atomic)
    }

    /// Deletes the entries of one point.
    public static func delete(store: URL, path: String, point: Int64, pointCreatedAt: Double) throws {
        for (file, reply) in try files(store: store, path: path)
        where reply.belongs(to: point, createdAt: pointCreatedAt) {
            try FileManager.default.removeItem(at: file)
        }
    }

    private static func files(store: URL, path: String) throws -> [(file: URL, reply: ReviewReply)] {
        let listed: [URL]
        do {
            listed = try FileManager.default.contentsOfDirectory(at: folder(store: store, path: path),
                                                                 includingPropertiesForKeys: nil)
        } catch CocoaError.fileReadNoSuchFile {
            return []
        }
        return listed.filter { $0.pathExtension == "json" }.compactMap { file in
            guard let data = try? Data(contentsOf: file),
                  let reply = try? JSONDecoder().decode(ReviewReply.self, from: data),
                  reply.version == currentVersion, reply.path == path else { return nil }
            return (file, reply)
        }.sorted {
            ($0.reply.createdAt, $0.file.lastPathComponent) < ($1.reply.createdAt, $1.file.lastPathComponent)
        }
    }

    private static func folder(store: URL, path: String) -> URL {
        store.appendingPathComponent("replies", isDirectory: true).appendingPathComponent(key(path), isDirectory: true)
    }

    /// FNV-1a 64 of the path, 16 hex digits (the hash of `fnv1a` in the Windows review.rs).
    static func key(_ path: String) -> String {
        let hash = path.utf8.reduce(0xcbf2_9ce4_8422_2325 as UInt64) { ($0 ^ UInt64($1)) &* 0x0100_0000_01b3 }
        let hex = String(hash, radix: 16)
        return String(repeating: "0", count: 16 - hex.count) + hex
    }
}
