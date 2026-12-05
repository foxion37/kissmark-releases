#if os(macOS)
import AppKit
import SwiftUI

/// Root-owned action bar directly under the native title bar (ADR 0020). The sidebar
/// lane leads with the sidebar and document-search toggles at fixed positions
/// and lets FolderControl fill the rest; the Document lane holds the
/// filename and the action cluster.
struct FolderBrowserMacHeader: View {
    @Bindable var workspace: FolderBrowserWorkspace
    @Bindable var search: DocumentSearchPresentation
    let sidebarWidth: CGFloat
    /// The window's width: decides whether the primary actions fit in the bar.
    let windowWidth: CGFloat
    let isSidebarVisible: Bool
    var isTitleFocused: FocusState<Bool>.Binding
    let undoManager: UndoManager?
    let chooseFolder: () -> Void
    let openParentFolder: () -> Void
    let toggleSidebar: () -> Void
    let newDocument: () -> Void
    let settings: () -> Void

    @Environment(\.chromePalette) private var chromePalette

    /// Wide layout once the bar fits the primary actions beside the filename's wide
    /// floor; narrower, every action sits behind `>`.
    private var showsPrimaryActions: Bool {
        windowWidth >= KissmarkMetrics.macHeaderWideWidth(sidebarWidth: isSidebarVisible ? sidebarWidth : nil)
    }

    var body: some View {
        HStack(spacing: 0) {
            sidebarLane

            if isSidebarVisible {
                Divider()
                    .kissmarkChromeDivider(chromePalette)
            }

            HStack(spacing: KissmarkMetrics.toolbarItemGap) {
                KissmarkFilenameField(
                    text: $workspace.titleDraft,
                    isFocused: isTitleFocused,
                    isEditable: workspace.session?.mode == .edit,
                    minWidth: showsPrimaryActions
                        ? KissmarkMetrics.toolbarTitleMinWidth
                        : KissmarkMetrics.toolbarTitleCompactMinWidth,
                    onSubmit: { workspace.commitTitle(undoManager: undoManager) }
                )
                Spacer(minLength: 0)
                KissmarkToolbarCluster(
                    items: KissmarkDocumentToolbarItems.items(
                        for: workspace,
                        undoManager: undoManager,
                        newDocument: newDocument,
                        settings: settings
                    ),
                    collapsesOverflow: !showsPrimaryActions,
                    showsPrimaryOnly: showsPrimaryActions
                )
            }
            .padding(.leading, isSidebarVisible ? KissmarkMetrics.sidebarDividerInset : KissmarkMetrics.sidebarInset)
        }
        .frame(height: KissmarkMetrics.sidebarHeaderHeight)
        .background(KissmarkTitleBarDoubleClickArea())
        .background(chromePalette?.chromeBackground ?? Color(nsColor: .windowBackgroundColor))
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("folder-browser-shell-header")
    }

    /// Occupies exactly the sidebar column's width while it is visible, so the bar's
    /// separator aligns with the split view; collapsed, it retains both toggles.
    private var sidebarLane: some View {
        HStack(spacing: KissmarkMetrics.iconLabelGap) {
            KissmarkSidebarToggleButton(isSidebarVisible: isSidebarVisible, action: toggleSidebar)
            KissmarkIconButton(
                title: "문서 검색",
                lucide: .fileSearch,
                active: isSidebarVisible && search.isFieldVisible,
                accessibilityIdentifier: "document-search-toggle"
            ) {
                if !isSidebarVisible {
                    toggleSidebar()
                    search.isFieldVisible = true
                } else {
                    search.isFieldVisible.toggle()
                }
            }
            .accessibilityValue(Text(search.isFieldVisible && isSidebarVisible ? "expanded" : "collapsed"))

            if isSidebarVisible {
                KissmarkFolderControl(
                    folderName: workspace.folderDisplayName,
                    isSingleFileWorkspace: workspace.isSingleFileWorkspace,
                    action: chooseFolder,
                    openParentFolder: openParentFolder
                )
                .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
        .padding(.leading, KissmarkMetrics.sidebarInset)
        .padding(.trailing, isSidebarVisible ? KissmarkMetrics.sidebarDividerInset : 0)
        .frame(width: isSidebarVisible ? sidebarWidth : nil, alignment: .leading)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("sidebar-chrome-header")
    }
}
#endif
