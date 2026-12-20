import Foundation
import Testing
@testable import Kissmark

@MainActor
struct DocumentSessionTests {

    @Test("A failed write surfaces as 저장 실패 instead of staying silently dirty")
    func failedWriteSurfacesAsSaveError() throws {
        let directory = FileManager.default.temporaryDirectory
            .appendingPathComponent("KM_RO_\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        defer {
            try? FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: directory.path)
            try? FileManager.default.removeItem(at: directory)
        }
        let url = directory.appendingPathComponent("Locked.md")
        try "# A".write(to: url, atomically: true, encoding: .utf8)
        let store = DocumentFileStore()
        let snapshot = try store.load(from: url)
        try FileManager.default.setAttributes([.posixPermissions: 0o444], ofItemAtPath: directory.path)

        let session = DocumentSession(snapshot: snapshot)
        session.setMode(.edit)
        session.text = "# A edited"
        session.flushToDisk(using: store)

        #expect(session.saveError == .writeFailed)
        #expect(session.isDirty)
    }
    @Test("Existing documents begin locked and become dirty after editing")
    func existingDocumentState() {
        let session = DocumentSession(snapshot: snapshot(text: "# Original"))

        #expect(session.mode == .read)
        #expect(!session.isDirty)
        session.setMode(.edit)
        session.text = "# Edited"
        #expect(session.isDirty)
    }

    @Test("An outside write to a source-only Document moves the baseline without 변경 표시 or the notice")
    func replaceFromDiskSourceOnly() {
        let huge = String(repeating: "a", count: DocumentSession.sourceOnlyByteLimit + 1)
        let session = DocumentSession(snapshot: snapshot(text: huge))
        #expect(session.isSourceOnly)

        #expect(session.replaceFromDisk(snapshot(text: huge + "\nAgent added this.")))
        #expect(session.text == huge + "\nAgent added this.")
        #expect(session.changeBaseline == huge, "the text shown before is still the baseline")
        #expect(!session.showsChanges, "no diff is forced on a huge file")
        #expect(!session.changesNotice)

        // 변경 표시 the reader turned on by hand stays on, still without the notice.
        session.showsChanges = true
        #expect(session.replaceFromDisk(snapshot(text: huge + "\nAnd this.")))
        #expect(session.changeBaseline == huge + "\nAgent added this.")
        #expect(session.showsChanges)
        #expect(!session.changesNotice)
    }

    @Test("An outside write replaces a clean Read-Mode Document without writing it back")
    func replaceFromDiskInReadMode() throws {
        let directory = FileManager.default.temporaryDirectory
            .appendingPathComponent("KM_Disk_\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: directory) }
        let url = directory.appendingPathComponent("Plan.md")
        try "# Plan".write(to: url, atomically: true, encoding: .utf8)
        let store = DocumentFileStore()
        let session = DocumentSession(snapshot: try store.load(from: url))

        try "# Plan\n\nAgent added this.".write(to: url, atomically: true, encoding: .utf8)
        let changed = try store.load(from: url)
        #expect(session.replaceFromDisk(changed))
        #expect(session.text == "# Plan\n\nAgent added this.")
        #expect(!session.isDirty)
        #expect(session.version == changed.version)
        #expect(session.changeBaseline == "# Plan", "변경 표시 shows what the outside write changed")
        #expect(session.showsChanges, "an outside write turns 변경 표시 on")
        #expect(session.changesNotice, "and raises the 지난번 본 뒤 바뀐 곳 notice")
        #expect(try store.currentVersion(of: url) == changed.version, "nothing was written back")

        // A second outside write before the reader acknowledged the first keeps the first baseline.
        try "# Plan\n\nAgent added this.\n\nAnd this.".write(to: url, atomically: true, encoding: .utf8)
        let changedAgain = try store.load(from: url)
        #expect(session.replaceFromDisk(changedAgain))
        #expect(session.changeBaseline == "# Plan", "a pending notice keeps its baseline")

        session.markChangesSeen()
        #expect(session.changeBaseline == "# Plan\n\nAgent added this.\n\nAnd this.")
        #expect(!session.showsChanges)
        #expect(!session.changesNotice)
    }

    @Test("A seen baseline raises the notice; 수정 and 검토 완료 clear it")
    func seenBaselineAndNotice() {
        let session = DocumentSession(snapshot: snapshot(text: "# New"))
        #expect(!session.showsChanges)
        #expect(!session.changesNotice)

        session.showChanges(since: "# Old")
        #expect(session.changeBaseline == "# Old")
        #expect(session.showsChanges)
        #expect(session.changesNotice)

        session.showsChanges.toggle()
        #expect(session.changesNotice, "the manual toggle leaves the notice alone")
        session.showsChanges.toggle()

        session.clearChangesNotice()
        #expect(!session.changesNotice)
        #expect(session.showsChanges, "검토 완료 keeps 변경 표시 as it is")
        #expect(session.changeBaseline == "# Old")

        session.showChanges(since: "# Old")
        session.setMode(.edit)
        #expect(!session.changesNotice, "starting 수정 clears the notice")
        #expect(session.changeBaseline == "# New", "and resets the baseline as before")
    }

    @Test("Seen texts compare without BOM, CRLF and trailing whitespace")
    func seenNormalization() {
        #expect(DocumentSession.normalizedForSeen("\u{FEFF}# A\r\n\r\nb  \r\n\n") == "# A\n\nb")
        #expect(DocumentSession.normalizedForSeen("# A\n\nb") == "# A\n\nb")
        #expect(DocumentSession.normalizedForSeen("  # A") == "  # A", "leading whitespace stays")
        #expect(DocumentSession.normalizedForSeen("") == "")
    }

    @Test("A successful save reports the saved text; a failed one does not")
    func saveReportsSavedText() throws {
        let directory = FileManager.default.temporaryDirectory
            .appendingPathComponent("KM_Saved_\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: directory) }
        let url = directory.appendingPathComponent("Plan.md")
        try "# Plan".write(to: url, atomically: true, encoding: .utf8)
        let store = DocumentFileStore()
        let session = DocumentSession(snapshot: try store.load(from: url))
        var saved: [String] = []
        session.onSaved = { _, text in saved.append(text) }

        session.setMode(.edit)
        session.text = "# Plan edited"
        session.flushToDisk(using: store)
        #expect(saved == ["# Plan edited"])
        session.flushToDisk(using: store)
        #expect(saved == ["# Plan edited"], "nothing dirty, nothing saved")
    }

    @Test("Edit Mode and unsaved text keep the user's words over an outside write")
    func replaceFromDiskRefusedWhileEditing() {
        let session = DocumentSession(snapshot: snapshot(text: "# Original"))
        let outside = DocumentFileSnapshot(
            url: URL(fileURLWithPath: "/tmp/Reader.md"),
            text: "# From the agent",
            version: DocumentFileVersion(modificationDate: Date(timeIntervalSince1970: 10), fileSize: 16)
        )
        session.setMode(.edit)
        #expect(!session.replaceFromDisk(outside))
        #expect(session.text == "# Original")
        session.text = "# Mine"
        #expect(!session.replaceFromDisk(outside))
        #expect(session.text == "# Mine")
    }

    @Test("Only a changed disk version in clean Read Mode reloads")
    func diskChangeDecision() {
        let a = DocumentFileVersion(modificationDate: Date(timeIntervalSince1970: 1), fileSize: 3)
        let b = DocumentFileVersion(modificationDate: Date(timeIntervalSince1970: 2), fileSize: 3)
        #expect(DocumentDiskChange.decide(sessionVersion: a, diskVersion: a, mode: .read, isDirty: false) == .unchanged)
        #expect(DocumentDiskChange.decide(sessionVersion: a, diskVersion: b, mode: .read, isDirty: false) == .reload)
        #expect(DocumentDiskChange.decide(sessionVersion: a, diskVersion: b, mode: .edit, isDirty: false) == .keepEdits)
        #expect(DocumentDiskChange.decide(sessionVersion: a, diskVersion: b, mode: .read, isDirty: true) == .keepEdits)
    }

    @Test("Discard returns to the last saved text")
    func discardChanges() {
        let session = DocumentSession(snapshot: snapshot(text: "# Original"))
        session.setMode(.edit)
        session.text = "# Edited"

        session.discardChanges()

        #expect(session.text == "# Original")
        #expect(!session.isDirty)
    }

    @Test("A new document begins unlocked")
    func newDocumentState() {
        let session = DocumentSession(newDocumentNamed: "Draft", text: "# Draft")

        #expect(session.mode == .edit)
        #expect(session.isDirty)
    }

    @Test("Rename updates the Document title and source URL")
    func renameUpdatesTitleAndURL() throws {
        let url = FileManager.default.temporaryDirectory
            .appendingPathComponent(UUID().uuidString)
            .appendingPathExtension("md")
        try "# Title".write(to: url, atomically: true, encoding: .utf8)
        let store = DocumentFileStore()
        let session = DocumentSession(snapshot: try store.load(from: url))
        let uniqueName = "Fresh-\(UUID().uuidString)"

        #expect(session.rename(to: uniqueName, using: store))
        #expect(session.title == uniqueName)
        #expect(session.sourceURL?.lastPathComponent == "\(uniqueName).md")
        #expect(session.renameError == nil)
    }

    @Test("Flush on lock persists edits without an explicit Save")
    func lockFlushesEdits() throws {
        let fixture = try #require(Bundle.main.url(forResource: "agent-output", withExtension: "md"))
        let original = try String(contentsOf: fixture, encoding: .utf8)
        let url = FileManager.default.temporaryDirectory
            .appendingPathComponent(UUID().uuidString)
            .appendingPathExtension("md")
        try original.write(to: url, atomically: true, encoding: .utf8)

        let store = DocumentFileStore()
        let session = DocumentSession(snapshot: try store.load(from: url))
        session.setMode(.edit, using: store)
        let edited = original + "\n\n## Roundtrip\nEdited in WYSIWYG path.\n"
        session.text = edited
        #expect(session.isDirty)

        session.setMode(.read, using: store)
        #expect(session.saveError == nil)
        #expect(!session.isDirty)
        #expect(session.mode == .read)

        let reread = try store.load(from: url)
        #expect(reread.text == edited)
        #expect(reread.text.contains("Roundtrip"))
    }

    @Test("Close flushes pending edits")
    func closeFlushesEdits() throws {
        let url = FileManager.default.temporaryDirectory
            .appendingPathComponent(UUID().uuidString)
            .appendingPathExtension("md")
        try "# A".write(to: url, atomically: true, encoding: .utf8)
        let store = DocumentFileStore()
        let session = DocumentSession(snapshot: try store.load(from: url))
        session.setMode(.edit, using: store)
        session.text = "# B"

        #expect(session.requestClose(using: store) == .close)
        #expect(try String(contentsOf: url, encoding: .utf8) == "# B")
    }

    @Test("Text that changes while locked is written to disk immediately")
    func lockedTextChangeFlushes() throws {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent("KM_Final_\(UUID().uuidString).md")
        try "# A".write(to: url, atomically: true, encoding: .utf8)
        defer { try? FileManager.default.removeItem(at: url) }
        let session = DocumentSession(snapshot: try DocumentFileStore().load(from: url))
        session.setMode(.edit)
        session.text = "# A\n\nfirst"
        session.setMode(.read)
        session.text = "# A\n\nfirst second"
        #expect(try String(contentsOf: url, encoding: .utf8) == "# A\n\nfirst second")
        #expect(!session.isDirty)
    }

    @Test("The locked-write callback fires only after a change that reached the disk")
    func lockedWriteCallbackFiresOnlyAfterAFlush() throws {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent("KM_Final_\(UUID().uuidString).md")
        try "# A".write(to: url, atomically: true, encoding: .utf8)
        defer { try? FileManager.default.removeItem(at: url) }
        let session = DocumentSession(snapshot: try DocumentFileStore().load(from: url))
        var writes = 0
        session.onLockedWrite = { writes += 1 }

        session.setMode(.edit)
        session.text = "# A\n\nfirst"
        #expect(writes == 0)                                 // Edit Mode: the autosave owns the write

        session.setMode(.read)
        session.text = "# A\n\nfirst second"                 // Read Mode: flushed, then the callback
        #expect(writes == 1)
        #expect(try String(contentsOf: url, encoding: .utf8) == "# A\n\nfirst second")

        // An outside change makes the next locked flush fail, so nothing was written to mirror.
        try "# A (outside)".write(to: url, atomically: true, encoding: .utf8)
        try FileManager.default.setAttributes(
            [.modificationDate: Date().addingTimeInterval(60)], ofItemAtPath: url.path
        )
        session.text = "# A\n\nlost"
        #expect(session.isDirty)
        #expect(writes == 1)
    }

    @Test("Lock and unlock without edits never writes the file")
    func lockWithoutEditsDoesNotWrite() throws {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent("KM_Final_\(UUID().uuidString).md")
        try "# A".write(to: url, atomically: true, encoding: .utf8)
        defer { try? FileManager.default.removeItem(at: url) }
        let before = try FileManager.default.attributesOfItem(atPath: url.path)[.modificationDate] as? Date
        let session = DocumentSession(snapshot: try DocumentFileStore().load(from: url))
        session.setMode(.edit)
        session.setMode(.read)
        session.setMode(.edit)
        session.setMode(.read)
        let after = try FileManager.default.attributesOfItem(atPath: url.path)[.modificationDate] as? Date
        #expect(before == after)
        #expect(!session.isDirty)
    }

    @Test("A Document over 2 MB of UTF-8 opens in source and is source-only; a draft never is")
    func largeDocumentIsSourceOnly() {
        let limit = DocumentSession.sourceOnlyByteLimit
        #expect(limit == 2 * 1024 * 1024)

        let atLimit = DocumentSession(snapshot: snapshot(text: String(repeating: "a", count: limit)))
        #expect(!atLimit.isSourceOnly)
        #expect(atLimit.viewMode == .render)

        let over = DocumentSession(snapshot: snapshot(text: String(repeating: "a", count: limit + 1)))
        #expect(over.isSourceOnly)
        #expect(over.viewMode == .source)

        // Bytes, not characters: 가 is 3 bytes, so this is under the limit in characters and over it in bytes.
        let korean = String(repeating: "가", count: limit / 3 + 1)
        #expect(korean.count < limit)
        #expect(DocumentSession(snapshot: snapshot(text: korean)).isSourceOnly)

        // A leading BOM is not counted, as on Windows.
        let bomAtLimit = "\u{FEFF}" + String(repeating: "a", count: limit)
        #expect(!DocumentSession(snapshot: snapshot(text: bomAtLimit)).isSourceOnly)
        #expect(DocumentSession(snapshot: snapshot(text: bomAtLimit + "a")).isSourceOnly)

        let draft = DocumentSession(newDocumentNamed: "초안", text: String(repeating: "a", count: limit + 1))
        #expect(!draft.isSourceOnly)
        #expect(draft.viewMode == .render)
    }

    private func snapshot(text: String) -> DocumentFileSnapshot {
        DocumentFileSnapshot(
            url: URL(fileURLWithPath: "/tmp/Reader.md"),
            text: text,
            version: DocumentFileVersion(modificationDate: .distantPast, fileSize: 0)
        )
    }
}
