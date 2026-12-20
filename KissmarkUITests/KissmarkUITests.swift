//
//  KissmarkUITests.swift
//  KissmarkUITests
//
//  Created by 김성규 on 7/14/26.
//

import XCTest

final class KissmarkUITests: XCTestCase {

    override func setUpWithError() throws {
        continueAfterFailure = false
    }

    #if os(macOS)
    override class func tearDown() {
        MainActor.assumeIsolated { UITestKeyboard.restore() }
        super.tearDown()
    }
    #endif

    @MainActor
    func testFirstLaunchShowsOnlyTheChooseFolderAction() throws {
        let app = launchApp(state: "none")

        let chooseFolderButton = element(identifier: "choose-folder-button", in: app)
        XCTAssertTrue(
            chooseFolderButton.waitForExistence(timeout: 8),
            "Expected choose-folder-button. Hierarchy:\n\(app.debugDescription)"
        )
        XCTAssertTrue(chooseFolderButton.isEnabled)
        XCTAssertFalse(app.staticTexts["Hello, world!"].exists)
        XCTAssertFalse(element(identifier: "folder-browser", in: app).exists)
    }

    @MainActor
    func testPickerFailureCanBeDismissedWithoutLosingSelection() throws {
        let app = launchApp(state: "picker-failure")

        #if os(macOS)
        let alert = app.sheets.firstMatch
        if alert.waitForExistence(timeout: 3) {
            let sheetOK = alert.buttons["OK"].exists ? alert.buttons["OK"] : alert.buttons["확인"]
            XCTAssertTrue(sheetOK.waitForExistence(timeout: 2))
            sheetOK.click()
        } else {
            let ok = app.buttons["OK"].exists ? app.buttons["OK"] : app.buttons["확인"]
            XCTAssertTrue(
                ok.waitForExistence(timeout: 5),
                "Expected OK dismiss control. Hierarchy:\n\(app.debugDescription)"
            )
            ok.click()
        }
        #else
        XCTAssertTrue(app.alerts.firstMatch.waitForExistence(timeout: 5))
        let ok = app.buttons["OK"].exists ? app.buttons["OK"] : app.buttons["확인"]
        ok.tap()
        #endif

        let chooseFolderButton = element(identifier: "choose-folder-button", in: app)
        XCTAssertTrue(chooseFolderButton.waitForExistence(timeout: 5))
        XCTAssertTrue((chooseFolderButton.value as? String ?? "").contains("KM_Selected_A"))
    }

    @MainActor
    func testReaderFixtureUsesTheDebugOnlyRoute() throws {
        let app = launchApp(state: "reader-fixture")

        let reader = element(identifier: "document-reader", in: app)
        let title = staticText(containing: "Kissmark 읽기 검증 보고서", in: app)
        XCTAssertTrue(
            reader.waitForExistence(timeout: 8) || title.waitForExistence(timeout: 8),
            "Expected reader fixture content. Hierarchy:\n\(app.debugDescription)"
        )
        XCTAssertFalse(element(identifier: "choose-folder-button", in: app).exists)
    }

    @MainActor
    func testEditorFixtureUsesTheDebugOnlyRoute() throws {
        let app = launchApp(state: "editor-fixture")

        let container = element(identifier: "editor-fixture-container", in: app)
        let mode = element(identifier: "document-mode-button", in: app)
        // The mode button first: on macOS the fixture's NavigationStack container is not
        // reported as an element of its own, and waiting for it cost 8 s per run.
        XCTAssertTrue(
            mode.waitForExistence(timeout: 8) || container.waitForExistence(timeout: 2),
            "Expected editor fixture. Hierarchy:\n\(app.debugDescription)"
        )
        XCTAssertFalse(element(identifier: "choose-folder-button", in: app).exists)
    }

    @MainActor
    func testEditorFixtureRendersTheDocumentInReadMode() throws {
        let app = launchApp(state: "editor-fixture")

        let reader = element(identifier: "document-reader", in: app)
        let title = staticText(containing: "Kissmark 읽기 검증 보고서", in: app)
        XCTAssertTrue(
            reader.waitForExistence(timeout: 8) || title.waitForExistence(timeout: 8),
            "Expected Read Mode content. Hierarchy:\n\(app.debugDescription)"
        )
        XCTAssertFalse(element(identifier: "document-surface-error", in: app).exists)
    }

    @MainActor
    func testReadAndEditStayInTheSameWindow() throws {
        let app = launchApp(state: "editor-fixture")

        let mode = element(identifier: "document-mode-button", in: app)
        XCTAssertTrue(
            mode.waitForExistence(timeout: 8)
                || element(identifier: "document-reader", in: app).waitForExistence(timeout: 8),
            "Expected editor fixture shell. Hierarchy:\n\(app.debugDescription)"
        )
        XCTAssertTrue(element(identifier: "document-reader", in: app).waitForExistence(timeout: 10))

        // Starts in Read; press Edit (pencil) → Edit Mode. A pointer click on macOS:
        // `tap()` there took 5 s to synthesize and did not switch the mode.
        XCTAssertEqual(displayedText(of: mode), "read")
        press(mode)
        XCTAssertTrue(
            element(identifier: "document-editor", in: app).waitForExistence(timeout: 8),
            "Edit Mode must show the editor, the mode button reads \(displayedText(of: mode))"
        )

        // Press Done (checkmark) → Read Mode.
        press(mode)
        XCTAssertTrue(
            element(identifier: "document-reader", in: app).waitForExistence(timeout: 8)
                || staticText(containing: "Kissmark 읽기 검증 보고서", in: app).waitForExistence(timeout: 8)
        )
    }

    @MainActor
    func testFolderBrowserKeepsToolbarAndWindowStableAcrossTransitions() throws {
        let app = launchApp(state: "folder-browser")
        let window = app.windows.firstMatch
        let shellHeader = element(identifier: "folder-browser-shell-header", in: app)
        let sidebar = element(identifier: "sidebar-toggle-button", in: app)
        let sidebarHeader = element(identifier: "sidebar-chrome-header", in: app)
        let openFolder = element(identifier: "choose-folder-button", in: app)
        let mode = element(identifier: "document-mode-button", in: app)
        // 보관 and 닫기 are not `primary`: on macOS they always sit behind the `>` overflow,
        // whose rows carry the same identifiers as bar buttons.
        let document = app.buttons.matching(
            NSPredicate(
                format: "identifier == %@ AND (value == %@ OR label == %@)",
                "folder-browser-document",
                "Layout QA",
                "Layout QA"
            )
        ).firstMatch
        let spacingFolder = app.buttons.matching(
            NSPredicate(
                format: "identifier == %@ AND (value == %@ OR label == %@)",
                "folder-browser-folder",
                "Spacing QA",
                "Spacing QA"
            )
        ).firstMatch
        let nestedDocument = app.buttons.matching(
            NSPredicate(
                format: "identifier == %@ AND (value == %@ OR label == %@)",
                "folder-browser-document",
                "Nested Layout QA",
                "Nested Layout QA"
            )
        ).firstMatch

        XCTAssertTrue(sidebar.waitForExistence(timeout: 8))
        XCTAssertTrue(shellHeader.waitForExistence(timeout: 8))
        XCTAssertTrue(sidebarHeader.waitForExistence(timeout: 8))
        XCTAssertTrue(openFolder.waitForExistence(timeout: 8))
        XCTAssertTrue(
            ["Choose Folder", "폴더 선택"].contains(openFolder.label),
            "Expected the localized Choose Folder label, got \(openFolder.label)"
        )
        XCTAssertTrue(displayedText(of: openFolder).contains("KissmarkUITestFolder"))
        XCTAssertEqual(shellHeader.frame.height, 44, accuracy: 1)
        // Item 3 of the 1.4 spec: the toggle leads the action bar's sidebar lane, so its
        // position does not change when the sidebar collapses; the FolderControl follows it.
        XCTAssertEqual(sidebar.frame.minX - shellHeader.frame.minX, 12, accuracy: 2)
        // The 문서 검색 toggle joined the sidebar lane between the sidebar toggle and the
        // FolderControl (FolderBrowserMacHeader.sidebarLane, spacing = iconLabelGap 8pt),
        // so each of the three follows the previous one by one gap.
        let searchToggle = element(identifier: "document-search-toggle", in: app)
        XCTAssertTrue(searchToggle.waitForExistence(timeout: 5))
        XCTAssertEqual(
            searchToggle.frame.minX - sidebar.frame.maxX,
            8,
            accuracy: 2,
            "the 문서 검색 toggle sits one icon-label gap right of the sidebar toggle"
        )
        XCTAssertEqual(
            openFolder.frame.minX - searchToggle.frame.maxX,
            8,
            accuracy: 2,
            "the FolderControl sits one icon-label gap right of the 문서 검색 toggle"
        )
        // The lane is a container element: its reported frame is either its own (flush
        // with the header) or, as on macOS 27, the union of its children, which starts
        // one sidebarInset (12pt) in, at the sidebar toggle.
        let laneInset = sidebarHeader.frame.minX - shellHeader.frame.minX
        XCTAssertTrue(
            abs(laneInset) <= 1 || abs(laneInset - (sidebar.frame.minX - shellHeader.frame.minX)) <= 1,
            "the sidebar lane starts at the header's leading edge or at its first control, got \(laneInset)"
        )
        XCTAssertTrue(document.waitForExistence(timeout: 8))
        XCTAssertGreaterThanOrEqual(
            document.frame.minY - sidebarHeader.frame.maxY,
            7
        )
        XCTAssertTrue(spacingFolder.waitForExistence(timeout: 5))
        let collapsedFolderMinX = spacingFolder.frame.minX
        press(spacingFolder)
        XCTAssertTrue(nestedDocument.waitForExistence(timeout: 5))
        XCTAssertEqual(spacingFolder.frame.minX, collapsedFolderMinX, accuracy: 1)
        XCTAssertEqual(nestedDocument.frame.minX, spacingFolder.frame.minX, accuracy: 2)
        XCTAssertEqual(nestedDocument.frame.width, spacingFolder.frame.width, accuracy: 2)
        XCTAssertGreaterThanOrEqual(nestedDocument.frame.minY - spacingFolder.frame.maxY, 0)
        XCTAssertFalse(mode.isEnabled)
        // Only 보관 here. Whether the disabled 닫기 row is listed without a Document is
        // asserted in MainWindowUITests (testActionBarAvailabilityFollowsTheDocument):
        // on the MacBook runner that row was missing from the popover's elements.
        XCTAssertEqual(
            overflowRowsEnabled(["document-archive-button"], in: app),
            [false]
        )

        let initialFrame = window.frame
        press(document)
        XCTAssertTrue(mode.waitForExistence(timeout: 5))
        XCTAssertTrue(mode.isEnabled)
        XCTAssertEqual(
            overflowRowsEnabled(["document-archive-button", "document-close-button"], in: app),
            [true, true]
        )
        XCTAssertEqual(window.frame.origin.x, initialFrame.origin.x, accuracy: 1)
        XCTAssertEqual(window.frame.origin.y, initialFrame.origin.y, accuracy: 1)
        XCTAssertEqual(window.frame.width, initialFrame.width, accuracy: 1)
        XCTAssertEqual(window.frame.height, initialFrame.height, accuracy: 1)

        // Choosing a row runs its action and closes the popover.
        let overflow = element(identifier: "toolbar-overflow-menu", in: app)
        openOverflow(overflow, in: app)
        let close = element(identifier: "document-close-button", in: app)
        XCTAssertTrue(close.waitForExistence(timeout: 5))
        press(close)
        XCTAssertTrue(element(identifier: "folder-browser-empty-detail", in: app).waitForExistence(timeout: 5))
        XCTAssertFalse(mode.isEnabled)
        XCTAssertEqual(
            overflowRowsEnabled(["document-archive-button"], in: app),
            [false]
        )

        press(document)
        XCTAssertTrue(mode.waitForExistence(timeout: 5))
        XCTAssertTrue(mode.isEnabled)

        let beforeSidebarToggle = window.frame
        press(sidebar)
        XCTAssertTrue(sidebar.waitForExistence(timeout: 5))
        XCTAssertEqual(displayedText(of: sidebar), "hidden")
        XCTAssertEqual(window.frame.origin.x, beforeSidebarToggle.origin.x, accuracy: 1)
        XCTAssertEqual(window.frame.origin.y, beforeSidebarToggle.origin.y, accuracy: 1)
        XCTAssertEqual(window.frame.width, beforeSidebarToggle.width, accuracy: 1)
        XCTAssertEqual(window.frame.height, beforeSidebarToggle.height, accuracy: 1)

        press(sidebar)
        XCTAssertTrue(sidebar.waitForExistence(timeout: 5))
        XCTAssertEqual(displayedText(of: sidebar), "visible")
        XCTAssertEqual(window.frame.origin.x, beforeSidebarToggle.origin.x, accuracy: 1)
        XCTAssertEqual(window.frame.origin.y, beforeSidebarToggle.origin.y, accuracy: 1)
        XCTAssertEqual(window.frame.width, beforeSidebarToggle.width, accuracy: 1)
        XCTAssertEqual(window.frame.height, beforeSidebarToggle.height, accuracy: 1)
    }

    @MainActor
    private func launchApp(state: String) -> XCUIApplication {
        let app = XCUIApplication()
        app.launchEnvironment["KISSMARK_UI_TEST"] = "1"
        if state == "folder-browser" {
            // 1000pt fits a 1024pt-wide CI display (a 1100pt window left `>` and the
            // trailing actions past the screen edge, "not hittable") and is still wider
            // than the wide action bar needs (KissmarkMetrics.macHeaderWideWidth).
            app.launchEnvironment["KISSMARK_UI_TEST_WIDTH"] = "1000"
            app.launchEnvironment["KISSMARK_UI_TEST_HEIGHT"] = "720"
        }
        #if os(macOS)
        UITestKeyboard.useASCIILayout()
        #endif
        // Pass the gate as a launch argument too — more reliable on macOS UI tests.
        app.launchArguments = [
            "-KISSMARK_UI_TEST", "1",
            "-ui-test-state", state,
            // No window restoration: a Settings window left open by an earlier test
            // must not come back over (or behind) this launch's main window.
            "-ApplePersistenceIgnoreState", "YES",
        ]
        app.launch()
        _ = app.wait(for: .runningForeground, timeout: 10)
        app.activate()
        // macOS agent/CI hosts sometimes report Application AX as Disabled until a beat passes.
        // The window, not `app-root`: the fixture screens do not report that container,
        // and waiting for it cost 5 s in each of their tests.
        _ = app.windows.firstMatch.appears(within: 5)
        return app
    }

    /// Opens the `>` overflow popover, reads each row's enabled state, and closes it again
    /// (Escape; if the popover stays, the `>` control itself).
    @MainActor
    private func overflowRowsEnabled(
        _ identifiers: [String],
        in app: XCUIApplication,
        file: StaticString = #filePath,
        line: UInt = #line
    ) -> [Bool] {
        let overflow = element(identifier: "toolbar-overflow-menu", in: app)
        XCTAssertTrue(overflow.waitForExistence(timeout: 5), "Missing the overflow control", file: file, line: line)
        openOverflow(overflow, in: app, file: file, line: line)
        var states: [Bool] = []
        for identifier in identifiers {
            let row = element(identifier: identifier, in: app)
            XCTAssertTrue(
                row.appears(within: 5),
                "Missing overflow row \(identifier). Popover:\n\(overflowDescription(in: app))",
                file: file,
                line: line
            )
            states.append(row.exists && row.isEnabled)
        }
        #if os(macOS)
        app.typeKey(.escape, modifierFlags: [])
        #endif
        let deadline = Date().addingTimeInterval(2)
        while overflowState(of: overflow) != "collapsed", Date() < deadline {
            RunLoop.current.run(until: Date().addingTimeInterval(0.1))
        }
        if overflowState(of: overflow) != "collapsed" { press(overflow) }
        return states
    }

    /// Opens the `>` popover and waits until the control reports it. When another app
    /// came to the front in between (seen on the MacBook runner: a click then lands on
    /// that app's window), the app is activated and the control pressed once more.
    @MainActor
    private func openOverflow(
        _ overflow: XCUIElement,
        in app: XCUIApplication,
        file: StaticString = #filePath,
        line: UInt = #line
    ) {
        press(overflow)
        if !uiTestPoll(timeout: 3, { self.overflowState(of: overflow) == "expanded" }) {
            app.activate()
            if overflowState(of: overflow) != "expanded" { press(overflow) }
        }
        let opened = uiTestPoll(timeout: 5) { self.overflowState(of: overflow) == "expanded" }
        XCTAssertTrue(
            opened,
            "The overflow popover must open. Control: value \(String(describing: overflow.value)), "
                + "label \(overflow.label), enabled \(overflow.isEnabled), hittable \(overflow.isHittable), "
                + "frame \(overflow.frame); popovers \(app.popovers.count); front \(app.state.rawValue).\n"
                + (opened ? "" : overflowDescription(in: app)),
            file: file,
            line: line
        )
    }

    /// The `>` control's state in English whatever the app language: its accessibility
    /// value comes from the string catalog, and this file launches in the Mac's own
    /// language (the MacBook runner reads 접힘 / 펼쳐짐).
    @MainActor
    private func overflowState(of overflow: XCUIElement) -> String {
        switch displayedText(of: overflow) {
        case "expanded", "펼쳐짐", "展開", "已展开": return "expanded"
        case "collapsed", "접힘", "折りたたみ", "已折叠": return "collapsed"
        case let other: return other
        }
    }

    /// The popover's own subtree (the whole app's hierarchy also lists every menu).
    @MainActor
    private func overflowDescription(in app: XCUIApplication) -> String {
        #if os(macOS)
        let popover = app.popovers.firstMatch
        if popover.exists { return popover.debugDescription }
        #endif
        return app.windows.firstMatch.debugDescription
    }

    /// A pointer click on macOS, a tap elsewhere.
    @MainActor
    private func press(_ element: XCUIElement) {
        #if os(macOS)
        element.click()
        #else
        element.tap()
        #endif
    }

    @MainActor
    private func element(identifier: String, in app: XCUIApplication) -> XCUIElement {
        app.descendants(matching: .any)
            .matching(identifier: identifier)
            .firstMatch
    }

    @MainActor
    private func modeControl(identifier: String, in app: XCUIApplication) -> XCUIElement {
        let byID = element(identifier: identifier, in: app)
        if byID.exists { return byID }

        let labels: [String]
        if identifier.hasSuffix("read") {
            labels = ["읽기", "Read"]
        } else if identifier.hasSuffix("edit") {
            labels = ["편집", "Edit"]
        } else {
            return byID
        }

        for label in labels {
            if app.radioButtons[label].exists { return app.radioButtons[label] }
            if app.buttons[label].exists { return app.buttons[label] }
            if app.segmentedControls.buttons[label].exists {
                return app.segmentedControls.buttons[label]
            }
        }
        return byID
    }

    @MainActor
    private func displayedText(of element: XCUIElement) -> String {
        if let value = element.value as? String, !value.isEmpty {
            return value
        }
        return element.label
    }

    @MainActor
    private func staticText(containing text: String, in container: XCUIElement) -> XCUIElement {
        container.staticTexts.matching(
            NSPredicate(format: "value CONTAINS %@ OR label CONTAINS %@", text, text)
        ).firstMatch
    }
}
