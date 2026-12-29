import Foundation
import Observation

enum DocumentMode: Hashable {
    case read
    case edit
}

/// Which surface the Document shows in the same WKWebView: the rendered editor or the
/// Markdown source (frontmatter included). A newly opened Document starts in `.render`.
enum DocumentViewMode: Hashable {
    case render
    case source
}

enum DocumentCloseRequest: Equatable {
    case close
    case confirmDiscard
}

@MainActor
@Observable
final class DocumentSession: Identifiable, Hashable {
    let id = UUID()
    /// The one find model for this Document; the toolbar button and the screen share it.
    let find = DocumentFindModel()
    private(set) var sourceURL: URL?
    private(set) var title: String
    private(set) var originalText: String
    var text: String {
        didSet {
            guard !suppressAutosave, text != oldValue else { return }
            if mode == .edit {
                scheduleAutosave()
            } else {
                // Only the surface's final Lock change arrives while locked.
                flushToDisk()
                if !isDirty { onLockedWrite?() }
            }
        }
    }
    private(set) var version: DocumentFileVersion?
    var mode: DocumentMode
    /// Documents above this many UTF-8 bytes open in 코드 보기 and stay there: the rendered
    /// view costs seconds per open and per keystroke at that size, CodeMirror does not.
    /// Windows holds the same value (`SOURCE_ONLY_BYTES`, `windows/ui/actionbar.js`).
    static let sourceOnlyByteLimit = 2 * 1024 * 1024
    /// Whether `text` is above `sourceOnlyByteLimit`. A leading BOM is not counted: Windows
    /// strips it before counting.
    static func exceedsSourceOnlyLimit(_ text: String) -> Bool {
        let bom = text.unicodeScalars.first == "\u{FEFF}" ? 3 : 0
        return text.utf8.count - bom > sourceOnlyByteLimit
    }
    /// Set when the Document was opened: the 코드 보기 toggle is disabled for it.
    let isSourceOnly: Bool
    /// Rendered editor or Markdown source. Read/Edit decides editability; this only picks
    /// the surface. Opening a Document starts rendered, a source-only one in source.
    var viewMode: DocumentViewMode
    /// 변경 표시: highlight what changed in the current edit round. A newly opened
    /// Document starts off.
    var showsChanges = false
    /// The baseline of 변경 표시: the text when 수정 last started this edit round (the
    /// text at open until then; a draft's is empty). Autosave and 저장 keep it, so
    /// after 저장 Read Mode still shows what that round changed.
    private(set) var changeBaseline: String
    /// 지난번 본 뒤 바뀐 곳: the text differs from what the reader last acknowledged (an open
    /// against the stored seen text, or an outside write while reading). The surface shows its
    /// card while this and `showsChanges` are both on; 본 것으로 표시 clears it.
    private(set) var changesNotice = false
    /// Fired after a write of this Document reached the disk, with the saved text. The owner
    /// records it as the text the reader last saw.
    @ObservationIgnored var onSaved: ((URL, String) -> Void)?
    /// Fired after a Read-Mode text change that reached the disk (the surface's `final` Lock change
    /// lands after the lock flush). Owners use it to mirror; the session knows nothing about mirroring.
    @ObservationIgnored var onLockedWrite: (() -> Void)?
    private(set) var saveError: DocumentFileStoreError?
    private(set) var renameError: DocumentFileStoreError?

    private var autosaveTask: Task<Void, Never>?
    private var suppressAutosave = false

    var isDirty: Bool { text != originalText }

    static func == (lhs: DocumentSession, rhs: DocumentSession) -> Bool {
        lhs.id == rhs.id
    }

    func hash(into hasher: inout Hasher) {
        hasher.combine(id)
    }

    init(snapshot: DocumentFileSnapshot) {
        sourceURL = snapshot.url
        title = snapshot.url.deletingPathExtension().lastPathComponent
        originalText = snapshot.text
        changeBaseline = snapshot.text
        text = snapshot.text
        version = snapshot.version
        mode = .read
        isSourceOnly = Self.exceedsSourceOnlyLimit(snapshot.text)
        viewMode = isSourceOnly ? .source : .render
    }

    init(newDocumentNamed title: String = String.kissmarkLocalized("제목 없음"), text: String = "") {
        sourceURL = nil
        self.title = title
        originalText = ""
        changeBaseline = ""
        self.text = text
        version = nil
        mode = .edit
        isSourceOnly = false
        viewMode = .render
    }

    /// A draft's first 저장 gave it a file; from here on it autosaves like any Document.
    func adopt(_ snapshot: DocumentFileSnapshot) {
        sourceURL = snapshot.url
        title = snapshot.url.deletingPathExtension().lastPathComponent
        originalText = snapshot.text
        version = snapshot.version
        saveError = nil
    }

    /// The file changed on disk (an agent rewrote it) while this Document was in Read Mode with
    /// nothing unsaved: take the disk's text and version without writing anything back. The old
    /// text becomes the 변경 표시 baseline (unless a notice is still pending, which keeps its own),
    /// and 변경 표시 turns on with the notice, so the reader sees what that outside write changed.
    /// A source-only Document (above `sourceOnlyByteLimit`) only moves its baseline.
    /// Returns `false` (and changes nothing) in Edit Mode or with unsaved text.
    @discardableResult
    func replaceFromDisk(_ snapshot: DocumentFileSnapshot) -> Bool {
        guard mode == .read, !isDirty, snapshot.url == sourceURL else { return false }
        autosaveTask?.cancel()
        autosaveTask = nil
        if snapshot.text != text {
            suppressAutosave = true
            if isSourceOnly {
                // A source-only Document is never tracked against what the reader last saw: the
                // baseline moves, and 변경 표시 stays as the reader left it (no notice, no forced diff).
                changeBaseline = text
            } else {
                // A notice still pending keeps comparing against what the reader last saw.
                if !changesNotice { changeBaseline = text }
                showsChanges = true
                changesNotice = true
            }
            originalText = snapshot.text
            text = snapshot.text
            suppressAutosave = false
        }
        version = snapshot.version
        saveError = nil
        return true
    }

    /// 수정 / 저장 the Document surface. Leaving Edit Mode flushes pending edits first.
    func setMode(_ newMode: DocumentMode, using store: DocumentFileStore? = nil) {
        if mode == .edit, newMode == .read {
            flushToDisk(using: store)
        }
        if mode == .read, newMode == .edit {
            changeBaseline = text
            changesNotice = false
        }
        mode = newMode
    }

    /// The Document opened with a stored seen text that differs from it: compare against that
    /// text and raise the notice.
    func showChanges(since seen: String) {
        changeBaseline = seen
        showsChanges = true
        changesNotice = true
    }

    /// 본 것으로 표시: the text on screen is the new baseline and nothing is highlighted.
    func markChangesSeen() {
        changeBaseline = text
        showsChanges = false
        changesNotice = false
    }

    /// 검토 완료 acknowledges the text too; 변경 표시 stays as it is.
    func clearChangesNotice() {
        changesNotice = false
    }

    /// How seen texts are compared: without a BOM, with LF line ends, and without trailing
    /// whitespace at the end of the file. Windows normalizes the same way.
    nonisolated static func normalizedForSeen(_ text: String) -> String {
        var normalized = text.replacingOccurrences(of: "\r\n", with: "\n")
        if normalized.unicodeScalars.first == "\u{FEFF}" { normalized.unicodeScalars.removeFirst() }
        while let last = normalized.unicodeScalars.last, last.properties.isWhitespace {
            normalized.unicodeScalars.removeLast()
        }
        return normalized
    }

    func scheduleAutosave(delayNanoseconds: UInt64 = 400_000_000, using store: DocumentFileStore? = nil) {
        guard mode == .edit, sourceURL != nil else { return }
        autosaveTask?.cancel()
        autosaveTask = Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: delayNanoseconds)
            guard let self, !Task.isCancelled else { return }
            self.flushToDisk(using: store)
        }
    }

    /// Writes pending edits immediately (lock, close, or archive).
    func flushToDisk(using store: DocumentFileStore? = nil) {
        autosaveTask?.cancel()
        autosaveTask = nil
        guard isDirty else { return }
        save(using: store ?? DocumentFileStore())
    }

    func save(using store: DocumentFileStore) {
        guard let sourceURL else { return }
        do {
            version = try store.save(text, to: sourceURL, expecting: version)
            originalText = text
            saveError = nil
            onSaved?(sourceURL, text)
        } catch let error as DocumentFileStoreError {
            saveError = error
        } catch {
            // A raw write failure (sandbox denial, iCloud, full disk) must surface as
            // 저장 실패 instead of leaving the Document silently dirty forever.
            saveError = .writeFailed
        }
    }

    /// Renames the on-disk Document (or the unsaved draft title when there is no file yet).
    @discardableResult
    func rename(to proposedName: String, using store: DocumentFileStore? = nil) -> Bool {
        let trimmed = proposedName.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            renameError = .invalidName
            return false
        }

        guard let sourceURL else {
            title = trimmed
            renameError = nil
            return true
        }

        do {
            let snapshot = try (store ?? DocumentFileStore()).rename(sourceURL, toProposedName: trimmed)
            self.sourceURL = snapshot.url
            title = snapshot.url.deletingPathExtension().lastPathComponent
            version = snapshot.version
            renameError = nil
            return true
        } catch let error as DocumentFileStoreError {
            renameError = error
            return false
        } catch {
            renameError = .writeFailed
            return false
        }
    }

    func requestClose(using store: DocumentFileStore? = nil) -> DocumentCloseRequest {
        flushToDisk(using: store)
        return isDirty ? .confirmDiscard : .close
    }

    func discardChanges() {
        autosaveTask?.cancel()
        autosaveTask = nil
        suppressAutosave = true
        text = originalText
        suppressAutosave = false
        saveError = nil
    }

    func dismissSaveError() {
        saveError = nil
    }

    func dismissRenameError() {
        renameError = nil
    }
}
