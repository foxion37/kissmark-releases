import Foundation
import SwiftUI
import Testing
@testable import Kissmark

@MainActor
struct KissmarkDocumentToolbarItemsTests {
    @Test("경로 복사 sits between 보관 and Finder에서 열기 and follows document availability")
    func copyPathSlotAndAvailability() throws {
        let root = FileManager.default.temporaryDirectory
            .appendingPathComponent("KM_Toolbar_\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: root) }
        let document = root.appendingPathComponent("노트.md")
        try "# 노트".write(to: document, atomically: true, encoding: .utf8)
        let workspace = FolderBrowserWorkspace(folder: SelectedFolder(url: root, bookmarkData: Data()))
        workspace.start()
        defer { workspace.stop() }

        let withoutDocument = KissmarkDocumentToolbarItems.items(
            for: workspace, undoManager: nil, newDocument: {}, settings: {}
        )
        #expect(withoutDocument.first { $0.id == "kissmark.document.copyPath" }?.disabled == true)

        workspace.selectDocument(document)
        let withDocument = KissmarkDocumentToolbarItems.items(
            for: workspace, undoManager: nil, newDocument: {}, settings: {}
        )
        let ids = withDocument.map(\.id)
        let copyIndex = try #require(ids.firstIndex(of: "kissmark.document.copyPath"))
        #expect(ids[copyIndex - 1] == "kissmark.document.archive")
        #expect(ids[copyIndex + 1] == "kissmark.document.openInFinder")
        #expect(withDocument.first { $0.id == "kissmark.document.copyPath" }?.disabled == false)
    }

    @Test("Finder에서 열기 sits between 경로 복사 and 설정 and needs a file")
    func openInFinderSlotAndAvailability() throws {
        let root = FileManager.default.temporaryDirectory
            .appendingPathComponent("KM_Toolbar_\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: root) }
        let document = root.appendingPathComponent("노트.md")
        try "# 노트".write(to: document, atomically: true, encoding: .utf8)
        let workspace = FolderBrowserWorkspace(folder: SelectedFolder(url: root, bookmarkData: Data()))
        workspace.start()
        defer { workspace.stop() }

        let items = { KissmarkDocumentToolbarItems.items(for: workspace, undoManager: nil, newDocument: {}, settings: {}) }
        #expect(items().first { $0.id == "kissmark.document.openInFinder" }?.disabled == true)

        workspace.selectDocument(document)
        let ids = items().map(\.id)
        let finderIndex = try #require(ids.firstIndex(of: "kissmark.document.openInFinder"))
        #expect(ids[finderIndex - 1] == "kissmark.document.copyPath")
        #expect(ids[finderIndex + 1] == "kissmark.settings")
        #expect(items().first { $0.id == "kissmark.document.openInFinder" }?.disabled == false)

        workspace.newDraft()
        #expect(items().first { $0.id == "kissmark.document.openInFinder" }?.disabled == true, "a draft has no file to reveal")
    }

    @Test("문서 고정 sits between 수정/저장 and 보관 and tracks pinned state")
    func pinSlotAndState() throws {
        let root = FileManager.default.temporaryDirectory
            .appendingPathComponent("KM_Toolbar_Pin_\(UUID().uuidString)", isDirectory: true)
        let memoryDir = root.appendingPathComponent("memory", isDirectory: true)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: root) }
        let document = root.appendingPathComponent("노트.md")
        try "# 노트".write(to: document, atomically: true, encoding: .utf8)
        let workspace = FolderBrowserWorkspace(
            folder: SelectedFolder(url: root, bookmarkData: Data()),
            memory: MemoryStore(directory: memoryDir)
        )
        workspace.start()
        defer { workspace.stop() }

        let emptyItems = KissmarkDocumentToolbarItems.items(
            for: workspace, undoManager: nil, newDocument: {}, settings: {}
        )
        let disabledPin = try #require(emptyItems.first { $0.id == "kissmark.document.pin" })
        #expect(disabledPin.disabled)
        #expect(!disabledPin.active)

        workspace.selectDocument(document)
        let openItems = KissmarkDocumentToolbarItems.items(
            for: workspace, undoManager: nil, newDocument: {}, settings: {}
        )
        let ids = openItems.map(\.id)
        let pinIndex = try #require(ids.firstIndex(of: "kissmark.document.pin"))
        #expect(ids[pinIndex - 1] == "kissmark.document.mode")
        #expect(ids[pinIndex + 1] == "kissmark.document.archive")
        let enabledPin = try #require(openItems.first { $0.id == "kissmark.document.pin" })
        #expect(!enabledPin.disabled)
        #expect(!enabledPin.active)

        enabledPin.action()
        let pinnedItems = KissmarkDocumentToolbarItems.items(
            for: workspace, undoManager: nil, newDocument: {}, settings: {}
        )
        #expect(pinnedItems.first { $0.id == "kissmark.document.pin" }?.active == true)
    }

    @Test("The mode slot reads 수정 in Read Mode and 저장 in a draft, which cannot pin or copy a path")
    func modeSlotAndDraftAvailability() throws {
        let root = FileManager.default.temporaryDirectory
            .appendingPathComponent("KM_Toolbar_Mode_\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: root) }
        let document = root.appendingPathComponent("노트.md")
        try "# 노트".write(to: document, atomically: true, encoding: .utf8)
        let workspace = FolderBrowserWorkspace(folder: SelectedFolder(url: root, bookmarkData: Data()))
        workspace.start()
        defer { workspace.stop() }
        func item(_ id: String) -> KissmarkToolbarCluster.Item? {
            KissmarkDocumentToolbarItems.items(for: workspace, undoManager: nil, newDocument: {}, settings: {})
                .first { $0.id == id }
        }

        workspace.selectDocument(document)
        #expect(item("kissmark.document.mode")?.title == "수정")

        workspace.newDraft()
        #expect(item("kissmark.document.mode")?.title == "저장")
        #expect(item("kissmark.document.pin")?.disabled == true)
        #expect(item("kissmark.document.copyPath")?.disabled == true)
        #expect(item("kissmark.document.archive")?.disabled == false)
    }

    @Test("The wide macOS bar keeps six primary actions in slot order; the rest sits behind the overflow")
    func primaryItemsMatchTheWideBarWidthMath() throws {
        let root = FileManager.default.temporaryDirectory
            .appendingPathComponent("KM_Toolbar_Primary_\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: root) }
        let workspace = FolderBrowserWorkspace(folder: SelectedFolder(url: root, bookmarkData: Data()))
        workspace.start()
        defer { workspace.stop() }

        let items = KissmarkDocumentToolbarItems.items(for: workspace, undoManager: nil, newDocument: {}, settings: {})
        #expect(items.filter(\.primary).map(\.id) == [
            "kissmark.folder.new", "kissmark.document.find", "kissmark.document.mode",
            "kissmark.document.pin", "kissmark.document.copyPath", "kissmark.document.openInFinder",
        ])
        #expect(items.filter(\.primary).count == KissmarkMetrics.macHeaderPrimaryActionCount)
        #expect(items.filter { !$0.primary }.map(\.id) == [
            "kissmark.document.source", "kissmark.document.changes", "kissmark.document.archive",
            "kissmark.settings", "kissmark.document.close",
        ])
    }

    @Test("A source-only Document keeps 코드 보기 on and disabled; a small one toggles")
    func sourceToggleIsDisabledForLargeDocuments() throws {
        let root = FileManager.default.temporaryDirectory
            .appendingPathComponent("KM_Toolbar_Large_\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: root) }
        let small = root.appendingPathComponent("small.md")
        let large = root.appendingPathComponent("large.md")
        try "# small".write(to: small, atomically: true, encoding: .utf8)
        try String(repeating: "a\n", count: DocumentSession.sourceOnlyByteLimit / 2 + 1)
            .write(to: large, atomically: true, encoding: .utf8)
        let workspace = FolderBrowserWorkspace(folder: SelectedFolder(url: root, bookmarkData: Data()))
        workspace.start()
        defer { workspace.stop() }
        let source = {
            try #require(KissmarkDocumentToolbarItems.items(for: workspace, undoManager: nil, newDocument: {}, settings: {})
                .first { $0.id == "kissmark.document.source" })
        }

        workspace.selectDocument(small)
        #expect(try source().disabled == false)
        #expect(try source().active == false)

        workspace.selectDocument(large)
        #expect(workspace.session?.viewMode == .source)
        #expect(try source().disabled == true)
        #expect(try source().active == true)
        workspace.toggleDocumentViewMode()
        #expect(workspace.session?.viewMode == .source, "the toggle cannot leave source for a large Document")

        workspace.selectDocument(small)
        #expect(workspace.session?.viewMode == .render)
        #expect(try source().disabled == false)
    }
}
