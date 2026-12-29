//
//  MenuUITests.swift
//  KissmarkUITests
//
//  The native menu bar and the keyboard shortcuts of the main window: every app-owned
//  CommandGroup item (KissmarkApp.openCommands, KissmarkSearchCommands), the standard
//  items the app keeps, their enabled state per context, and the effect of invoking them.
//  Fixture states only (`-ui-test-state`); preferences go to the throwaway UI-test suite.
//

#if os(macOS)
import Foundation
import XCTest

final class MenuUITests: XCTestCase {

    override func setUpWithError() throws {
        continueAfterFailure = false
    }

    override class func tearDown() {
        MainActor.assumeIsolated { UITestKeyboard.restore() }
        super.tearDown()
    }

    // MARK: Menu titles (English first: the tests launch with `-AppleLanguages (en)`)

    private enum MenuName {
        static let app = ["Kissmark"]
        static let file = ["File", "파일"]
        static let edit = ["Edit", "편집"]
        static let view = ["View", "보기"]
        static let window = ["Window", "윈도우"]
        static let help = ["Help", "도움말"]
    }

    private enum ItemName {
        static let settings = ["Settings…", "설정…"]
        static let newDocument = ["New Document", "새 문서"]
        static let open = ["Open", "열기"]
        static let save = ["Save", "저장"]
        static let edit = ["Edit", "수정"]
        static let close = ["Close", "닫기"]
        static let textLint = ["Text Lint", "텍스트 정리"]
        static let findInDocument = ["Find in Document…", "문서에서 찾기…"]
        static let findNext = ["Find Next", "다음 찾기"]
        static let findPrevious = ["Find Previous", "이전 찾기"]
        static let searchDocuments = ["Search Documents…", "문서 검색…"]
        static let reload = ["Reload", "새로고침"]
        static let showChanges = ["Show Changes", "변경 표시"]
        static let actualSize = ["Actual Size", "실제 크기"]
        static let zoomIn = ["Zoom In", "확대"]
        static let zoomOut = ["Zoom Out", "축소"]
        static let hideSidebar = ["Hide Sidebar", "사이드바 숨기기"]
        static let showSidebar = ["Show Sidebar", "사이드바 보기"]
        static let anySidebar = hideSidebar + showSidebar
    }

    // MARK: Structure

    @MainActor
    func testMenuBarListsEveryAppAndStandardItem() throws {
        let app = menuLaunch(state: "folder-browser")
        defer { app.terminate() }

        for titles in [MenuName.app, MenuName.file, MenuName.edit, MenuName.view, MenuName.window, MenuName.help] {
            XCTAssertTrue(
                menuBarItem(titles, in: app).waitForExistence(timeout: 5),
                "Missing top-level menu \(titles). Menu bar:\n\(app.menuBars.firstMatch.debugDescription)"
            )
        }

        // App menu: 설정… replaces the standard Settings item (CommandGroup(replacing: .appSettings)).
        var menu = menuOpen(MenuName.app, in: app)
        menuAssertItem(ItemName.settings, in: menu, enabled: true)
        XCTAssertTrue(menuItem(prefixes: ["About", "Kissmark에 관하여"], in: menu).exists, "About item")
        XCTAssertTrue(menuItem(prefixes: ["Quit", "Kissmark 종료"], in: menu).exists, "Quit item")
        XCTAssertTrue(menuItem(prefixes: ["Hide Kissmark", "Kissmark 가리기"], in: menu).exists, "Hide item")
        menuDismiss(app)

        // File: New/Open replace `.newItem`; 저장 · 수정 follow it; Close (⌘W) stays standard.
        menu = menuOpen(MenuName.file, in: app)
        for titles in [ItemName.newDocument, ItemName.open, ItemName.save, ItemName.edit, ItemName.close] {
            XCTAssertTrue(menuItem(titles, in: menu).exists, "File menu is missing \(titles)")
        }
        menuDismiss(app)

        // Edit: standard undo/pasteboard items, 텍스트 정리 after undo/redo, find/search after text editing.
        menu = menuOpen(MenuName.edit, in: app)
        for prefixes in [["Undo", "실행 취소"], ["Redo", "실행 복귀", "다시 실행"], ["Cut", "오려두기"], ["Copy", "복사하기"], ["Paste", "붙여넣기"], ["Select All", "전체 선택"]] {
            XCTAssertTrue(menuItem(prefixes: prefixes, in: menu).exists, "Edit menu is missing \(prefixes)")
        }
        for titles in [ItemName.textLint, ItemName.findInDocument, ItemName.findNext, ItemName.findPrevious, ItemName.searchDocuments] {
            XCTAssertTrue(menuItem(titles, in: menu).exists, "Edit menu is missing \(titles)")
        }
        menuDismiss(app)

        // View: 새로고침, 변경 표시, the three zoom items, the sidebar item, full screen.
        menu = menuOpen(MenuName.view, in: app)
        for titles in [ItemName.reload, ItemName.showChanges, ItemName.actualSize, ItemName.zoomIn, ItemName.zoomOut, ItemName.anySidebar] {
            XCTAssertTrue(menuItem(titles, in: menu).exists, "View menu is missing \(titles)")
        }
        XCTAssertTrue(
            menuItem(prefixes: ["Enter Full Screen", "전체 화면 시작"], in: menu).exists,
            "View menu is missing Enter Full Screen"
        )
        menuDismiss(app)

        menu = menuOpen(MenuName.window, in: app)
        XCTAssertTrue(menuItem(prefixes: ["Minimize", "최소화"], in: menu).exists, "Window menu is missing Minimize")
        XCTAssertTrue(menuItem(["Zoom", "확대/축소"], in: menu).exists, "Window menu is missing Zoom")
        menuDismiss(app)
    }

    // MARK: Enabled state per context

    @MainActor
    func testMenuStateWithoutAFolder() throws {
        let app = menuLaunch(state: "none")
        defer { app.terminate() }
        XCTAssertTrue(menuElement("choose-folder-button", in: app).waitForExistence(timeout: 8))

        var menu = menuOpen(MenuName.file, in: app)
        menuAssertItem(ItemName.newDocument, in: menu, enabled: false)
        menuAssertItem(ItemName.open, in: menu, enabled: true)
        menuAssertItem(ItemName.save, in: menu, enabled: false)
        menuAssertItem(ItemName.edit, in: menu, enabled: false)
        menuDismiss(app)

        menu = menuOpen(MenuName.edit, in: app)
        menuAssertItem(ItemName.findInDocument, in: menu, enabled: false)
        menuAssertItem(ItemName.findNext, in: menu, enabled: false)
        menuAssertItem(ItemName.findPrevious, in: menu, enabled: false)
        menuAssertItem(ItemName.searchDocuments, in: menu, enabled: false)
        menuDismiss(app)

        menu = menuOpen(MenuName.view, in: app)
        menuAssertItem(ItemName.showChanges, in: menu, enabled: false)
        menuAssertItem(ItemName.anySidebar, in: menu, enabled: false)
        // Fresh UI-test defaults: 100 %, so 실제 크기 has nothing to do.
        menuAssertItem(ItemName.actualSize, in: menu, enabled: false)
        menuAssertItem(ItemName.zoomIn, in: menu, enabled: true)
        menuAssertItem(ItemName.zoomOut, in: menu, enabled: true)
        menuDismiss(app)

        menu = menuOpen(MenuName.app, in: app)
        menuAssertItem(ItemName.settings, in: menu, enabled: true)
        menuDismiss(app)
    }

    @MainActor
    func testMenuStateFollowsTheOpenDocumentAndItsMode() throws {
        let app = menuLaunch(state: "folder-browser")
        defer { app.terminate() }
        XCTAssertTrue(menuElement("folder-browser-empty-detail", in: app).waitForExistence(timeout: 8))

        // A Folder without a Document.
        var menu = menuOpen(MenuName.file, in: app)
        menuAssertItem(ItemName.newDocument, in: menu, enabled: true)
        menuAssertItem(ItemName.open, in: menu, enabled: true)
        menuAssertItem(ItemName.save, in: menu, enabled: false)
        menuAssertItem(ItemName.edit, in: menu, enabled: false)
        menuDismiss(app)

        menu = menuOpen(MenuName.edit, in: app)
        menuAssertItem(ItemName.findInDocument, in: menu, enabled: false)
        menuAssertItem(ItemName.findNext, in: menu, enabled: false)
        menuAssertItem(ItemName.findPrevious, in: menu, enabled: false)
        menuAssertItem(ItemName.searchDocuments, in: menu, enabled: true)
        menuDismiss(app)

        menu = menuOpen(MenuName.view, in: app)
        menuAssertItem(ItemName.showChanges, in: menu, enabled: false)
        menuAssertItem(ItemName.hideSidebar, in: menu, enabled: true)
        menuDismiss(app)

        // Read Mode.
        menuOpenLayoutDocument(in: app)
        menu = menuOpen(MenuName.file, in: app)
        menuAssertItem(ItemName.save, in: menu, enabled: false)
        menuAssertItem(ItemName.edit, in: menu, enabled: true)
        menuDismiss(app)

        menu = menuOpen(MenuName.edit, in: app)
        menuAssertItem(ItemName.findInDocument, in: menu, enabled: true)
        menuAssertItem(ItemName.findNext, in: menu, enabled: true)
        menuAssertItem(ItemName.findPrevious, in: menu, enabled: true)
        menuDismiss(app)

        menu = menuOpen(MenuName.view, in: app)
        menuAssertItem(ItemName.showChanges, in: menu, enabled: true)
        menuDismiss(app)

        // Edit Mode: 저장 and 수정 swap.
        let mode = menuElement("document-mode-button", in: app)
        mode.click()
        menuWait("Edit Mode") { self.menuValue(of: mode) == "edit" }
        menu = menuOpen(MenuName.file, in: app)
        menuAssertItem(ItemName.save, in: menu, enabled: true)
        menuAssertItem(ItemName.edit, in: menu, enabled: false)
        menuDismiss(app)
    }

    // MARK: Invoking menu items

    @MainActor
    func testFileMenuCreatesEditsAndSavesADocument() throws {
        let app = menuLaunch(state: "folder-browser")
        defer { app.terminate() }
        let mode = menuElement("document-mode-button", in: app)
        let copyPath = menuElement("document-copy-path-button", in: app)
        XCTAssertTrue(mode.waitForExistence(timeout: 8))
        XCTAssertFalse(mode.isEnabled)

        // 새 문서: an empty draft in Edit Mode, no file yet.
        menuInvoke(ItemName.newDocument, from: MenuName.file, in: app)
        menuWait("draft in Edit Mode") { mode.isEnabled && self.menuValue(of: mode) == "edit" }
        XCTAssertFalse(copyPath.isEnabled, "A draft has no file path to copy")

        // 저장: the draft gets its file (inside the fixture Folder) and returns to Read Mode.
        menuInvoke(ItemName.save, from: MenuName.file, in: app)
        menuWait("Read Mode after 저장") { self.menuValue(of: mode) == "read" }
        menuWait("saved draft has a file") { copyPath.isEnabled }

        // 수정 → 저장 on the saved Document.
        menuInvoke(ItemName.edit, from: MenuName.file, in: app)
        menuWait("Edit Mode after 수정") { self.menuValue(of: mode) == "edit" }
        menuInvoke(ItemName.save, from: MenuName.file, in: app)
        menuWait("Read Mode after the second 저장") { self.menuValue(of: mode) == "read" }
    }

    /// A PDF export of a Document that names a web image asks first; Escape stops the
    /// export, and leaving the images out goes on to the save panel.
    @MainActor
    func testPDFExportAsksBeforeAWebImage() throws {
        // The image comes from a fixture file: the editor keeps a typed `![…](…)` as text.
        let app = menuLaunch(state: "web-image")
        defer { app.terminate() }
        let row = menuDocumentRow("Web Image QA", in: app)
        XCTAssertTrue(row.waitForExistence(timeout: 8), "Fixture: missing the Document with a web image")
        row.click()
        let mode = menuElement("document-mode-button", in: app)
        menuWait("Fixture: the Document with a web image open in Read Mode") {
            mode.exists && mode.isEnabled && self.menuValue(of: mode) == "read"
        }

        let exclude = menuDialogButton("Export Without Images", in: app)
        let include = menuDialogButton("Export With Images", in: app)
        let savePanel = app.descendants(matching: .any)
            .matching(NSPredicate(format: "identifier IN %@", ["save-panel", "OKButton"]))
            .firstMatch

        menuExportPDF(in: app)
        XCTAssertTrue(
            exclude.waitForExistence(timeout: 15),
            "Question: no web image question after PDF…. Hierarchy:\n\(app.debugDescription)"
        )
        XCTAssertTrue(include.exists, "Question: missing Export With Images")
        XCTAssertFalse(savePanel.exists, "Question: it must come before the save panel")
        app.typeKey(.escape, modifierFlags: [])
        menuWait("Escape: the question closed") { !exclude.exists }
        XCTAssertFalse(savePanel.waitForExistence(timeout: 2), "Escape: the export must stop")

        menuExportPDF(in: app)
        XCTAssertTrue(exclude.waitForExistence(timeout: 15), "Question: not asked again on the second export")
        app.typeKey(.return, modifierFlags: [])
        XCTAssertTrue(
            savePanel.waitForExistence(timeout: 10),
            "Return: no save panel after leaving the images out. Hierarchy:\n\(app.debugDescription)"
        )
        app.typeKey(.escape, modifierFlags: [])
        menuWait("Return: the save panel closed") { !savePanel.exists }
    }

    @MainActor
    private func menuDialogButton(_ title: String, in app: XCUIApplication) -> XCUIElement {
        app.dialogs.buttons.matching(NSPredicate(format: "label == %@ OR title == %@", title, title)).firstMatch
    }

    @MainActor
    private func menuExportPDF(in app: XCUIApplication) {
        let menu = menuOpen(MenuName.file, in: app)
        let export = menuItem(["Export", "내보내기"], in: menu)
        XCTAssertTrue(export.waitForExistence(timeout: 3), "Missing Export submenu")
        export.hover()
        let pdf = export.menuItems["PDF…"]
        XCTAssertTrue(pdf.waitForExistence(timeout: 3), "Missing PDF item")
        pdf.click()
    }

    @MainActor
    func testEditMenuOpensFindBarAndSearchSheet() throws {
        let app = menuLaunch(state: "folder-browser")
        defer { app.terminate() }
        menuOpenLayoutDocument(in: app)

        menuInvoke(ItemName.findInDocument, from: MenuName.edit, in: app)
        let findBar = menuElement("document-find-bar", in: app)
        XCTAssertTrue(findBar.waitForExistence(timeout: 5))
        XCTAssertEqual(menuValue(of: menuElement("document-find-button", in: app)), "on")
        menuElement("document-find-close", in: app).click()
        menuWait("find bar closed") { !findBar.exists }

        menuInvoke(ItemName.searchDocuments, from: MenuName.edit, in: app)
        let sheet = menuElement("document-search-sheet", in: app)
        XCTAssertTrue(sheet.waitForExistence(timeout: 5))
        XCTAssertTrue(menuElement("document-search-query", in: app).exists)
        // 닫기 is the sheet's cancel action.
        app.typeKey(.escape, modifierFlags: [])
        menuWait("search sheet closed") { !sheet.exists }
        XCTAssertTrue(menuElement("document-reader", in: app).exists)
    }

    @MainActor
    func testViewMenuTogglesSidebarChangesAndZoom() throws {
        let app = menuLaunch(state: "folder-browser")
        defer { app.terminate() }
        menuOpenLayoutDocument(in: app)
        let sidebar = menuElement("sidebar-toggle-button", in: app)
        XCTAssertEqual(menuValue(of: sidebar), "visible")

        // 사이드바 숨기기 ↔ 사이드바 보기: the title follows the state.
        menuInvoke(ItemName.hideSidebar, from: MenuName.view, in: app)
        menuWait("sidebar hidden") { self.menuValue(of: sidebar) == "hidden" }
        XCTAssertFalse(menuElement("choose-folder-button", in: app).exists)
        menuInvoke(ItemName.showSidebar, from: MenuName.view, in: app)
        menuWait("sidebar visible") { self.menuValue(of: sidebar) == "visible" }
        var menu = menuOpen(MenuName.view, in: app)
        XCTAssertTrue(menuItem(ItemName.hideSidebar, in: menu).exists, "The item reads 사이드바 숨기기 while the sidebar is shown")
        menuDismiss(app)

        // 변경 표시: the overflow row behind `>` carries the on/off state.
        XCTAssertEqual(menuOverflowValue(of: "document-changes-button", in: app), "off")
        menuInvoke(ItemName.showChanges, from: MenuName.view, in: app)
        XCTAssertEqual(menuOverflowValue(of: "document-changes-button", in: app), "on")
        menuInvoke(ItemName.showChanges, from: MenuName.view, in: app)
        XCTAssertEqual(menuOverflowValue(of: "document-changes-button", in: app), "off")

        // Zoom: 실제 크기 is enabled only away from 100 %.
        menu = menuOpen(MenuName.view, in: app)
        menuAssertItem(ItemName.actualSize, in: menu, enabled: false)
        menuItem(ItemName.zoomIn, in: menu).click()
        menu = menuOpen(MenuName.view, in: app)
        menuAssertItem(ItemName.actualSize, in: menu, enabled: true)
        menuItem(ItemName.actualSize, in: menu).click()
        menu = menuOpen(MenuName.view, in: app)
        menuAssertItem(ItemName.actualSize, in: menu, enabled: false)
        menuItem(ItemName.zoomOut, in: menu).click()
        menu = menuOpen(MenuName.view, in: app)
        menuAssertItem(ItemName.actualSize, in: menu, enabled: true)
        menuItem(ItemName.actualSize, in: menu).click()
        menu = menuOpen(MenuName.view, in: app)
        menuAssertItem(ItemName.actualSize, in: menu, enabled: false)
        menuDismiss(app)
        XCTAssertTrue(menuElement("document-reader", in: app).exists)
    }

    @MainActor
    func testReloadMenuItemRebuildsTheBrowserAndReopensTheDocument() throws {
        let app = menuLaunch(state: "folder-browser")
        defer { app.terminate() }
        menuExpandSpacingFolderAndOpenLayoutDocument(in: app)

        menuInvoke(ItemName.reload, from: MenuName.view, in: app)
        menuAssertReloaded(app)
    }

    @MainActor
    func testSettingsMenuItemOpensTheSettingsWindow() throws {
        let app = menuLaunch(state: "folder-browser")
        defer { app.terminate() }
        XCTAssertTrue(menuElement("sidebar-toggle-button", in: app).waitForExistence(timeout: 8))
        XCTAssertFalse(menuSettingsWindow(in: app).exists)

        menuInvoke(ItemName.settings, from: MenuName.app, in: app)
        let settings = menuSettingsWindow(in: app)
        XCTAssertTrue(settings.waitForExistence(timeout: 5), "설정… must open the Settings window. Windows:\n\(app.windows.debugDescription)")

        settings.buttons[XCUIIdentifierCloseWindow].click()
        menuWait("Settings window closed") { !settings.exists }
        XCTAssertTrue(menuElement("sidebar-toggle-button", in: app).exists, "The main window stays open")
    }

    @MainActor
    func testOpenMenuItemPresentsTheFolderPickerAndCancelChangesNothing() throws {
        let app = menuLaunch(state: "folder-browser")
        defer { app.terminate() }
        let folderControl = menuElement("choose-folder-button", in: app)
        XCTAssertTrue(folderControl.waitForExistence(timeout: 8))
        let folderBefore = menuValue(of: folderControl)

        menuInvoke(ItemName.open, from: MenuName.file, in: app)
        menuCancelOpenPanel(in: app)

        XCTAssertEqual(menuValue(of: folderControl), folderBefore, "Cancelling the picker keeps the browsed Folder")
        XCTAssertTrue(menuDocumentRow("Layout QA", in: app).exists)
    }

    @MainActor
    func testCloseMenuItemClosesTheMainWindow() throws {
        let app = menuLaunch(state: "folder-browser")
        defer { app.terminate() }
        XCTAssertTrue(menuElement("sidebar-toggle-button", in: app).waitForExistence(timeout: 8))
        XCTAssertEqual(app.windows.count, 1)

        menuInvoke(ItemName.close, from: MenuName.file, in: app)
        menuWait("main window closed") { app.windows.count == 0 }
    }

    // MARK: Keyboard shortcuts

    @MainActor
    func testEditSaveNewAndChangesShortcuts() throws {
        let app = menuLaunch(state: "folder-browser")
        defer { app.terminate() }
        menuOpenLayoutDocument(in: app)
        let mode = menuElement("document-mode-button", in: app)
        let copyPath = menuElement("document-copy-path-button", in: app)

        // ⌘E 수정 → ⌘S 저장.
        menuShortcut("e", .command, in: app)
        menuWait("⌘E enters Edit Mode") { self.menuValue(of: mode) == "edit" }
        XCTAssertTrue(menuElement("document-editor", in: app).waitForExistence(timeout: 8))
        menuShortcut("s", .command, in: app)
        menuWait("⌘S returns to Read Mode") { self.menuValue(of: mode) == "read" }

        // ⇧⌘D 변경 표시 on and off.
        menuShortcut("d", [.command, .shift], in: app)
        XCTAssertEqual(menuOverflowValue(of: "document-changes-button", in: app), "on")
        menuShortcut("d", [.command, .shift], in: app)
        XCTAssertEqual(menuOverflowValue(of: "document-changes-button", in: app), "off")

        // ⌘N 새 문서: a draft in Edit Mode with the filename field ready to type.
        menuShortcut("n", .command, in: app)
        menuWait("⌘N opens a draft in Edit Mode") { self.menuValue(of: mode) == "edit" && !copyPath.isEnabled }
        XCTAssertTrue(app.textFields["document-title-field"].waitForExistence(timeout: 5), "A draft's filename is editable")

        // ⌘S on the draft writes its file into the fixture Folder.
        menuShortcut("s", .command, in: app)
        menuWait("⌘S saves the draft") { self.menuValue(of: mode) == "read" && copyPath.isEnabled }
    }

    @MainActor
    func testFindNextAndPreviousShortcutsStepThroughMatches() throws {
        let app = menuLaunch(state: "folder-browser")
        defer { app.terminate() }
        menuOpenLayoutDocument(in: app)

        // "Toolbar and sidebar fixture." holds "bar" twice.
        menuShortcut("f", .command, in: app)
        let query = menuElement("document-find-query", in: app)
        XCTAssertTrue(query.waitForExistence(timeout: 5))
        query.click()
        query.typeText("bar")
        let status = menuElement("document-find-status", in: app)
        menuWait("two matches, first active") { self.menuNumbers(in: status) == [1, 2] }

        menuShortcut("g", .command, in: app)
        menuWait("⌘G moves to the second match") { self.menuNumbers(in: status) == [2, 2] }
        menuShortcut("g", [.command, .shift], in: app)
        menuWait("⇧⌘G moves back to the first match") { self.menuNumbers(in: status) == [1, 2] }

        // The same steps through the Edit menu.
        menuInvoke(ItemName.findNext, from: MenuName.edit, in: app)
        menuWait("다음 찾기 moves to the second match") { self.menuNumbers(in: status) == [2, 2] }
        menuInvoke(ItemName.findPrevious, from: MenuName.edit, in: app)
        menuWait("이전 찾기 moves back to the first match") { self.menuNumbers(in: status) == [1, 2] }

        // ⌘G wraps past the last match.
        menuShortcut("g", .command, in: app)
        menuShortcut("g", .command, in: app)
        menuWait("⌘G wraps around") { self.menuNumbers(in: status) == [1, 2] }
    }

    @MainActor
    func testSidebarShortcutTogglesTheSidebar() throws {
        let app = menuLaunch(state: "folder-browser")
        defer { app.terminate() }
        let sidebar = menuElement("sidebar-toggle-button", in: app)
        XCTAssertTrue(sidebar.waitForExistence(timeout: 8))
        XCTAssertEqual(menuValue(of: sidebar), "visible")

        menuShortcut("s", [.control, .command], in: app)
        menuWait("⌃⌘S hides the sidebar") { self.menuValue(of: sidebar) == "hidden" }
        XCTAssertFalse(menuElement("choose-folder-button", in: app).exists, "The FolderControl leaves the bar with the sidebar")
        menuShortcut("s", [.control, .command], in: app)
        menuWait("⌃⌘S shows the sidebar") { self.menuValue(of: sidebar) == "visible" }
        XCTAssertTrue(menuElement("choose-folder-button", in: app).waitForExistence(timeout: 5))
    }

    @MainActor
    func testZoomShortcutsDriveTheActualSizeItem() throws {
        let app = menuLaunch(state: "folder-browser")
        defer { app.terminate() }
        menuOpenLayoutDocument(in: app)
        XCTAssertFalse(menuIsEnabled(ItemName.actualSize, from: MenuName.view, in: app), "Fresh defaults start at 100 %")

        // ⌘= is 확대 (the menu shows ⌘+).
        menuShortcut("=", .command, in: app)
        XCTAssertTrue(menuIsEnabled(ItemName.actualSize, from: MenuName.view, in: app), "⌘= zooms in")
        menuShortcut("0", .command, in: app)
        XCTAssertFalse(menuIsEnabled(ItemName.actualSize, from: MenuName.view, in: app), "⌘0 returns to 100 %")
        menuShortcut("-", .command, in: app)
        XCTAssertTrue(menuIsEnabled(ItemName.actualSize, from: MenuName.view, in: app), "⌘- zooms out")
        menuShortcut("0", .command, in: app)
        XCTAssertFalse(menuIsEnabled(ItemName.actualSize, from: MenuName.view, in: app), "⌘0 returns to 100 %")
        XCTAssertTrue(menuElement("document-reader", in: app).exists)
    }

    @MainActor
    func testZoomOutStopsAtTheSmallestLevel() throws {
        let app = menuLaunch(state: "folder-browser")
        defer { app.terminate() }
        XCTAssertTrue(menuElement("sidebar-toggle-button", in: app).waitForExistence(timeout: 8))

        // KissmarkMetrics.documentZoomLevels has three steps below 100 %; extra presses do nothing.
        for _ in 0..<5 { app.typeKey("-", modifierFlags: .command) }
        let menu = menuOpen(MenuName.view, in: app)
        menuAssertItem(ItemName.zoomOut, in: menu, enabled: false)
        menuAssertItem(ItemName.zoomIn, in: menu, enabled: true)
        menuAssertItem(ItemName.actualSize, in: menu, enabled: true)
        menuItem(ItemName.actualSize, in: menu).click()
        XCTAssertTrue(menuIsEnabled(ItemName.zoomOut, from: MenuName.view, in: app))
    }

    @MainActor
    func testReloadShortcutRebuildsTheBrowserAndReopensTheDocument() throws {
        let app = menuLaunch(state: "folder-browser")
        defer { app.terminate() }
        menuExpandSpacingFolderAndOpenLayoutDocument(in: app)

        menuShortcut("r", .command, in: app)
        menuAssertReloaded(app)
    }

    @MainActor
    func testSearchDocumentsShortcutOpensTheSheetAndEscapeClosesIt() throws {
        let app = menuLaunch(state: "folder-browser")
        defer { app.terminate() }
        XCTAssertTrue(menuElement("sidebar-toggle-button", in: app).waitForExistence(timeout: 8))

        menuShortcut("f", [.command, .shift], in: app)
        let sheet = menuElement("document-search-sheet", in: app)
        XCTAssertTrue(sheet.waitForExistence(timeout: 5))
        app.typeKey(.escape, modifierFlags: [])
        menuWait("search sheet closed") { !sheet.exists }
        XCTAssertTrue(menuElement("folder-browser-empty-detail", in: app).exists)
    }

    @MainActor
    func testSettingsShortcutOpensSettingsAndCloseShortcutClosesOnlyThatWindow() throws {
        let app = menuLaunch(state: "folder-browser")
        defer { app.terminate() }
        XCTAssertTrue(menuElement("sidebar-toggle-button", in: app).waitForExistence(timeout: 8))

        menuShortcut(",", .command, in: app)
        let settings = menuSettingsWindow(in: app)
        XCTAssertTrue(settings.waitForExistence(timeout: 5), "⌘, must open the Settings window")

        // ⌘W closes the key window (Settings), not the browser behind it.
        menuShortcut("w", .command, in: app)
        menuWait("Settings window closed") { !settings.exists }
        XCTAssertTrue(menuElement("sidebar-toggle-button", in: app).exists)

        // ⌘W again closes the main window.
        menuShortcut("w", .command, in: app)
        menuWait("main window closed") { app.windows.count == 0 }
    }

    @MainActor
    func testOpenShortcutPresentsTheFolderPicker() throws {
        let app = menuLaunch(state: "none")
        defer { app.terminate() }
        XCTAssertTrue(menuElement("choose-folder-button", in: app).waitForExistence(timeout: 8))

        menuShortcut("o", .command, in: app)
        menuCancelOpenPanel(in: app)

        XCTAssertTrue(menuElement("choose-folder-button", in: app).exists, "Cancelling keeps the empty state")
        XCTAssertFalse(menuElement("folder-browser", in: app).exists)
    }

    @MainActor
    func testShortcutsWithoutADocumentChangeNothing() throws {
        let app = menuLaunch(state: "folder-browser")
        defer { app.terminate() }
        let mode = menuElement("document-mode-button", in: app)
        XCTAssertTrue(menuElement("folder-browser-empty-detail", in: app).waitForExistence(timeout: 8))

        // ⌘E · ⌘S · ⌘F · ⌘G · ⇧⌘G · ⇧⌘D · ⇧⌘L have no Document to act on.
        menuShortcut("e", .command, in: app)
        menuShortcut("s", .command, in: app)
        menuShortcut("f", .command, in: app)
        menuShortcut("g", .command, in: app)
        menuShortcut("g", [.command, .shift], in: app)
        menuShortcut("d", [.command, .shift], in: app)
        menuShortcut("l", [.command, .shift], in: app)

        XCTAssertTrue(menuElement("folder-browser-empty-detail", in: app).exists)
        XCTAssertFalse(menuElement("document-find-bar", in: app).exists)
        XCTAssertFalse(mode.isEnabled)
        XCTAssertEqual(app.windows.count, 1)
        XCTAssertEqual(app.state, .runningForeground)
    }

    // MARK: Helpers

    /// 1000pt by default: it fits a 1024pt-wide CI display (at 1100pt `>` and the find
    /// bar's trailing buttons sat past the screen edge, "not hittable") and still shows
    /// the wide action bar (KissmarkMetrics.macHeaderWideWidth).
    @MainActor
    private func menuLaunch(state: String, width: Int = 1000, height: Int = 720) -> XCUIApplication {
        let app = XCUIApplication()
        app.launchEnvironment["KISSMARK_UI_TEST"] = "1"
        app.launchEnvironment["KISSMARK_UI_TEST_WIDTH"] = String(width)
        app.launchEnvironment["KISSMARK_UI_TEST_HEIGHT"] = String(height)
        app.launchArguments = [
            "-KISSMARK_UI_TEST", "1",
            "-ui-test-state", state,
            // Start from the shipped defaults (zoom 100 %, sidebar width, section state).
            "-ui-test-reset-defaults", "1",
            "-AppleLanguages", "(en)",
            // No window restoration: a Settings window left open by an earlier test
            // must not come back over (or behind) this launch's main window.
            "-ApplePersistenceIgnoreState", "YES",
        ]
        UITestKeyboard.useASCIILayout()
        app.launch()
        _ = app.wait(for: .runningForeground, timeout: 10)
        app.activate()
        _ = app.windows.firstMatch.appears(within: 5)
        return app
    }

    /// Types a key shortcut at the app, as a user in the app would: Kissmark is brought
    /// to the front first (on the MacBook runner another app's window came forward in
    /// the middle of tests) and an ASCII layout is active, since XCUITest finds the
    /// key for a letter through the current keyboard layout (see `UITestKeyboard`).
    @MainActor
    private func menuShortcut(_ key: String, _ modifiers: XCUIElement.KeyModifierFlags, in app: XCUIApplication) {
        UITestKeyboard.useASCIILayout()
        if app.state != .runningForeground { app.activate() }
        app.typeKey(key, modifierFlags: modifiers)
    }

    @MainActor
    private func menuElement(_ identifier: String, in app: XCUIApplication) -> XCUIElement {
        app.descendants(matching: .any).matching(identifier: identifier).firstMatch
    }

    @MainActor
    private func menuValue(of element: XCUIElement) -> String {
        if let value = element.value as? String, !value.isEmpty { return value }
        return element.label
    }

    /// The numbers in the find status ("1 of 2", "1/2").
    @MainActor
    private func menuNumbers(in element: XCUIElement) -> [Int] {
        guard element.exists else { return [] }
        return menuValue(of: element)
            .split(whereSeparator: { !$0.isNumber })
            .compactMap { Int($0) }
    }

    @MainActor
    private func menuWait(
        _ what: String,
        timeout: TimeInterval = 10,
        file: StaticString = #filePath,
        line: UInt = #line,
        _ condition: @escaping () -> Bool
    ) {
        XCTAssertTrue(uiTestPoll(timeout: timeout, condition), "Timed out waiting for: \(what)", file: file, line: line)
    }

    /// Like `menuWait`, but reports the outcome and never fails the test.
    @MainActor
    private func menuSettles(timeout: TimeInterval, _ condition: @escaping () -> Bool) -> Bool {
        uiTestPoll(timeout: timeout, condition)
    }

    @MainActor
    private func menuBarItem(_ titles: [String], in app: XCUIApplication) -> XCUIElement {
        app.menuBars.menuBarItems
            .matching(NSPredicate(format: "title IN %@", titles))
            .firstMatch
    }

    /// Opens a top-level menu and returns its menu bar item.
    @MainActor
    private func menuOpen(
        _ titles: [String],
        in app: XCUIApplication,
        file: StaticString = #filePath,
        line: UInt = #line
    ) -> XCUIElement {
        let barItem = menuBarItem(titles, in: app)
        XCTAssertTrue(barItem.waitForExistence(timeout: 5), "Missing menu \(titles)", file: file, line: line)
        barItem.click()
        XCTAssertTrue(
            barItem.menus.firstMatch.waitForExistence(timeout: 3),
            "Menu \(titles) did not open",
            file: file,
            line: line
        )
        return barItem
    }

    @MainActor
    private func menuDismiss(_ app: XCUIApplication) {
        app.typeKey(.escape, modifierFlags: [])
    }

    /// A direct item of an opened top-level menu (submenu items are not searched).
    @MainActor
    private func menuItem(_ titles: [String], in barItem: XCUIElement) -> XCUIElement {
        barItem.menus.firstMatch
            .children(matching: .menuItem)
            .matching(NSPredicate(format: "title IN %@", titles))
            .firstMatch
    }

    /// Standard items whose title carries the app name or an undo action name.
    @MainActor
    private func menuItem(prefixes: [String], in barItem: XCUIElement) -> XCUIElement {
        let predicate = NSCompoundPredicate(
            orPredicateWithSubpredicates: prefixes.map { NSPredicate(format: "title BEGINSWITH %@", $0) }
        )
        return barItem.menus.firstMatch
            .children(matching: .menuItem)
            .matching(predicate)
            .firstMatch
    }

    @MainActor
    private func menuAssertItem(
        _ titles: [String],
        in barItem: XCUIElement,
        enabled: Bool,
        file: StaticString = #filePath,
        line: UInt = #line
    ) {
        let item = menuItem(titles, in: barItem)
        guard item.waitForExistence(timeout: 3) else {
            XCTFail("Missing menu item \(titles). Menu:\n\(barItem.debugDescription)", file: file, line: line)
            return
        }
        XCTAssertEqual(
            item.isEnabled,
            enabled,
            "\(titles[0]) should be \(enabled ? "enabled" : "disabled")",
            file: file,
            line: line
        )
    }

    /// Opens the menu, reads one item's enabled state, and closes the menu again.
    @MainActor
    private func menuIsEnabled(
        _ titles: [String],
        from menuTitles: [String],
        in app: XCUIApplication,
        file: StaticString = #filePath,
        line: UInt = #line
    ) -> Bool {
        let barItem = menuOpen(menuTitles, in: app, file: file, line: line)
        let item = menuItem(titles, in: barItem)
        XCTAssertTrue(item.waitForExistence(timeout: 3), "Missing menu item \(titles)", file: file, line: line)
        let isEnabled = item.isEnabled
        menuDismiss(app)
        return isEnabled
    }

    @MainActor
    private func menuInvoke(
        _ titles: [String],
        from menuTitles: [String],
        in app: XCUIApplication,
        file: StaticString = #filePath,
        line: UInt = #line
    ) {
        let barItem = menuOpen(menuTitles, in: app, file: file, line: line)
        let item = menuItem(titles, in: barItem)
        guard item.waitForExistence(timeout: 3) else {
            XCTFail("Missing menu item \(titles). Menu:\n\(barItem.debugDescription)", file: file, line: line)
            return
        }
        XCTAssertTrue(item.isEnabled, "\(titles[0]) is disabled and cannot be invoked", file: file, line: line)
        item.click()
    }

    @MainActor
    private func menuDocumentRow(_ name: String, in app: XCUIApplication) -> XCUIElement {
        app.buttons.matching(
            NSPredicate(format: "identifier == %@ AND (value == %@ OR label == %@)", "folder-browser-document", name, name)
        ).firstMatch
    }

    @MainActor
    private func menuFolderRow(_ name: String, in app: XCUIApplication) -> XCUIElement {
        app.buttons.matching(
            NSPredicate(format: "identifier == %@ AND label == %@", "folder-browser-folder", name)
        ).firstMatch
    }

    /// Opens the root fixture Document "Layout QA" and waits for Read Mode.
    @MainActor
    private func menuOpenLayoutDocument(
        in app: XCUIApplication,
        file: StaticString = #filePath,
        line: UInt = #line
    ) {
        let row = menuDocumentRow("Layout QA", in: app)
        XCTAssertTrue(row.appears(within: 8), "Missing fixture Document row", file: file, line: line)
        row.click()
        let mode = menuElement("document-mode-button", in: app)
        XCTAssertTrue(mode.appears(within: 5), file: file, line: line)
        menuWait("Layout QA open in Read Mode", file: file, line: line) {
            mode.isEnabled && self.menuValue(of: mode) == "read"
        }
        XCTAssertTrue(
            menuElement("document-reader", in: app).appears(within: 10),
            "Expected the Document surface in Read Mode",
            file: file,
            line: line
        )
    }

    /// The on/off value of an action that sits behind the `>` overflow at this width.
    @MainActor
    private func menuOverflowValue(
        of identifier: String,
        in app: XCUIApplication,
        file: StaticString = #filePath,
        line: UInt = #line
    ) -> String {
        let overflow = menuElement("toolbar-overflow-menu", in: app)
        XCTAssertTrue(overflow.appears(within: 5), "Missing the overflow control", file: file, line: line)
        overflow.click()
        let row = menuElement(identifier, in: app)
        if !row.appears(within: 3) {
            // The click can go to another app's window that came to the front; back to
            // Kissmark and press `>` once more unless the popover is open after all.
            app.activate()
            if menuValue(of: overflow) != "expanded" { overflow.click() }
        }
        XCTAssertTrue(row.appears(within: 5), "Missing overflow row \(identifier)", file: file, line: line)
        let value = (row.value as? String) ?? ""
        // Close the popover again without choosing a row: Escape, else the `>` control itself.
        app.typeKey(.escape, modifierFlags: [])
        if !menuSettles(timeout: 2, { !row.exists }) {
            overflow.click()
        }
        menuWait("overflow popover closed", file: file, line: line) { !row.exists }
        return value
    }

    @MainActor
    private func menuSettingsWindow(in app: XCUIApplication) -> XCUIElement {
        app.windows.matching(NSPredicate(format: "title IN %@", ["Settings", "설정"])).firstMatch
    }

    /// Waits for the system open panel (sheet, dialog or its own `open-panel` window) and cancels it.
    @MainActor
    private func menuCancelOpenPanel(
        in app: XCUIApplication,
        file: StaticString = #filePath,
        line: UInt = #line
    ) {
        let cancelTitles = ["Cancel", "취소"]
        let predicate = NSPredicate(format: "title IN %@ OR label IN %@", cancelTitles, cancelTitles)
        let sheetCancel = app.sheets.buttons.matching(predicate).firstMatch
        let dialogCancel = app.dialogs.buttons.matching(predicate).firstMatch
        let windowCancel = app.windows.matching(identifier: "open-panel").buttons.matching(predicate).firstMatch
        _ = menuSettles(timeout: 10) { sheetCancel.exists || dialogCancel.exists || windowCancel.exists }
        guard let cancel = [sheetCancel, windowCancel, dialogCancel].first(where: { $0.exists }) else {
            XCTFail("Expected the open panel. Windows:\n\(app.windows.debugDescription)", file: file, line: line)
            return
        }
        cancel.click()
        menuWait("open panel dismissed", file: file, line: line) {
            !sheetCancel.exists && !dialogCancel.exists && !windowCancel.exists
        }
    }

    /// Expands "Spacing QA" (so a reload has visible tree state to reset) and opens "Layout QA".
    @MainActor
    private func menuExpandSpacingFolderAndOpenLayoutDocument(
        in app: XCUIApplication,
        file: StaticString = #filePath,
        line: UInt = #line
    ) {
        let folder = menuFolderRow("Spacing QA", in: app)
        XCTAssertTrue(folder.waitForExistence(timeout: 8), "Missing fixture Folder row", file: file, line: line)
        folder.click()
        XCTAssertTrue(
            menuDocumentRow("Nested Layout QA", in: app).waitForExistence(timeout: 5),
            "Expanding Spacing QA lists its Document",
            file: file,
            line: line
        )
        menuOpenLayoutDocument(in: app, file: file, line: line)
    }

    /// 새로고침 rebuilds the window from disk: tree expansion resets, the open Document comes back.
    @MainActor
    private func menuAssertReloaded(
        _ app: XCUIApplication,
        file: StaticString = #filePath,
        line: UInt = #line
    ) {
        let nested = menuDocumentRow("Nested Layout QA", in: app)
        menuWait("the rebuilt tree starts collapsed", file: file, line: line) { !nested.exists }
        XCTAssertTrue(menuDocumentRow("Layout QA", in: app).waitForExistence(timeout: 8), file: file, line: line)
        let mode = menuElement("document-mode-button", in: app)
        menuWait("the Document is reopened in Read Mode", file: file, line: line) {
            mode.exists && mode.isEnabled && self.menuValue(of: mode) == "read"
        }
        XCTAssertTrue(
            menuElement("document-reader", in: app).waitForExistence(timeout: 10),
            file: file,
            line: line
        )
        let title = menuElement("document-title-field", in: app)
        XCTAssertTrue(title.waitForExistence(timeout: 5), file: file, line: line)
        XCTAssertTrue(
            menuValue(of: title).contains("Layout QA"),
            "The reopened Document keeps its name, got \(menuValue(of: title))",
            file: file,
            line: line
        )
        XCTAssertFalse(app.sheets.firstMatch.exists, "A clean Document reloads without a notice", file: file, line: line)
    }
}
#endif
