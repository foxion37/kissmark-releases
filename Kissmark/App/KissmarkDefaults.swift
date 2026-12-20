import Foundation

/// The one `UserDefaults` store the app reads and writes its preferences through.
///
/// A normal launch uses `UserDefaults.standard`, exactly as before. A DEBUG UI-test
/// launch (`KISSMARK_UI_TEST=1` or `-KISSMARK_UI_TEST 1`) uses the throwaway
/// `kissmark.ui-test` suite instead: UI-test runs share the app container with the
/// user's installed copy, so a test that flips a setting must never touch the real
/// preferences. `-ui-test-reset-defaults 1` empties that suite before the first read,
/// so a test starts from the shipped defaults; a relaunch without it keeps what the
/// previous launch stored (persistence checks). `-ui-test-seed-defaults <json object>`
/// then writes the given keys into the suite, so a test can start from a saved state
/// (an element color, an accent override) without driving the system color panel.
nonisolated enum KissmarkDefaults {
    static let uiTestSuiteName = "kissmark.ui-test"
    static let resetArgument = "-ui-test-reset-defaults"
    static let seedArgument = "-ui-test-seed-defaults"

    /// `true` only in a DEBUG build launched through the UI-test gate.
    static let isUITestStore: Bool = {
        #if DEBUG
        let process = ProcessInfo.processInfo
        if process.environment["KISSMARK_UI_TEST"] == "1" { return true }
        return flag("-KISSMARK_UI_TEST", in: process.arguments)
        #else
        return false
        #endif
    }()

    static let app: UserDefaults = {
        guard isUITestStore, let suite = UserDefaults(suiteName: uiTestSuiteName) else { return .standard }
        if flag(resetArgument, in: ProcessInfo.processInfo.arguments) {
            suite.removePersistentDomain(forName: uiTestSuiteName)
        }
        let arguments = ProcessInfo.processInfo.arguments
        if let index = arguments.firstIndex(of: seedArgument), arguments.indices.contains(index + 1),
           let data = arguments[index + 1].data(using: .utf8),
           let seed = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] {
            for (key, value) in seed where !(value is NSNull) {
                suite.set(value, forKey: key)
            }
        }
        return suite
    }()

    /// The persistent domain `app` writes to (the per-app language override lives there).
    static var domainName: String {
        isUITestStore ? uiTestSuiteName : (Bundle.main.bundleIdentifier ?? "")
    }

    private static func flag(_ name: String, in arguments: [String]) -> Bool {
        guard let index = arguments.firstIndex(of: name), arguments.indices.contains(index + 1) else { return false }
        return arguments[index + 1] == "1"
    }
}
