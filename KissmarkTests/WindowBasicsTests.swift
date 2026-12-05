#if os(macOS)
import AppKit
import Foundation
import Testing
@testable import Kissmark

/// Content zoom (⌘+ ⌘- ⌘0), the title bar double click setting, and the sidebar divider reset.
@MainActor
struct WindowBasicsTests {
    private func defaults() -> UserDefaults {
        let name = "kissmark.window-basics.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: name)!
        defaults.removePersistentDomain(forName: name)
        return defaults
    }

    @Test("Zoom walks Safari's steps and stops at 50% and 300%")
    func zoomSteps() {
        #expect(DocumentZoom.levels == [0.5, 0.75, 0.85, 1, 1.15, 1.25, 1.5, 1.75, 2, 2.5, 3])
        #expect(DocumentZoom.target(of: .zoomIn, from: 1) == 1.15)
        #expect(DocumentZoom.target(of: .zoomOut, from: 1) == 0.85)
        #expect(DocumentZoom.target(of: .zoomIn, from: 3) == nil)
        #expect(DocumentZoom.target(of: .zoomOut, from: 0.5) == nil)
        // A level between two steps moves to the neighbouring step, never past it.
        #expect(DocumentZoom.target(of: .zoomIn, from: 1.1) == 1.15)
        #expect(DocumentZoom.target(of: .zoomOut, from: 1.1) == 1)
        #expect(DocumentZoom.clamped(9) == 3)
        #expect(DocumentZoom.clamped(0.1) == 0.5)
    }

    @Test("실제 크기 is disabled at 100% and returns any other level to 100%")
    func actualSizeRule() {
        #expect(DocumentZoom.target(of: .actualSize, from: 1) == nil)
        #expect(DocumentZoom.target(of: .actualSize, from: 1.0004) == nil)
        #expect(DocumentZoom.target(of: .actualSize, from: 2) == 1)
        #expect(DocumentZoom.target(of: .actualSize, from: 0.5) == 1)
    }

    @Test("Zoom is stored, survives a new read, and a no-op leaves the store alone")
    func zoomPersistence() {
        let store = defaults()
        #expect(DocumentZoom.stored(in: store) == 1)
        #expect(!DocumentZoom.perform(.actualSize, defaults: store))
        #expect(store.object(forKey: DocumentZoom.storageKey) == nil)
        #expect(DocumentZoom.perform(.zoomIn, defaults: store))
        #expect(DocumentZoom.perform(.zoomIn, defaults: store))
        #expect(DocumentZoom.stored(in: store) == 1.25)
        for _ in 0..<20 { DocumentZoom.perform(.zoomIn, defaults: store) }
        #expect(DocumentZoom.stored(in: store) == 3)
        #expect(!DocumentZoom.perform(.zoomIn, defaults: store))
        #expect(DocumentZoom.perform(.actualSize, defaults: store))
        #expect(DocumentZoom.stored(in: store) == 1)
        store.set(42.0, forKey: DocumentZoom.storageKey)
        #expect(DocumentZoom.stored(in: store) == 3)
    }

    @Test("⌘= ⌘+ ⇧⌘= zoom in, ⌘- zooms out, ⌘0 resets; other modifiers stay with the editor")
    func zoomKeys() {
        #expect(DocumentZoom.Command(key: "=", flags: .command) == .zoomIn)
        #expect(DocumentZoom.Command(key: "+", flags: [.command, .shift]) == .zoomIn)
        #expect(DocumentZoom.Command(key: "+", flags: .command) == .zoomIn)
        #expect(DocumentZoom.Command(key: "-", flags: .command) == .zoomOut)
        #expect(DocumentZoom.Command(key: "0", flags: .command) == .actualSize)
        // ⌘⌥- (구분선) and ⌘⌥0 (텍스트) belong to the editor.
        #expect(DocumentZoom.Command(key: "-", flags: [.command, .option]) == nil)
        #expect(DocumentZoom.Command(key: "0", flags: [.command, .option]) == nil)
        #expect(DocumentZoom.Command(key: "0", flags: [.command, .control]) == nil)
        #expect(DocumentZoom.Command(key: "=", flags: []) == nil)
    }

    @Test("Title bar double click follows AppleActionOnDoubleClick")
    func titleBarDoubleClickMapping() {
        typealias Action = KissmarkTitleBarDoubleClickAction
        #expect(Action(setting: "Maximize", legacyMinimize: false) == .zoom)
        #expect(Action(setting: "Fill", legacyMinimize: false) == .fill)
        #expect(Action(setting: "Minimize", legacyMinimize: false) == .minimize)
        #expect(Action(setting: "None", legacyMinimize: false) == .doNothing)
        #expect(Action(setting: "Unknown", legacyMinimize: true) == .doNothing)
        #expect(Action(setting: nil, legacyMinimize: false) == .zoom)
        #expect(Action(setting: nil, legacyMinimize: true) == .minimize)
        // The current setting wins over the legacy flag.
        #expect(Action(setting: "Maximize", legacyMinimize: true) == .zoom)

        let store = defaults()
        store.set("Minimize", forKey: "AppleActionOnDoubleClick")
        #expect(Action.current(defaults: store) == .minimize)
    }

    @Test("The divider's double click stores and returns the default sidebar width")
    func dividerResetUsesDefaultWidth() {
        let store = defaults()
        KissmarkWindowChrome.storeSidebarWidth(340, defaults: store)
        let width = KissmarkWindowChrome.resetSidebarWidth(defaults: store)
        #expect(width == KissmarkMetrics.sidebarWidth(idiom: .mac).ideal)
        #expect(KissmarkWindowChrome.storedSidebarWidth(defaults: store) == width)
    }
}
#endif
