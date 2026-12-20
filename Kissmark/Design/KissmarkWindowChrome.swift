import SwiftUI
#if os(macOS)
import AppKit
#endif

enum KissmarkWindowChrome {
    /// Identifier of the macOS Settings window scene. The app uses a plain
    /// `Window(id:)` scene (SwiftUI's `Settings` scene cannot keep a user-resized
    /// geometry) and ⌘, is wired through `.appSettings`.
    static let settingsWindowID = "kissmark-settings"

    /// Storage key for the user's macOS sidebar width. The split view owns writes;
    /// the launch window size reads it.
    static let sidebarWidthKey = "kissmark.folder-browser-shell.sidebar-width"

    static func storedSidebarWidth(defaults: UserDefaults = KissmarkDefaults.app) -> CGFloat? {
        guard let value = defaults.object(forKey: sidebarWidthKey) as? NSNumber else { return nil }
        return CGFloat(value.doubleValue)
    }

    static func storeSidebarWidth(_ width: CGFloat, defaults: UserDefaults = KissmarkDefaults.app) {
        defaults.set(Double(width), forKey: sidebarWidthKey)
    }

    /// The divider's double click: back to the default width a new window uses.
    @discardableResult
    static func resetSidebarWidth(defaults: UserDefaults = KissmarkDefaults.app) -> CGFloat {
        let width = KissmarkMetrics.sidebarWidth(idiom: .mac).ideal
        storeSidebarWidth(width, defaults: defaults)
        return width
    }

    /// Content width that fits the Document reading column:
    /// sidebar + separator + (measure + 2 × horizontal padding) × text scale, plus the
    /// column slack on both sides so the Edit-Mode block handle stays on screen.
    static func defaultContentWidth(
        sidebarWidth: CGFloat,
        textScale: Double,
        measure: CGFloat = KissmarkMetrics.defaultDocumentMeasure,
        horizontalPadding: CGFloat = KissmarkMetrics.defaultDocumentHorizontalPadding,
        columnSlack: CGFloat = KissmarkMetrics.documentColumnSlack
    ) -> CGFloat {
        let scale = CGFloat(textScale)
        return sidebarWidth
            + KissmarkMetrics.sidebarDividerWidth
            + (measure + 2 * horizontalPadding) * scale
            + 2 * columnSlack
    }

    /// Keeps a launch size inside the screen's usable area without dropping below the
    /// window minimum. The usable area wins when even the minimum does not fit there.
    static func clampedContentSize(
        _ size: CGSize,
        to visibleFrame: CGSize,
        minimum: CGSize
    ) -> CGSize {
        CGSize(
            width: min(max(size.width, minimum.width), max(minimum.width, visibleFrame.width)),
            height: min(max(size.height, minimum.height), max(minimum.height, visibleFrame.height))
        )
    }

    #if os(macOS)
    /// Content size the main window opens with: the stored sidebar width and text size
    /// decide the Document column, and the screen's usable area caps the result.
    @MainActor
    static func launchContentSize(
        defaults: UserDefaults = KissmarkDefaults.app,
        visibleFrame: CGSize? = NSScreen.main?.visibleFrame.size
    ) -> CGSize {
        let storedWidth = storedSidebarWidth(defaults: defaults)
            ?? KissmarkMetrics.sidebarWidth(idiom: .mac).ideal
        let sidebar = KissmarkMetrics.clampedSidebarWidth(storedWidth, idiom: .mac)
        let storedID = defaults.string(forKey: KissmarkTextSize.storageKey)
        let scale = storedID.flatMap(KissmarkTextSize.init(rawValue:))?.scale
            ?? KissmarkTextSize.medium.scale
        // A 장폭 override replaces the default measure, same as the CSS.
        let measure = KissmarkMetrics.documentMeasure(
            DesignOverrides.decode(defaults.string(forKey: DesignOverrides.storageKey) ?? "")
        )
        let size = CGSize(
            width: defaultContentWidth(sidebarWidth: sidebar, textScale: scale, measure: measure),
            height: KissmarkMetrics.defaultWindowContentHeight
        )
        guard let visibleFrame else { return size }
        return clampedContentSize(size, to: visibleFrame, minimum: minimumContentSize)
    }
    #endif

    #if os(macOS)
    @MainActor
    static var minimumContentSize: NSSize {
        NSWindow.contentRect(
            forFrameRect: NSRect(
                x: 0,
                y: 0,
                width: KissmarkMetrics.minimumWindowWidth,
                height: KissmarkMetrics.minimumWindowHeight
            ),
            styleMask: [.titled, .closable, .miniaturizable, .resizable]
        )
        .size
    }

    /// The SwiftUI `Settings` scene ignores `windowResizability` and comes up as a
    /// size-to-fit window without `.resizable`, so the user cannot resize Settings
    /// and a tab switch re-fits the window. Add the missing flag and a content
    /// minimum once, leaving the current size and position untouched.
    static func makeSettingsWindowResizable(_ window: NSWindow) {
        window.styleMask.insert(.resizable)
        window.contentMinSize = KissmarkMetrics.settingsMinimumSize
        // A finite content maximum is what pinned the window at its ideal size.
        let unbounded = NSSize(width: 100_000, height: 100_000)
        window.contentMaxSize = unbounded
        window.maxSize = unbounded
        // Grouped Form은 무한 제안에서 전체 콘텐츠 높이를 최소 크기로 보고하므로,
        // 화면 전체로 열린 설정 창을 첫 표현 시 1회 기본 크기로 되돌린다. 사용자가
        // 이후 키운 창은 이 경로를 이미 지났기 때문에 그대로 둔다.
        if let screen = window.screen ?? NSScreen.main {
            let visible = screen.visibleFrame
            if window.frame.width >= visible.width - 1 || window.frame.height >= visible.height - 1 {
                window.setContentSize(KissmarkMetrics.settingsDefaultSize)
                window.center()
            }
        }
    }
    #endif
}

/// How a macOS window's native title bar is painted: the system look under 시스템,
/// otherwise the chosen theme's window background (ADR 0021).
enum KissmarkTitleBarStyle: Equatable {
    case system
    case themed(backgroundHex: String)

    init(palette: ThemePalette?) {
        self = palette.map { .themed(backgroundHex: $0.bg) } ?? .system
    }
}

#if os(macOS)
/// Carries the title bar tint in a tiny background so that switching between a theme
/// and 시스템 changes only this view, never the identity of the content it sits behind.
/// Without a tint the native title bar is untouched.
private struct KissmarkTitleBarTint: View {
    let palette: ThemePalette?

    var body: some View {
        switch KissmarkTitleBarStyle(palette: palette) {
        case .themed(let backgroundHex):
            Color.clear
                .toolbarBackground(Color(kissmarkHex: backgroundHex) ?? .clear, for: .windowToolbar)
                .toolbarBackground(.visible, for: .windowToolbar)
        case .system:
            Color.clear
        }
    }
}

extension View {
    /// Paints the native title bar with the chrome palette's window background, the
    /// same color as the action bar. 시스템 (`nil`) leaves the native title bar as is.
    func kissmarkTitleBarBackground(_ palette: ThemePalette?) -> some View {
        background(KissmarkTitleBarTint(palette: palette))
    }
}

/// What a double click on a window's title bar does: System Settings › Desktop & Dock ›
/// "Double-click a window's title bar to" (`AppleActionOnDoubleClick`, global domain).
enum KissmarkTitleBarDoubleClickAction: Equatable {
    case zoom, fill, minimize, doNothing

    /// `Maximize` is how the setting stores Zoom. An unset key zooms, unless the
    /// older `AppleMiniaturizeOnDoubleClick` asks for Minimize.
    init(setting: String?, legacyMinimize: Bool) {
        switch setting {
        case "Maximize": self = .zoom
        case "Fill": self = .fill
        case "Minimize": self = .minimize
        case nil: self = legacyMinimize ? .minimize : .zoom
        default: self = .doNothing
        }
    }

    static func current(defaults: UserDefaults = .standard) -> Self {
        Self(
            setting: defaults.string(forKey: "AppleActionOnDoubleClick"),
            legacyMinimize: defaults.bool(forKey: "AppleMiniaturizeOnDoubleClick")
        )
    }

    @MainActor
    func perform(on window: NSWindow) {
        guard !window.styleMask.contains(.fullScreen) else { return }
        switch self {
        case .zoom:
            window.zoom(nil)
        case .fill:
            // 채우기 has no public API; it is the action the native title bar sends.
            let fill = Selector(("_zoomFill:"))
            if window.responds(to: fill) { window.perform(fill, with: nil) } else { window.zoom(nil) }
        case .minimize:
            window.miniaturize(nil)
        case .doNothing:
            break
        }
    }
}

/// Backing for chrome under the native title bar (the action bar): a double click on
/// its empty area does what the title bar's would. Controls on top keep their clicks.
struct KissmarkTitleBarDoubleClickArea: NSViewRepresentable {
    final class AreaView: NSView {
        override func mouseDown(with event: NSEvent) {
            guard event.clickCount == 2, let window else { return super.mouseDown(with: event) }
            KissmarkTitleBarDoubleClickAction.current().perform(on: window)
        }
    }

    func makeNSView(context: Context) -> AreaView { AreaView() }
    func updateNSView(_ nsView: AreaView, context: Context) {}
}

/// Attaches the Settings-window fix to its hosting `NSWindow` exactly once per
/// window, as soon as the view is in the hierarchy.
struct KissmarkSettingsWindowConfigurator: NSViewRepresentable {
    final class Coordinator {
        weak var appliedWindow: NSWindow?
    }

    private final class ProbeView: NSView {
        var onWindow: (@MainActor (NSWindow) -> Void)?

        override func viewDidMoveToWindow() {
            super.viewDidMoveToWindow()
            if let window { onWindow?(window) }
        }
    }

    func makeCoordinator() -> Coordinator { Coordinator() }

    func makeNSView(context: Context) -> NSView {
        let view = ProbeView(frame: .zero)
        view.onWindow = Self.applier(context.coordinator)
        return view
    }

    func updateNSView(_ nsView: NSView, context: Context) {
        guard let window = nsView.window else { return }
        Self.applier(context.coordinator)(window)
    }

    private static func applier(_ coordinator: Coordinator) -> @MainActor (NSWindow) -> Void {
        { window in
            guard coordinator.appliedWindow !== window else { return }
            coordinator.appliedWindow = window
            KissmarkWindowChrome.makeSettingsWindowResizable(window)
        }
    }
}
#endif
