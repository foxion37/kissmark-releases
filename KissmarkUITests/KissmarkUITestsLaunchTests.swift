//
//  KissmarkUITestsLaunchTests.swift
//  KissmarkUITests
//
//  Created by 김성규 on 7/14/26.
//

import XCTest

final class KissmarkUITestsLaunchTests: XCTestCase {

    override class var runsForEachTargetApplicationUIConfiguration: Bool {
        // Avoid multi-appearance launches that collide with other local daemons.
        false
    }

    override func setUpWithError() throws {
        continueAfterFailure = false
    }

    @MainActor
    func testLaunch() throws {
        let app = XCUIApplication()
        app.launchEnvironment["KISSMARK_UI_TEST"] = "1"
        app.launchArguments = [
            "-KISSMARK_UI_TEST", "1",
            "-ui-test-state", "none",
            // No window restoration, like every other launch helper. Without it the app
            // came up as the last launch had left it; after a test that closes the main
            // window that is no window at all, and this test found no button.
            "-ApplePersistenceIgnoreState", "YES",
        ]
        app.launch()

        _ = app.wait(for: .runningForeground, timeout: 10)
        app.activate()
        let chooseFolder = app.descendants(matching: .any).matching(identifier: "choose-folder-button").firstMatch
        XCTAssertTrue(
            chooseFolder.waitForExistence(timeout: 8),
            "Expected the empty state's open button. Windows:\n\(app.windows.debugDescription)"
        )

        let attachment = XCTAttachment(screenshot: app.screenshot())
        attachment.name = "Launch Screen"
        attachment.lifetime = .keepAlways
        add(attachment)
    }
}
