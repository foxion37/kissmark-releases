// wait_for_review: what a wait compares between polls, the polling loop and the registry of
// running waits. The `reviewWaits` instance and `startReviewWait` stay in main.swift.
import Foundation
import KissmarkConnections

// MARK: - wait_for_review

enum ReviewWaitGoal: String {
    case completed
    case anyChange = "any_change"
}

/// What `wait_for_review` compares between polls: the completion time, every checked point's
/// check time, comment and checker, and the person's own reply entries. Rule points that a disk
/// change regenerates are unchecked, so they never count as the person's activity. Agent replies
/// are left out: an agent must not be woken by its own reply.
struct ReviewSignature: Equatable {
    let completedAt: String?
    let checks: [String]
    let userReplies: [String]

    init(_ status: [String: Any]) {
        completedAt = status["completed_at"] as? String
        let points = (status["points"] as? [[String: Any]]) ?? []
        userReplies = points.flatMap { point -> [String] in
            let id = (point["id"] as? Int).map(String.init) ?? ""
            return ((point["replies"] as? [[String: Any]]) ?? []).filter { $0["author"] as? String == "user" }.map {
                [id, $0["created_at"] as? String ?? "", $0["body"] as? String ?? "",
                 ($0["resolved"] as? Bool).map(String.init) ?? ""].joined(separator: "\u{1F}")
            }
        }
        checks = points.compactMap { point in
            guard let checkedAt = point["checked_at"] as? String else { return nil }
            let id = (point["id"] as? Int).map(String.init) ?? ""
            return [id, checkedAt, point["comment"] as? String ?? "", point["checked_by"] as? String ?? ""]
                .joined(separator: "\u{1F}")
        }.sorted()
    }

    /// The event the change from `baseline` to `self` means for `goal`, or nil to keep waiting.
    func event(since baseline: ReviewSignature, goal: ReviewWaitGoal) -> String? {
        if let completedAt, completedAt != baseline.completedAt { return "completed" }
        if goal == .anyChange, checks != baseline.checks || userReplies != baseline.userReplies { return "changed" }
        return nil
    }
}

/// Polls the memory store until the review of `rawPath` reaches `goal` or `timeout` passes.
/// Returns the review_status report with `event` added, or nil when the call was cancelled.
func waitForReview(
    _ rawPath: String,
    timeout: TimeInterval,
    goal: ReviewWaitGoal,
    pollInterval: TimeInterval = 1,
    isCancelled: () -> Bool,
    progress: (TimeInterval) -> Void
) throws -> [String: Any]? {
    let start = Date()
    let baseline = ReviewSignature(try fetchReviewStatus(rawPath))
    let marker = ReviewWaitMarker(store: storeDirectory(), path: normalizedPath(rawPath))
    marker.begin()
    var timedOut = false
    defer { if timedOut { marker.timedOut() } else { marker.end() } }
    var lastProgress = start
    var failedPolls = 0
    while true {
        let remaining = timeout - Date().timeIntervalSince(start)
        if remaining > 0 { Thread.sleep(forTimeInterval: min(pollInterval, remaining)) }
        if isCancelled() { return nil }
        marker.beat()
        // A failed poll (the app holding the store) is retried at the next tick; a failure that
        // persists, or one at the deadline, ends the wait with an error.
        var status: [String: Any]
        do {
            status = try fetchReviewStatus(rawPath)
            failedPolls = 0
        } catch {
            failedPolls += 1
            if failedPolls >= 5 || Date().timeIntervalSince(start) >= timeout { throw error }
            continue
        }
        if let event = ReviewSignature(status).event(since: baseline, goal: goal) {
            status["event"] = event
            return status
        }
        let elapsed = Date().timeIntervalSince(start)
        if elapsed >= timeout {
            timedOut = true
            status["event"] = "timeout"
            return status
        }
        if Date().timeIntervalSince(lastProgress) >= 30 {
            lastProgress = Date()
            progress(elapsed)
        }
    }
}

/// `wait_for_review` calls still running, by JSON-RPC id, so `notifications/cancelled` can stop
/// one. They run off the reading thread, so pings and other tool calls are answered while a review
/// is pending. EOF on stdin means the client is gone: every wait stops without a reply.
final class ReviewWaits: @unchecked Sendable {
    private let lock = NSLock()
    private var cancelled: Set<String> = []
    private var closed = false
    let group = DispatchGroup()

    static func key(_ id: Any) -> String { "\(id)" }

    func cancel(_ id: Any) {
        lock.lock(); defer { lock.unlock() }
        cancelled.insert(Self.key(id))
    }

    func cancelAll() {
        lock.lock(); defer { lock.unlock() }
        closed = true
    }

    func isCancelled(_ key: String) -> Bool {
        lock.lock(); defer { lock.unlock() }
        return closed || cancelled.contains(key)
    }

    func finish(_ key: String) {
        lock.lock(); defer { lock.unlock() }
        cancelled.remove(key)
    }
}
