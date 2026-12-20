import Foundation
import Observation
#if os(macOS)
import AppKit
#else
import UIKit
#endif

extension FolderBrowserWorkspace {
    /// The surface's `final` change arrives after Lock returned, so the Lock-time mirror can miss it.
    /// The session calls back once the Read-Mode write reached the disk; the existing `isDirty`
    /// guard then keeps a failed save out of the target.
    func installLockedWriteMirror(on session: DocumentSession) {
        // Bound to this session: by the time a late final change lands, `self.session` may be another Document.
        session.onLockedWrite = { [weak self, weak session] in
            guard let self, let session else { return }
            self.reportMirrorFailures(self.mirror(session: session))
        }
        // The reader's own save: what they wrote is what they last saw.
        session.onSaved = { [weak self] url, text in
            self?.memory?.recordSeen(url: url, text: text)
        }
    }

    /// Mirrors `session` if its last flush succeeded; returns the newly failing targets.
    /// The pending rename path belongs to the current session only.
    func mirror(session: DocumentSession?, previousURL: URL? = nil) -> [MirrorTarget] {
        guard let mirror, let session, !session.isDirty, let url = session.sourceURL else { return [] }
        let isCurrent = session === self.session
        // A rename that outran its flush (or a failed batch) still owns the copy the target holds.
        let previous = (isCurrent ? pendingMirrorPreviousURL : nil) ?? previousURL
        let failed = mirror.mirror(
            MirrorJob(documentURL: url, text: session.text, previousDocumentURL: previous),
            from: folder
        )
        if isCurrent {
            // Keep the old path until every target has dropped its copy.
            pendingMirrorPreviousURL = mirror.allTargetsOK ? nil : previous
        }
        return failed
    }

    /// Newly failing targets become one notice line.
    func reportMirrorFailures(_ failed: [MirrorTarget]) {
        guard !failed.isEmpty else { return }
        let names = failed.map(\.displayName).joined(separator: ", ")
        let line = String.kissmarkLocalized("미러 폴더에 쓰지 못했습니다: \(names)")
        if let notice {
            self.notice = WorkspaceNotice(title: notice.title, message: notice.message + "\n" + line)
        } else {
            notice = WorkspaceNotice(title: String.kissmarkLocalized("미러"), message: line)
        }
    }
}
