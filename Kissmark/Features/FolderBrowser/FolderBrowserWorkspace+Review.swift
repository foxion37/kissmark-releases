import Foundation
import Observation
#if os(macOS)
import AppKit
import KissmarkConnections
#else
import UIKit
#endif

extension FolderBrowserWorkspace {
    // MARK: Review

    func performReviewAction(_ action: ReviewAction) {
        guard let memory, let url = session?.sourceURL else { return }
        switch action {
        case .check(let id): memory.checkPoint(id: id, comment: nil)
        case .uncheck(let id): memory.uncheckPoint(id: id)
        case .comment(let id, let comment):
            // Commenting only exists on a checked point; keep it checked.
            let text = comment.trimmingCharacters(in: .whitespacesAndNewlines)
            memory.checkPoint(id: id, comment: text.isEmpty ? nil : text)
        case .complete:
            if let session {
                // Also stores the text as seen (in the same transaction).
                memory.completeReview(url: url, text: session.text)
                session.clearChangesNotice()
            }
        case .addUser(let quote, let comment, let heading):
            // A refused comment (empty quote, more than 50 on this Document) is logged by the store,
            // like every other review action failure; the card simply does not gain a row.
            _ = try? memory.addUserPoint(url: url, quote: quote, comment: comment, heading: heading)
        case .remove(let id): memory.removeUserPoint(id: id)
        case .resolve(let id, let resolved):
            #if os(macOS)
            memory.setResolved(url: url, id: id, resolved: resolved)
            #endif
        }
        refreshReview()
    }

    #if os(macOS)
    /// An agent answered a comment on the open Document, or began or stopped waiting for its review:
    /// the card shows it without ⌘R. A wait that begins while another app is active bounces the Dock icon once.
    func checkAgentActivity() {
        guard let memory, let url = session?.sourceURL else { return }
        let waited = review?.waiting == true
        guard memory.isAgentWaiting(for: url) != waited || memory.repliesVersion(for: url) != shownRepliesVersion else { return }
        refreshReview()
        if !waited, review?.waiting == true, !NSApp.isActive { NSApp.requestUserAttention(.informationalRequest) }
    }
    #endif

    func refreshReview() {
        guard let memory, let url = session?.sourceURL else {
            review = nil
            return
        }
        let completed = memory.reviewCompletion(for: url)
        let stored = memory.reviewPoints(for: url)
        var points = stored.map(DocumentReview.Point.init)
        #if os(macOS)
        // Asked before the read: a reply that lands in between is picked up by the next check.
        let version = memory.repliesVersion(for: url)
        let loaded = memory.reviewReplies(for: url)
        // A failed read leaves the version unset, so the next check tries again.
        shownRepliesVersion = loaded == nil ? nil : version
        let replies = loaded ?? []
        for index in points.indices {
            let own = replies.filter { $0.belongs(to: stored[index].id, createdAt: stored[index].createdAt.timeIntervalSince1970) }
            points[index].replies = own.map { .init(author: $0.author.rawValue, agent: $0.agent, body: $0.body) }
            points[index].resolved = ReviewReply.isResolved(own, comment: stored[index].comment)
        }
        #endif
        review = DocumentReview(
            points: points,
            completedLabel: completed.map { DocumentEditorScreen.dateText($0) },
            completedAt: completed?.timeIntervalSince1970,
            expanded: true
        )
        #if os(macOS)
        review?.waiting = memory.isAgentWaiting(for: url)
        #endif
    }
}
