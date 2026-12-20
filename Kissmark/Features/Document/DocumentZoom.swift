import Foundation
#if os(macOS)
import AppKit
#endif

/// App-wide content zoom of the Document surface (보기 › 실제 크기 · 확대 · 축소, Safari's
/// page zoom): one level for every window, kept across launches, applied as the
/// WKWebView `pageZoom` so the whole rendered Document scales and reflows.
/// Independent of 글자 크기, which stays a reading preference in Settings.
enum DocumentZoom {
    static let storageKey = "kissmark.documentZoom"
    static let actualSize = 1.0
    static var levels: [Double] { KissmarkMetrics.documentZoomLevels }

    enum Command: Equatable {
        case zoomIn, zoomOut, actualSize
    }

    /// A stored value outside the steps is clamped into their range.
    static func clamped(_ zoom: Double) -> Double {
        min(max(zoom, levels[0]), levels[levels.count - 1])
    }

    static func isActualSize(_ zoom: Double) -> Bool { abs(zoom - actualSize) < tolerance }

    /// The level `command` leads to, or `nil` when it does nothing (at a bound, or
    /// 실제 크기 at 100%). A level between two steps moves to the next step.
    static func target(of command: Command, from zoom: Double) -> Double? {
        switch command {
        case .zoomIn: levels.first { $0 > zoom + tolerance }
        case .zoomOut: levels.last { $0 < zoom - tolerance }
        case .actualSize: isActualSize(zoom) ? nil : actualSize
        }
    }

    static func stored(in defaults: UserDefaults = KissmarkDefaults.app) -> Double {
        clamped(defaults.object(forKey: storageKey) as? Double ?? actualSize)
    }

    /// Applies `command` to the stored level; `false` when it does nothing.
    @discardableResult
    static func perform(_ command: Command, defaults: UserDefaults = KissmarkDefaults.app) -> Bool {
        guard let next = target(of: command, from: stored(in: defaults)) else { return false }
        defaults.set(next, forKey: storageKey)
        return true
    }

    private static let tolerance = 0.001
}

#if os(macOS)
extension DocumentZoom.Command {
    /// ⌘= or ⌘+ (⇧⌘= on a US layout), ⌘-, ⌘0. `key` is the event's
    /// `charactersIgnoringModifiers`; any Control or Option leaves the key alone.
    init?(key: String?, flags: NSEvent.ModifierFlags) {
        let flags = flags.intersection([.command, .shift, .control, .option])
        switch key {
        case "=" where flags == .command, "+" where flags == .command,
             "=" where flags == [.command, .shift], "+" where flags == [.command, .shift]:
            self = .zoomIn
        case "-" where flags == .command:
            self = .zoomOut
        case "0" where flags == .command:
            self = .actualSize
        default:
            return nil
        }
    }
}
#endif
