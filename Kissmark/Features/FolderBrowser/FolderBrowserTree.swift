import SwiftUI

enum KissmarkPath {
    /// The user's real home. `NSHomeDirectory()` is the app container inside the sandbox.
    static let home = getpwuid(getuid()).map { String(cString: $0.pointee.pw_dir) } ?? NSHomeDirectory()

    /// `path` with a leading `home` shown as `~`.
    static func abbreviatingHome(_ path: String, home: String = KissmarkPath.home) -> String {
        if path == home { return "~" }
        return path.hasPrefix(home + "/") ? "~" + path.dropFirst(home.count) : path
    }
}

struct FolderBrowserTree: View {
    let folders: [FolderTreeNode]
    let documents: [FolderTreeNode]
    let selectedDocumentURL: URL?
    let isExpanded: (URL) -> Bool
    let toggleFolder: (URL) -> Void
    let selectDocument: (URL) -> Void
    var pinned: [RecentDocument] = []
    var selectPinned: (RecentDocument) -> Void = { _ in }
    var recents: [RecentDocument] = []
    var selectRecent: (RecentDocument) -> Void = { _ in }
    var isPinnedURL: (URL) -> Bool = { _ in false }
    var togglePinRecent: (RecentDocument) -> Void = { _ in }
    var togglePinURL: (URL) -> Void = { _ in }
    /// The browsed Folder was listed and holds no subfolder and no Markdown Document.
    var showsEmptyFolderHint = false
    @Environment(\.chromePalette) private var chromePalette
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    /// One selection wash shared by every Document row, so it glides between them.
    @Namespace private var selectionNamespace
    /// Accordion state of the sidebar sections: 고정됨 starts collapsed, 최근 open (the
    /// quick way back into recent work; pinned items are the long-lived shortlist).
    @AppStorage("kissmark.sidebar.pinned-expanded") private var isPinnedExpanded = false
    @AppStorage("kissmark.sidebar.recents-expanded") private var isRecentsExpanded = true

    private func toggleSection(_ expanded: Binding<Bool>) {
        withAnimation(KissmarkMotion.spring(reduceMotion: reduceMotion)) { expanded.wrappedValue.toggle() }
    }

    private var rowTransition: AnyTransition {
        reduceMotion ? .opacity : .opacity.combined(with: .offset(y: -KissmarkMotion.entranceRise))
    }

    /// Recents store the symlink-resolved NFC path, so compare in that form.
    private func isSelected(_ recent: RecentDocument) -> Bool {
        selectedDocumentURL?.resolvingSymlinksInPath().path.precomposedStringWithCanonicalMapping == recent.path
    }

    /// Every visible row of the Folder section in display order, flattened so the
    /// `LazyVStack` builds only the rows on screen, however deep the expansion goes.
    private var folderRows: [FolderTreeRow] {
        var rows: [FolderTreeRow] = []
        var pending = folders.reversed().map { FolderTreeRow(node: $0, depth: 0) }
        while let row = pending.popLast() {
            rows.append(row)
            guard row.node.kind == .folder, isExpanded(row.node.url) else { continue }
            let children = row.node.children ?? []
            let ordered = children.filter { $0.kind == .folder } + children.filter { $0.kind == .document }
            pending.append(contentsOf: ordered.reversed().map { FolderTreeRow(node: $0, depth: row.depth + 1) })
        }
        return rows
    }

    /// Hover hint path: absolute, home abbreviated with `~`.
    private static func displayPath(_ path: String) -> String {
        KissmarkPath.abbreviatingHome(path)
    }

    var body: some View {
        let rows = folderRows
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 0) {
                if !pinned.isEmpty {
                    FolderBrowserSectionHeader(
                        title: "고정됨",
                        identifier: "folder-browser-pinned-header",
                        isExpanded: isPinnedExpanded,
                        toggle: { toggleSection($isPinnedExpanded) }
                    )

                    if isPinnedExpanded {
                        ForEach(pinned, id: \.path) { item in
                            FolderBrowserDocumentRow(
                                name: item.title,
                                depth: 0,
                                isSelected: isSelected(item),
                                selectionNamespace: selectionNamespace,
                                select: { selectPinned(item) },
                                help: Self.displayPath(item.path),
                                washID: FolderBrowserSelectionWash.pinnedID,
                                identifier: "folder-browser-pinned",
                                icon: item.opener == "agent" ? .bot : .fileText,
                                isPinned: true,
                                onTogglePin: { togglePinRecent(item) }
                            )
                            // A Document moving between 고정됨 and 최근 is a different row: sharing the
                            // path as identity let SwiftUI keep the old row's overlay (a stale pin glyph).
                            .id("pinned:\(item.path)")
                        }

                        Divider()
                            .padding(.vertical, KissmarkMetrics.sidebarSectionGap)
                    }
                }

                if !recents.isEmpty {
                    FolderBrowserSectionHeader(
                        title: "최근",
                        identifier: "folder-browser-recents-header",
                        isExpanded: isRecentsExpanded,
                        toggle: { toggleSection($isRecentsExpanded) }
                    )

                    if isRecentsExpanded {
                        ForEach(recents, id: \.path) { recent in
                            FolderBrowserDocumentRow(
                                name: recent.title,
                                depth: 0,
                                isSelected: isSelected(recent),
                                selectionNamespace: selectionNamespace,
                                select: { selectRecent(recent) },
                                help: Self.displayPath(recent.path),
                                washID: FolderBrowserSelectionWash.recentID,
                                identifier: "folder-browser-recent",
                                icon: recent.opener == "agent" ? .bot : .fileText,
                                isPinned: false,
                                onTogglePin: { togglePinRecent(recent) }
                            )
                            .id("recent:\(recent.path)")
                        }

                        Divider()
                            .padding(.vertical, KissmarkMetrics.sidebarSectionGap)
                    }
                }

                ForEach(rows) { row in
                    Group {
                        if row.node.kind == .folder {
                            FolderBrowserFolderRow(
                                node: row.node,
                                depth: row.depth,
                                isExpanded: isExpanded(row.node.url),
                                toggle: { toggleFolder(row.node.url) }
                            )
                        } else {
                            FolderBrowserDocumentRow(
                                name: row.node.name,
                                depth: row.depth,
                                isSelected: selectedDocumentURL == row.node.url,
                                selectionNamespace: selectionNamespace,
                                select: { selectDocument(row.node.url) },
                                help: Self.displayPath(row.node.url.path),
                                isPinned: isPinnedURL(row.node.url),
                                onTogglePin: { togglePinURL(row.node.url) }
                            )
                        }
                    }
                    .transition(rowTransition)
                }

                if !folders.isEmpty, !documents.isEmpty {
                    Divider()
                        .padding(.vertical, KissmarkMetrics.sidebarSectionGap)
                }

                ForEach(documents) { node in
                    FolderBrowserDocumentRow(
                        name: node.name,
                        depth: 0,
                        isSelected: selectedDocumentURL == node.url,
                        selectionNamespace: selectionNamespace,
                        select: { selectDocument(node.url) },
                        help: Self.displayPath(node.url.path),
                        isPinned: isPinnedURL(node.url),
                        onTogglePin: { togglePinURL(node.url) }
                    )
                }

                if showsEmptyFolderHint, folders.isEmpty, documents.isEmpty {
                    Text("이 폴더에는 Markdown 문서가 없습니다. 새로 만드세요.")
                        .font(KissmarkType.caption)
                        .foregroundStyle(chromePalette?.chromeMuted ?? .secondary)
                        .fixedSize(horizontal: false, vertical: true)
                        .padding(.horizontal, KissmarkMetrics.treeRowInlineInset)
                        .padding(.vertical, KissmarkMetrics.sidebarSectionGap)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .accessibilityIdentifier("folder-browser-empty")
                }
            }
            // Only the Folder section's rows (a Folder opening) animate as a list. 고정됨 / 최근
            // membership and order change at once: an animated move or insert/remove cross-fades
            // the row texts and leaves a bare wash. The selection wash glides inside its own row.
            .animation(KissmarkMotion.spring(reduceMotion: reduceMotion), value: rows.map(\.id))
            .padding(.leading, KissmarkMetrics.sidebarInset)
            .padding(.trailing, KissmarkMetrics.sidebarDividerInset)
            .padding(.top, KissmarkMetrics.headerContentGap)
            .padding(.bottom, KissmarkMetrics.emptyStateBodyActionGap)
            .foregroundStyle(chromePalette?.chromePrimary ?? .primary)
        }
        .background(Color.clear)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("folder-browser-tree")
    }
}

/// Accordion header of 고정됨 / 최근: a folder-row disclosure chevron and the caption label.
private struct FolderBrowserSectionHeader: View {
    let title: LocalizedStringKey
    let identifier: String
    let isExpanded: Bool
    let toggle: () -> Void
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.chromePalette) private var chromePalette
    @State private var isHovered = false

    var body: some View {
        Button(action: toggle) {
            HStack(spacing: KissmarkMetrics.disclosureIconGap) {
                KissmarkLucideImage(icon: .chevronRight, pointSize: KissmarkMetrics.disclosureGlyphSize)
                    .frame(width: KissmarkMetrics.disclosureSlotSize, height: KissmarkMetrics.disclosureSlotSize)
                    .rotationEffect(.degrees(isExpanded ? 90 : 0))
                    .animation(KissmarkMotion.snappy(reduceMotion: reduceMotion), value: isExpanded)
                Text(title)
                    .font(KissmarkType.caption)
                Spacer(minLength: 0)
            }
            .foregroundStyle(chromePalette?.chromeMuted ?? .secondary)
            .padding(.horizontal, KissmarkMetrics.treeRowInlineInset)
            .frame(maxWidth: .infinity, minHeight: KissmarkMetrics.treeRowHeight, alignment: .leading)
            .background {
                RoundedRectangle(cornerRadius: KissmarkMetrics.treeSelectionRadius, style: .continuous)
                    .fill((chromePalette?.chromePrimary ?? .primary).opacity(KissmarkMetrics.treeHoverOpacity))
                    .opacity(isHovered ? 1 : 0)
                    .animation(KissmarkMotion.fade(reduceMotion: reduceMotion), value: isHovered)
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .onHover { isHovered = $0 }
        .accessibilityAddTraits(.isHeader)
        .accessibilityValue(Text(isExpanded ? "expanded" : "collapsed"))
        .accessibilityIdentifier(identifier)
    }
}

private struct FolderTreeRow: Identifiable {
    let node: FolderTreeNode
    let depth: Int
    var id: URL { node.url }
}

private enum FolderBrowserSelectionWash {
    static let id = "folder-browser-selection-wash"
    /// A Document shown in 고정됨, 최근, or the tree draws separate washes so namespaces stay apart.
    static let pinnedID = "folder-browser-pinned-selection-wash"
    static let recentID = "folder-browser-recent-selection-wash"
}

private struct FolderBrowserFolderRow: View {
    let node: FolderTreeNode
    let depth: Int
    let isExpanded: Bool
    let toggle: () -> Void
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.chromePalette) private var chromePalette
    @State private var isHovered = false

    private var hoverColor: Color { chromePalette?.chromePrimary ?? .primary }

    var body: some View {
        Button {
            toggle()
        } label: {
            HStack(spacing: 0) {
                KissmarkLucideImage(
                    icon: .chevronRight,
                    pointSize: KissmarkMetrics.disclosureGlyphSize
                )
                .frame(
                    width: KissmarkMetrics.disclosureSlotSize,
                    height: KissmarkMetrics.disclosureSlotSize
                )
                .rotationEffect(.degrees(isExpanded ? 90 : 0))
                .animation(KissmarkMotion.snappy(reduceMotion: reduceMotion), value: isExpanded)
                .padding(.trailing, KissmarkMetrics.disclosureIconGap)

                // Both glyphs stay mounted so folder ↔ folderOpen crossfades.
                ZStack {
                    KissmarkLucideImage(icon: .folder, pointSize: KissmarkMetrics.treeIconSize)
                        .opacity(isExpanded ? 0 : 1)
                    KissmarkLucideImage(icon: .folderOpen, pointSize: KissmarkMetrics.treeIconSize)
                        .opacity(isExpanded ? 1 : 0)
                }
                .animation(KissmarkMotion.snappy(reduceMotion: reduceMotion), value: isExpanded)
                .padding(.trailing, KissmarkMetrics.iconLabelGap)

                Text(node.name)
                    .font(KissmarkType.font(.body))
                    .lineLimit(1)
                    .truncationMode(.tail)
                    .accessibilityIdentifier("folder-browser-folder")

                Spacer(minLength: 0)
            }
            .padding(.horizontal, KissmarkMetrics.treeRowInlineInset)
            .padding(.leading, CGFloat(depth) * KissmarkMetrics.treeIndent)
            .frame(maxWidth: .infinity, minHeight: KissmarkMetrics.treeRowHeight, alignment: .leading)
            .background {
                RoundedRectangle(
                    cornerRadius: KissmarkMetrics.treeSelectionRadius,
                    style: .continuous
                )
                .fill(hoverColor.opacity(KissmarkMetrics.treeHoverOpacity))
                .opacity(isHovered ? 1 : 0)
                .animation(KissmarkMotion.fade(reduceMotion: reduceMotion), value: isHovered)
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .onHover { isHovered = $0 }
        .onKeyPress(.rightArrow) {
            guard !isExpanded else { return .ignored }
            toggle()
            return .handled
        }
        .onKeyPress(.leftArrow) {
            guard isExpanded else { return .ignored }
            toggle()
            return .handled
        }
        .accessibilityLabel(Text(node.name))
        .accessibilityValue(Text(isExpanded ? "expanded" : "collapsed"))
    }
}

private struct FolderBrowserDocumentRow: View {
    let name: String
    let depth: Int
    let isSelected: Bool
    let selectionNamespace: Namespace.ID
    let select: () -> Void
    var help: String?
    var washID = FolderBrowserSelectionWash.id
    var identifier = "folder-browser-document"
    var icon: KissmarkLucide = .fileText
    var isPinned = false
    var onTogglePin: (() -> Void)?
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.chromePalette) private var chromePalette
    @State private var isHovered = false
    @State private var isPinHovered = false

    private var showsPinButton: Bool {
        onTogglePin != nil && (isPinned || isHovered)
    }

    private var pinTitle: LocalizedStringKey {
        isPinned ? "고정 해제" : "문서 고정"
    }

    var body: some View {
        Button(action: select) {
            HStack(spacing: 0) {
                Color.clear
                    .frame(
                        width: KissmarkMetrics.disclosureSlotSize,
                        height: KissmarkMetrics.disclosureSlotSize
                    )
                    .padding(.trailing, KissmarkMetrics.disclosureIconGap)

                KissmarkLucideImage(
                    icon: icon,
                    pointSize: KissmarkMetrics.treeIconSize
                )
                .padding(.trailing, KissmarkMetrics.iconLabelGap)

                Text(name)
                    .font(KissmarkType.font(.body))
                    .lineLimit(1)
                    .truncationMode(.tail)
                    .accessibilityIdentifier(identifier)

                Spacer(minLength: 0)
            }
            .padding(.leading, KissmarkMetrics.treeRowInlineInset + CGFloat(depth) * KissmarkMetrics.treeIndent)
            .padding(.trailing, showsPinButton ? KissmarkMetrics.treeRowActionTrailingReserve : KissmarkMetrics.treeRowInlineInset)
            .frame(maxWidth: .infinity, minHeight: KissmarkMetrics.treeRowHeight, alignment: .leading)
            .background {
                ZStack {
                    RoundedRectangle(
                        cornerRadius: KissmarkMetrics.treeSelectionRadius,
                        style: .continuous
                    )
                    .fill((chromePalette?.chromePrimary ?? .primary).opacity(KissmarkMetrics.treeHoverOpacity))
                    .opacity(isHovered && !isSelected ? 1 : 0)
                    .animation(KissmarkMotion.fade(reduceMotion: reduceMotion), value: isHovered)

                    // Only the selected row draws the wash; its own spring slides it
                    // from the previous row through the shared namespace.
                    if isSelected {
                        RoundedRectangle(
                            cornerRadius: KissmarkMetrics.treeSelectionRadius,
                            style: .continuous
                        )
                        .fill(chromePalette?.chromeAccentSoft ?? Color.accentColor.opacity(KissmarkMetrics.treeSelectionOpacity))
                        .matchedGeometryEffect(id: washID, in: selectionNamespace)
                    }
                }
                .animation(KissmarkMotion.spring(reduceMotion: reduceMotion), value: isSelected)
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        // On the row button itself, not on the whole row: applied after the overlay these
        // also renamed the pin button, which then read as the Document's name.
        .accessibilityLabel(Text(name))
        .accessibilityValue(Text(isSelected ? "selected" : ""))
        .overlay(alignment: .trailing) {
            if let onTogglePin, showsPinButton {
                Button(action: onTogglePin) {
                    KissmarkLucideImage(
                        icon: .pin,
                        pointSize: KissmarkMetrics.treeRowActionIconSize
                    )
                    .foregroundStyle(
                        isPinned
                            ? AnyShapeStyle(Color.accentColor)
                            : AnyShapeStyle((chromePalette?.chromeMuted ?? .secondary).opacity(isPinHovered ? 1 : KissmarkMetrics.treeRowActionMutedOpacity))
                    )
                    .frame(
                        width: KissmarkMetrics.treeRowActionSlotSize,
                        height: KissmarkMetrics.treeRowActionSlotSize
                    )
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .padding(.trailing, KissmarkMetrics.treeRowInlineInset)
                .onHover { isPinHovered = $0 }
                #if os(macOS)
                .kissmarkHoverHint(Text(pinTitle))
                #else
                .help(Text(pinTitle))
                #endif
                .accessibilityLabel(Text(pinTitle))
                .accessibilityIdentifier("\(identifier)-pin-button")
                .transition(.opacity)
            }
        }
        .onHover { isHovered = $0 }
        .contextMenu {
            if let onTogglePin {
                Button(action: onTogglePin) {
                    Label {
                        Text(pinTitle)
                    } icon: {
                        KissmarkLucideImage(icon: .pin, pointSize: KissmarkMetrics.treeRowActionIconSize)
                    }
                }
                .accessibilityIdentifier("\(identifier)-context-pin")
            }
        }
        .help(help ?? "")
    }
}
