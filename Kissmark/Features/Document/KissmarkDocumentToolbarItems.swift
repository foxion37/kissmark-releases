import SwiftUI
#if os(macOS)
import AppKit
#else
import UIKit
#endif

/// Copies the Document's file path so it can be pasted straight to an agent, a
/// terminal, or Finder. The pasteboard carries both plain text and a file URL.
@MainActor
enum DocumentPathClipboard {
    static func copy(_ url: URL) {
        #if os(macOS)
        let pasteboard = NSPasteboard.general
        pasteboard.clearContents()
        pasteboard.writeObjects([url as NSURL])
        pasteboard.setString(url.path, forType: .string)
        #else
        UIPasteboard.general.string = url.path
        #endif
    }
}

/// One list of Document toolbar items for every shell (ADR 0011 stable slots, ADR 0016 disabled stays visible).
enum KissmarkDocumentToolbarItems {
    @MainActor
    static func items(
        for workspace: FolderBrowserWorkspace,
        undoManager: UndoManager?,
        newDocument: @escaping () -> Void,
        settings: (() -> Void)? = nil
    ) -> [KissmarkToolbarCluster.Item] {
        let session = workspace.session
        let hasDocument = session != nil
        // A draft has no file yet: nothing to pin or copy a path of until its first 저장.
        let hasFile = session?.sourceURL != nil
        let isEditing = session?.mode == .edit
        let isSourceView = session?.viewMode == .source
        // A large Document stays in 코드 보기; the disabled toggle says why in its hint.
        let isSourceOnly = session?.isSourceOnly == true
        let showsChanges = session?.showsChanges == true
        let isFinding = session?.find.isPresented == true
        let isPinned = workspace.isCurrentDocumentPinned
        var items: [KissmarkToolbarCluster.Item] = [
            .init(
                id: "kissmark.folder.new",
                title: "새 문서",
                icon: .lucide(.plus),
                opticalScale: KissmarkMetrics.toolbarPlusOpticalScale,
                accessibilityIdentifier: "new-document-button",
                primary: true
            ) {
                workspace.commitTitle(undoManager: undoManager)
                newDocument()
            },
            .init(
                id: "kissmark.document.source",
                title: isSourceOnly ? "큰 문서는 코드 보기로만 열 수 있습니다" : isSourceView ? "렌더 보기" : "코드 보기",
                icon: .lucide(.code),
                active: isSourceView,
                disabled: !hasDocument || isSourceOnly,
                accessibilityIdentifier: "document-source-button",
                accessibilityValue: String.kissmarkLocalized(isSourceView ? "on" : "off")
            ) {
                workspace.toggleDocumentViewMode(undoManager: undoManager)
            },
            .init(
                id: "kissmark.document.changes",
                title: "변경 표시",
                icon: .lucide(.diff),
                active: showsChanges,
                disabled: !hasDocument,
                accessibilityIdentifier: "document-changes-button",
                accessibilityValue: String.kissmarkLocalized(showsChanges ? "on" : "off")
            ) {
                workspace.toggleDocumentChanges(undoManager: undoManager)
            },
            .init(
                id: "kissmark.document.find",
                title: "문서 내 검색",
                icon: .lucide(.search),
                active: isFinding,
                disabled: !hasDocument,
                accessibilityIdentifier: "document-find-button",
                accessibilityValue: String.kissmarkLocalized(isFinding ? "on" : "off"),
                primary: true
            ) {
                workspace.session?.find.present()
            },
            .init(
                id: "kissmark.document.mode",
                title: isEditing ? "저장" : "수정",
                icon: .lucide(isEditing ? .save : .pencil),
                active: isEditing,
                disabled: !hasDocument,
                opticalScale: KissmarkMetrics.toolbarModeOpticalScale,
                accessibilityIdentifier: "document-mode-button",
                accessibilityValue: isEditing ? "edit" : "read",
                primary: true
            ) {
                workspace.toggleDocumentMode(undoManager: undoManager)
            },
            .init(
                id: "kissmark.document.pin",
                title: isPinned ? "고정 해제" : "문서 고정",
                icon: .lucide(.pin),
                active: isPinned,
                disabled: !hasFile,
                opticalScale: KissmarkMetrics.toolbarPinOpticalScale,
                accessibilityIdentifier: "document-pin-button",
                accessibilityValue: isPinned ? "pinned" : "unpinned",
                primary: true
            ) {
                workspace.togglePinCurrentDocument()
            },
            .init(
                id: "kissmark.document.archive",
                title: "보관",
                icon: .lucide(.archive),
                disabled: !hasDocument,
                opticalScale: KissmarkMetrics.toolbarArchiveOpticalScale,
                accessibilityIdentifier: "document-archive-button"
            ) {
                workspace.archive(undoManager: undoManager)
            },
            .init(
                id: "kissmark.document.copyPath",
                title: "경로 복사",
                icon: .lucide(.copy),
                disabled: !hasFile,
                opticalScale: KissmarkMetrics.toolbarCopyOpticalScale,
                accessibilityIdentifier: "document-copy-path-button",
                primary: true
            ) {
                workspace.copyDocumentPath()
            },
            .init(
                id: "kissmark.document.close",
                title: "닫기",
                icon: .lucide(.x),
                disabled: !hasDocument,
                opticalScale: KissmarkMetrics.toolbarCloseOpticalScale,
                accessibilityIdentifier: "document-close-button"
            ) {
                workspace.requestClose(undoManager: undoManager)
            },
        ]
        #if os(macOS)
        // Reveals the file in Finder; distinct from FolderControl's 폴더 열기, which switches
        // the workspace. A draft has no file yet, like 경로 복사.
        items.insert(
            .init(
                id: "kissmark.document.openInFinder",
                title: "Finder에서 열기",
                icon: .lucide(.folderOpen),
                disabled: !hasFile,
                opticalScale: KissmarkMetrics.toolbarFolderOpticalScale,
                accessibilityIdentifier: "document-open-in-finder-button",
                primary: true
            ) {
                if let url = workspace.session?.sourceURL {
                    NSWorkspace.shared.activateFileViewerSelecting([url])
                }
            },
            at: items.count - 1
        )
        #endif
        if let settings {
            // ADR 0020: 설정 sits immediately left of 닫기, which stays rightmost.
            items.insert(
                .init(
                    id: "kissmark.settings",
                    title: "설정",
                    icon: .lucide(.settings),
                    opticalScale: KissmarkMetrics.toolbarSettingsOpticalScale,
                    accessibilityIdentifier: "settings-button",
                    action: settings
                ),
                at: items.count - 1
            )
        }
        return items
    }
}
