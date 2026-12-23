//
//  MainWindowUITests.swift
//  KissmarkUITests
//
//  The main window's native controls: empty states, the action bar (bar buttons and the
//  `>` overflow), the sidebar tree and its 고정됨 / 최근 sections, row context menus, the
//  find bar, the search sheet, and every dialog reachable from fixtures.
//  Fixture states only (`-ui-test-state`): Documents live in the app's temporary folder,
//  preferences and bookmarks in the throwaway UI-test suite, memory in a per-launch store.
//

#if os(macOS)
import AppKit
import Foundation
import XCTest

final class MainWindowUITests: XCTestCase {

    override func setUpWithError() throws {
        continueAfterFailure = false
    }

    override class func tearDown() {
        MainActor.assumeIsolated { UITestKeyboard.restore() }
        super.tearDown()
    }

    // MARK: Empty states

    @MainActor
    func testEmptyStateOpenButtonPresentsThePickerAndCancelKeepsTheEmptyState() throws {
        let app = mainLaunch(state: "none")
        defer { app.terminate() }
        let open = mainElement("choose-folder-button", in: app)
        XCTAssertTrue(open.waitForExistence(timeout: 8))
        XCTAssertTrue(["Open", "열기"].contains(open.label), "Unexpected action title \(open.label)")
        XCTAssertTrue(mainText(containing: ["Open a Folder or File", "폴더나 파일을 여세요"], in: app).waitForExistence(timeout: 5))

        open.click()
        mainCancelOpenPanel(in: app)

        XCTAssertTrue(open.exists, "Cancelling the picker keeps the empty state")
        XCTAssertFalse(mainElement("folder-browser", in: app).exists)
        XCTAssertFalse(mainElement("sidebar-toggle-button", in: app).exists)
    }

    @MainActor
    func testEmptyDetailNewDocumentButtonOpensADraft() throws {
        let app = mainLaunch(state: "folder-browser")
        defer { app.terminate() }
        let emptyDetail = mainElement("folder-browser-empty-detail", in: app)
        XCTAssertTrue(emptyDetail.waitForExistence(timeout: 8))
        XCTAssertTrue(mainText(containing: ["Select a Document", "문서를 선택하세요"], in: app).waitForExistence(timeout: 5))
        let title = mainElement("document-title-field", in: app)
        XCTAssertTrue(["No Document", "문서 없음"].contains(mainValue(of: title)), "Got \(mainValue(of: title))")

        let newDocument = mainElement("empty-detail-new-document-button", in: app)
        XCTAssertTrue(newDocument.waitForExistence(timeout: 5), "Hierarchy:\n\(app.debugDescription)")
        newDocument.click()

        let mode = mainElement("document-mode-button", in: app)
        mainWait("a draft in Edit Mode") { mode.isEnabled && self.mainValue(of: mode) == "edit" }
        XCTAssertFalse(emptyDetail.exists)
        XCTAssertTrue(app.textFields["document-title-field"].waitForExistence(timeout: 5))
        XCTAssertTrue(mainElement("document-editor", in: app).waitForExistence(timeout: 10))

        // An untouched draft closes without the save prompt.
        mainClickOverflowRow("document-close-button", in: app)
        XCTAssertTrue(emptyDetail.waitForExistence(timeout: 5))
        XCTAssertFalse(app.sheets.firstMatch.exists)
    }

    @MainActor
    func testEditorFixtureCloseReturnsToFolderSelection() throws {
        let app = mainLaunch(state: "editor-fixture")
        defer { app.terminate() }
        let close = mainElement("document-close-button", in: app)
        XCTAssertTrue(close.waitForExistence(timeout: 8))
        XCTAssertTrue(close.isEnabled)

        close.click()
        XCTAssertTrue(
            mainElement("choose-folder-button", in: app).waitForExistence(timeout: 5),
            "Closing the fixture must not leave a dead-end screen"
        )
        XCTAssertFalse(mainElement("editor-fixture-container", in: app).exists)
    }

    // MARK: Action bar

    @MainActor
    func testActionBarAvailabilityFollowsTheDocument() throws {
        let app = mainLaunch(state: "folder-browser")
        defer { app.terminate() }
        let barIDs = [
            "document-find-button", "document-mode-button", "document-pin-button",
            "document-copy-path-button", "document-open-in-finder-button",
        ]
        let overflowIDs = ["document-source-button", "document-changes-button", "document-archive-button", "document-close-button"]
        let newDocument = mainElement("new-document-button", in: app)
        XCTAssertTrue(newDocument.waitForExistence(timeout: 8))

        // Without a Document every Document action is visible but disabled (ADR 0016).
        XCTAssertTrue(newDocument.isEnabled)
        for id in barIDs {
            let button = mainElement(id, in: app)
            XCTAssertTrue(button.exists, "\(id) stays in the bar")
            XCTAssertFalse(button.isEnabled, "\(id) is disabled without a Document")
        }
        // ADR 0016: a disabled action stays listed. A row that is missing here is noted
        // and reported at the end, so the checks with a Document still run.
        var overflow = mainOpenOverflow(in: app)
        var missingWithoutDocument: [String] = []
        var popoverWithoutDocument = ""
        for id in overflowIDs {
            let row = mainElement(id, in: app)
            guard row.appears(within: 3) else {
                missingWithoutDocument.append(id)
                continue
            }
            XCTAssertFalse(row.isEnabled, "\(id) is disabled without a Document")
        }
        if !missingWithoutDocument.isEmpty { popoverWithoutDocument = mainOverflowDescription(in: app) }
        XCTAssertTrue(mainElement("settings-button", in: app).isEnabled, "설정 never depends on a Document")
        mainCloseOverflow(overflow, in: app)

        // With a Document everything is available.
        mainOpenLayoutDocument(in: app)
        for id in barIDs {
            XCTAssertTrue(mainElement(id, in: app).isEnabled, "\(id) is enabled with a Document")
        }
        overflow = mainOpenOverflow(in: app)
        for id in overflowIDs + ["settings-button"] {
            let row = mainElement(id, in: app)
            XCTAssertTrue(row.appears(within: 3), "\(id) sits behind the overflow control with a Document")
            XCTAssertTrue(row.isEnabled, "\(id) is enabled with a Document")
        }
        mainCloseOverflow(overflow, in: app)
        XCTAssertTrue(mainValue(of: mainElement("document-title-field", in: app)).contains("Layout QA"))
        XCTAssertTrue(
            missingWithoutDocument.isEmpty,
            "Without a Document these rows were not behind the overflow control (they are with one): "
                + "\(missingWithoutDocument). Popover without a Document:\n\(popoverWithoutDocument)"
        )
    }

    @MainActor
    func testOverflowTogglesSourceViewAndChangesAndClosesTheDocument() throws {
        let app = mainLaunch(state: "folder-browser")
        defer { app.terminate() }
        mainOpenLayoutDocument(in: app)

        let overflow = mainElement("toolbar-overflow-menu", in: app)
        XCTAssertEqual(mainValue(of: overflow), "collapsed")
        _ = mainOpenOverflow(in: app)
        mainCloseOverflow(overflow, in: app)
        mainWait("overflow collapsed") { self.mainValue(of: overflow) == "collapsed" }

        // 코드 보기 ↔ 렌더 보기.
        XCTAssertEqual(mainOverflowValue(of: "document-source-button", in: app), "off")
        mainClickOverflowRow("document-source-button", in: app)
        XCTAssertEqual(mainOverflowValue(of: "document-source-button", in: app), "on")
        mainClickOverflowRow("document-source-button", in: app)
        XCTAssertEqual(mainOverflowValue(of: "document-source-button", in: app), "off")

        // 변경 표시.
        mainClickOverflowRow("document-changes-button", in: app)
        XCTAssertEqual(mainOverflowValue(of: "document-changes-button", in: app), "on")
        mainClickOverflowRow("document-changes-button", in: app)
        XCTAssertEqual(mainOverflowValue(of: "document-changes-button", in: app), "off")

        // 닫기: a clean Document closes at once.
        mainClickOverflowRow("document-close-button", in: app)
        XCTAssertTrue(mainElement("folder-browser-empty-detail", in: app).waitForExistence(timeout: 5))
        XCTAssertFalse(mainElement("document-mode-button", in: app).isEnabled)
    }

    @MainActor
    func testSettingsButtonOpensTheSettingsWindow() throws {
        let app = mainLaunch(state: "folder-browser")
        defer { app.terminate() }
        XCTAssertTrue(mainElement("toolbar-overflow-menu", in: app).waitForExistence(timeout: 8))

        mainClickOverflowRow("settings-button", in: app)
        let settings = app.windows.matching(NSPredicate(format: "title IN %@", ["Settings", "설정"])).firstMatch
        XCTAssertTrue(settings.waitForExistence(timeout: 5), "Windows:\n\(app.windows.debugDescription)")
        settings.buttons[XCUIIdentifierCloseWindow].click()
        mainWait("Settings window closed") { !settings.exists }
        XCTAssertTrue(mainElement("sidebar-toggle-button", in: app).exists)
    }

    @MainActor
    func testCopyPathPutsThePathOnThePasteboardAndShowsANotice() throws {
        // The test runner shares the system pasteboard: keep and restore the user's text.
        let pasteboard = NSPasteboard.general
        let previous = pasteboard.string(forType: .string)
        defer {
            pasteboard.clearContents()
            if let previous { pasteboard.setString(previous, forType: .string) }
        }
        let app = mainLaunch(state: "folder-browser")
        defer { app.terminate() }
        mainOpenLayoutDocument(in: app)

        mainElement("document-copy-path-button", in: app).click()
        XCTAssertTrue(
            mainAlertShows(["KissmarkUITestFolder/Layout QA.md"], in: app),
            "The notice repeats the copied path. Hierarchy:\n\(app.debugDescription)"
        )
        mainDismissAlert(["OK", "확인"], in: app)
        let copied = pasteboard.string(forType: .string) ?? ""
        XCTAssertTrue(copied.hasSuffix("/KissmarkUITestFolder/Layout QA.md"), "Pasteboard holds \(copied)")
        XCTAssertTrue(mainElement("document-reader", in: app).exists)
    }

    @MainActor
    func testArchiveWithoutAnArchiveFolderAsksForOneAndCancelArchivesNothing() throws {
        let app = mainLaunch(state: "folder-browser")
        defer { app.terminate() }
        mainOpenLayoutDocument(in: app)

        // The UI-test suite holds no 보관 폴더 bookmark, so 보관 asks for a Folder first.
        mainClickOverflowRow("document-archive-button", in: app)
        mainWait("the folder panel as a sheet, so the Document cannot be switched") { app.sheets.firstMatch.exists }
        mainCancelOpenPanel(in: app)

        XCTAssertFalse(app.sheets.firstMatch.exists, "A cancelled pick shows no notice and archives nothing")
        XCTAssertTrue(mainElement("document-reader", in: app).exists)
        XCTAssertTrue(mainValue(of: mainElement("document-title-field", in: app)).contains("Layout QA"))
    }

    @MainActor
    func testArchiveIntoAFolderPickedFromThePromptShowsWhereItWent() throws {
        let folder = FileManager.default.temporaryDirectory
            .appendingPathComponent("KissmarkUITestArchive-\(UUID().uuidString.prefix(8))", isDirectory: true)
            .resolvingSymlinksInPath()
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: folder) }
        let app = mainLaunch(state: "folder-browser")
        defer { app.terminate() }
        mainOpenLayoutDocument(in: app)

        mainClickOverflowRow("document-archive-button", in: app)
        mainWait("the folder panel") { app.sheets.firstMatch.exists }
        mainPickFolderInOpenPanel(folder, in: app)

        // The notice is a sheet too: it must still come up right after the panel's sheet closes.
        XCTAssertTrue(
            mainAlertShows(["Inbox/Kissmark/Layout QA.md"], in: app, timeout: 10),
            "The notice names the copy. Hierarchy:\n\(app.debugDescription)"
        )
        mainDismissAlert(["OK", "확인"], in: app)
    }

    @MainActor
    func testArchiveStillReportsAfterAFileFromAnotherFolderOpensBehindThePanel() throws {
        let base = FileManager.default.temporaryDirectory
            .appendingPathComponent("KissmarkUITestSwitch-\(UUID().uuidString.prefix(8))", isDirectory: true)
            .resolvingSymlinksInPath()
        defer { try? FileManager.default.removeItem(at: base) }
        let archive = base.appendingPathComponent("Archive", isDirectory: true)
        let elsewhere = base.appendingPathComponent("Elsewhere", isDirectory: true)
        for folder in [archive, elsewhere] {
            try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        }
        let other = elsewhere.appendingPathComponent("Other Folder.md")
        try "# Other Folder".write(to: other, atomically: true, encoding: .utf8)
        let app = mainLaunch(state: "folder-browser")
        defer { app.terminate() }
        mainOpenLayoutDocument(in: app)
        mainClickOverflowRow("document-archive-button", in: app)
        mainWait("the folder panel") { app.sheets.firstMatch.exists }

        // As Finder does: the file goes to the running app, which replaces the browsed Folder.
        let running = NSRunningApplication.runningApplications(withBundleIdentifier: "com.singandmong.kissmark")
            .max { ($0.launchDate ?? .distantPast) < ($1.launchDate ?? .distantPast) }
        let bundle = try XCTUnwrap(running?.bundleURL)
        NSWorkspace.shared.open([other], withApplicationAt: bundle, configuration: NSWorkspace.OpenConfiguration())
        mainWait("the other Folder's Document behind the panel") {
            self.mainValue(of: self.mainElement("document-title-field", in: app)).contains("Other Folder")
        }
        app.activate()
        mainPickFolderInOpenPanel(archive, in: app)

        XCTAssertTrue(
            mainAlertShows(["Inbox/Kissmark/Layout QA.md"], in: app, timeout: 10),
            "The first Document is archived and reported. Hierarchy:\n\(app.debugDescription)"
        )
        mainDismissAlert(["OK", "확인"], in: app)
    }

    @MainActor
    func testOpenInFinderIsOnlyAvailableForAFileOnDisk() throws {
        let app = mainLaunch(state: "folder-browser")
        defer { app.terminate() }
        let finder = mainElement("document-open-in-finder-button", in: app)
        let copyPath = mainElement("document-copy-path-button", in: app)
        let pin = mainElement("document-pin-button", in: app)
        XCTAssertTrue(finder.waitForExistence(timeout: 8))
        XCTAssertTrue(["Reveal in Finder", "Finder에서 열기"].contains(finder.label), "Got \(finder.label)")

        // A draft has no file: nothing to reveal, copy or pin. (Not clicked: it would switch to Finder.)
        mainElement("new-document-button", in: app).click()
        let mode = mainElement("document-mode-button", in: app)
        mainWait("a draft in Edit Mode") { mode.isEnabled && self.mainValue(of: mode) == "edit" }
        XCTAssertFalse(finder.isEnabled)
        XCTAssertFalse(copyPath.isEnabled)
        XCTAssertFalse(pin.isEnabled)

        // Its first 저장 gives it a file.
        mode.click()
        mainWait("the saved draft in Read Mode") { self.mainValue(of: mode) == "read" }
        mainWait("file actions enabled") { finder.isEnabled && copyPath.isEnabled && pin.isEnabled }
    }

    @MainActor
    func testNarrowWindowMovesEveryActionBehindTheOverflow() throws {
        let app = mainLaunch(state: "folder-browser", width: 700)
        defer { app.terminate() }
        let overflow = mainElement("toolbar-overflow-menu", in: app)
        XCTAssertTrue(overflow.waitForExistence(timeout: 8))
        XCTAssertEqual(mainValue(of: mainElement("sidebar-toggle-button", in: app)), "visible")
        XCTAssertFalse(mainElement("document-mode-button", in: app).exists, "No action stays in a narrow bar")
        XCTAssertFalse(mainElement("new-document-button", in: app).exists)

        _ = mainOpenOverflow(in: app)
        let listed = [
            "new-document-button", "document-source-button", "document-changes-button", "document-find-button",
            "document-mode-button", "document-pin-button", "document-archive-button", "document-copy-path-button",
            "document-open-in-finder-button", "settings-button", "document-close-button",
        ]
        // No Document is open, so most rows are disabled; ADR 0016 keeps them listed.
        let missing = listed.filter { !mainElement($0, in: app).appears(within: 3) }
        let popover = missing.isEmpty ? "" : mainOverflowDescription(in: app)
        // 새 문서 from the overflow list opens a draft and closes the list.
        mainElement("new-document-button", in: app).click()
        XCTAssertTrue(app.textFields["document-title-field"].waitForExistence(timeout: 5))
        mainWait("overflow collapsed after choosing a row") { self.mainValue(of: overflow) == "collapsed" }
        XCTAssertTrue(
            missing.isEmpty,
            "Not listed behind the overflow control without a Document: \(missing). Popover:\n\(popover)"
        )
    }

    @MainActor
    func testVeryNarrowWindowCollapsesTheSidebarAndTheToggleBringsItBack() throws {
        // Below KissmarkMetrics.sidebarAutoCollapseWidth (580).
        let app = mainLaunch(state: "folder-browser", width: 560)
        defer { app.terminate() }
        let sidebar = mainElement("sidebar-toggle-button", in: app)
        XCTAssertTrue(sidebar.waitForExistence(timeout: 8))
        mainWait("sidebar auto-collapsed") { self.mainValue(of: sidebar) == "hidden" }
        XCTAssertFalse(mainElement("choose-folder-button", in: app).exists)
        XCTAssertTrue(mainElement("document-search-toggle", in: app).exists, "Both toggles stay in the collapsed lane")

        sidebar.click()
        mainWait("sidebar reopened by the user") { self.mainValue(of: sidebar) == "visible" }
        XCTAssertTrue(mainElement("choose-folder-button", in: app).waitForExistence(timeout: 5))
    }

    // MARK: Sidebar

    @MainActor
    func testSearchToggleReopensAHiddenSidebarWithTheSearchField() throws {
        let app = mainLaunch(state: "folder-browser")
        defer { app.terminate() }
        let sidebar = mainElement("sidebar-toggle-button", in: app)
        let search = mainElement("document-search-toggle", in: app)
        XCTAssertTrue(search.waitForExistence(timeout: 8))
        XCTAssertEqual(mainValue(of: search), "collapsed")
        XCTAssertTrue(["Search Documents", "문서 검색"].contains(search.label), "Got \(search.label)")
        XCTAssertTrue(["Hide Sidebar", "사이드바 숨기기"].contains(sidebar.label), "Got \(sidebar.label)")

        sidebar.click()
        mainWait("sidebar hidden") { self.mainValue(of: sidebar) == "hidden" }
        XCTAssertTrue(["Show Sidebar", "사이드바 보기"].contains(sidebar.label), "Got \(sidebar.label)")
        XCTAssertEqual(mainValue(of: search), "collapsed")

        search.click()
        mainWait("sidebar shown again") { self.mainValue(of: sidebar) == "visible" }
        mainWait("search field expanded") { self.mainValue(of: search) == "expanded" }
        XCTAssertTrue(mainElement("folder-browser-search-query", in: app).waitForExistence(timeout: 5))

        search.click()
        mainWait("search field collapsed") { self.mainValue(of: search) == "collapsed" }
        XCTAssertFalse(mainElement("folder-browser-search-query", in: app).exists)
    }

    @MainActor
    func testFolderTreeExpandsCollapsesAndSelectsNestedDocuments() throws {
        let app = mainLaunch(state: "folder-browser")
        defer { app.terminate() }
        let spacing = mainFolderRow("Spacing QA", in: app)
        let empty = mainFolderRow("Empty Folder", in: app)
        let deep = mainFolderRow("깊은 폴더", in: app)
        let nested = mainDocumentRow("Nested Layout QA", in: app)
        let deepDocument = mainDocumentRow("아주 긴 한국어 문서 이름과 English Document Name", in: app)
        XCTAssertTrue(spacing.waitForExistence(timeout: 8))
        XCTAssertTrue(empty.exists)
        XCTAssertEqual(mainValue(of: spacing), "collapsed")
        XCTAssertFalse(nested.exists)

        spacing.click()
        mainWait("Spacing QA expanded") { self.mainValue(of: spacing) == "expanded" }
        XCTAssertTrue(nested.waitForExistence(timeout: 5))
        XCTAssertTrue(deep.waitForExistence(timeout: 5), "Folders are listed before Documents inside a Folder")
        XCTAssertLessThan(deep.frame.minY, nested.frame.minY)
        XCTAssertFalse(deepDocument.exists)

        deep.click()
        XCTAssertTrue(deepDocument.waitForExistence(timeout: 5))

        // Selecting a nested Document opens it and marks only that row.
        nested.click()
        let title = mainElement("document-title-field", in: app)
        mainWait("Nested Layout QA open") { self.mainValue(of: title).contains("Nested Layout QA") }
        XCTAssertEqual(nested.value as? String, "selected")
        XCTAssertNotEqual(mainDocumentRow("Layout QA", in: app).value as? String, "selected")

        // An empty Folder expands to nothing and collapses again.
        empty.click()
        mainWait("Empty Folder expanded") { self.mainValue(of: empty) == "expanded" }
        empty.click()
        mainWait("Empty Folder collapsed") { self.mainValue(of: empty) == "collapsed" }

        // Collapsing the parent hides the whole subtree but keeps the Document open.
        spacing.click()
        mainWait("Spacing QA collapsed") { self.mainValue(of: spacing) == "collapsed" }
        mainWait("subtree hidden") { !nested.exists && !deep.exists && !deepDocument.exists }
        XCTAssertTrue(mainValue(of: title).contains("Nested Layout QA"))
    }

    @MainActor
    func testRecentAndPinnedSectionsFollowOpenAndPin() throws {
        let app = mainLaunch(state: "folder-browser")
        defer { app.terminate() }
        let recentsHeader = mainElement("folder-browser-recents-header", in: app)
        let pinnedHeader = mainElement("folder-browser-pinned-header", in: app)
        let recentRow = mainElement("folder-browser-recent", in: app)
        let pinnedRow = mainElement("folder-browser-pinned", in: app)
        XCTAssertTrue(mainDocumentRow("Layout QA", in: app).waitForExistence(timeout: 8))
        XCTAssertFalse(recentsHeader.exists, "A fresh memory store has no 최근 section")
        XCTAssertFalse(pinnedHeader.exists, "A fresh memory store has no 고정됨 section")

        // Opening a Document lists it under 최근 (expanded by default).
        mainOpenLayoutDocument(in: app)
        XCTAssertTrue(recentsHeader.waitForExistence(timeout: 5))
        XCTAssertTrue(["Recent", "최근"].contains(recentsHeader.label), "Got \(recentsHeader.label)")
        XCTAssertEqual(mainValue(of: recentsHeader), "expanded")
        XCTAssertTrue(recentRow.waitForExistence(timeout: 5))
        recentsHeader.click()
        mainWait("최근 collapsed") { self.mainValue(of: recentsHeader) == "collapsed" && !recentRow.exists }
        recentsHeader.click()
        mainWait("최근 expanded") { self.mainValue(of: recentsHeader) == "expanded" && recentRow.exists }

        // 문서 고정 moves it from 최근 to 고정됨 (collapsed by default).
        let pin = mainElement("document-pin-button", in: app)
        XCTAssertEqual(mainValue(of: pin), "unpinned")
        pin.click()
        mainWait("pinned") { self.mainValue(of: pin) == "pinned" }
        XCTAssertTrue(pinnedHeader.waitForExistence(timeout: 5))
        XCTAssertTrue(["Pinned", "고정됨"].contains(pinnedHeader.label), "Got \(pinnedHeader.label)")
        XCTAssertEqual(mainValue(of: pinnedHeader), "collapsed")
        XCTAssertFalse(pinnedRow.exists)
        mainWait("the only recent Document left 최근") { !recentsHeader.exists }

        pinnedHeader.click()
        mainWait("고정됨 expanded") { self.mainValue(of: pinnedHeader) == "expanded" }
        XCTAssertTrue(pinnedRow.waitForExistence(timeout: 5))

        // Close, then reopen from the pinned row.
        mainClickOverflowRow("document-close-button", in: app)
        XCTAssertTrue(mainElement("folder-browser-empty-detail", in: app).waitForExistence(timeout: 5))
        pinnedRow.click()
        let title = mainElement("document-title-field", in: app)
        mainWait("reopened from 고정됨") { self.mainValue(of: title).contains("Layout QA") }

        // The row's own pin button unpins: 고정됨 disappears, 최근 is back.
        let rowPin = mainElement("folder-browser-pinned-pin-button", in: app)
        XCTAssertTrue(rowPin.waitForExistence(timeout: 5))
        XCTAssertTrue(["Unpin Document", "고정 해제"].contains(rowPin.label), "Got \(rowPin.label)")
        rowPin.click()
        mainWait("unpinned") { self.mainValue(of: pin) == "unpinned" && !pinnedHeader.exists }
        XCTAssertTrue(recentsHeader.waitForExistence(timeout: 5))

        // Reopen from 최근.
        mainClickOverflowRow("document-close-button", in: app)
        XCTAssertTrue(mainElement("folder-browser-empty-detail", in: app).waitForExistence(timeout: 5))
        XCTAssertTrue(recentRow.waitForExistence(timeout: 5))
        recentRow.click()
        mainWait("reopened from 최근") { self.mainValue(of: title).contains("Layout QA") }
    }

    @MainActor
    func testDocumentRowContextMenuPinsAndUnpins() throws {
        let app = mainLaunch(state: "folder-browser")
        defer { app.terminate() }
        let row = mainDocumentRow("Layout QA", in: app)
        let pinnedHeader = mainElement("folder-browser-pinned-header", in: app)
        XCTAssertTrue(row.waitForExistence(timeout: 8))

        row.rightClick()
        let pinItem = mainContextItem("folder-browser-document-context-pin", titles: ["Pin Document", "문서 고정"], in: app)
        XCTAssertTrue(pinItem.waitForExistence(timeout: 5), "Hierarchy:\n\(app.debugDescription)")
        pinItem.click()
        XCTAssertTrue(pinnedHeader.waitForExistence(timeout: 5), "Pinning from the context menu creates 고정됨")
        XCTAssertTrue(mainElement("folder-browser-empty-detail", in: app).exists, "Pinning does not open the Document")

        // The tree row now shows its pin button without hover, and the menu offers 고정 해제.
        XCTAssertTrue(mainElement("folder-browser-document-pin-button", in: app).waitForExistence(timeout: 5))
        row.rightClick()
        let unpinItem = mainContextItem("folder-browser-document-context-pin", titles: ["Unpin Document", "고정 해제"], in: app)
        XCTAssertTrue(unpinItem.waitForExistence(timeout: 5))
        XCTAssertTrue(["Unpin Document", "고정 해제"].contains(unpinItem.title), "Got \(unpinItem.title)")
        unpinItem.click()
        mainWait("고정됨 removed") { !pinnedHeader.exists }
    }

    // MARK: Find bar and search sheet

    @MainActor
    func testFindBarButtonsOptionsAndStatus() throws {
        let app = mainLaunch(state: "folder-browser")
        defer { app.terminate() }
        mainOpenLayoutDocument(in: app)
        let findButton = mainElement("document-find-button", in: app)
        XCTAssertEqual(mainValue(of: findButton), "off")

        findButton.click()
        let bar = mainElement("document-find-bar", in: app)
        let query = mainElement("document-find-query", in: app)
        let status = mainElement("document-find-status", in: app)
        let previous = mainElement("document-find-previous", in: app)
        let next = mainElement("document-find-next", in: app)
        XCTAssertTrue(bar.waitForExistence(timeout: 5))
        XCTAssertEqual(mainValue(of: findButton), "on")
        XCTAssertTrue(mainElement("document-find-heading", in: app).exists)
        XCTAssertFalse(previous.isEnabled, "No query: nothing to step through")
        XCTAssertFalse(next.isEnabled)

        // "Toolbar and sidebar fixture." holds "bar" twice; the buttons step and wrap.
        mainReplaceText(in: query, with: "bar")
        mainWait("two matches") { self.mainNumbers(in: status) == [1, 2] }
        XCTAssertTrue(previous.isEnabled)
        next.click()
        mainWait("next match") { self.mainNumbers(in: status) == [2, 2] }
        previous.click()
        mainWait("previous match") { self.mainNumbers(in: status) == [1, 2] }
        previous.click()
        mainWait("previous wraps to the last match") { self.mainNumbers(in: status) == [2, 2] }

        // 단어 단위: "bar" is no whole word in the Document.
        let word = mainElement("document-find-word", in: app)
        word.click()
        mainWait("no whole-word match") { ["No results", "No results.", "결과 없음"].contains(self.mainValue(of: status)) }
        XCTAssertFalse(next.isEnabled)
        word.click()
        mainWait("matches are back") { self.mainNumbers(in: status) == [1, 2] }

        // 대소문자 구분: "BAR" only matches while the option is off.
        mainReplaceText(in: query, with: "BAR")
        mainWait("case-insensitive matches") { self.mainNumbers(in: status) == [1, 2] }
        let matchCase = mainElement("document-find-case", in: app)
        matchCase.click()
        mainWait("no case-sensitive match") { ["No results", "No results.", "결과 없음"].contains(self.mainValue(of: status)) }
        matchCase.click()

        // 정규식: an unbalanced pattern is reported, not treated as "no results".
        mainElement("document-find-regex", in: app).click()
        mainReplaceText(in: query, with: "(")
        mainWait("invalid regular expression") {
            ["Invalid regular expression", "올바르지 않은 정규식"].contains(self.mainValue(of: status))
        }
        XCTAssertFalse(next.isEnabled)
        mainReplaceText(in: query, with: "b.r")
        mainWait("regex matches") { self.mainNumbers(in: status) == [1, 2] }

        // 닫기 hides the bar; the toolbar button reflects it.
        mainElement("document-find-close", in: app).click()
        mainWait("find bar closed") { !bar.exists }
        XCTAssertEqual(mainValue(of: findButton), "off")
        XCTAssertTrue(mainElement("document-reader", in: app).exists)
    }

    @MainActor
    func testSearchSheetStatusMessagesAndScopes() throws {
        let app = mainLaunch(state: "folder-browser")
        defer { app.terminate() }
        let toggle = mainElement("document-search-toggle", in: app)
        XCTAssertTrue(toggle.waitForExistence(timeout: 8))
        toggle.click()
        let submit = mainElement("folder-browser-search-button", in: app)
        XCTAssertTrue(submit.waitForExistence(timeout: 5))
        submit.click()

        let sheet = mainElement("document-search-sheet", in: app)
        let query = mainElement("document-search-query", in: app)
        XCTAssertTrue(sheet.waitForExistence(timeout: 5))
        XCTAssertTrue(mainText(containing: ["Enter a search term.", "검색어를 입력하세요."], in: app).waitForExistence(timeout: 5))
        XCTAssertFalse(mainElement("document-search-result", in: app).exists)

        mainReplaceText(in: query, with: "zzqqxxnomatch")
        XCTAssertTrue(
            mainText(containing: ["No matching Documents.", "일치하는 문서가 없습니다."], in: app).waitForExistence(timeout: 10)
        )

        // 폴더 scope has no Memory filters; 열어 본 문서 adds them, and switching back removes them.
        let scope = mainElement("document-search-scope", in: app)
        XCTAssertTrue(scope.exists)
        XCTAssertFalse(mainElement("document-search-project", in: app).exists)
        let memory = mainSegment(["Opened Documents", "열어 본 문서"], in: scope)
        let folder = mainSegment(["Folder", "폴더"], in: scope)
        XCTAssertTrue(memory.exists && folder.exists, "Scope control:\n\(scope.debugDescription)")
        memory.click()
        if !mainElement("document-search-project", in: app).appears(within: 3) {
            // On the MacBook runner another app's window came to the front right at this
            // click and took it. Back to Kissmark and once more.
            app.activate()
            memory.click()
        }
        XCTAssertTrue(
            mainElement("document-search-project", in: app).waitForExistence(timeout: 5),
            "열어 본 문서 must show the Memory filters. Sheet:\n\(sheet.debugDescription)"
        )
        XCTAssertTrue(mainElement("document-search-agent", in: app).exists)
        folder.click()
        mainWait("Memory filters hidden") { !self.mainElement("document-search-project", in: app).exists }

        // A match in the Folder scope: arrow keys move the selection, Escape closes without opening.
        mainReplaceText(in: query, with: "QA")
        XCTAssertTrue(mainElement("document-search-result", in: app).waitForExistence(timeout: 10))
        query.typeKey(.downArrow, modifierFlags: [])
        app.typeKey(.escape, modifierFlags: [])
        mainWait("search sheet closed") { !sheet.exists }
        XCTAssertTrue(mainElement("folder-browser-empty-detail", in: app).exists, "Escape opens no Document")
        // The sidebar field keeps the sheet's query.
        mainWait("query kept in the sidebar field") {
            self.mainElement("folder-browser-search-query", in: app).value as? String == "QA"
        }
    }

    // MARK: Dialogs

    @MainActor
    func testDraftNamingSaveAndRenameDialogs() throws {
        let app = mainLaunch(state: "folder-browser")
        defer { app.terminate() }
        let mode = mainElement("document-mode-button", in: app)
        XCTAssertTrue(mainDocumentRow("Layout QA", in: app).waitForExistence(timeout: 8))

        // 새 문서 → name it → 저장 writes "Draft QA.md" into the fixture Folder.
        mainElement("new-document-button", in: app).click()
        let titleField = app.textFields["document-title-field"]
        XCTAssertTrue(titleField.waitForExistence(timeout: 5))
        mainReplaceText(in: titleField, with: "Draft QA")
        mode.click()
        mainWait("draft saved, Read Mode") { self.mainValue(of: mode) == "read" }
        let draftRow = mainDocumentRow("Draft QA", in: app)
        XCTAssertTrue(draftRow.waitForExistence(timeout: 5), "The saved draft appears in the tree")
        XCTAssertEqual(draftRow.value as? String, "selected")
        XCTAssertFalse(app.textFields["document-title-field"].exists, "The filename is locked in Read Mode")

        // 수정 → rename to a taken name → 이름을 바꾸지 못했습니다.
        mode.click()
        mainWait("Edit Mode") { self.mainValue(of: mode) == "edit" }
        XCTAssertTrue(titleField.waitForExistence(timeout: 5))
        mainReplaceText(in: titleField, with: "Layout QA")
        titleField.typeKey(.return, modifierFlags: [])
        XCTAssertTrue(
            mainAlertShows(["Rename", "이름을 바꾸지 못했습니다"], in: app),
            "Expected the rename failure alert. Hierarchy:\n\(app.debugDescription)"
        )
        mainDismissAlert(["OK", "확인"], in: app)
        XCTAssertTrue(draftRow.exists, "A failed rename keeps the file")
        mainWait("the field falls back to the current name") { titleField.value as? String == "Draft QA" }

        // A free name renames the file; the tree row follows and stays selected.
        mainReplaceText(in: titleField, with: "Renamed QA")
        titleField.typeKey(.return, modifierFlags: [])
        let renamedRow = mainDocumentRow("Renamed QA", in: app)
        XCTAssertTrue(renamedRow.waitForExistence(timeout: 5))
        mainWait("old row gone") { !draftRow.exists }
        XCTAssertEqual(renamedRow.value as? String, "selected")
        XCTAssertTrue(mainDocumentRow("Layout QA", in: app).exists, "The other Document is untouched")

        mode.click()
        mainWait("Read Mode") { self.mainValue(of: mode) == "read" }
    }

    /// Types into the Document web surface to make the draft dirty; everything asserted is native.
    @MainActor
    func testDraftWithTextAsksBeforeItIsReplacedOrClosed() throws {
        let app = mainLaunch(state: "folder-browser")
        defer { app.terminate() }
        let mode = mainElement("document-mode-button", in: app)
        let emptyDetail = mainElement("folder-browser-empty-detail", in: app)
        XCTAssertTrue(mainDocumentRow("Layout QA", in: app).waitForExistence(timeout: 8))

        mainElement("new-document-button", in: app).click()
        let titleField = app.textFields["document-title-field"]
        XCTAssertTrue(titleField.waitForExistence(timeout: 5))
        mainReplaceText(in: titleField, with: "Prompt QA")
        let editor = mainElement("document-editor", in: app)
        XCTAssertTrue(editor.waitForExistence(timeout: 10))
        editor.click()
        app.typeText("Draft body")
        // The surface reports edits asynchronously.
        Thread.sleep(forTimeInterval: 1.5)

        // 닫기 → 새 문서를 저장할까요? → 취소 keeps the draft.
        mainClickOverflowRow("document-close-button", in: app)
        let savePrompt = ["Save the new Document?", "새 문서를 저장할까요?"]
        XCTAssertTrue(
            mainAlertShows(savePrompt, in: app),
            "A draft with text must ask before closing. Hierarchy:\n\(app.debugDescription)"
        )
        XCTAssertTrue(mainAlertButton(["Save", "저장"], in: app).exists)
        XCTAssertTrue(mainAlertButton(["Don’t Save", "Don't Save", "저장 안 함"], in: app).exists)
        mainDismissAlert(["Cancel", "취소"], in: app)
        XCTAssertEqual(mainValue(of: mode), "edit")
        XCTAssertFalse(emptyDetail.exists)

        // Selecting another Document asks too; 저장 안 함 drops the draft and continues.
        mainDocumentRow("Layout QA", in: app).click()
        XCTAssertTrue(mainAlertShows(savePrompt, in: app))
        mainDismissAlert(["Don’t Save", "Don't Save", "저장 안 함"], in: app)
        let title = mainElement("document-title-field", in: app)
        mainWait("Layout QA opened after discarding") { self.mainValue(of: title).contains("Layout QA") }
        XCTAssertFalse(mainDocumentRow("Prompt QA", in: app).exists, "A discarded draft never reaches the disk")

        // A second draft: 저장 on the prompt writes the file, then closes.
        mainElement("new-document-button", in: app).click()
        XCTAssertTrue(titleField.waitForExistence(timeout: 5))
        mainReplaceText(in: titleField, with: "Kept QA")
        XCTAssertTrue(editor.waitForExistence(timeout: 10))
        editor.click()
        app.typeText("Kept body")
        Thread.sleep(forTimeInterval: 1.5)
        mainClickOverflowRow("document-close-button", in: app)
        XCTAssertTrue(mainAlertShows(savePrompt, in: app))
        mainDismissAlert(["Save", "저장"], in: app)
        XCTAssertTrue(emptyDetail.waitForExistence(timeout: 5), "저장 continues with the parked close")
        XCTAssertTrue(mainDocumentRow("Kept QA", in: app).waitForExistence(timeout: 5), "The draft was written first")
    }

    // MARK: Single-file workspace

    @MainActor
    func testSingleFileWorkspaceFolderMenuAndNewDocumentAlert() throws {
        let app = mainLaunch(state: "single-file")
        defer { app.terminate() }
        let title = mainElement("document-title-field", in: app)
        XCTAssertTrue(title.waitForExistence(timeout: 8))
        mainWait("the lone Document is open") { self.mainValue(of: title).contains("Solo QA") }
        XCTAssertTrue(mainElement("document-reader", in: app).waitForExistence(timeout: 10))

        // FolderControl is a menu here: grant the parent, or browse another Folder.
        let folderControl = mainElement("choose-folder-button", in: app)
        XCTAssertTrue(folderControl.waitForExistence(timeout: 5))
        // A menu button here; macOS reports its name as the label or as the title.
        XCTAssertTrue(
            mainIsNamed(folderControl, ["Open Folder", "폴더 열기"]),
            "Got label '\(folderControl.label)', title '\(folderControl.title)', value '\(folderControl.value ?? "")'"
        )
        folderControl.click()
        let parentItem = mainContextItem(
            "open-document-folder",
            titles: ["Open Current Document’s Folder…", "현재 문서의 폴더 열기…"],
            in: app
        )
        let otherItem = mainContextItem(
            "choose-another-folder",
            titles: ["Open Another Folder…", "다른 폴더 열기…"],
            in: app
        )
        XCTAssertTrue(parentItem.waitForExistence(timeout: 5), "Hierarchy:\n\(app.debugDescription)")
        XCTAssertTrue(otherItem.exists)

        // 다른 폴더 열기… → the Folder picker; cancelling keeps the Document.
        otherItem.click()
        mainCancelOpenPanel(in: app)
        XCTAssertTrue(mainValue(of: title).contains("Solo QA"))

        // 현재 문서의 폴더 열기… → the parent-grant panel; cancelling keeps the single file.
        folderControl.click()
        XCTAssertTrue(parentItem.waitForExistence(timeout: 5))
        parentItem.click()
        mainCancelOpenPanel(in: app)
        XCTAssertTrue(mainValue(of: title).contains("Solo QA"))
        XCTAssertTrue(mainIsNamed(folderControl, ["Open Folder", "폴더 열기"]))

        // 새 문서 needs the parent Folder: an alert explains, nothing is created.
        mainElement("new-document-button", in: app).click()
        XCTAssertTrue(
            mainAlertShows(["parent Folder", "상위 폴더"], in: app),
            "Expected the single-file 새 문서 alert. Hierarchy:\n\(app.debugDescription)"
        )
        mainDismissAlert(["OK", "확인"], in: app)
        XCTAssertTrue(mainValue(of: title).contains("Solo QA"))
        XCTAssertEqual(mainValue(of: mainElement("document-mode-button", in: app)), "read")
    }

    // MARK: Auto-refresh (#74)

    /// An outside write to the open Document (an agent rewriting the file) shows in Read Mode
    /// without ⌘R; in Edit Mode the text on screen stays and one notice says why.
    /// The file is the fixture's own "Layout QA.md" in the app's temporary folder; its path
    /// comes from 경로 복사, so the test never guesses where the sandbox put it.
    @MainActor
    func testOutsideWriteRefreshesReadModeAndIsHeldBackInEditMode() throws {
        // 경로 복사 writes to the system pasteboard: keep and restore the user's text.
        let pasteboard = NSPasteboard.general
        let previous = pasteboard.string(forType: .string)
        defer {
            pasteboard.clearContents()
            if let previous { pasteboard.setString(previous, forType: .string) }
        }
        let app = mainLaunch(state: "folder-browser")
        defer { app.terminate() }
        mainOpenLayoutDocument(in: app)

        // The path is read from the notice, which repeats it ("…: /path"), not from the
        // pasteboard: one read of another app's pasteboard less for the test runner (a
        // system alert sat over the window in this test on the MacBook runner).
        mainElement("document-copy-path-button", in: app).click()
        let fixtureSuffix = "/KissmarkUITestFolder/Layout QA.md"
        XCTAssertTrue(mainAlertShows([fixtureSuffix], in: app))
        let noticeText = mainAlertText(containing: fixtureSuffix, in: app)
        mainDismissAlert(["OK", "확인"], in: app)
        guard let pathStart = noticeText.firstIndex(of: "/"), noticeText.hasSuffix(fixtureSuffix) else {
            XCTFail("Expected the fixture Document path in the 경로 복사 notice, got \(noticeText)")
            return
        }
        let path = String(noticeText[pathStart...])
        let documentURL = URL(fileURLWithPath: path)

        // Find runs inside the Document surface, so its native status reports what is on screen.
        mainElement("document-find-button", in: app).click()
        let status = mainElement("document-find-status", in: app)
        XCTAssertTrue(mainElement("document-find-query", in: app).waitForExistence(timeout: 5))
        let fixtureShown = mainFind("fixture", in: app, timeout: 5) { self.mainNumbers(in: status) == [1, 1] }
        XCTAssertTrue(fixtureShown, "The fixture text is on screen before the outside write, status: \(mainValue(of: status))")

        // Read Mode: the new text appears by itself (FolderBrowserWorkspace.diskPollInterval is 1 s).
        do {
            try "# Layout QA\n\nRefreshed by the test: zebraquokka.\n"
                .write(to: documentURL, atomically: true, encoding: .utf8)
        } catch {
            throw XCTSkip("The test runner cannot write the app's fixture file at \(path): \(error)")
        }
        let refreshed = mainFind("zebraquokka", in: app, timeout: 6) { self.mainNumbers(in: status) == [1, 1] }
        XCTAssertTrue(refreshed, "Read Mode must show the outside write within a few seconds, status: \(mainValue(of: status))")
        let oldTextGone = mainFind("fixture", in: app, timeout: 3) { ["No results", "No results.", "결과 없음"].contains(self.mainValue(of: status)) }
        XCTAssertTrue(oldTextGone, "The old text is gone, status: \(mainValue(of: status))")
        XCTAssertFalse(app.sheets.firstMatch.exists, "A Read Mode refresh shows no notice")
        let mode = mainElement("document-mode-button", in: app)
        XCTAssertEqual(mainValue(of: mode), "read")

        // Edit Mode: the text on screen stays and the notice explains.
        mode.click()
        mainWait("Edit Mode") { self.mainValue(of: mode) == "edit" }
        XCTAssertTrue(mainElement("document-editor", in: app).waitForExistence(timeout: 10))
        try "# Layout QA\n\nSecond outside write, longer than the first one: wombatnarwhal.\n"
            .write(to: documentURL, atomically: true, encoding: .utf8)
        XCTAssertTrue(
            mainAlertShows(["changed elsewhere", "다른 곳에서 이 문서가 바뀌었습니다"], in: app, timeout: 6),
            "Edit Mode must report the outside write. Hierarchy:\n\(app.debugDescription)"
        )
        mainDismissAlert(["OK", "확인"], in: app)
        XCTAssertEqual(mainValue(of: mode), "edit", "The notice does not leave Edit Mode")
        let editorTextKept = mainFind("zebraquokka", in: app, timeout: 4) { self.mainNumbers(in: status) == [1, 1] }
        XCTAssertTrue(editorTextKept, "The text on screen stays while editing, status: \(mainValue(of: status))")
        let outsideTextHeld = mainFind("wombatnarwhal", in: app, timeout: 3) { ["No results", "No results.", "결과 없음"].contains(self.mainValue(of: status)) }
        XCTAssertTrue(outsideTextHeld, "The outside text is not loaded over the editor, status: \(mainValue(of: status))")
        // One notice per outside write: later polls of the same disk version stay quiet.
        XCTAssertFalse(mainAlertShows(["changed elsewhere", "다른 곳에서 이 문서가 바뀌었습니다"], in: app, timeout: 2.5))
    }

    // MARK: Helpers

    /// 1000pt by default: it fits a 1024pt-wide CI display (at 1100pt `>` and the find
    /// bar's trailing buttons sat past the screen edge, "not hittable") and still shows
    /// the wide action bar (KissmarkMetrics.macHeaderWideWidth).
    @MainActor
    private func mainLaunch(state: String, width: Int = 1000, height: Int = 720) -> XCUIApplication {
        let app = XCUIApplication()
        app.launchEnvironment["KISSMARK_UI_TEST"] = "1"
        app.launchEnvironment["KISSMARK_UI_TEST_WIDTH"] = String(width)
        app.launchEnvironment["KISSMARK_UI_TEST_HEIGHT"] = String(height)
        app.launchArguments = [
            "-KISSMARK_UI_TEST", "1",
            "-ui-test-state", state,
            // Start from the shipped defaults: sidebar width, 고정됨 / 최근 expansion, no 보관 폴더.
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
        // The window, not `app-root`: the editor fixture does not report that container.
        _ = app.windows.firstMatch.appears(within: 5)
        return app
    }

    /// Whether macOS reports one of `names` as the element's label or title.
    @MainActor
    private func mainIsNamed(_ element: XCUIElement, _ names: [String]) -> Bool {
        names.contains(element.label) || names.contains(element.title)
    }

    @MainActor
    private func mainElement(_ identifier: String, in app: XCUIApplication) -> XCUIElement {
        app.descendants(matching: .any).matching(identifier: identifier).firstMatch
    }

    @MainActor
    private func mainValue(of element: XCUIElement) -> String {
        if let value = element.value as? String, !value.isEmpty { return value }
        return element.label
    }

    @MainActor
    private func mainNumbers(in element: XCUIElement) -> [Int] {
        guard element.exists else { return [] }
        return mainValue(of: element)
            .split(whereSeparator: { !$0.isNumber })
            .compactMap { Int($0) }
    }

    @MainActor
    private func mainWait(
        _ what: String,
        timeout: TimeInterval = 10,
        file: StaticString = #filePath,
        line: UInt = #line,
        _ condition: @escaping () -> Bool
    ) {
        XCTAssertTrue(uiTestPoll(timeout: timeout, condition), "Timed out waiting for: \(what)", file: file, line: line)
    }

    /// Like `mainWait`, but reports the outcome and never fails the test.
    @MainActor
    private func mainSettles(timeout: TimeInterval, _ condition: @escaping () -> Bool) -> Bool {
        uiTestPoll(timeout: timeout, condition)
    }

    /// The first static text whose label or value contains one of `fragments`.
    @MainActor
    private func mainText(containing fragments: [String], in app: XCUIApplication) -> XCUIElement {
        let predicate = NSCompoundPredicate(orPredicateWithSubpredicates: fragments.map {
            NSPredicate(format: "label CONTAINS %@ OR value CONTAINS %@", $0, $0)
        })
        return app.descendants(matching: .staticText).matching(predicate).firstMatch
    }

    @MainActor
    private func mainReplaceText(in field: XCUIElement, with text: String) {
        field.click()
        field.typeKey("a", modifierFlags: .command)
        field.typeText(text)
        // ⌘A did nothing on the MacBook runner while a non-Latin input source was active:
        // the new text landed after the old ("barBAR"). When the field does not hold
        // exactly `text`, empty it key by key (no shortcut involved) and type again.
        guard let current = field.value as? String, current != text, !current.isEmpty else { return }
        field.typeKey(.downArrow, modifierFlags: [])
        field.typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: current.count))
        field.typeText(text)
    }

    /// Types `query` into the open find bar until `condition` holds. Find only searches when
    /// the query changes, so the query is typed again on each try: a refresh that lands
    /// between two tries is still seen.
    @MainActor
    private func mainFind(
        _ query: String,
        in app: XCUIApplication,
        timeout: TimeInterval,
        until condition: @escaping () -> Bool
    ) -> Bool {
        let field = mainElement("document-find-query", in: app)
        let deadline = Date().addingTimeInterval(timeout)
        repeat {
            mainReplaceText(in: field, with: query)
            if mainSettles(timeout: 2, condition) { return true }
        } while Date() < deadline
        return false
    }

    @MainActor
    private func mainDocumentRow(_ name: String, in app: XCUIApplication) -> XCUIElement {
        mainTreeRow("folder-browser-document", named: name, in: app)
    }

    @MainActor
    private func mainFolderRow(_ name: String, in app: XCUIApplication) -> XCUIElement {
        mainTreeRow("folder-browser-folder", named: name, in: app)
    }

    /// A tree row by its name. The row's label is the file name as the file system returns
    /// it, and macOS hands a Hangul name back decomposed (NFD) while a Swift literal is
    /// precomposed (NFC). NSPredicate compares the two code unit by code unit, so "깊은 폴더"
    /// never matched its own row: both forms are offered.
    @MainActor
    private func mainTreeRow(_ identifier: String, named name: String, in app: XCUIApplication) -> XCUIElement {
        let forms = [name.precomposedStringWithCanonicalMapping, name.decomposedStringWithCanonicalMapping]
        return app.buttons.matching(
            NSPredicate(format: "identifier == %@ AND label IN %@", identifier, forms)
        ).firstMatch
    }

    /// Opens the root fixture Document "Layout QA" and waits for Read Mode.
    @MainActor
    private func mainOpenLayoutDocument(
        in app: XCUIApplication,
        file: StaticString = #filePath,
        line: UInt = #line
    ) {
        let row = mainDocumentRow("Layout QA", in: app)
        XCTAssertTrue(row.appears(within: 8), "Missing fixture Document row", file: file, line: line)
        row.click()
        let mode = mainElement("document-mode-button", in: app)
        XCTAssertTrue(mode.appears(within: 5), file: file, line: line)
        mainWait("Layout QA open in Read Mode", file: file, line: line) {
            mode.isEnabled && self.mainValue(of: mode) == "read"
        }
        XCTAssertTrue(
            mainElement("document-reader", in: app).appears(within: 10),
            "Expected the Document surface in Read Mode",
            file: file,
            line: line
        )
    }

    // MARK: Overflow popover

    @MainActor
    private func mainOpenOverflow(
        in app: XCUIApplication,
        file: StaticString = #filePath,
        line: UInt = #line
    ) -> XCUIElement {
        let overflow = mainElement("toolbar-overflow-menu", in: app)
        XCTAssertTrue(overflow.appears(within: 5), "Missing the overflow control", file: file, line: line)
        overflow.click()
        if !mainSettles(timeout: 3, { self.mainValue(of: overflow) == "expanded" }) {
            // Twice on the MacBook runner the popover did not open: another app's
            // full-screen window had come to the front (XCUITest logged it as a UI
            // interruption a few seconds earlier) and the click went to that window.
            // Back to Kissmark, as a user would, and press `>` once more.
            app.activate()
            if mainValue(of: overflow) != "expanded" { overflow.click() }
        }
        mainWait("overflow expanded", timeout: 5, file: file, line: line) { self.mainValue(of: overflow) == "expanded" }
        return overflow
    }

    /// The popover's own subtree for failure messages (the app's whole hierarchy also
    /// lists every menu, the Apple menu's recent items included).
    @MainActor
    private func mainOverflowDescription(in app: XCUIApplication) -> String {
        let popover = app.popovers.firstMatch
        return popover.exists ? popover.debugDescription : app.windows.firstMatch.debugDescription
    }

    /// Closes the popover without choosing a row: Escape, else the `>` control itself.
    @MainActor
    private func mainCloseOverflow(
        _ overflow: XCUIElement,
        in app: XCUIApplication,
        file: StaticString = #filePath,
        line: UInt = #line
    ) {
        app.typeKey(.escape, modifierFlags: [])
        if !mainSettles(timeout: 2, { self.mainValue(of: overflow) == "collapsed" }) {
            overflow.click()
        }
        mainWait("overflow collapsed", file: file, line: line) { self.mainValue(of: overflow) == "collapsed" }
    }

    @MainActor
    private func mainClickOverflowRow(
        _ identifier: String,
        in app: XCUIApplication,
        file: StaticString = #filePath,
        line: UInt = #line
    ) {
        let overflow = mainOpenOverflow(in: app, file: file, line: line)
        let row = mainElement(identifier, in: app)
        XCTAssertTrue(row.appears(within: 5), "Missing overflow row \(identifier)", file: file, line: line)
        XCTAssertTrue(row.isEnabled, "\(identifier) is disabled", file: file, line: line)
        row.click()
        mainWait("overflow closes after choosing \(identifier)", file: file, line: line) {
            !overflow.exists || self.mainValue(of: overflow) == "collapsed"
        }
    }

    @MainActor
    private func mainOverflowValue(
        of identifier: String,
        in app: XCUIApplication,
        file: StaticString = #filePath,
        line: UInt = #line
    ) -> String {
        let overflow = mainOpenOverflow(in: app, file: file, line: line)
        let row = mainElement(identifier, in: app)
        XCTAssertTrue(row.appears(within: 5), "Missing overflow row \(identifier)", file: file, line: line)
        let value = (row.value as? String) ?? ""
        mainCloseOverflow(overflow, in: app, file: file, line: line)
        return value
    }

    // MARK: Menus, alerts, panels

    /// An item of a context menu or of the FolderControl menu, by identifier or title.
    @MainActor
    private func mainContextItem(_ identifier: String, titles: [String], in app: XCUIApplication) -> XCUIElement {
        app.menuItems.matching(
            NSPredicate(format: "identifier == %@ OR title IN %@", identifier, titles)
        ).firstMatch
    }

    @MainActor
    private func mainSegment(_ titles: [String], in control: XCUIElement) -> XCUIElement {
        let predicate = NSPredicate(format: "label IN %@ OR title IN %@", titles, titles)
        let radio = control.radioButtons.matching(predicate).firstMatch
        return radio.exists ? radio : control.buttons.matching(predicate).firstMatch
    }

    /// Whether a presented alert, confirmation dialog or notice (a sheet on macOS) shows one of `fragments`.
    @MainActor
    private func mainAlertShows(_ fragments: [String], in app: XCUIApplication, timeout: TimeInterval = 5) -> Bool {
        let predicate = NSCompoundPredicate(orPredicateWithSubpredicates: fragments.map {
            NSPredicate(format: "label CONTAINS %@ OR value CONTAINS %@", $0, $0)
        })
        let inSheet = app.sheets.staticTexts.matching(predicate).firstMatch
        let inDialog = app.dialogs.staticTexts.matching(predicate).firstMatch
        return mainSettles(timeout: timeout) { inSheet.exists || inDialog.exists }
    }

    /// The whole text of the alert's static text that contains `fragment` ("" when none).
    @MainActor
    private func mainAlertText(containing fragment: String, in app: XCUIApplication) -> String {
        let predicate = NSPredicate(format: "label CONTAINS %@ OR value CONTAINS %@", fragment, fragment)
        for texts in [app.sheets.staticTexts, app.dialogs.staticTexts] {
            let text = texts.matching(predicate).firstMatch
            guard text.exists else { continue }
            if let value = text.value as? String, value.contains(fragment) { return value }
            return text.label
        }
        return ""
    }

    /// A button of the presented alert or confirmation dialog (a sheet on macOS).
    @MainActor
    private func mainAlertButton(_ titles: [String], in app: XCUIApplication) -> XCUIElement {
        let predicate = NSPredicate(format: "label IN %@ OR title IN %@", titles, titles)
        let inSheet = app.sheets.buttons.matching(predicate).firstMatch
        if inSheet.exists { return inSheet }
        let inDialog = app.dialogs.buttons.matching(predicate).firstMatch
        return inDialog.exists ? inDialog : inSheet
    }

    @MainActor
    private func mainDismissAlert(
        _ titles: [String],
        in app: XCUIApplication,
        file: StaticString = #filePath,
        line: UInt = #line
    ) {
        _ = mainSettles(timeout: 5) { self.mainAlertButton(titles, in: app).exists }
        let button = mainAlertButton(titles, in: app)
        guard button.exists else {
            XCTFail("Missing alert button \(titles). Hierarchy:\n\(app.debugDescription)", file: file, line: line)
            return
        }
        button.click()
        mainWait("alert dismissed", file: file, line: line) { !app.sheets.firstMatch.exists && !app.dialogs.firstMatch.exists }
    }

    /// The Cancel button of the system open panel. `fileImporter` attaches the panel as a
    /// sheet; `NSOpenPanel.begin` (the parent-Folder grant) shows it as its own `Window`
    /// with the identifier `open-panel`, which is neither a sheet nor a dialog.
    @MainActor
    private func mainOpenPanelCancelButton(in app: XCUIApplication) -> XCUIElement {
        let titles = ["Cancel", "취소"]
        let inPanelWindow = app.windows.matching(identifier: "open-panel").buttons
            .matching(NSPredicate(format: "identifier == %@ OR label IN %@ OR title IN %@", "CancelButton", titles, titles))
            .firstMatch
        return inPanelWindow.exists ? inPanelWindow : mainAlertButton(titles, in: app)
    }

    /// Picks `folder` through Go to Folder, then Return confirms the shown folder (as in SettingsUITests).
    @MainActor
    private func mainPickFolderInOpenPanel(_ folder: URL, in app: XCUIApplication) {
        app.typeKey("g", modifierFlags: [.command, .shift])
        _ = mainSettles(timeout: 1.5) { false }
        app.typeText(folder.path)
        _ = mainSettles(timeout: 1.5) { false }
        app.typeKey(.return, modifierFlags: [])
        _ = mainSettles(timeout: 1.5) { false }
        app.typeKey(.return, modifierFlags: [])
    }

    /// Waits for the system open panel (sheet, dialog or its own window) and cancels it.
    @MainActor
    private func mainCancelOpenPanel(
        in app: XCUIApplication,
        file: StaticString = #filePath,
        line: UInt = #line
    ) {
        _ = mainSettles(timeout: 8) { self.mainOpenPanelCancelButton(in: app).exists }
        let cancel = mainOpenPanelCancelButton(in: app)
        guard cancel.exists else {
            XCTFail("Expected the open panel. Hierarchy:\n\(app.debugDescription)", file: file, line: line)
            return
        }
        cancel.click()
        mainWait("open panel dismissed", file: file, line: line) {
            !app.sheets.firstMatch.exists
                && !app.dialogs.firstMatch.exists
                && !app.windows.matching(identifier: "open-panel").firstMatch.exists
        }
    }
}
#endif
