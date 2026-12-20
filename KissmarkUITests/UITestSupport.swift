//
//  UITestSupport.swift
//  KissmarkUITests
//
//  Shared by every UI test class: fast waits and the keyboard layout the key
//  shortcuts need.
//

import XCTest
#if os(macOS)
import Carbon.HIToolbox
#endif

extension XCUIElement {
    /// `waitForExistence` first looks again about a second after the call, even when the
    /// element is already there. Asking once up front keeps the helpers every test goes
    /// through from adding a second each.
    func appears(within timeout: TimeInterval) -> Bool {
        exists || waitForExistence(timeout: timeout)
    }
}

/// Polls `condition` on the main run loop until it holds or `timeout` passes.
/// (`XCTNSPredicateExpectation` only looks about once a second.)
@MainActor
func uiTestPoll(timeout: TimeInterval, interval: TimeInterval = 0.1, _ condition: () -> Bool) -> Bool {
    let deadline = Date().addingTimeInterval(timeout)
    while Date() < deadline {
        if condition() { return true }
        RunLoop.current.run(until: Date().addingTimeInterval(interval))
    }
    return condition()
}

#if os(macOS)
/// XCUITest turns `typeKey("e", modifierFlags: .command)` into a key code through the
/// keyboard layout that is active on the Mac. On the MacBook runner every ⌘-letter
/// shortcut (⌘A ⌘E ⌘F ⌘O ⌘R ⌘W ⇧⌘F ⌃⌘S) did nothing for the first 15 minutes of the
/// run while ⌘, ⌘- ⌘= ⌘0 worked: a layout without Latin letters (한글 두벌식) has no key
/// for "e" but does have one for ",". The tests select an ASCII layout before each
/// launch and put the owner's input source back when the class is done.
@MainActor
enum UITestKeyboard {
    private static var original: TISInputSource?

    /// Selects the ASCII-capable layout (ABC, U.S. …) if another input source is active.
    static func useASCIILayout() {
        guard let current = TISCopyCurrentKeyboardInputSource()?.takeRetainedValue(),
              let ascii = TISCopyCurrentASCIICapableKeyboardLayoutInputSource()?.takeRetainedValue() else {
            return
        }
        let currentID = identifier(of: current)
        let asciiID = identifier(of: ascii)
        guard currentID != asciiID else { return }
        if original == nil { original = current }
        let status = TISSelectInputSource(ascii)
        XCTContext.runActivity(
            named: "Input source \(currentID) → \(asciiID) for key shortcuts (status \(status))"
        ) { _ in }
    }

    /// Puts back the input source that was active before the first `useASCIILayout()`.
    static func restore() {
        guard let source = original else { return }
        original = nil
        TISSelectInputSource(source)
    }

    private static func identifier(of source: TISInputSource) -> String {
        guard let raw = TISGetInputSourceProperty(source, kTISPropertyInputSourceID) else { return "unknown" }
        return Unmanaged<CFString>.fromOpaque(raw).takeUnretainedValue() as String
    }
}
#endif
