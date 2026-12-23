import Foundation
import Observation
#if os(macOS)
import AppKit
#else
import UIKit
#endif

enum WorkspaceConfirmation: Equatable {
    case discardChanges
    /// A draft with text is about to be replaced: 저장 / 저장 안 함 / 취소.
    case saveDraft
}

struct WorkspaceNotice: Equatable {
    let title: String
    let message: String
}

@MainActor
@Observable
final class FolderBrowserWorkspace {
    static let noDocumentTitle = String.kissmarkLocalized("문서 없음")

    let folder: SelectedFolder

    var selectedDocumentURL: URL?
    var session: DocumentSession?
    var expandedFolderURLs: Set<URL> = []
    var errorMessage: String?
    /// Filename field text. Owned here so every action can commit it first.
    var titleDraft = FolderBrowserWorkspace.noDocumentTitle
    var pendingConfirmation: WorkspaceConfirmation?
    var notice: WorkspaceNotice?
    /// Bumped when a new draft opens; the view moves focus into the filename field.
    var titleFocusRequest = 0
    /// 보관 without a 보관 폴더 asks for one; picking it archives right away.
    var isArchiveFolderPickerPresented = false
    /// The file 보관 was asked for while the picker is up, with its own grant: Finder or kissmark-mcp can
    /// open another Document or Folder meanwhile, which drops the grants held here.
    @ObservationIgnored var archiveRequest: (url: URL, access: FolderAccess)?
    /// What the 저장 / 저장 안 함 answer to `.saveDraft` continues with.
    @ObservationIgnored var pendingDraftAction: (() -> Void)?
    @ObservationIgnored private var exitObserver: NSObjectProtocol?
    /// 검토 card payload for the open Document; `nil` without memory or a Document.
    var review: DocumentReview?

    /// Direct children of every Folder listed so far, keyed by Folder URL. The root is listed
    /// by `start()`; any other Folder is listed the first time it is expanded.
    var childrenByFolder: [URL: [FolderTreeNode]] = [:]
    /// The background load each Folder waits on. A load whose id is gone from here is stale.
    @ObservationIgnored var currentLoadIDs: [URL: Int] = [:]
    /// Every load still running, stale ones included, so `folderLoadsSettled()` can await them.
    @ObservationIgnored var loadTasks: [Int: Task<Void, Never>] = [:]
    @ObservationIgnored var nextLoadID = 0

    private var access: FolderAccess?
    /// Security-scoped access for a pinned Document opened outside the current Folder.
    var externalDocumentAccess: FolderAccess?
    var hasStarted = false
    /// Old Folder-relative path of a Document renamed while dirty; consumed by the next flush's mirror.
    var pendingMirrorPreviousURL: URL?
    private let initialDocumentURL: URL?
    let bookmarks: FolderBookmarks
    let mirror: MirrorCoordinator?
    let memory: MemoryStore?
    let defaults: UserDefaults
    @ObservationIgnored private var defaultsObserver: NSObjectProtocol?
    /// Coming back to the app (after deleting or moving a file in Finder, say) re-checks
    /// 고정됨 and 최근 so rows whose file is gone disappear.
    @ObservationIgnored private var activationObserver: NSObjectProtocol?
    /// Polls the open Document's file so an outside write shows without ⌘R (`checkDiskChange`).
    @ObservationIgnored private var diskWatchTask: Task<Void, Never>?
    /// The disk version a notice already reported while edits were kept: one notice per outside write.
    @ObservationIgnored var heldDiskVersion: DocumentFileVersion?
    /// The replies the 검토 card shows (`checkAgentActivity`).
    @ObservationIgnored var shownRepliesVersion: Date?
    var shownRecentCount: Int
    let openOutside: (URL) -> Void

    init(
        folder: SelectedFolder,
        initialDocumentURL: URL? = nil,
        bookmarks: FolderBookmarks? = nil,
        mirror: MirrorCoordinator? = nil,
        memory: MemoryStore? = nil,
        defaults: UserDefaults = KissmarkDefaults.app,
        openOutside: @escaping (URL) -> Void = { _ in }
    ) {
        self.folder = folder
        self.initialDocumentURL = initialDocumentURL
        self.bookmarks = bookmarks ?? FolderBookmarks()
        self.mirror = mirror
        self.memory = memory
        self.defaults = defaults
        self.shownRecentCount = KissmarkRecentCount.value(in: defaults)
        self.openOutside = openOutside
    }

    /// Pinned Documents kept at the top of the sidebar regardless of the current Folder path.
    /// Records whose file is gone are not listed (the memory record stays).
    var pinnedDocuments: [RecentDocument] = []
    /// `pinnedDocuments` under one normalization (`normalizedPath`), so a URL is matched however it is spelled.
    var pinnedPaths: Set<String> = []

    /// Up to `KissmarkRecentCount` existing, most recently opened, unpinned Documents, newest first;
    /// refreshed after every recorded open, pin change, Folder listing, and setting change.
    var recentDocuments: [RecentDocument] = []

    var isCurrentDocumentPinned: Bool {
        guard let url = session?.sourceURL else { return false }
        return isDocumentPinned(url)
    }

    func isDocumentPinned(_ url: URL) -> Bool {
        pinnedPaths.contains(Self.normalizedPath(of: url))
    }

    /// Root Folders; an expanded Folder carries its listed children, a collapsed one `[]`.
    var rootFolders: [FolderTreeNode] {
        rootNodes.filter { $0.kind == .folder }.map(attachingListedChildren)
    }

    var rootDocuments: [FolderTreeNode] {
        rootNodes.filter { $0.kind == .document }
    }

    private var rootNodes: [FolderTreeNode] {
        childrenByFolder[folder.rootURL] ?? []
    }

    /// The root was listed and is empty. False before the first listing and after a failed
    /// one (the sidebar then shows the read error, not an empty-Folder hint).
    var isRootFolderEmpty: Bool {
        !folder.isSingleFile && childrenByFolder[folder.rootURL]?.isEmpty == true
    }

    /// Fills in cached children of expanded Folders. Walks memory only, never the disk.
    private func attachingListedChildren(_ node: FolderTreeNode) -> FolderTreeNode {
        guard expandedFolderURLs.contains(node.url), let children = childrenByFolder[node.url] else { return node }
        var node = node
        node.children = children.map(attachingListedChildren)
        return node
    }

    /// Folder control label: the browsed Folder (the picked Document's parent in a
    /// single-file workspace).
    var folderDisplayName: String {
        folder.rootURL.lastPathComponent
    }

    /// The grant covers one Document only (its parent Folder is not granted).
    var isSingleFileWorkspace: Bool { folder.isSingleFile }

    func start() {
        guard !hasStarted else { return }
        hasStarted = true
        access = folder.acquire()
        loadTree()
        defaultsObserver = NotificationCenter.default.addObserver(
            forName: UserDefaults.didChangeNotification, object: defaults, queue: .main
        ) { [weak self] _ in
            MainActor.assumeIsolated {
                guard let self, self.shownRecentCount != KissmarkRecentCount.value(in: self.defaults) else { return }
                self.refreshRecents()
            }
        }
        #if os(macOS)
        let activation = NSApplication.didBecomeActiveNotification
        #else
        let activation = UIApplication.didBecomeActiveNotification
        #endif
        activationObserver = NotificationCenter.default.addObserver(
            forName: activation, object: nil, queue: .main
        ) { [weak self] _ in
            MainActor.assumeIsolated { self?.refreshRecents() }
        }
        if let failed = mirror?.takeUndeliveredFailures(), !failed.isEmpty {
            reportMirrorFailures(failed)
        }
        exitObserver = NotificationCenter.default.addObserver(
            forName: Self.exitNotification, object: nil, queue: .main
        ) { [weak self] _ in
            MainActor.assumeIsolated { self?.persistForExit() }
        }
        if let initialDocumentURL {
            selectDocument(initialDocumentURL)
        }
        diskWatchTask = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: Self.diskPollInterval)
                guard !Task.isCancelled, let self else { return }
                #if os(macOS)
                // First: a reload also refreshes the card, and a wait it picked up would not bounce the Dock icon.
                self.checkAgentActivity()
                #endif
                self.checkDiskChange()
            }
        }
    }

    func stop() {
        guard hasStarted else { return }
        hasStarted = false
        if let exitObserver { NotificationCenter.default.removeObserver(exitObserver) }
        if let defaultsObserver { NotificationCenter.default.removeObserver(defaultsObserver) }
        if let activationObserver { NotificationCenter.default.removeObserver(activationObserver) }
        defaultsObserver = nil
        activationObserver = nil
        exitObserver = nil
        diskWatchTask?.cancel()
        diskWatchTask = nil
        heldDiskVersion = nil
        // A prompt dismissed without an answer leaves its action (and any grant it holds).
        pendingDraftAction = nil
        // Loads still running finish after the grant is released; their results are dropped.
        currentLoadIDs.removeAll()
        persistForExit()
        // This workspace is going away; the next one's `start()` shows what failed here.
        mirror?.deferFailures(mirror(session: session))
        externalDocumentAccess?.release()
        externalDocumentAccess = nil
        access?.release()
        access = nil
    }

    #if os(macOS)
    private static let exitNotification = NSApplication.willTerminateNotification
    #else
    private static let exitNotification = UIApplication.didEnterBackgroundNotification
    #endif

    /// Quit or teardown: nobody can answer a prompt, so a draft with text gets its file
    /// and a pending autosave is written now rather than lost with the debounce.
    private func persistForExit() {
        if isUnsavedDraft {
            commitTitle()
            if !saveDraft(), let session {
                // Nobody can fix a rejected name now: keep the text under the default title.
                session.rename(to: String.kissmarkLocalized("제목 없음"))
                saveDraft()
            }
        } else {
            session?.flushToDisk()
        }
    }
}

/// Settings › 일반 › 최근 문서 개수: how many Documents 최근 lists. 0 hides the section.
enum KissmarkRecentCount {
    static let storageKey = "kissmark.recent-count"
    static let defaultValue = 8
    static let range = 0...30

    static func value(in defaults: UserDefaults) -> Int {
        guard defaults.object(forKey: storageKey) != nil else { return defaultValue }
        return min(max(defaults.integer(forKey: storageKey), range.lowerBound), range.upperBound)
    }
}
