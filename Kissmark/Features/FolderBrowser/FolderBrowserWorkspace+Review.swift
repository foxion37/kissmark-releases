import Foundation
import Observation
#if os(macOS)
import AppKit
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
        }
        refreshReview()
    }

    func refreshReview() {
        guard let memory, let url = session?.sourceURL else {
            review = nil
            return
        }
        let completed = memory.reviewCompletion(for: url)
        review = DocumentReview(
            points: memory.reviewPoints(for: url).map(DocumentReview.Point.init),
            completedLabel: completed.map { DocumentEditorScreen.dateText($0) },
            completedAt: completed?.timeIntervalSince1970,
            expanded: true
        )
    }
}
