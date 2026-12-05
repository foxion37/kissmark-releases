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

    private(set) var selectedDocumentURL: URL?
    private(set) var session: DocumentSession?
    private(set) var expandedFolderURLs: Set<URL> = []
    private(set) var errorMessage: String?
    /// Filename field text. Owned here so every action can commit it first.
    var titleDraft = FolderBrowserWorkspace.noDocumentTitle
    private(set) var pendingConfirmation: WorkspaceConfirmation?
    private(set) var notice: WorkspaceNotice?
    /// Bumped when a new draft opens; the view moves focus into the filename field.
    private(set) var titleFocusRequest = 0
    /// 보관 without a 보관 폴더 asks for one; picking it archives right away.
    var isArchiveFolderPickerPresented = false
    /// What the 저장 / 저장 안 함 answer to `.saveDraft` continues with.
    @ObservationIgnored private var pendingDraftAction: (() -> Void)?
    @ObservationIgnored private var exitObserver: NSObjectProtocol?
    /// 검토 card payload for the open Document; `nil` without memory or a Document.
    private(set) var review: DocumentReview?

    /// Direct children of every Folder listed so far, keyed by Folder URL. The root is listed
    /// by `start()`; any other Folder is listed the first time it is expanded.
    private var childrenByFolder: [URL: [FolderTreeNode]] = [:]
    /// The background load each Folder waits on. A load whose id is gone from here is stale.
    @ObservationIgnored private var currentLoadIDs: [URL: Int] = [:]
    /// Every load still running, stale ones included, so `folderLoadsSettled()` can await them.
    @ObservationIgnored private var loadTasks: [Int: Task<Void, Never>] = [:]
    @ObservationIgnored private var nextLoadID = 0

    private var access: FolderAccess?
    /// Security-scoped access for a pinned Document opened outside the current Folder.
    private var externalDocumentAccess: FolderAccess?
    private var hasStarted = false
    /// Old Folder-relative path of a Document renamed while dirty; consumed by the next flush's mirror.
    private var pendingMirrorPreviousURL: URL?
    private let initialDocumentURL: URL?
    private let bookmarks: FolderBookmarks
    private let mirror: MirrorCoordinator?
    private let memory: MemoryStore?
    private let defaults: UserDefaults
    @ObservationIgnored private var defaultsObserver: NSObjectProtocol?
    /// Coming back to the app (after deleting or moving a file in Finder, say) re-checks
    /// 고정됨 and 최근 so rows whose file is gone disappear.
    @ObservationIgnored private var activationObserver: NSObjectProtocol?
    private var shownRecentCount: Int
    private let openOutside: (URL) -> Void

    init(
        folder: SelectedFolder,
        initialDocumentURL: URL? = nil,
        bookmarks: FolderBookmarks? = nil,
        mirror: MirrorCoordinator? = nil,
        memory: MemoryStore? = nil,
        defaults: UserDefaults = .standard,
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
    private(set) var pinnedDocuments: [RecentDocument] = []
    /// `pinnedDocuments` under one normalization (`normalizedPath`), so a URL is matched however it is spelled.
    private var pinnedPaths: Set<String> = []

    /// Up to `KissmarkRecentCount` existing, most recently opened, unpinned Documents, newest first;
    /// refreshed after every recorded open, pin change, Folder listing, and setting change.
    private(set) var recentDocuments: [RecentDocument] = []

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

    /// An open draft (no file yet) holding text the user would lose.
    private var isUnsavedDraft: Bool {
        guard let session else { return false }
        return session.sourceURL == nil && session.isDirty
    }

    /// Runs `action` now, or parks it behind 저장 / 저장 안 함 / 취소 while a draft
    /// with text would be replaced.
    private func afterDraftDecision(_ action: @escaping () -> Void) {
        guard isUnsavedDraft else {
            action()
            return
        }
        pendingDraftAction = action
        pendingConfirmation = .saveDraft
    }

    func saveDraftAndContinue() {
        pendingConfirmation = nil
        let action = pendingDraftAction
        pendingDraftAction = nil
        if saveDraft() { action?() }
    }

    func discardDraftAndContinue() {
        pendingConfirmation = nil
        let action = pendingDraftAction
        pendingDraftAction = nil
        session = nil
        syncTitleDraft()
        refreshReview()
        action?()
    }

    func dismissDraftPrompt() {
        if pendingConfirmation == .saveDraft { pendingConfirmation = nil }
    }

    func dismissError() {
        errorMessage = nil
    }

    func toggleFolder(_ url: URL) {
        if expandedFolderURLs.contains(url) {
            expandedFolderURLs.remove(url)
        } else {
            expandedFolderURLs.insert(url)
            loadChildren(of: url)
        }
    }

    func isFolderExpanded(_ url: URL) -> Bool {
        expandedFolderURLs.contains(url)
    }

    /// Pins or unpins the currently open Document.
    func togglePinCurrentDocument() {
        guard let url = session?.sourceURL else { return }
        togglePin(url: url)
    }

    /// 경로 복사. The copy itself is invisible, so the notice repeats the path: the user
    /// learns both that it worked and where the Document actually lives.
    func copyDocumentPath() {
        guard let url = session?.sourceURL else { return }
        DocumentPathClipboard.copy(url)
        notice = WorkspaceNotice(
            title: String.kissmarkLocalized("경로 복사"),
            message: String(format: String.kissmarkLocalized("클립보드에 복사했습니다: %@"), url.path)
        )
    }

    /// Pins or unpins a Document by URL (Folder tree or active session).
    func togglePin(url: URL) {
        guard let memory else { return }
        if isDocumentPinned(url) {
            unpin(matching: Self.normalizedPath(of: url), memory: memory)
        } else {
            memory.setPinned(true, url: url)
        }
        refreshRecents()
    }

    /// Pins or unpins a row from 고정됨 / 최근.
    func togglePin(recent: RecentDocument) {
        guard let memory else { return }
        let url = URL(fileURLWithPath: recent.path)
        if isDocumentPinned(url) {
            unpin(matching: Self.normalizedPath(of: url), memory: memory)
        } else {
            memory.setPinned(true, path: recent.path, bookmark: recent.bookmark ?? bookmarkForReadablePath(recent.path))
        }
        refreshRecents()
    }

    /// Clears every pinned record that normalizes to `path`, under its stored spelling.
    private func unpin(matching path: String, memory: MemoryStore) {
        for record in pinnedDocuments where Self.normalizedPath(of: URL(fileURLWithPath: record.path)) == path {
            memory.setPinned(false, path: record.path)
        }
    }

    /// Opens a pinned Document directly in the detail pane regardless of the currently
    /// browsed Folder path, preserving the Folder tree.
    func openPinned(_ pinned: RecentDocument, undoManager: UndoManager? = nil) {
        let url = URL(fileURLWithPath: pinned.path)
        let root = Self.normalizedPath(of: folder.rootURL)
        if pinned.path.hasPrefix(root.hasSuffix("/") ? root : root + "/") {
            guard FileManager.default.fileExists(atPath: url.path) else {
                errorMessage = String.kissmarkLocalized("파일을 찾을 수 없습니다.")
                return
            }
            selectDocument(url, undoManager: undoManager)
            return
        }

        if let data = pinned.bookmark {
            var isStale = false
            if let resolved = try? URL(
                resolvingBookmarkData: data,
                options: SelectedFolder.resolutionOptions,
                relativeTo: nil,
                bookmarkDataIsStale: &isStale
            ) {
                let resolvedAccess = SelectedFolder(url: resolved, bookmarkData: data).acquire()
                if FileManager.default.fileExists(atPath: resolved.path) {
                    selectDocument(resolved, undoManager: undoManager, externalAccess: resolvedAccess)
                    return
                }
                resolvedAccess.release()
                errorMessage = String.kissmarkLocalized("파일을 찾을 수 없습니다.")
                return
            }
        }

        if let holder = heldFolder(containing: url) {
            let holderAccess = holder.acquire()
            if FileManager.default.fileExists(atPath: url.path) {
                if let refreshed = try? SelectedFolder.make(fromPicked: url).bookmarkData {
                    memory?.updateBookmark(refreshed, forPath: pinned.path)
                }
                selectDocument(url, undoManager: undoManager, externalAccess: holderAccess)
                return
            }
            holderAccess.release()
            errorMessage = String.kissmarkLocalized("파일을 찾을 수 없습니다.")
            return
        }

        guard FileManager.default.isReadableFile(atPath: url.path) else {
            errorMessage = String.kissmarkLocalized("파일을 찾을 수 없습니다.")
            return
        }
        selectDocument(url, undoManager: undoManager)
    }

    /// The contract tap rule: inside the browsed root opens in place; anywhere else
    /// resolves the stored bookmark and hands the file to the app model.
    func openRecent(_ recent: RecentDocument, undoManager: UndoManager? = nil) {
        let url = URL(fileURLWithPath: recent.path)
        let root = Self.normalizedPath(of: folder.rootURL)
        if recent.path.hasPrefix(root.hasSuffix("/") ? root : root + "/") {
            guard FileManager.default.fileExists(atPath: url.path) else {
                errorMessage = String.kissmarkLocalized("파일을 찾을 수 없습니다.")
                return
            }
            selectDocument(url, undoManager: undoManager)
            return
        }
        var isStale = false
        #if os(macOS)
        let options: URL.BookmarkResolutionOptions = .withSecurityScope
        #else
        let options: URL.BookmarkResolutionOptions = []
        #endif
        guard let data = recent.bookmark,
              let resolved = try? URL(resolvingBookmarkData: data, options: options, relativeTo: nil, bookmarkDataIsStale: &isStale)
        else {
            errorMessage = String.kissmarkLocalized("파일을 찾을 수 없습니다.")
            return
        }
        // The opened selection re-acquires its own grant; this one only covers the handoff.
        let didStart = resolved.startAccessingSecurityScopedResource()
        defer { if didStart { resolved.stopAccessingSecurityScopedResource() } }
        guard FileManager.default.fileExists(atPath: resolved.path) else {
            errorMessage = String.kissmarkLocalized("파일을 찾을 수 없습니다.")
            return
        }
        openOutside(resolved)
    }

    private func refreshRecents() {
        shownRecentCount = KissmarkRecentCount.value(in: defaults)
        // A row whose bookmark is missing or fails stays listed while a held Folder still reaches its file.
        let held = { [FolderBookmarkKind.main, .inbox, .archive].compactMap { try? self.bookmarks.load($0) } }
        pinnedDocuments = memory?.pinnedDocuments(existingOnly: true, heldFolders: held) ?? []
        pinnedPaths = Set(pinnedDocuments.map { Self.normalizedPath(of: URL(fileURLWithPath: $0.path)) })
        recentDocuments = memory?.recentDocuments(limit: shownRecentCount, excludingPinned: true, existingOnly: true, heldFolders: held) ?? []
    }

    private func heldFolder(containing url: URL) -> SelectedFolder? {
        for kind in [FolderBookmarkKind.main, .inbox, .archive] {
            guard let folder = try? bookmarks.load(kind), folder.contains(url) else { continue }
            return folder
        }
        return nil
    }

    private func bookmarkForReadablePath(_ path: String) -> Data? {
        let url = URL(fileURLWithPath: path)
        guard FileManager.default.fileExists(atPath: url.path) else { return nil }
        return try? SelectedFolder.make(fromPicked: url).bookmarkData
    }

    private static func normalizedPath(of url: URL) -> String {
        url.standardizedFileURL.resolvingSymlinksInPath().path.precomposedStringWithCanonicalMapping
    }

    /// Memory search over previously opened Documents; throws without an injected memory store.
    func searchMemory(query: String, project: String = "", agent: String = "") throws -> [DocumentSearchResult] {
        struct Unavailable: Error, LocalizedError {
            nonisolated var errorDescription: String? { String.kissmarkLocalized("메모리를 사용할 수 없습니다.") }
        }
        guard let memory else { throw Unavailable() }
        return try memory.searchDocuments(query: query, project: project, agent: agent)
    }

    func selectDocument(_ url: URL, undoManager: UndoManager? = nil, recordsOpen: Bool = false) {
        selectDocument(url, undoManager: undoManager, recordsOpen: recordsOpen, externalAccess: nil)
    }

    private func selectDocument(
        _ url: URL,
        undoManager: UndoManager? = nil,
        recordsOpen: Bool = false,
        externalAccess: FolderAccess?
    ) {
        var isDirectory: ObjCBool = false
        if FileManager.default.fileExists(atPath: url.path, isDirectory: &isDirectory),
           isDirectory.boolValue {
            externalAccess?.release()
            return
        }
        commitTitle(undoManager: undoManager)
        guard !isUnsavedDraft else {
            // The parked closure holds the grant until the prompt is answered.
            afterDraftDecision { [weak self] in
                self?.selectDocument(url, recordsOpen: recordsOpen, externalAccess: externalAccess)
            }
            return
        }
        guard session?.sourceURL != url else {
            externalAccess?.release()
            selectedDocumentURL = url
            // External request for the already-open Document still records an
            // open; a tree click on the selected Document does not.
            if recordsOpen, let session {
                memory?.recordOpen(url: url, text: session.text)
                refreshRecents()
                refreshReview()
            }
            return
        }

        session?.flushToDisk()
        reportMirrorFailures(mirror(session: session))
        pendingMirrorPreviousURL = nil
        // Release the outgoing external grant only after its edits have been flushed.
        externalDocumentAccess?.release()
        externalDocumentAccess = externalAccess
        do {
            let openedSession = try DocumentSession(
                snapshot: DocumentFileStore().load(from: url)
            )
            installLockedWriteMirror(on: openedSession)
            session = openedSession
            selectedDocumentURL = url
            memory?.recordOpen(url: url, text: openedSession.text)
            refreshRecents()
        } catch UbiquitousFileAccessError.downloadInProgress {
            externalDocumentAccess?.release()
            externalDocumentAccess = nil
            session = nil
            selectedDocumentURL = nil
            errorMessage = String.kissmarkLocalized("iCloud에서 문서를 내려받는 중입니다.")
            recordFailedOpen(url)
        } catch {
            externalDocumentAccess?.release()
            externalDocumentAccess = nil
            session = nil
            selectedDocumentURL = nil
            errorMessage = String.kissmarkLocalized("이 문서를 열 수 없습니다.")
            recordFailedOpen(url)
        }
        syncTitleDraft()
        refreshReview()
    }

    /// An open request whose load failed (not-yet-downloaded iCloud copy, unreadable
    /// bytes) still counts as an open: the agent or the user asked for this file, so it
    /// stays at the top of the recents list and can be retried from there after the
    /// workspace is replaced.
    private func recordFailedOpen(_ url: URL) {
        guard FileManager.default.fileExists(atPath: url.path) else { return }
        memory?.recordOpen(url: url, text: nil)
        refreshRecents()
    }

    /// ⌘R gate: the window is about to be rebuilt from disk. Unsaved edits win: a dirty
    /// Document refuses, because re-reading would drop them and saving first would
    /// overwrite changes an agent made on disk.
    func prepareReload(undoManager: UndoManager? = nil) -> Bool {
        commitTitle(undoManager: undoManager)
        guard let session, session.isDirty else { return true }
        notice = WorkspaceNotice(
            title: String.kissmarkLocalized("새로고침"),
            message: String.kissmarkLocalized("저장되지 않은 변경이 있어 새로고침하지 않았습니다.")
        )
        return false
    }

    /// 새 문서: an empty draft in Edit Mode. Nothing reaches the disk until its first
    /// 저장, which names the file after the filename field.
    func newDraft(undoManager: UndoManager? = nil) {
        commitTitle(undoManager: undoManager)
        guard !folder.isSingleFile else {
            errorMessage = String.kissmarkLocalized("상위 폴더를 열어야 새 문서를 만들 수 있습니다.")
            return
        }
        afterDraftDecision { [weak self] in self?.openDraft() }
    }

    private func openDraft() {
        session?.flushToDisk()
        reportMirrorFailures(mirror(session: session))
        pendingMirrorPreviousURL = nil
        externalDocumentAccess?.release()
        externalDocumentAccess = nil
        session = DocumentSession()
        selectedDocumentURL = nil
        syncTitleDraft()
        refreshReview()
        titleFocusRequest += 1
    }

    /// A draft's first 저장: writes `<title>.md` into the browsed root (numbered when
    /// the name is taken) and turns the draft into an ordinary Document.
    @discardableResult
    private func saveDraft() -> Bool {
        guard let session, session.sourceURL == nil else { return false }
        do {
            let snapshot = try FolderBrowserStore().createDocument(
                named: session.title,
                text: session.text,
                in: folder.rootURL,
                within: folder.rootURL
            )
            session.adopt(snapshot)
            installLockedWriteMirror(on: session)
            selectedDocumentURL = snapshot.url
            refreshChildren(of: folder.rootURL)
            memory?.recordOpen(url: snapshot.url, text: session.text)
            refreshRecents()
            syncTitleDraft()
            refreshReview()
            reportMirrorFailures(mirror(session: session))
            return true
        } catch let error as FolderBrowserError {
            // Only the name validation blames the name; a disk failure must say so.
            errorMessage = error == .invalidDocumentName
                ? String.kissmarkLocalized("새 문서 이름을 다시 확인하세요.")
                : String.kissmarkLocalized("폴더 안에 문서를 만들 수 없습니다.")
            return false
        } catch {
            errorMessage = String.kissmarkLocalized("새 문서를 만들지 못했습니다. 폴더에 쓸 수 있는지 확인하세요.")
            return false
        }
    }

    /// 수정 / 저장 — the single mode button.
    func toggleDocumentMode(undoManager: UndoManager? = nil) {
        if session?.mode == .read {
            editDocument(undoManager: undoManager)
        } else {
            saveDocument(undoManager: undoManager)
        }
    }

    /// 수정 (⌘E): Read Mode → Edit Mode.
    func editDocument(undoManager: UndoManager? = nil) {
        commitTitle(undoManager: undoManager)
        guard let session, session.mode == .read else { return }
        session.setMode(.edit)
        syncTitleDraft()
    }

    /// 저장 (⌘S): writes the Document now (a draft gets its file first), mirrors it,
    /// and returns to Read Mode. In Read Mode there is nothing left to write.
    func saveDocument(undoManager: UndoManager? = nil) {
        commitTitle(undoManager: undoManager)
        guard let session, session.mode == .edit else { return }
        if session.sourceURL == nil, !saveDraft() { return }
        session.setMode(.read)
        syncTitleDraft()
        reportMirrorFailures(mirror(session: session))
    }

    /// 코드 보기 / 렌더 보기. Read/Edit alone decides editability; this only picks the
    /// surface, and a newly opened Document starts rendered (a source-only one in source,
    /// where the toggle does nothing).
    func toggleDocumentViewMode(undoManager: UndoManager? = nil) {
        commitTitle(undoManager: undoManager)
        guard let session, !session.isSourceOnly else { return }
        session.viewMode = session.viewMode == .render ? .source : .render
    }

    /// 변경 표시 on/off. The baseline is the session's `changeBaseline` (the text when 수정 last started); a newly opened Document starts off.
    func toggleDocumentChanges(undoManager: UndoManager? = nil) {
        commitTitle(undoManager: undoManager)
        guard let session else { return }
        session.showsChanges.toggle()
    }

    /// The surface's `final` change arrives after Lock returned, so the Lock-time mirror can miss it.
    /// The session calls back once the Read-Mode write reached the disk; the existing `isDirty`
    /// guard then keeps a failed save out of the target.
    private func installLockedWriteMirror(on session: DocumentSession) {
        // Bound to this session: by the time a late final change lands, `self.session` may be another Document.
        session.onLockedWrite = { [weak self, weak session] in
            guard let self, let session else { return }
            self.reportMirrorFailures(self.mirror(session: session))
        }
    }

    func requestClose(undoManager: UndoManager? = nil) {
        commitTitle(undoManager: undoManager)
        guard let session else { return }
        if session.sourceURL == nil {
            afterDraftDecision { [weak self] in self?.closeDocument() }
            return
        }
        switch session.requestClose() {
        case .close:
            closeDocument()
        case .confirmDiscard:
            pendingConfirmation = .discardChanges
        }
    }

    func confirmDiscard() {
        pendingConfirmation = nil
        session?.discardChanges()
        externalDocumentAccess?.release()
        externalDocumentAccess = nil
        session = nil
        selectedDocumentURL = nil
        pendingMirrorPreviousURL = nil
        syncTitleDraft()
        refreshReview()
    }

    func cancelConfirmation() {
        pendingConfirmation = nil
        pendingDraftAction = nil
    }

    func closeDocument() {
        session?.flushToDisk()
        reportMirrorFailures(mirror(session: session))
        externalDocumentAccess?.release()
        externalDocumentAccess = nil
        session = nil
        selectedDocumentURL = nil
        pendingMirrorPreviousURL = nil
        syncTitleDraft()
        refreshReview()
    }

    /// Commits the filename field. Read Mode and blank drafts revert to the current title.
    func commitTitle(undoManager: UndoManager? = nil) {
        guard let session else {
            titleDraft = Self.noDocumentTitle
            return
        }
        guard session.mode == .edit else {
            titleDraft = session.title
            return
        }
        let trimmed = titleDraft.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, trimmed != session.title else {
            titleDraft = session.title
            return
        }

        let previousTitle = session.title
        guard let renamedURL = renameDocument(to: trimmed) else {
            titleDraft = session.title
            return
        }
        titleDraft = session.title

        undoManager?.registerUndo(withTarget: self) { target in
            MainActor.assumeIsolated {
                guard target.session?.sourceURL == renamedURL else { return }
                _ = target.renameDocument(to: previousTitle)
                target.syncTitleDraft()
            }
        }
        undoManager?.setActionName(String.kissmarkLocalized("이름 바꾸기"))
    }

    func archive(undoManager: UndoManager? = nil) {
        let noticeBefore = notice
        commitTitle(undoManager: undoManager)
        // 보관 copies what is on disk, so a draft gets its file first.
        if let session, session.sourceURL == nil, !saveDraft() { return }
        if session != nil, (try? bookmarks.load(.archive)) == nil {
            // `chooseArchiveFolder` archives again once a folder is picked.
            isArchiveFolderPickerPresented = true
            return
        }
        // A mirror failure from the rename just committed must survive the Archive notice.
        let renameNotice = notice != noticeBefore ? notice?.message : nil
        let message = [archiveMessage(), renameNotice].compactMap { $0 }.joined(separator: "\n")
        notice = WorkspaceNotice(title: String.kissmarkLocalized("보관"), message: message)
        reportMirrorFailures(mirror(session: session))
    }

    /// The 보관 폴더 picked from the 보관 prompt; the open Document is archived right away.
    func chooseArchiveFolder(_ result: Result<[URL], any Error>) {
        guard ManagedFolderConfiguration.apply(result, for: .archive, store: bookmarks) else {
            errorMessage = String.kissmarkLocalized("폴더를 저장하지 못했습니다. 다시 선택해 주세요.")
            return
        }
        archive()
    }

    func dismissNotice() {
        notice = nil
    }

    private func archiveMessage() -> String {
        guard let session else { return String.kissmarkLocalized("열린 문서가 없습니다.") }
        session.flushToDisk()
        guard let source = session.sourceURL else {
            return String.kissmarkLocalized("이 문서는 아직 디스크에 없습니다.")
        }

        do {
            guard let archiveFolder = try bookmarks.load(.archive) else {
                return String.kissmarkLocalized("설정에서 보관 폴더를 먼저 고르세요.")
            }
            // The path names the real copy location: without it an archive success is
            // indistinguishable from a failure, and the copy is buried in Inbox/Kissmark.
            let copied = try archiveFolder.withAccess { try ArchiveStore.copy(source, into: $0) }
            return String(format: String.kissmarkLocalized("보관 폴더로 복사했습니다: %@"), copied.path)
        } catch {
            return String.kissmarkLocalized("문서를 보관하지 못했습니다.")
        }
    }

    private func syncTitleDraft() {
        titleDraft = session?.title ?? Self.noDocumentTitle
    }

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
            if let session { memory.completeReview(url: url, text: session.text) }
        }
        refreshReview()
    }

    private func refreshReview() {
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

    @discardableResult
    func renameDocument(to title: String) -> URL? {
        guard let session else { return nil }
        let previousURL = session.sourceURL
        guard session.rename(to: title) else { return nil }
        guard let newURL = session.sourceURL else { return nil }

        if newURL != previousURL {
            if let previousURL {
                memory?.migratePinnedDocument(from: previousURL, to: newURL)
            }
            // The renamed file takes the old row's place in 최근: the old path is gone from disk.
            memory?.recordOpen(url: newURL, text: session.text)
            refreshRecents()
            selectedDocumentURL = newURL
            refreshChildren(of: newURL.deletingLastPathComponent())
            if session.isDirty {
                // The rename outran the flush; the next successful mirror still has to drop the old copy.
                pendingMirrorPreviousURL = pendingMirrorPreviousURL ?? previousURL
            } else {
                reportMirrorFailures(mirror(session: session, previousURL: previousURL))
            }
        }
        return newURL
    }

    /// Mirrors `session` if its last flush succeeded; returns the newly failing targets.
    /// The pending rename path belongs to the current session only.
    private func mirror(session: DocumentSession?, previousURL: URL? = nil) -> [MirrorTarget] {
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
    private func reportMirrorFailures(_ failed: [MirrorTarget]) {
        guard !failed.isEmpty else { return }
        let names = failed.map(\.displayName).joined(separator: ", ")
        let line = String.kissmarkLocalized("미러 폴더에 쓰지 못했습니다: \(names)")
        if let notice {
            self.notice = WorkspaceNotice(title: notice.title, message: notice.message + "\n" + line)
        } else {
            notice = WorkspaceNotice(title: String.kissmarkLocalized("미러"), message: line)
        }
    }

    /// Lists the root now, so the sidebar is filled when `start()` returns; that is one
    /// directory, never its subfolders. Folders still expanded from an earlier start reload
    /// in the background.
    private func loadTree() {
        childrenByFolder = [:]
        // A single-file grant has no Folder to list; the tree holds just that Document.
        if folder.isSingleFile {
            childrenByFolder[folder.rootURL] = [FolderTreeNode(url: folder.url, kind: .document, children: nil)]
            refreshRecents()
            return
        }
        refreshChildren(of: folder.rootURL)
        for url in expandedFolderURLs {
            loadChildren(of: url)
        }
    }

    /// Re-lists one Folder synchronously after this workspace changed it (create, rename),
    /// and drops any background load for it that started earlier. Folders never listed stay
    /// unlisted; they read fresh when expanded.
    private func refreshChildren(of changedDirectory: URL) {
        guard !folder.isSingleFile else { return }
        // Matched by path: a Document's parent URL and the listed Folder URL can differ by a trailing slash.
        let path = changedDirectory.standardizedFileURL.path
        let known = [folder.rootURL] + Array(childrenByFolder.keys) + Array(currentLoadIDs.keys)
        guard let directory = known.first(where: { $0.standardizedFileURL.path == path }) else { return }
        currentLoadIDs[directory] = nil
        defer { refreshRecents() }
        do {
            childrenByFolder[directory] = try FolderBrowserStore().children(of: directory, within: folder.rootURL)
        } catch {
            errorMessage = Self.readFailureMessage(error)
        }
    }

    /// Lists an expanded Folder's direct children off the main actor, once; later expansions use
    /// the cache. A failed load is not cached, so collapsing and expanding again retries.
    private func loadChildren(of directory: URL) {
        guard hasStarted, childrenByFolder[directory] == nil, currentLoadIDs[directory] == nil else { return }
        nextLoadID += 1
        let id = nextLoadID
        let root = folder.rootURL
        currentLoadIDs[directory] = id
        loadTasks[id] = Task {
            defer { loadTasks[id] = nil }
            let result = await Task.detached(priority: .userInitiated) {
                Result { try FolderBrowserStore().children(of: directory, within: root) }
            }.value
            // `stop()` or a synchronous refresh took this Folder over; success or failure, drop it.
            guard currentLoadIDs[directory] == id else { return }
            currentLoadIDs[directory] = nil
            switch result {
            case .success(let children):
                childrenByFolder[directory] = children
                refreshRecents()
            case .failure(let error):
                errorMessage = Self.readFailureMessage(error)
            }
        }
    }

    /// Resolves once every Folder load started so far, stale ones included, has finished.
    func folderLoadsSettled() async {
        while let task = loadTasks.values.first {
            await task.value
        }
    }

    private static func readFailureMessage(_ error: Error) -> String {
        String.kissmarkLocalized("이 폴더를 읽지 못했습니다: \(error.localizedDescription)")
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
