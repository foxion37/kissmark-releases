import Foundation

/// Tells the app that a `wait_for_review` runs for a Document (ADR 0028): one file per process,
/// `waits/<key>/<id>`, rewritten at every poll. Only its modified time counts, so a helper that is
/// killed stops showing on its own. Failures are ignored: a wait never depends on its marker.
public struct ReviewWaitMarker: Sendable {
    private static let processID = UUID().uuidString
    private static let life: TimeInterval = 5
    /// How far ahead a marker is dated when a wait times out: the agent usually calls again soon.
    private static let hold: TimeInterval = 25
    private static let limit: TimeInterval = 60

    private let folder: URL
    private var file: URL { folder.appendingPathComponent(Self.processID) }

    public init(store: URL, path: String) {
        folder = Self.folder(store: store, path: path)
    }

    /// Starts a wait: clears what killed helpers left for this Document.
    public func begin(now: Date = Date()) {
        try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        for (file, modified) in Self.markers(in: folder) where now.timeIntervalSince(modified) > Self.limit {
            try? FileManager.default.removeItem(at: file)
        }
        beat()
    }

    public func beat() { try? Data([1]).write(to: file) }

    public func end() { try? FileManager.default.removeItem(at: file) }

    public func timedOut(now: Date = Date()) {
        try? FileManager.default.setAttributes([.modificationDate: now + Self.hold], ofItemAtPath: file.path)
    }

    public static func isWaiting(store: URL, path: String, now: Date = Date()) -> Bool {
        markers(in: folder(store: store, path: path)).contains { (-limit...life).contains(now.timeIntervalSince($0.modified)) }
    }

    private static func folder(store: URL, path: String) -> URL {
        store.appendingPathComponent("waits", isDirectory: true)
            .appendingPathComponent(ReviewReply.key(path), isDirectory: true)
    }

    private static func markers(in folder: URL) -> [(file: URL, modified: Date)] {
        let files = (try? FileManager.default.contentsOfDirectory(at: folder, includingPropertiesForKeys: [.contentModificationDateKey])) ?? []
        return files.compactMap { file in
            (try? file.resourceValues(forKeys: [.contentModificationDateKey]))?.contentModificationDate.map { (file, $0) }
        }
    }
}
