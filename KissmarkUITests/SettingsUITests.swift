//
//  SettingsUITests.swift
//  KissmarkUITests
//
//  End-to-end coverage of the macOS Settings window: every tab, every control,
//  its visible state change and, where the control stores something, that the
//  value survives a relaunch.
//
//  Every launch here goes through the DEBUG UI-test gate, so the app reads and
//  writes the throwaway `kissmark.ui-test` defaults suite (`KissmarkDefaults`),
//  never the real preferences. `-ui-test-reset-defaults 1` empties the suite and
//  `-ui-test-seed-defaults <json>` writes a known starting state.
//

import XCTest
#if canImport(AppKit)
import AppKit
#endif

#if os(macOS)
@MainActor
final class SettingsUITests: XCTestCase {

    override func setUpWithError() throws {
        continueAfterFailure = false
    }

    nonisolated override class func tearDown() {
        MainActor.assumeIsolated { UITestKeyboard.restore() }
        super.tearDown()
    }

    // MARK: - Window, tabs

    func testSettingsOpensFromShortcutAndMenuAndCloses() {
        let app = settingsLaunch()
        defer { app.terminate() }

        // ⌘, opens the window.
        app.typeKey(",", modifierFlags: .command)
        let close = settingsElement("settings-header-close", app)
        XCTAssertTrue(close.waitForExistence(timeout: 8), "⌘, must open Settings.\n\(app.debugDescription)")
        XCTAssertTrue(settingsWindow(app).exists)
        XCTAssertEqual(settingsWindow(app).title, "Settings", "The window title is localized")

        // ⌘, again focuses the same window instead of opening a second one.
        app.typeKey(",", modifierFlags: .command)
        XCTAssertTrue(settingsWait { self.settingsCount("settings-header-close", app) == 1 })

        // The header close button closes it.
        close.click()
        XCTAssertTrue(settingsWait { !close.exists }, "The header close button must close Settings")

        // The app menu item opens it again.
        let appMenu = app.menuBars.menuBarItems.element(boundBy: 1)
        XCTAssertTrue(appMenu.waitForExistence(timeout: 5))
        appMenu.click()
        let item = app.menuBars.menuItems["Settings…"]
        XCTAssertTrue(item.waitForExistence(timeout: 5), "The app menu must offer Settings…")
        XCTAssertTrue(item.isEnabled)
        item.click()
        XCTAssertTrue(close.waitForExistence(timeout: 8), "Settings… in the app menu must open Settings")

        // ⌘W closes it like any window.
        app.typeKey("w", modifierFlags: .command)
        XCTAssertTrue(settingsWait { !close.exists }, "⌘W must close Settings")
        XCTAssertTrue(settingsElement("app-root", app).exists, "Closing Settings keeps the main window")
    }

    /// A new window opens at the default size in every tab, and a size the user chose comes
    /// back as it was, even one as tall as the screen.
    func testSettingsWindowOpensAtTheDefaultSizeAndKeepsTheUsersSize() throws {
        // The launch argument stands in for the frame AppKit saved; an empty one means none.
        let savedFrame = "-NSWindow Frame kissmark-settings"
        var app = settingsLaunch(arguments: [savedFrame, ""])
        settingsOpen(app)
        let fresh = settingsWindow(app).frame.size
        XCTAssertEqual(fresh.width, 680, accuracy: 1)
        XCTAssertEqual(fresh.height, 630, accuracy: 30, "600 pt of content and the title bar")
        for section in Self.settingsSectionOrder {
            settingsSelectSection(section, app)
            XCTAssertEqual(settingsWindow(app).frame.size, fresh, "The \(section) tab must not resize the window")
        }
        app.terminate()

        let screen = try XCTUnwrap(NSScreen.main)
        let visible = screen.visibleFrame
        let frame = [visible.minX + 20, visible.minY, 720, visible.height, screen.frame.minX, screen.frame.minY, screen.frame.width, screen.frame.height]
        app = settingsLaunch(arguments: [savedFrame, frame.map { "\(Int($0))" }.joined(separator: " ") + " "])
        defer { app.terminate() }
        settingsOpen(app)
        let kept = settingsWindow(app).frame.size
        XCTAssertEqual(kept.width, 720, accuracy: 1, "A window as tall as the screen must not go back to the default size")
        XCTAssertGreaterThan(kept.height, fresh.height)
    }

    func testSectionTabsSwitchPanes() {
        let app = settingsLaunch()
        defer { app.terminate() }
        settingsOpen(app)

        let panes: [(section: String, label: String, marker: String)] = [
            ("general", "General", "settings-language"),
            ("typography", "Typography", "settings-text-size-picker"),
            ("theme", "Theme", "settings-appearance-picker"),
            ("connections", "Connections", "settings-connections-search"),
            ("shortcuts", "Shortcuts", ""),
            ("mirror", "Mirror", "settings-mirror-add"),
        ]

        // General is the tab a new Settings window starts on.
        XCTAssertTrue(settingsElement("settings-section-general", app).isSelected)
        XCTAssertTrue(settingsElement("settings-language", app).exists)

        var previousMarker = ""
        for pane in panes {
            let tab = settingsElement("settings-section-\(pane.section)", app)
            XCTAssertTrue(tab.waitForExistence(timeout: 5), "Missing tab \(pane.section)")
            XCTAssertEqual(tab.label, pane.label, "Tab \(pane.section) must be localized")
            XCTAssertTrue(tab.isEnabled)
            tab.click()
            XCTAssertTrue(
                settingsWait { tab.isSelected },
                "Tab \(pane.section) must become selected after a click.\n\(app.debugDescription)"
            )
            if pane.marker.isEmpty {
                XCTAssertTrue(settingsStaticText("⌘,", app).waitForExistence(timeout: 5), "Shortcuts pane must list ⌘,")
            } else {
                XCTAssertTrue(
                    settingsElement(pane.marker, app).waitForExistence(timeout: 5),
                    "Pane \(pane.section) must show \(pane.marker)"
                )
            }
            if !previousMarker.isEmpty, previousMarker != pane.marker {
                let previous = settingsElement(previousMarker, app)
                XCTAssertTrue(settingsWait { !previous.exists }, "The previous pane must be replaced")
            }
            // Exactly one tab is selected at a time.
            let selected = panes.filter { self.settingsElement("settings-section-\($0.section)", app).isSelected }
            XCTAssertEqual(selected.map { $0.section }, [pane.section])
            previousMarker = pane.marker
        }

        // Re-clicking the selected tab keeps it selected.
        let mirror = settingsElement("settings-section-mirror", app)
        mirror.click()
        XCTAssertTrue(mirror.isSelected)
        XCTAssertTrue(settingsElement("settings-mirror-add", app).exists)
    }

    // MARK: - General

    func testGeneralLanguagePickerPersistsAndAppliesOnNextLaunchOnly() {
        var app = settingsLaunch()
        settingsOpen(app)

        let language = settingsPopUp("settings-language", app)
        settingsReveal(language, app)
        XCTAssertEqual(settingsText(language), "System", "A clean store follows the system language")

        // Each language is listed in its own name (AppLanguage.displayName).
        settingsChoose("한국어", from: language, app)
        // The choice is stored for the next launch; the running app keeps its language.
        XCTAssertEqual(settingsElement("settings-section-general", app).label, "General")

        app = settingsRelaunch(app)
        settingsOpen(app)
        XCTAssertEqual(settingsText(settingsPopUp("settings-language", app)), "한국어", "Language must persist")

        for name in ["日本語", "简体中文", "English"] {
            settingsChoose(name, from: settingsPopUp("settings-language", app), app)
            app = settingsRelaunch(app)
            settingsOpen(app)
            XCTAssertEqual(settingsText(settingsPopUp("settings-language", app)), name, "\(name) must persist")
        }

        // System removes the override again.
        settingsChoose("System", from: settingsPopUp("settings-language", app), app)
        app = settingsRelaunch(app)
        settingsOpen(app)
        XCTAssertEqual(settingsText(settingsPopUp("settings-language", app)), "System")
        app.terminate()
    }

    func testGeneralTextLintToggleAndRecentCountPersist() {
        var app = settingsLaunch()
        settingsOpen(app)

        // 슬롭 제거 / Remove Slop: on by default.
        let lint = settingsToggle("settings-text-lint-toggle", app)
        settingsReveal(lint, app)
        XCTAssertTrue(lint.isEnabled)
        XCTAssertTrue(settingsIsOn(lint), "Text lint defaults to on")
        lint.click()
        XCTAssertTrue(settingsWait { !self.settingsIsOn(lint) }, "The toggle must turn off")

        // 최근 문서 개수 / Recent Documents: 8 by default, one step per click.
        XCTAssertTrue(settingsRecentCountShows(8, app), "Recent count defaults to 8")
        let increment = settingsStepperArrow(.incrementArrow, app)
        let decrement = settingsStepperArrow(.decrementArrow, app)
        settingsReveal(increment, app)
        increment.click()
        XCTAssertTrue(settingsRecentCountShows(9, app), "Increment must show 9")
        increment.click()
        XCTAssertTrue(settingsRecentCountShows(10, app), "Increment must show 10")
        decrement.click()
        XCTAssertTrue(settingsRecentCountShows(9, app), "Decrement must show 9")

        app = settingsRelaunch(app)
        settingsOpen(app)
        let lintAfter = settingsToggle("settings-text-lint-toggle", app)
        settingsReveal(lintAfter, app)
        XCTAssertFalse(settingsIsOn(lintAfter), "Text lint off must persist")
        XCTAssertTrue(settingsRecentCountShows(9, app), "Recent count must persist")

        lintAfter.click()
        XCTAssertTrue(settingsWait { self.settingsIsOn(lintAfter) }, "The toggle must turn back on")
        app.terminate()
    }

    func testGeneralRecentCountStopsAtItsBounds() {
        // 0 hides the 최근 list and is the lower bound; 30 is the upper bound.
        var app = settingsLaunch(seed: ["kissmark.recent-count": 1])
        settingsOpen(app)
        let decrement = settingsStepperArrow(.decrementArrow, app)
        settingsReveal(decrement, app)
        XCTAssertTrue(settingsRecentCountShows(1, app))
        decrement.click()
        XCTAssertTrue(settingsRecentCountShows(0, app))
        decrement.click()
        XCTAssertTrue(settingsRecentCountShows(0, app), "The count must not go below 0")
        app.terminate()

        app = settingsLaunch(seed: ["kissmark.recent-count": 29])
        settingsOpen(app)
        let increment = settingsStepperArrow(.incrementArrow, app)
        settingsReveal(increment, app)
        increment.click()
        XCTAssertTrue(settingsRecentCountShows(30, app))
        increment.click()
        XCTAssertTrue(settingsRecentCountShows(30, app), "The count must not go above 30")
        app.terminate()
    }

    func testGeneralFolderChoosersOpenPanelAndCancelKeepsPaths() {
        let app = settingsLaunch()
        defer { app.terminate() }
        settingsOpen(app)

        let archivePath = settingsElement("settings-archive-path", app)
        settingsReveal(archivePath, app)
        XCTAssertEqual(
            settingsText(archivePath), "Not set. Choose an Archive Folder",
            "A clean store has no Archive folder"
        )
        let inboxPath = settingsElement("settings-inbox-path", app)
        XCTAssertFalse(settingsText(inboxPath).isEmpty, "Inbox shows a path or the empty hint")
        let inboxBefore = settingsText(inboxPath)

        for identifier in ["settings-inbox-choose", "settings-archive-choose"] {
            let choose = settingsButton(identifier, app)
            settingsReveal(choose, app)
            XCTAssertEqual(choose.label, "Choose…")
            XCTAssertTrue(choose.isEnabled)
            choose.click()
            XCTAssertTrue(settingsWaitForOpenPanel(app), "\(identifier) must open a folder panel")
            settingsCancelOpenPanel(app)
        }

        XCTAssertEqual(settingsText(inboxPath), inboxBefore, "Cancelling must not change the Inbox")
        XCTAssertEqual(settingsText(archivePath), "Not set. Choose an Archive Folder")
        XCTAssertFalse(settingsElement("settings-folder-error", app).exists, "Cancelling is not an error")
    }

    func testGeneralArchiveFolderChoiceShowsPathAndPersists() throws {
        let folder = try settingsMakeTemporaryFolder(named: "KissmarkUITestArchive")
        defer { try? FileManager.default.removeItem(at: folder) }

        var app = settingsLaunch()
        settingsOpen(app)
        let choose = settingsButton("settings-archive-choose", app)
        settingsReveal(choose, app)
        choose.click()
        XCTAssertTrue(settingsWaitForOpenPanel(app))
        settingsChooseFolderInOpenPanel(folder, app)

        let archivePath = settingsElement("settings-archive-path", app)
        XCTAssertTrue(
            settingsWait(timeout: 10) { self.settingsText(archivePath).contains(folder.lastPathComponent) },
            "The chosen Archive folder must be shown, got \(settingsText(archivePath))"
        )
        XCTAssertFalse(settingsElement("settings-folder-error", app).exists)

        app = settingsRelaunch(app)
        settingsOpen(app)
        let persisted = settingsElement("settings-archive-path", app)
        settingsReveal(persisted, app)
        XCTAssertTrue(
            settingsText(persisted).contains(folder.lastPathComponent),
            "The Archive folder must persist, got \(settingsText(persisted))"
        )
        app.terminate()
    }

    func testGeneralMarkdownDefaultAppRowReportsState() {
        let app = settingsLaunch()
        defer { app.terminate() }
        settingsOpen(app)

        let current = settingsElement("settings-markdown-default-app", app)
        settingsReveal(current, app)
        XCTAssertFalse(settingsText(current).isEmpty, "The current default app (or the empty hint) is named")

        // Not pressed: it would change the machine-wide default app for Markdown files.
        let button = settingsButton("settings-set-markdown-default", app)
        settingsReveal(button, app)
        switch button.label {
        case "Set as Default Markdown App":
            XCTAssertTrue(button.isEnabled, "The action is available while another app is the default")
        case "Kissmark is the default app":
            XCTAssertFalse(button.isEnabled, "Nothing to do once Kissmark is the default")
        default:
            XCTFail("Unexpected default-app button label: \(button.label)")
        }
        XCTAssertFalse(settingsElement("settings-markdown-default-error", app).exists)
    }

    func testGeneralUpdatesToggleGatesCheckButtonAndPersists() {
        // The default seed starts with update checks off, so the launch makes no request.
        var app = settingsLaunch()
        settingsOpen(app)

        let version = settingsElement("settings-app-version", app)
        settingsReveal(version, app)
        XCTAssertFalse(settingsText(version).isEmpty, "The version must be shown")

        let toggle = settingsToggle("settings-updates-enabled", app)
        let check = settingsButton("settings-check-updates", app)
        settingsReveal(toggle, app)
        XCTAssertFalse(settingsIsOn(toggle))
        settingsReveal(check, app)
        XCTAssertFalse(check.isEnabled, "Checking is unavailable while updates are off")

        settingsReveal(toggle, app)
        toggle.click()
        XCTAssertTrue(settingsWait { self.settingsIsOn(toggle) })
        settingsReveal(check, app)
        XCTAssertTrue(settingsWait(timeout: 30) { check.isEnabled }, "Turning updates on enables the button")
        XCTAssertTrue(["Check for Updates", "Update"].contains(check.label), "Got \(check.label)")

        // A manual check runs (disabled while in flight) and the button comes back.
        if check.label == "Check for Updates" {
            check.click()
            XCTAssertTrue(settingsWait(timeout: 30) { check.exists && check.isEnabled }, "The check must finish")
        }

        app = settingsRelaunch(app)
        settingsOpen(app)
        let toggleAfter = settingsToggle("settings-updates-enabled", app)
        settingsReveal(toggleAfter, app)
        XCTAssertTrue(settingsIsOn(toggleAfter), "Updates on must persist")

        toggleAfter.click()
        XCTAssertTrue(settingsWait { !self.settingsIsOn(toggleAfter) })
        let checkAfter = settingsButton("settings-check-updates", app)
        settingsReveal(checkAfter, app)
        XCTAssertTrue(settingsWait { !checkAfter.isEnabled }, "Turning updates off disables the button")
        app = settingsRelaunch(app)
        settingsOpen(app)
        let toggleFinal = settingsToggle("settings-updates-enabled", app)
        settingsReveal(toggleFinal, app)
        XCTAssertFalse(settingsIsOn(toggleFinal), "Updates off must persist")
        app.terminate()
    }

    // MARK: - Typography

    func testTypographyBodyAndFontPickersPersist() {
        var app = settingsLaunch()
        settingsOpen(app, section: "typography")

        let size = settingsPopUp("settings-text-size-picker", app)
        settingsReveal(size, app)
        XCTAssertEqual(settingsText(size), "Medium (Default)")
        for title in ["Extra Small", "Small", "Large", "Extra Large"] {
            settingsChoose(title, from: size, app)
        }

        let alignment = settingsPopUp("settings-design-alignment", app)
        settingsReveal(alignment, app)
        XCTAssertEqual(settingsText(alignment), "Left-aligned")
        settingsChoose("Justified", from: alignment, app)

        let font = settingsPopUp("settings-english-font", app)
        settingsReveal(font, app)
        XCTAssertEqual(settingsText(font), "System default")
        settingsChoose("Inter", from: font, app)

        app = settingsRelaunch(app)
        settingsOpen(app, section: "typography")
        XCTAssertEqual(settingsText(settingsPopUp("settings-text-size-picker", app)), "Extra Large")
        XCTAssertEqual(settingsText(settingsPopUp("settings-design-alignment", app)), "Justified")
        XCTAssertEqual(settingsText(settingsPopUp("settings-english-font", app)), "Inter")

        settingsChoose("Medium (Default)", from: settingsPopUp("settings-text-size-picker", app), app)
        settingsChoose("Left-aligned", from: settingsPopUp("settings-design-alignment", app), app)
        settingsChoose("System default", from: settingsPopUp("settings-english-font", app), app)
        app.terminate()
    }

    func testTypographySpacingSlidersChangePersistAndReset() {
        let baselines: [(identifier: String, baseline: String)] = [
            ("settings-design-line-height", "1.7"),
            ("settings-design-letter-spacing", "0em"),
            ("settings-design-measure", "66ch"),
            ("settings-design-paragraph-spacing", "1.05em"),
            ("settings-design-indent", "1.4em"),
        ]

        var app = settingsLaunch()
        settingsOpen(app, section: "typography")

        let reset = settingsButton("settings-design-spacing-reset", app)
        settingsReveal(reset, app)
        XCTAssertEqual(reset.label, "Reset Spacing")
        XCTAssertFalse(reset.isEnabled, "Nothing to reset on a clean store")

        var changed: [String: String] = [:]
        for row in baselines {
            let value = settingsElement("\(row.identifier)-value", app)
            settingsReveal(value, app)
            XCTAssertEqual(settingsText(value), row.baseline, "\(row.identifier) starts at its baseline")
            settingsDragSlider(row.identifier, to: 0.9, app)
            XCTAssertTrue(
                settingsWait { self.settingsText(value) != row.baseline },
                "\(row.identifier) must move off \(row.baseline)"
            )
            changed[row.identifier] = settingsText(value)
        }
        settingsReveal(reset, app)
        XCTAssertTrue(reset.isEnabled, "A moved slider enables the reset")
        // Every row still shows its own change: moving one slider must not put another
        // row back (each slider used to save the overrides as they were when it appeared).
        for row in baselines {
            let value = settingsElement("\(row.identifier)-value", app)
            settingsReveal(value, app)
            XCTAssertEqual(
                settingsText(value), changed[row.identifier],
                "\(row.identifier) must keep its value after the other sliders moved"
            )
        }

        app = settingsRelaunch(app)
        settingsOpen(app, section: "typography")
        for row in baselines {
            let value = settingsElement("\(row.identifier)-value", app)
            settingsReveal(value, app)
            XCTAssertEqual(settingsText(value), changed[row.identifier], "\(row.identifier) must persist")
        }

        // Moving one slider back to the middle checkpoint stores "default" for that row only.
        let lineHeight = settingsElement("settings-design-line-height-value", app)
        settingsDragSlider("settings-design-line-height", to: 0.5, app)
        XCTAssertTrue(settingsWait { self.settingsText(lineHeight) == "1.7" }, "The middle checkpoint is the baseline")

        let resetAfter = settingsButton("settings-design-spacing-reset", app)
        settingsReveal(resetAfter, app)
        XCTAssertTrue(resetAfter.isEnabled)
        resetAfter.click()
        for row in baselines {
            let value = settingsElement("\(row.identifier)-value", app)
            settingsReveal(value, app)
            XCTAssertTrue(
                settingsWait { self.settingsText(value) == row.baseline },
                "\(row.identifier) must return to \(row.baseline), got \(settingsText(value))"
            )
        }
        settingsReveal(resetAfter, app)
        XCTAssertTrue(settingsWait { !resetAfter.isEnabled }, "Reset disables itself once everything is default")
        app.terminate()
    }

    func testTypographyCodeSectionControlsPersistAndReset() {
        let sliders: [(identifier: String, baseline: String)] = [
            ("settings-design-code-line-height", "1.55"),
            ("settings-design-code-letter-spacing", "0em"),
            ("settings-design-code-measure", "80ch"),
        ]

        var app = settingsLaunch()
        settingsOpen(app, section: "typography")

        let reset = settingsButton("settings-code-reset", app)
        settingsReveal(reset, app)
        XCTAssertEqual(reset.label, "Reset Code")
        XCTAssertFalse(reset.isEnabled, "Nothing to reset on a clean store")

        // Font picker: the bundled default, then an installed fixed-pitch family.
        let font = settingsPopUp("settings-code-font", app)
        settingsReveal(font, app)
        XCTAssertEqual(settingsText(font), "Default (Jetendard)")
        settingsChoose("Menlo", from: font, app)
        let custom = settingsTextField("settings-code-font-custom", app)
        settingsReveal(custom, app)
        XCTAssertTrue(
            settingsWait { self.settingsFieldValue(custom) == "Menlo" },
            "The custom field follows the picked family, got \(settingsFieldValue(custom))"
        )

        // Custom family: applied on Return and reflected in the picker.
        settingsReplaceText(in: custom, with: "Monaco")
        custom.typeKey(.return, modifierFlags: [])
        XCTAssertTrue(settingsWait { self.settingsText(font) == "Monaco" }, "A typed family becomes the selection")

        // Wrap toggle: on by default.
        let wrap = settingsToggle("settings-code-wrap", app)
        settingsReveal(wrap, app)
        XCTAssertTrue(settingsIsOn(wrap))
        wrap.click()
        XCTAssertTrue(settingsWait { !self.settingsIsOn(wrap) })

        var changed: [String: String] = [:]
        for row in sliders {
            let value = settingsElement("\(row.identifier)-value", app)
            settingsReveal(value, app)
            XCTAssertEqual(settingsText(value), row.baseline)
            settingsDragSlider(row.identifier, to: 0.9, app)
            XCTAssertTrue(settingsWait { self.settingsText(value) != row.baseline }, "\(row.identifier) must move")
            changed[row.identifier] = settingsText(value)
        }

        // The sliders save into the same store as the font and the wrap toggle.
        settingsReveal(font, app)
        XCTAssertEqual(settingsText(font), "Monaco", "Moving the code sliders must not undo the font choice")

        // The Add Fonts button is offered (opening Font Book is its own test).
        let addFonts = settingsButton("settings-code-font-add", app)
        settingsReveal(addFonts, app)
        XCTAssertEqual(addFonts.label, "Add Fonts…")
        XCTAssertTrue(addFonts.isEnabled)

        app = settingsRelaunch(app)
        settingsOpen(app, section: "typography")
        let fontAfter = settingsPopUp("settings-code-font", app)
        settingsReveal(fontAfter, app)
        XCTAssertEqual(settingsText(fontAfter), "Monaco", "The code font must persist")
        let customAfter = settingsTextField("settings-code-font-custom", app)
        XCTAssertEqual(settingsFieldValue(customAfter), "Monaco", "The custom field shows the stored family")
        let wrapAfter = settingsToggle("settings-code-wrap", app)
        settingsReveal(wrapAfter, app)
        XCTAssertFalse(settingsIsOn(wrapAfter), "Wrap off must persist")
        for row in sliders {
            let value = settingsElement("\(row.identifier)-value", app)
            settingsReveal(value, app)
            XCTAssertEqual(settingsText(value), changed[row.identifier], "\(row.identifier) must persist")
        }

        let resetAfter = settingsButton("settings-code-reset", app)
        settingsReveal(resetAfter, app)
        XCTAssertTrue(resetAfter.isEnabled)
        resetAfter.click()
        XCTAssertTrue(settingsWait { !resetAfter.isEnabled }, "Reset Code disables itself")
        settingsReveal(fontAfter, app)
        XCTAssertEqual(settingsText(fontAfter), "Default (Jetendard)")
        XCTAssertEqual(settingsFieldValue(customAfter), "", "Reset Code clears the custom family")
        settingsReveal(wrapAfter, app)
        XCTAssertTrue(settingsIsOn(wrapAfter), "Reset Code turns wrapping back on")
        for row in sliders {
            let value = settingsElement("\(row.identifier)-value", app)
            settingsReveal(value, app)
            XCTAssertEqual(settingsText(value), row.baseline)
        }

        // An emptied custom field returns to the default family.
        settingsReveal(customAfter, app)
        settingsReplaceText(in: customAfter, with: "Menlo")
        customAfter.typeKey(.return, modifierFlags: [])
        XCTAssertTrue(settingsWait { self.settingsText(fontAfter) == "Menlo" })
        settingsReplaceText(in: customAfter, with: "")
        customAfter.typeKey(.return, modifierFlags: [])
        XCTAssertTrue(settingsWait { self.settingsText(fontAfter) == "Default (Jetendard)" })
        app.terminate()
    }

    func testTypographyAddFontsOpensFontBook() {
        let fontBook = XCUIApplication(bundleIdentifier: "com.apple.FontBook")
        let wasRunning = fontBook.state != .notRunning

        let app = settingsLaunch()
        defer { app.terminate() }
        settingsOpen(app, section: "typography")
        let addFonts = settingsButton("settings-code-font-add", app)
        settingsReveal(addFonts, app)
        addFonts.click()

        XCTAssertTrue(
            settingsWait(timeout: 15) { fontBook.state == .runningForeground || fontBook.state == .runningBackground },
            "Add Fonts… must open Font Book"
        )
        // Leave the machine as it was found.
        if !wasRunning { fontBook.terminate() }
        app.activate()
    }

    func testTypographyElementOverridesAndResetAll() {
        // (cssName, supportsSize, supportsWeight) in the order the 요소 section lists them.
        let elements: [(css: String, size: Bool, weight: Bool)] = [
            ("body", true, true), ("h1", true, true), ("h2", true, true), ("h3", true, true),
            ("h4", true, true), ("h5", true, true), ("h6", true, true),
            ("code-block", true, false), ("inline-code", true, false), ("blockquote", true, false),
            ("table", true, false), ("link", false, true),
        ]
        // A theme-owned element color that 모두 초기화 must keep.
        let seededColor = ##"{"elements":{"h1":{"color":{"light":"#FF0000"}}}}"##

        var app = settingsLaunch(seed: ["kissmark.design-overrides": seededColor])
        settingsOpen(app, section: "typography")

        let resetAll = settingsButton("settings-design-reset-all", app)
        settingsReveal(resetAll, app)
        XCTAssertEqual(resetAll.label, "Reset All")
        XCTAssertFalse(resetAll.isEnabled, "Only an element color is stored, so there is nothing to reset here")

        // Every element group opens to its own controls and closes again.
        for (index, element) in elements.enumerated() {
            let disclosure = settingsElementDisclosure(index, app)
            settingsReveal(disclosure, app)
            let resetButton = settingsButton("settings-design-\(element.css)-reset", app)
            XCTAssertFalse(resetButton.exists, "\(element.css) starts collapsed")
            XCTAssertTrue(
                settingsToggleDisclosure(disclosure, until: { resetButton.exists }),
                "\(element.css) must expand. Disclosure \(disclosure.debugDescription)"
            )
            XCTAssertFalse(resetButton.isEnabled, "\(element.css) has no override yet")
            XCTAssertEqual(
                settingsElement("settings-design-\(element.css)-size", app).exists, element.size,
                "\(element.css) size slider"
            )
            XCTAssertEqual(
                settingsPopUp("settings-design-\(element.css)-weight", app).exists, element.weight,
                "\(element.css) weight picker"
            )
            if element.css != "h1" {
                settingsReveal(disclosure, app)
                XCTAssertTrue(
                    settingsToggleDisclosure(disclosure, until: { !resetButton.exists }),
                    "\(element.css) must collapse"
                )
            }
        }

        // Heading 1 stays open: size, weight and its own reset.
        let h1Reset = settingsButton("settings-design-h1-reset", app)
        let h1Weight = settingsPopUp("settings-design-h1-weight", app)
        settingsReveal(h1Weight, app)
        XCTAssertEqual(settingsText(h1Weight), "Auto")
        settingsDragSlider("settings-design-h1-size", to: 0.9, app)
        settingsReveal(h1Reset, app)
        XCTAssertTrue(settingsWait { h1Reset.isEnabled }, "A size override enables the element reset")
        h1Reset.click()
        XCTAssertTrue(settingsWait { !h1Reset.isEnabled }, "The element reset clears the size")

        settingsReveal(h1Weight, app)
        for weight in ["300", "400", "500", "550", "600", "700"] {
            settingsChoose(weight, from: h1Weight, app)
        }
        settingsReveal(h1Reset, app)
        XCTAssertTrue(h1Reset.isEnabled, "A weight override enables the element reset")
        settingsReveal(resetAll, app)
        XCTAssertTrue(settingsWait { resetAll.isEnabled }, "An element override enables Reset All")

        app = settingsRelaunch(app)
        settingsOpen(app, section: "typography")
        let disclosure = settingsElementDisclosure(1, app)
        settingsReveal(disclosure, app)
        disclosure.click()
        let weightAfter = settingsPopUp("settings-design-h1-weight", app)
        XCTAssertTrue(weightAfter.waitForExistence(timeout: 5))
        settingsReveal(weightAfter, app)
        XCTAssertEqual(settingsText(weightAfter), "700", "The element weight must persist")

        // Reset All clears typography overrides, including spacing and code.
        settingsDragSlider("settings-design-indent", to: 0.9, app)
        let resetAllAfter = settingsButton("settings-design-reset-all", app)
        settingsReveal(resetAllAfter, app)
        XCTAssertTrue(resetAllAfter.isEnabled)
        resetAllAfter.click()
        XCTAssertTrue(settingsWait { !resetAllAfter.isEnabled }, "Reset All disables itself")
        settingsReveal(weightAfter, app)
        XCTAssertEqual(settingsText(weightAfter), "Auto")
        let indent = settingsElement("settings-design-indent-value", app)
        settingsReveal(indent, app)
        XCTAssertEqual(settingsText(indent), "1.4em")

        // …and keeps the element color that belongs to Theme.
        settingsSelectSection("theme", app)
        let h1ColorReset = settingsButton("settings-theme-h1-color-reset", app)
        settingsReveal(h1ColorReset, app)
        XCTAssertTrue(h1ColorReset.isEnabled, "Reset All must keep theme-owned element colors")
        app.terminate()
    }

    // MARK: - Theme

    func testThemeAppearancePickerDrivesBothWindowsAndPersists() {
        var app = settingsLaunch()
        settingsOpen(app, section: "theme")
        XCTAssertEqual(settingsMainWindowScheme(app), "light", "The seed pins Light")

        let appearance = settingsPopUp("settings-appearance-picker", app)
        settingsReveal(appearance, app)
        XCTAssertEqual(settingsText(appearance), "Light")

        settingsChoose("Dark", from: appearance, app)
        XCTAssertTrue(settingsWait { self.settingsMainWindowScheme(app) == "dark" }, "Dark must reach the main window")
        XCTAssertTrue(
            settingsWait { self.settingsShows("Dark", in: "settings-accent-scope", app) },
            "The accent scope names the active mode"
        )
        // The theme list switches to the Dark siblings.
        XCTAssertTrue(settingsElement("settings-theme-catppuccinMocha", app).waitForExistence(timeout: 5))
        XCTAssertFalse(settingsElement("settings-theme-catppuccinLatte", app).exists)

        app = settingsRelaunch(app)
        XCTAssertEqual(settingsMainWindowScheme(app), "dark", "Dark must persist")
        settingsOpen(app, section: "theme")
        let persisted = settingsPopUp("settings-appearance-picker", app)
        XCTAssertEqual(settingsText(persisted), "Dark")

        settingsChoose("Light", from: persisted, app)
        XCTAssertTrue(settingsWait { self.settingsMainWindowScheme(app) == "light" })
        XCTAssertTrue(settingsElement("settings-theme-catppuccinLatte", app).waitForExistence(timeout: 5))

        // System is selectable and resolves to one of the two schemes.
        settingsChoose("System", from: persisted, app)
        XCTAssertTrue(["light", "dark"].contains(settingsMainWindowScheme(app)))
        app.terminate()
    }

    func testThemeRowsSelectExclusivelyAndPersist() {
        // The rows shown while the Appearance is Light.
        let lightThemes: [(raw: String, name: String)] = [
            ("system", "System"),
            ("catppuccinLatte", "Catppuccin Latte"),
            ("dracula", "Dracula Alucard"),
            ("nord", "Nord Snow Storm"),
            ("gruvboxLight", "Gruvbox Light"),
            ("solarizedLight", "Solarized Light"),
            ("oneDark", "One Light"),
            ("tokyoNight", "Tokyo Night Day"),
            ("rosePine", "Rosé Pine Dawn"),
            ("monokai", "Monokai Light (Kissmark tuned)"),
        ]

        var app = settingsLaunch()
        settingsOpen(app, section: "theme")

        XCTAssertTrue(settingsElement("settings-theme-picker", app).waitForExistence(timeout: 5))
        let system = settingsButton("settings-theme-system", app)
        settingsReveal(system, app)
        XCTAssertEqual(settingsText(system), "selected", "A clean store uses the System theme")

        for theme in lightThemes.dropFirst() {
            let row = settingsButton("settings-theme-\(theme.raw)", app)
            settingsReveal(row, app)
            XCTAssertEqual(row.label, theme.name)
            row.click()
            XCTAssertTrue(settingsWait { self.settingsText(row) == "selected" }, "\(theme.raw) must become selected")
            let selected = lightThemes.filter {
                self.settingsText(self.settingsButton("settings-theme-\($0.raw)", app)) == "selected"
            }
            XCTAssertEqual(selected.map { $0.raw }, [theme.raw], "Exactly one theme row is selected")
            XCTAssertTrue(
                settingsWait { self.settingsShows(theme.name, in: "settings-accent-scope", app) },
                "The accent scope names \(theme.name)"
            )
        }

        // Re-clicking the selected row keeps it.
        let monokai = settingsButton("settings-theme-monokai", app)
        settingsReveal(monokai, app)
        monokai.click()
        XCTAssertEqual(settingsText(monokai), "selected")

        app = settingsRelaunch(app)
        settingsOpen(app, section: "theme")
        let persisted = settingsButton("settings-theme-monokai", app)
        settingsReveal(persisted, app)
        XCTAssertEqual(settingsText(persisted), "selected", "The theme must persist")

        let systemAfter = settingsButton("settings-theme-system", app)
        settingsReveal(systemAfter, app)
        systemAfter.click()
        XCTAssertTrue(settingsWait { self.settingsText(systemAfter) == "selected" })
        app.terminate()
    }

    func testThemeDarkRowsSelectExclusivelyAndPersist() {
        // The rows shown while the Appearance is Dark (the Catppuccin flavors are separate rows).
        let darkThemes: [(raw: String, name: String)] = [
            ("system", "System"),
            ("catppuccinFrappe", "Catppuccin Frappé"),
            ("catppuccinMacchiato", "Catppuccin Macchiato"),
            ("catppuccinMocha", "Catppuccin Mocha"),
            ("dracula", "Dracula"),
            ("nord", "Nord"),
            ("gruvboxDark", "Gruvbox Dark"),
            ("solarizedDark", "Solarized Dark"),
            ("oneDark", "One Dark"),
            ("tokyoNight", "Tokyo Night"),
            ("rosePine", "Rosé Pine"),
            ("monokai", "Monokai"),
        ]

        var app = settingsLaunch(seed: ["kissmark.appearance": "dark"])
        XCTAssertEqual(settingsMainWindowScheme(app), "dark")
        settingsOpen(app, section: "theme")

        for theme in darkThemes.dropFirst() {
            let row = settingsButton("settings-theme-\(theme.raw)", app)
            settingsReveal(row, app)
            XCTAssertEqual(row.label, theme.name)
            row.click()
            XCTAssertTrue(settingsWait { self.settingsText(row) == "selected" }, "\(theme.raw) must become selected")
            let selected = darkThemes.filter {
                self.settingsText(self.settingsButton("settings-theme-\($0.raw)", app)) == "selected"
            }
            XCTAssertEqual(selected.map { $0.raw }, [theme.raw], "Exactly one theme row is selected")
        }

        // A Dark flavor survives a relaunch as the same row.
        let frappe = settingsButton("settings-theme-catppuccinFrappe", app)
        settingsReveal(frappe, app)
        frappe.click()
        XCTAssertTrue(settingsWait { self.settingsText(frappe) == "selected" })
        app = settingsRelaunch(app)
        settingsOpen(app, section: "theme")
        let persisted = settingsButton("settings-theme-catppuccinFrappe", app)
        settingsReveal(persisted, app)
        XCTAssertEqual(settingsText(persisted), "selected", "The Dark flavor must persist")

        // In Light the family shows its Light sibling, and Dark returns to the saved flavor.
        let appearance = settingsPopUp("settings-appearance-picker", app)
        settingsReveal(appearance, app)
        settingsChoose("Light", from: appearance, app)
        let latte = settingsButton("settings-theme-catppuccinLatte", app)
        XCTAssertTrue(latte.waitForExistence(timeout: 5))
        XCTAssertEqual(settingsText(latte), "selected", "Light shows the family's Light sibling as selected")
        settingsReveal(appearance, app)
        settingsChoose("Dark", from: appearance, app)
        XCTAssertTrue(settingsWait { self.settingsText(persisted) == "selected" }, "Dark returns to the saved flavor")
        app.terminate()
    }

    func testThemeAccentResetClearsOnlyTheCurrentScope() {
        // Nord in Light carries a saved accent; the reset returns it to the theme's own color.
        var app = settingsLaunch(seed: [
            "kissmark.theme": "nord",
            "kissmark.theme-accents": ##"{"nord.light":"#FF0000","nord.dark":"#00FF00"}"##,
        ])
        settingsOpen(app, section: "theme")

        XCTAssertEqual(settingsText(settingsButton("settings-theme-nord", app)), "selected")
        let well = settingsElement("settings-accent-color", app)
        settingsReveal(well, app)
        XCTAssertEqual(settingsText(well).uppercased(), "#FF0000", "The saved accent is shown")

        let reset = settingsButton("settings-accent-reset", app)
        settingsReveal(reset, app)
        XCTAssertEqual(reset.label, "Use Theme Color")
        reset.click()
        XCTAssertTrue(
            settingsWait { self.settingsText(well).uppercased() != "#FF0000" },
            "Use Theme Color must drop the saved accent"
        )
        let themeAccent = settingsText(well)
        XCTAssertTrue(themeAccent.hasPrefix("#"), "The theme accent is a hex color, got \(themeAccent)")

        // The Dark scope keeps its own saved color.
        let appearance = settingsPopUp("settings-appearance-picker", app)
        settingsReveal(appearance, app)
        settingsChoose("Dark", from: appearance, app)
        settingsReveal(well, app)
        XCTAssertTrue(
            settingsWait { self.settingsText(well).uppercased() == "#00FF00" },
            "The other mode keeps its accent, got \(settingsText(well))"
        )
        settingsReveal(appearance, app)
        settingsChoose("Light", from: appearance, app)

        app = settingsRelaunch(app)
        settingsOpen(app, section: "theme")
        let wellAfter = settingsElement("settings-accent-color", app)
        settingsReveal(wellAfter, app)
        XCTAssertEqual(settingsText(wellAfter), themeAccent, "The reset must persist")
        app.terminate()
    }

    func testThemeAccentColorWellOpensTheColorPanel() {
        let app = settingsLaunch()
        defer { app.terminate() }
        settingsOpen(app, section: "theme")

        let well = settingsElement("settings-accent-color", app)
        settingsReveal(well, app)
        XCTAssertTrue(well.isEnabled)
        let windowsBefore = app.windows.count
        well.click()
        let panel = app.windows.matching(NSPredicate(format: "title == %@ OR title == %@", "Colors", "색상")).firstMatch
        XCTAssertTrue(
            settingsWait { panel.exists || app.windows.count > windowsBefore },
            "The color well must open the system color panel"
        )
        // Close the panel so it does not outlive the test.
        if panel.exists {
            let closeButton = panel.buttons[XCUIIdentifierCloseWindow]
            if closeButton.exists { closeButton.click() }
        }
    }

    func testThemeElementColorsFollowTheEditedSchemeAndReset() {
        let cssNames = [
            "body", "h1", "h2", "h3", "h4", "h5", "h6",
            "code-block", "inline-code", "blockquote", "table", "link", "rule",
        ]
        let seed = ##"{"elements":{"h1":{"color":{"light":"#FF0000"}},"link":{"color":{"dark":"#00FF00"}}}}"##

        var app = settingsLaunch(seed: ["kissmark.design-overrides": seed])
        settingsOpen(app, section: "theme")

        let scheme = settingsElement("settings-theme-element-scheme", app)
        settingsReveal(scheme, app)
        let light = settingsSegment("Light", in: scheme, app)
        let dark = settingsSegment("Dark", in: scheme, app)
        XCTAssertTrue(light.exists && dark.exists, "Both edit targets are offered")
        XCTAssertTrue(settingsIsSelected(light), "Editing starts on the active mode")

        // Every element has a color well and a reset.
        for css in cssNames {
            let well = settingsElement("settings-theme-\(css)-color", app)
            settingsReveal(well, app)
            XCTAssertTrue(well.isEnabled, "\(css) color well")
            let reset = settingsButton("settings-theme-\(css)-color-reset", app)
            XCTAssertTrue(reset.exists, "\(css) color reset")
            XCTAssertEqual(reset.isEnabled, css == "h1", "Only Heading 1 has a Light color")
        }

        // Dark shows the Dark colors.
        settingsReveal(scheme, app)
        dark.click()
        XCTAssertTrue(settingsWait { self.settingsIsSelected(dark) })
        let h1Reset = settingsButton("settings-theme-h1-color-reset", app)
        let linkReset = settingsButton("settings-theme-link-color-reset", app)
        settingsReveal(linkReset, app)
        XCTAssertTrue(linkReset.isEnabled, "Link has a Dark color")
        settingsReveal(h1Reset, app)
        XCTAssertFalse(h1Reset.isEnabled, "Heading 1 has no Dark color")

        // Resetting Dark leaves Light alone.
        settingsReveal(linkReset, app)
        linkReset.click()
        XCTAssertTrue(settingsWait { !linkReset.isEnabled }, "The Dark link color must clear")
        settingsReveal(scheme, app)
        light.click()
        XCTAssertTrue(settingsWait { self.settingsIsSelected(light) })
        settingsReveal(h1Reset, app)
        XCTAssertTrue(h1Reset.isEnabled, "The Light Heading 1 color is untouched")

        app = settingsRelaunch(app)
        settingsOpen(app, section: "theme")
        let h1After = settingsButton("settings-theme-h1-color-reset", app)
        settingsReveal(h1After, app)
        XCTAssertTrue(h1After.isEnabled, "The Light color persists")
        h1After.click()
        XCTAssertTrue(settingsWait { !h1After.isEnabled }, "The Light Heading 1 color must clear")
        let schemeAfter = settingsElement("settings-theme-element-scheme", app)
        settingsReveal(schemeAfter, app)
        settingsSegment("Dark", in: schemeAfter, app).click()
        let linkAfter = settingsButton("settings-theme-link-color-reset", app)
        settingsReveal(linkAfter, app)
        XCTAssertFalse(linkAfter.isEnabled, "The cleared Dark color stays cleared")
        app.terminate()
    }

    // MARK: - Connections

    func testConnectionsDiagnosticsDisclosureToggles() {
        let app = settingsLaunch()
        defer { app.terminate() }
        settingsOpen(app, section: "connections")

        let diagnostics = settingsButton("settings-connections-diagnostics", app)
        settingsReveal(diagnostics, app)
        XCTAssertEqual(settingsText(diagnostics), "collapsed")
        let badge = settingsElement("settings-connections-service-badge", app)
        XCTAssertFalse(badge.exists)

        diagnostics.click()
        XCTAssertTrue(settingsWait { self.settingsText(diagnostics) == "expanded" })
        XCTAssertTrue(badge.waitForExistence(timeout: 5), "Diagnostics shows the search-service badge")
        XCTAssertTrue(["Needs check", "Responding"].contains(settingsText(badge)), "Got \(settingsText(badge))")

        settingsReveal(diagnostics, app)
        diagnostics.click()
        XCTAssertTrue(settingsWait { self.settingsText(diagnostics) == "collapsed" })
        XCTAssertTrue(settingsWait { !badge.exists })
    }

    func testConnectionsSearchSheetOpensSearchesAndCloses() {
        let app = settingsLaunch()
        defer { app.terminate() }
        settingsOpen(app, section: "connections")

        let search = settingsButton("settings-connections-search", app)
        settingsReveal(search, app)
        XCTAssertEqual(search.label, "Connection Search")
        search.click()

        let toggle = settingsButton("settings-connections-search-toggle", app)
        let close = settingsButton("settings-connections-search-close", app)
        XCTAssertTrue(toggle.waitForExistence(timeout: 8), "The search sheet must open")
        XCTAssertTrue(close.exists)
        XCTAssertTrue(["Search Again", "Cancel Search"].contains(toggle.label), "Got \(toggle.label)")

        // The search settles into "Search Again"; pressing it starts another search.
        XCTAssertTrue(settingsWait(timeout: 30) { toggle.label == "Search Again" }, "A search must finish or fail")
        toggle.click()
        XCTAssertTrue(settingsWait(timeout: 30) { toggle.exists && toggle.label == "Search Again" })

        close.click()
        XCTAssertTrue(settingsWait { !toggle.exists }, "Close must dismiss the search sheet")

        // Escape dismisses it too.
        search.click()
        XCTAssertTrue(toggle.waitForExistence(timeout: 8))
        app.typeKey(.escape, modifierFlags: [])
        XCTAssertTrue(settingsWait { !toggle.exists }, "Escape must dismiss the search sheet")
    }

    func testConnectionsInstallSheetBuildsTheCommand() {
        let app = settingsLaunch()
        defer { app.terminate() }
        settingsOpen(app, section: "connections")

        let install = settingsButton("settings-connections-cli-install", app)
        settingsReveal(install, app)
        XCTAssertEqual(install.label, "CLI Install")
        install.click()

        let task = settingsPopUp("settings-connections-install-task", app)
        let close = settingsButton("settings-connections-install-close", app)
        XCTAssertTrue(task.waitForExistence(timeout: 8), "The install sheet must open")
        XCTAssertTrue(close.exists)
        let command = settingsElement("settings-connections-install-command", app)
        let client = settingsPopUp("settings-connections-install-client", app)
        let scope = settingsPopUp("settings-connections-install-scope", app)

        // Search setup: one fixed command, no agent choices.
        settingsChoose("Set Up Search", from: task, app)
        XCTAssertTrue(settingsWait { !client.exists }, "Setup has no agent picker")
        XCTAssertTrue(command.waitForExistence(timeout: 5))
        XCTAssertTrue(settingsText(command).hasSuffix(" setup"), "Got \(settingsText(command))")
        XCTAssertTrue(settingsText(command).contains("KISSMARK_LANGUAGE='en'"))

        // Agent registration: agent and scope shape the command.
        settingsChoose("Register Agent MCP", from: task, app)
        XCTAssertTrue(client.waitForExistence(timeout: 5))
        XCTAssertTrue(scope.exists)
        XCTAssertEqual(settingsText(scope), "All projects (global)")

        for (title, raw) in [("Claude Code", "claude-code"), ("Codex", "codex"), ("Cursor", "cursor"), ("VS Code", "vscode")] {
            settingsChoose(title, from: client, app)
            XCTAssertTrue(
                settingsWait { self.settingsText(command).contains("--client '\(raw)' --scope user") },
                "\(title) command, got \(settingsText(command))"
            )
        }

        // OMP offers an optional profile that lands in the command.
        settingsChoose("OMP", from: client, app)
        let profile = settingsTextField("settings-connections-install-profile", app)
        XCTAssertTrue(profile.waitForExistence(timeout: 5), "OMP offers a profile field")
        settingsReplaceText(in: profile, with: "work")
        XCTAssertTrue(settingsWait { self.settingsText(command).contains("--profile 'work'") })
        // An invalid profile withdraws the command instead of emitting a broken one.
        settingsReplaceText(in: profile, with: "Not Valid")
        let unavailable = settingsElement("settings-connections-install-unavailable", app)
        XCTAssertTrue(unavailable.waitForExistence(timeout: 5), "An invalid profile must not produce a command")
        settingsReplaceText(in: profile, with: "")
        XCTAssertTrue(command.waitForExistence(timeout: 5))

        // Copy puts the shown command on the pasteboard and confirms it.
        let copy = settingsButton("settings-connections-copy-install", app)
        settingsReveal(copy, app)
        XCTAssertEqual(copy.label, "Copy Command")
        let shown = settingsText(command)
        copy.click()
        XCTAssertTrue(settingsWait { copy.label == "Copied" }, "Copy must confirm")
        #if canImport(AppKit)
        XCTAssertEqual(NSPasteboard.general.string(forType: .string), shown, "The shown command is what gets copied")
        #endif

        // A project scope needs a project first; changing the command clears "Copied".
        settingsChoose("Specific project", from: scope, app)
        let chooseProject = settingsButton("settings-connections-install-project-choose", app)
        XCTAssertTrue(chooseProject.waitForExistence(timeout: 5), "Project scope offers a project chooser")
        XCTAssertTrue(unavailable.waitForExistence(timeout: 5), "No command until a project is chosen")
        XCTAssertFalse(profile.exists, "The profile only applies to the global scope")
        chooseProject.click()
        XCTAssertTrue(settingsWaitForOpenPanel(app), "Choose Project… must open a folder panel")
        settingsCancelOpenPanel(app)
        XCTAssertTrue(unavailable.exists, "Cancelling leaves the project unset")

        // Claude Desktop only registers globally: the scope snaps back.
        settingsChoose("Claude Desktop", from: client, app)
        XCTAssertTrue(settingsWait { self.settingsText(scope) == "All projects (global)" })
        XCTAssertTrue(settingsWait { self.settingsText(command).contains("--client 'claude-desktop' --scope user") })
        XCTAssertFalse(chooseProject.exists)
        settingsReveal(copy, app)
        XCTAssertEqual(copy.label, "Copy Command", "A new command resets the copy confirmation")

        close.click()
        XCTAssertTrue(settingsWait { !task.exists }, "Close must dismiss the install sheet")
    }

    /// Row controls only exist for connections the developer has added on this Mac
    /// (the list lives in Application Support, not in the test defaults), so this
    /// test never adds or removes one: it opens the dialogs and cancels them.
    func testConnectionRowControlsWhenAConnectionExists() throws {
        let app = settingsLaunch()
        defer { app.terminate() }
        settingsOpen(app, section: "connections")

        let rows = app.descendants(matching: .any)
            .matching(NSPredicate(format: "identifier BEGINSWITH %@", "settings-connection-row-"))
        guard settingsWait(timeout: 6, { rows.count > 0 }) else {
            throw XCTSkip("No agent connection has been added on this Mac.")
        }

        let rowIdentifier = rows.firstMatch.identifier
        let key = String(rowIdentifier.dropFirst("settings-connection-row-".count))

        let remove = settingsButton("settings-connection-remove-\(key)", app)
        if !remove.exists {
            let disclosure = settingsWindow(app).disclosureTriangles.firstMatch
            settingsReveal(disclosure, app)
            disclosure.click()
        }
        XCTAssertTrue(remove.waitForExistence(timeout: 5), "An expanded row offers Remove from List…")

        // The CLI guide opens the install sheet for this row's agent.
        let guide = settingsButton("settings-connection-cli-guide-\(key)", app)
        settingsReveal(guide, app)
        guide.click()
        let close = settingsButton("settings-connections-install-close", app)
        XCTAssertTrue(close.waitForExistence(timeout: 8))
        close.click()
        XCTAssertTrue(settingsWait { !close.exists })

        // Remove asks first; cancelling keeps the row.
        settingsReveal(remove, app)
        remove.click()
        let confirm = settingsButton("settings-connection-remove-confirm", app)
        let confirmByTitle = app.buttons["Remove from List"]
        XCTAssertTrue(
            settingsWait { confirm.exists || confirmByTitle.exists },
            "Removing must ask for confirmation"
        )
        app.typeKey(.escape, modifierFlags: [])
        XCTAssertTrue(settingsWait { !confirm.exists && !confirmByTitle.exists })
        XCTAssertTrue(settingsElement(rowIdentifier, app).exists, "Cancelling keeps the connection")

        // Codex rows may offer a reload that also asks first.
        let reload = settingsButton("settings-connection-codex-reload-\(key)", app)
        if reload.exists {
            settingsReveal(reload, app)
            reload.click()
            let reloadConfirm = settingsButton("settings-connections-codex-reload-confirm", app)
            let reloadByTitle = app.buttons["Reload"]
            XCTAssertTrue(settingsWait { reloadConfirm.exists || reloadByTitle.exists })
            app.typeKey(.escape, modifierFlags: [])
            XCTAssertTrue(settingsWait { !reloadConfirm.exists && !reloadByTitle.exists })
        }
    }

    // MARK: - Shortcuts

    func testShortcutsPaneListsTheRegisteredBindings() {
        let app = settingsLaunch()
        defer { app.terminate() }
        settingsOpen(app, section: "shortcuts")

        let bindings: [(action: String, keys: String)] = [
            ("New Document", "⌘N"),
            ("Open Folder", "⌘O"),
            ("Save", "⌘S"),
            ("Refresh", "⌘R"),
            ("Find in Document", "⌘F"),
            ("Search Documents", "⇧⌘F"),
            ("Show/Hide Sidebar", "⌃⌘S"),
            ("Settings", "⌘,"),
        ]
        for binding in bindings {
            let keys = settingsStaticText(binding.keys, app)
            settingsReveal(keys, app)
            XCTAssertTrue(keys.exists, "Missing shortcut \(binding.keys)")
            if binding.action != "Refresh" {
                XCTAssertTrue(settingsStaticText(binding.action, app).exists, "Missing action \(binding.action)")
            }
        }
    }

    // MARK: - Mirror

    func testMirrorEmptyStateAndCancelledAdd() {
        let app = settingsLaunch()
        defer { app.terminate() }
        settingsOpen(app, section: "mirror")

        let empty = settingsElement("settings-mirror-empty", app)
        XCTAssertTrue(empty.waitForExistence(timeout: 5), "A clean store has no Mirror folders")
        XCTAssertEqual(settingsText(empty), "No Mirror folders yet.")
        let sendAll = settingsButton("settings-mirror-send-all", app)
        XCTAssertEqual(sendAll.label, "Send All Now")
        XCTAssertFalse(sendAll.isEnabled, "Nothing to send without a Mirror folder")

        let add = settingsButton("settings-mirror-add", app)
        XCTAssertEqual(add.label, "Add Folder…")
        add.click()
        XCTAssertTrue(settingsWaitForOpenPanel(app), "Add Folder… must open a folder panel")
        settingsCancelOpenPanel(app)

        XCTAssertTrue(empty.exists, "Cancelling adds nothing")
        XCTAssertFalse(settingsElement("settings-mirror-send-message", app).exists, "Cancelling is not an error")
        XCTAssertFalse(sendAll.isEnabled)
    }

    func testMirrorAddSendPersistAndRemoveFolder() throws {
        let folder = try settingsMakeTemporaryFolder(named: "KissmarkUITestMirror")
        defer { try? FileManager.default.removeItem(at: folder) }

        var app = settingsLaunch()
        settingsOpen(app, section: "mirror")
        settingsButton("settings-mirror-add", app).click()
        XCTAssertTrue(settingsWaitForOpenPanel(app))
        settingsChooseFolderInOpenPanel(folder, app)

        let removeButtons = settingsMirrorRemoveButtons(app)
        XCTAssertTrue(settingsWait(timeout: 10) { removeButtons.count == 1 }, "The chosen folder becomes a Mirror target")
        XCTAssertFalse(settingsElement("settings-mirror-empty", app).exists)
        XCTAssertTrue(
            settingsStaticText(folder.lastPathComponent, app).exists,
            "The target is listed under its folder name"
        )

        // With a target, Send All is available; no Folder is open in this fixture.
        let sendAll = settingsButton("settings-mirror-send-all", app)
        XCTAssertTrue(sendAll.isEnabled)
        sendAll.click()
        let message = settingsElement("settings-mirror-send-message", app)
        XCTAssertTrue(message.waitForExistence(timeout: 5), "Send All must report its result")
        XCTAssertEqual(settingsText(message), "Open a Folder first.")

        app = settingsRelaunch(app)
        settingsOpen(app, section: "mirror")
        let removeAfter = settingsMirrorRemoveButtons(app)
        XCTAssertTrue(settingsWait(timeout: 10) { removeAfter.count == 1 }, "Mirror targets must persist")

        removeAfter.firstMatch.click()
        XCTAssertTrue(settingsWait { removeAfter.count == 0 }, "Remove must drop the target")
        XCTAssertTrue(settingsElement("settings-mirror-empty", app).waitForExistence(timeout: 5))
        XCTAssertFalse(settingsButton("settings-mirror-send-all", app).isEnabled)
        XCTAssertTrue(FileManager.default.fileExists(atPath: folder.path), "Removing a target never deletes the folder")
        app.terminate()
    }

    // MARK: - Language

    func testEnglishModeShowsNoKoreanInAnyPane() {
        settingsAssertNoKorean(language: "en")
    }

    func testJapaneseModeShowsNoKoreanInAnyPane() {
        settingsAssertNoKorean(language: "ja")
    }

    func testSimplifiedChineseModeShowsNoKoreanInAnyPane() {
        settingsAssertNoKorean(language: "zh-Hans")
    }

    /// Every pane in a non-Korean language: the catalog keys are Korean and a missing translation falls back to the
    /// key, so Hangul on screen is an untranslated or mixed-in string.
    private func settingsAssertNoKorean(language: String, file: StaticString = #filePath, line: UInt = #line) {
        let app = settingsLaunch(language: language)
        defer { app.terminate() }
        settingsOpen(app)

        // Values that come from the machine, not from the app's strings.
        let machineValues: Set<String> = [
            "settings-inbox-path", "settings-archive-path", "settings-markdown-default-app",
            "settings-markdown-default-error", "settings-update-status",
        ]
        // A language's own name in the picker is meant to stay in its script.
        let endonyms: Set<String> = ["한국어"]
        var offenders: [String] = []
        for section in ["general", "typography", "theme", "connections", "shortcuts", "mirror"] {
            settingsSelectSection(section, app)
            let window = settingsWindow(app)
            for query in [window.staticTexts, window.buttons, window.popUpButtons] {
                for element in query.allElementsBoundByIndex where element.exists {
                    if machineValues.contains(element.identifier) { continue }
                    if element.identifier.hasPrefix("settings-connection-") { continue }
                    for text in [element.label, (element.value as? String) ?? ""]
                    where settingsContainsHangul(text) && !endonyms.contains(text) {
                        offenders.append("[\(section)] \(element.identifier): \(text)")
                    }
                }
            }
        }
        XCTAssertTrue(
            offenders.isEmpty,
            "Korean strings in \(language) mode:\n" + offenders.joined(separator: "\n"),
            file: file, line: line
        )
    }

    func testKoreanModeLocalizesTabsAndWindowTitle() {
        let app = settingsLaunch(language: "ko")
        defer { app.terminate() }
        settingsOpen(app)

        XCTAssertEqual(settingsWindow(app).title, "설정")
        let labels = [
            "general": "일반", "typography": "타이포그래피", "theme": "테마",
            "connections": "연결", "shortcuts": "단축키", "mirror": "미러",
        ]
        for (section, label) in labels {
            XCTAssertEqual(settingsElement("settings-section-\(section)", app).label, label)
        }
        let language = settingsPopUp("settings-language", app)
        settingsReveal(language, app)
        XCTAssertEqual(settingsText(language), "시스템")
        // A Form draws a Toggle's title as its own static text; the switch itself has no label.
        XCTAssertTrue(settingsToggle("settings-text-lint-toggle", app).exists)
        XCTAssertTrue(settingsStaticText("슬롭 제거", app).exists, "The toggle title must be localized")
    }

    // MARK: - Launch helpers

    private static let settingsBaseSeed: [String: Any] = [
        // A pinned mode makes theme rows and accent scopes deterministic.
        "kissmark.appearance": "light",
        // No update request on launch unless a test turns it on.
        "kissmark-updates-enabled": false,
    ]

    /// Launches into the empty main window with a clean (optionally seeded) defaults suite.
    private func settingsLaunch(
        seed: [String: Any] = [:],
        language: String = "en",
        arguments extra: [String] = []
    ) -> XCUIApplication {
        let merged = Self.settingsBaseSeed.merging(seed) { _, new in new }
        var arguments = settingsArguments(language: language) + extra
        arguments += ["-ui-test-reset-defaults", "1"]
        if let data = try? JSONSerialization.data(withJSONObject: merged),
           let json = String(data: data, encoding: .utf8) {
            arguments += ["-ui-test-seed-defaults", json]
        } else {
            XCTFail("The defaults seed must be JSON")
        }
        return settingsStart(arguments)
    }

    /// Quits and launches again without resetting or seeding, so stored values are read back.
    private func settingsRelaunch(_ app: XCUIApplication, language: String = "en") -> XCUIApplication {
        app.activate()
        app.typeKey("q", modifierFlags: .command)
        if !settingsWait(timeout: 8, { app.state == .notRunning }) {
            app.terminate()
        }
        return settingsStart(settingsArguments(language: language))
    }

    private func settingsArguments(language: String) -> [String] {
        [
            "-KISSMARK_UI_TEST", "1",
            "-ui-test-state", "none",
            "-AppleLanguages", "(\(language))",
            // No window restoration: Settings is a plain `Window` scene, so a Settings
            // window left open by the previous launch would come back by itself.
            "-ApplePersistenceIgnoreState", "YES",
        ]
    }

    private func settingsStart(_ arguments: [String]) -> XCUIApplication {
        let app = XCUIApplication()
        app.launchEnvironment["KISSMARK_UI_TEST"] = "1"
        app.launchArguments = arguments
        // ⌘Q, ⌘A and ⇧⌘G need a layout with Latin letters (see `UITestKeyboard`).
        UITestKeyboard.useASCIILayout()
        app.launch()
        _ = app.wait(for: .runningForeground, timeout: 10)
        app.activate()
        XCTAssertTrue(
            settingsElement("app-root", app).waitForExistence(timeout: 10),
            "The main window must appear.\n\(app.debugDescription)"
        )
        return app
    }

    /// Opens Settings with ⌘, and optionally switches to a tab.
    private func settingsOpen(_ app: XCUIApplication, section: String? = nil) {
        let general = settingsElement("settings-section-general", app)
        if !general.exists {
            app.typeKey(",", modifierFlags: .command)
        }
        XCTAssertTrue(general.waitForExistence(timeout: 8), "Settings must open.\n\(app.debugDescription)")
        if let section {
            settingsSelectSection(section, app)
        }
    }

    /// A control only the given pane shows; Shortcuts has no controls, so its ⌘, row stands in.
    private static let settingsPaneMarkers = [
        "general": "settings-language",
        "typography": "settings-text-size-picker",
        "theme": "settings-appearance-picker",
        "connections": "settings-connections-search",
        "mirror": "settings-mirror-add",
    ]

    private func settingsPaneIsShown(_ section: String, _ app: XCUIApplication) -> Bool {
        if let marker = Self.settingsPaneMarkers[section] {
            return settingsElement(marker, app).exists
        }
        return settingsStaticText("⌘,", app).exists
    }

    /// The tabs in `SettingsSection.allCases` order: under the UI-test gate ⌃⌥⌘N selects
    /// the Nth one (`SettingsUITestSectionKeys` in KissmarkAppearance.swift, DEBUG only).
    private static let settingsSectionOrder = ["general", "typography", "theme", "connections", "shortcuts", "mirror"]

    /// Set once a tab ignored two clicks in this run, so later switches skip the wait.
    private static var settingsTabClicksIgnored = false

    /// Shows a pane: by clicking its tab, and when the click changes nothing (on the
    /// macos-26 CI runner no synthesized click on a header tab switched the pane) by the
    /// UI-test key. `testSectionTabsSwitchPanes` clicks the tabs itself and has no fallback.
    private func settingsSelectSection(
        _ section: String,
        _ app: XCUIApplication,
        file: StaticString = #filePath,
        line: UInt = #line
    ) {
        let tab = settingsElement("settings-section-\(section)", app)
        XCTAssertTrue(tab.waitForExistence(timeout: 5), "Missing tab \(section)", file: file, line: line)
        if settingsPaneIsShown(section, app) { return }
        if !Self.settingsTabClicksIgnored {
            tab.click()
            if settingsWait(timeout: 3, { self.settingsPaneIsShown(section, app) }) { return }
            // Second try: the same click with the button held for a moment. The activity
            // lines below say in the log which of the three ways switched the pane.
            tab.click(forDuration: 0.2, thenDragTo: tab)
            if settingsWait(timeout: 3, { self.settingsPaneIsShown(section, app) }) {
                XCTContext.runActivity(named: "Tab \(section) ignored a plain click and answered a held click") { _ in }
                return
            }
            Self.settingsTabClicksIgnored = true
        }
        if let index = Self.settingsSectionOrder.firstIndex(of: section) {
            XCTContext.runActivity(named: "Tab \(section) ignored both clicks: selecting it with the UI-test key") { _ in
                app.typeKey(String(index + 1), modifierFlags: [.control, .option, .command])
            }
        }
        XCTAssertTrue(
            settingsWait { self.settingsPaneIsShown(section, app) },
            "Pane \(section) must appear.\n\(app.debugDescription)",
            file: file,
            line: line
        )
    }

    // MARK: - Element helpers

    private func settingsWindow(_ app: XCUIApplication) -> XCUIElement {
        app.windows.containing(.any, identifier: "settings-header-close").firstMatch
    }

    private func settingsElement(_ identifier: String, _ app: XCUIApplication) -> XCUIElement {
        app.descendants(matching: .any).matching(identifier: identifier).firstMatch
    }

    private func settingsCount(_ identifier: String, _ app: XCUIApplication) -> Int {
        app.descendants(matching: .any).matching(identifier: identifier).count
    }

    /// The element of one of `types` carrying `identifier`, else whatever carries it.
    private func settingsTyped(
        _ identifier: String,
        _ types: [XCUIElement.ElementType],
        _ app: XCUIApplication
    ) -> XCUIElement {
        for type in types {
            let candidate = app.descendants(matching: type).matching(identifier: identifier).firstMatch
            if candidate.exists { return candidate }
        }
        return settingsElement(identifier, app)
    }

    private func settingsButton(_ identifier: String, _ app: XCUIApplication) -> XCUIElement {
        settingsTyped(identifier, [.button], app)
    }

    private func settingsToggle(_ identifier: String, _ app: XCUIApplication) -> XCUIElement {
        settingsTyped(identifier, [.switch, .checkBox, .toggle], app)
    }

    private func settingsPopUp(_ identifier: String, _ app: XCUIApplication) -> XCUIElement {
        settingsTyped(identifier, [.popUpButton, .menuButton, .comboBox], app)
    }

    private func settingsTextField(_ identifier: String, _ app: XCUIApplication) -> XCUIElement {
        settingsTyped(identifier, [.textField], app)
    }

    /// A static text in the Settings window that shows `text` (a labelled row may merge its parts).
    private func settingsStaticText(_ text: String, _ app: XCUIApplication) -> XCUIElement {
        settingsWindow(app).staticTexts
            .matching(NSPredicate(format: "value CONTAINS %@ OR label CONTAINS %@", text, text))
            .firstMatch
    }

    /// "light" or "dark" for the main window. `AppRootView` sets the scheme as the
    /// accessibility value of `app-root`, but macOS reports no value for that container
    /// group (the CI hierarchy lists its identifier only), so without one this measures
    /// what is on screen: the mean brightness of the window's pixels.
    private func settingsMainWindowScheme(_ app: XCUIApplication) -> String {
        let root = settingsElement("app-root", app)
        guard root.exists else { return "" }
        if let value = root.value as? String, value == "light" || value == "dark" {
            return value
        }
        guard let image = root.screenshot().image.cgImage(forProposedRect: nil, context: nil, hints: nil) else {
            return ""
        }
        let side = 32
        var pixels = [UInt8](repeating: 0, count: side * side * 4)
        let drawn = pixels.withUnsafeMutableBytes { buffer -> Bool in
            guard let context = CGContext(
                data: buffer.baseAddress,
                width: side,
                height: side,
                bitsPerComponent: 8,
                bytesPerRow: side * 4,
                space: CGColorSpaceCreateDeviceRGB(),
                bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
            ) else {
                return false
            }
            context.interpolationQuality = .high
            context.draw(image, in: CGRect(x: 0, y: 0, width: side, height: side))
            return true
        }
        guard drawn else { return "" }
        var total = 0.0
        for index in stride(from: 0, to: pixels.count, by: 4) {
            total += 0.2126 * Double(pixels[index])
                + 0.7152 * Double(pixels[index + 1])
                + 0.0722 * Double(pixels[index + 2])
        }
        let brightness = total / Double(side * side) / 255
        return brightness < 0.5 ? "dark" : "light"
    }

    /// The text an element shows: its value when it has one, else its label.
    private func settingsText(_ element: XCUIElement) -> String {
        guard element.exists else { return "" }
        if let value = element.value as? String, !value.isEmpty {
            return value
        }
        return element.label
    }

    /// Every string shown by the elements sharing `identifier` (a labelled row may carry it on several).
    private func settingsStrings(_ identifier: String, _ app: XCUIApplication) -> [String] {
        app.descendants(matching: .any).matching(identifier: identifier).allElementsBoundByIndex
            .flatMap { [$0.label, ($0.value as? String) ?? ""] }
            .filter { !$0.isEmpty }
    }

    /// A text field's content; empty when it only shows its prompt.
    private func settingsFieldValue(_ field: XCUIElement) -> String {
        guard field.exists, let value = field.value as? String else { return "" }
        if let prompt = field.placeholderValue, value == prompt { return "" }
        return value
    }

    private func settingsIsOn(_ toggle: XCUIElement) -> Bool {
        if let number = toggle.value as? NSNumber {
            return number.boolValue
        }
        if let text = toggle.value as? String {
            return ["1", "true", "on"].contains(text.lowercased())
        }
        return false
    }

    private func settingsShows(_ text: String, in identifier: String, _ app: XCUIApplication) -> Bool {
        settingsStrings(identifier, app).contains { $0.contains(text) }
    }

    private func settingsIsSelected(_ element: XCUIElement) -> Bool {
        if element.isSelected { return true }
        if let number = element.value as? NSNumber {
            return number.boolValue
        }
        if let text = element.value as? String {
            return ["1", "true", "selected"].contains(text.lowercased())
        }
        return false
    }

    private func settingsSegment(_ title: String, in control: XCUIElement, _ app: XCUIApplication) -> XCUIElement {
        if control.radioButtons[title].exists { return control.radioButtons[title] }
        if control.buttons[title].exists { return control.buttons[title] }
        let window = settingsWindow(app)
        if window.radioButtons[title].exists { return window.radioButtons[title] }
        return control.radioButtons[title]
    }

    /// Each Mirror target row has exactly one button: its Remove.
    private func settingsMirrorRemoveButtons(_ app: XCUIApplication) -> XCUIElementQuery {
        app.buttons.matching(NSPredicate(
            format: "identifier BEGINSWITH %@ OR identifier BEGINSWITH %@",
            "settings-mirror-remove-", "settings-mirror-row-"
        ))
    }

    /// The Nth 요소 disclosure in the Typography pane (they are the pane's only disclosures).
    private func settingsElementDisclosure(_ index: Int, _ app: XCUIApplication) -> XCUIElement {
        settingsWindow(app).disclosureTriangles.element(boundBy: index)
    }

    /// Set once a click at a disclosure's centre changed nothing in this run.
    private static var settingsDisclosureNeedsEdgeClick = false

    /// Opens or closes a form disclosure row. A click at the element's centre did not
    /// open "Body" on the MacBook runner (macOS 27): where the element spans the whole
    /// row its centre is empty space between the title and the chevron. So: the centre
    /// first, then the trailing edge (the grouped form draws the chevron there), then
    /// the leading edge. A later try only runs when the one before changed nothing, and
    /// the activity lines say in the log which one worked.
    private func settingsToggleDisclosure(_ disclosure: XCUIElement, until done: () -> Bool) -> Bool {
        if !Self.settingsDisclosureNeedsEdgeClick {
            disclosure.click()
            if settingsWait(timeout: 2.5, done) { return true }
            Self.settingsDisclosureNeedsEdgeClick = true
        }
        let middle = disclosure.coordinate(withNormalizedOffset: CGVector(dx: 0, dy: 0.5))
        let edges: [(name: String, x: CGFloat)] = [
            ("trailing", disclosure.frame.width - 14),
            ("leading", 10),
        ]
        for edge in edges {
            middle.withOffset(CGVector(dx: edge.x, dy: 0)).click()
            if settingsWait(timeout: 2.5, done) {
                XCTContext.runActivity(named: "Disclosure answered a click at its \(edge.name) edge") { _ in }
                return true
            }
        }
        return false
    }

    /// The 최근 문서 개수 stepper's arrow (the General pane's only stepper).
    private func settingsStepperArrow(_ type: XCUIElement.ElementType, _ app: XCUIApplication) -> XCUIElement {
        let stepper = app.steppers.matching(identifier: "settings-recent-count").firstMatch
        if stepper.exists {
            let arrow = stepper.descendants(matching: type).firstMatch
            if arrow.exists { return arrow }
        }
        return settingsWindow(app).descendants(matching: type).firstMatch
    }

    private func settingsRecentCountShows(_ count: Int, _ app: XCUIApplication) -> Bool {
        let expected = String(count)
        return settingsWait {
            let strings = self.settingsStrings("settings-recent-count", app)
            if strings.contains(expected) { return true }
            // Older systems expose the stepper value as a number.
            let elements = app.descendants(matching: .any)
                .matching(identifier: "settings-recent-count").allElementsBoundByIndex
            return elements.contains { ($0.value as? NSNumber)?.intValue == count }
        }
    }

    /// Selects a pop-up item by its title and waits for the control to show it.
    private func settingsChoose(
        _ title: String,
        from popUp: XCUIElement,
        _ app: XCUIApplication,
        file: StaticString = #filePath,
        line: UInt = #line
    ) {
        settingsReveal(popUp, app)
        popUp.click()
        let scoped = popUp.menuItems[title]
        let item = scoped.waitForExistence(timeout: 3) ? scoped : app.menuItems[title]
        XCTAssertTrue(item.waitForExistence(timeout: 3), "Missing menu item \(title)", file: file, line: line)
        item.click()
        XCTAssertTrue(
            settingsWait { self.settingsText(popUp) == title },
            "Expected \(title), got \(settingsText(popUp))",
            file: file,
            line: line
        )
    }

    /// Clicks a slider's track at a normalized position; both the native spacing
    /// slider and SwiftUI's `Slider` jump their knob to the click.
    private func settingsDragSlider(_ identifier: String, to position: CGFloat, _ app: XCUIApplication) {
        let slider = settingsTyped(identifier, [.slider], app)
        settingsReveal(slider, app)
        slider.coordinate(withNormalizedOffset: CGVector(dx: position, dy: 0.5)).click()
    }

    private func settingsReplaceText(in field: XCUIElement, with text: String) {
        field.click()
        field.typeKey("a", modifierFlags: .command)
        if text.isEmpty {
            field.typeKey(.delete, modifierFlags: [])
        } else {
            field.typeText(text)
        }
    }

    /// Scrolls the pane until `element` exists and sits inside the visible part of the form.
    @discardableResult
    private func settingsReveal(
        _ element: XCUIElement,
        _ app: XCUIApplication,
        file: StaticString = #filePath,
        line: UInt = #line
    ) -> XCUIElement {
        let scroll = settingsWindow(app).scrollViews.firstMatch
        if !element.waitForExistence(timeout: 3), scroll.exists {
            // A lazily built form only creates rows near the viewport: walk it once each way.
            for delta in [CGFloat(-240), CGFloat(240)] {
                var steps = 0
                while !element.exists, steps < 40 {
                    scroll.scroll(byDeltaX: 0, deltaY: delta)
                    steps += 1
                }
                if element.exists { break }
            }
        }
        XCTAssertTrue(element.exists, "Missing element \(element)", file: file, line: line)
        guard element.exists, scroll.exists else { return element }

        func offset() -> CGFloat {
            let frame = element.frame
            let viewport = scroll.frame
            if frame.minY < viewport.minY { return frame.minY - viewport.minY }
            if frame.maxY > viewport.maxY { return frame.maxY - viewport.maxY }
            return 0
        }

        // The wheel direction is not assumed: a step that moves the row away flips it.
        var delta: CGFloat = offset() > 0 ? -120 : 120
        var remaining = abs(offset())
        var steps = 0
        var stalls = 0
        while remaining > 0, steps < 60, stalls < 4 {
            scroll.scroll(byDeltaX: 0, deltaY: delta)
            let next = abs(offset())
            if next >= remaining {
                delta = -delta
                stalls += 1
            } else {
                stalls = 0
            }
            remaining = next
            steps += 1
        }
        return element
    }

    // MARK: - Folder panel helpers

    private func settingsWaitForOpenPanel(_ app: XCUIApplication) -> Bool {
        settingsWait(timeout: 10) { self.settingsOpenPanelIsUp(app) }
    }

    /// A folder panel is a sheet (`fileImporter`) or its own window (`NSOpenPanel.begin`:
    /// a `Window` with the identifier `open-panel`; older systems report a dialog).
    private func settingsOpenPanelIsUp(_ app: XCUIApplication) -> Bool {
        if app.windows.matching(identifier: "open-panel").firstMatch.exists { return true }
        if app.dialogs.firstMatch.exists { return true }
        let sheet = app.sheets.firstMatch
        return sheet.exists && (sheet.buttons["Cancel"].exists || sheet.buttons["취소"].exists)
    }

    /// Cancels the folder panel with its own Cancel button. One Escape typed the moment
    /// the panel was first seen went nowhere on the MacBook runner (the panel was up but
    /// not yet the key window), and the panel stayed open; Escape is only the fallback.
    private func settingsCancelOpenPanel(_ app: XCUIApplication) {
        let titles = ["Cancel", "취소"]
        let predicate = NSPredicate(
            format: "identifier == %@ OR label IN %@ OR title IN %@", "CancelButton", titles, titles
        )
        let candidates = [
            app.windows.matching(identifier: "open-panel").buttons.matching(predicate).firstMatch,
            app.sheets.buttons.matching(predicate).firstMatch,
            app.dialogs.buttons.matching(predicate).firstMatch,
        ]
        _ = settingsWait(timeout: 3) { candidates.contains { $0.exists && $0.isHittable } }
        if let cancel = candidates.first(where: { $0.exists && $0.isHittable }) {
            cancel.click()
        } else {
            app.typeKey(.escape, modifierFlags: [])
        }
        if !settingsWait(timeout: 4, { !self.settingsOpenPanelIsUp(app) }) {
            app.typeKey(.escape, modifierFlags: [])
        }
        XCTAssertTrue(
            settingsWait(timeout: 6) { !self.settingsOpenPanelIsUp(app) },
            "The folder panel must close. Windows:\n\(app.windows.debugDescription)"
        )
    }

    /// Picks `folder` in the open panel through Go to Folder (⇧⌘G).
    private func settingsChooseFolderInOpenPanel(_ folder: URL, _ app: XCUIApplication) {
        app.typeKey("g", modifierFlags: [.command, .shift])
        _ = settingsWait(timeout: 1.5) { false }
        app.typeText(folder.path)
        _ = settingsWait(timeout: 1.5) { false }
        app.typeKey(.return, modifierFlags: [])
        _ = settingsWait(timeout: 1.5) { false }
        // Return confirms the panel with the shown folder as the choice.
        app.typeKey(.return, modifierFlags: [])
        XCTAssertTrue(
            settingsWait(timeout: 10) { !self.settingsOpenPanelIsUp(app) },
            "Choosing a folder must close the panel"
        )
    }

    private func settingsMakeTemporaryFolder(named name: String) throws -> URL {
        let url = FileManager.default.temporaryDirectory
            .appendingPathComponent("\(name)-\(UUID().uuidString.prefix(8))", isDirectory: true)
            .resolvingSymlinksInPath()
        try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
        return url
    }

    // MARK: - Small utilities

    /// Polls `condition` on the main run loop until it holds or `timeout` passes.
    private func settingsWait(timeout: TimeInterval = 8, _ condition: () -> Bool) -> Bool {
        let deadline = Date().addingTimeInterval(timeout)
        while Date() < deadline {
            if condition() { return true }
            RunLoop.current.run(until: Date().addingTimeInterval(0.15))
        }
        return condition()
    }

    private func settingsContainsHangul(_ text: String) -> Bool {
        text.unicodeScalars.contains { (0xAC00...0xD7A3).contains($0.value) || (0x3131...0x318E).contains($0.value) }
    }
}
#endif
