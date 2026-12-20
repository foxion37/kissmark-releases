import SwiftUI
#if os(macOS)
import AppKit
#endif

#if os(macOS)
extension View {
    /// Small anchored explanation for an icon-only macOS chrome control, shown after
    /// `KissmarkMotion.hoverHintDelay` in place of the system `.help` tooltip's long
    /// delay. It lives in a borderless, mouse-transparent child window, so the
    /// sidebar lane's clipping, the window edge, and the Document web view cannot
    /// cut it off; it takes no clicks or focus and also explains disabled controls.
    /// VoiceOver keeps reading the control's own accessibility label.
    func kissmarkHoverHint(_ title: Text) -> some View {
        modifier(KissmarkHoverHintModifier(title: title))
    }
}

private struct KissmarkHoverHintModifier: ViewModifier {
    let title: Text
    @Environment(\.chromePalette) private var chromePalette

    func body(content: Content) -> some View {
        content.background(
            KissmarkHoverHintAnchor(label: KissmarkHoverHintLabel(title: title, palette: chromePalette))
        )
    }
}

private struct KissmarkHoverHintLabel: View {
    let title: Text
    let palette: ThemePalette?

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: KissmarkMetrics.hoverHintRadius, style: .continuous)
        title
            .font(KissmarkType.font(.caption))
            .environment(\.locale, KissmarkLocalization.locale)
            .lineLimit(1)
            .fixedSize()
            .foregroundStyle(palette?.chromePrimary ?? Color(nsColor: .labelColor))
            .padding(.horizontal, KissmarkMetrics.hoverHintInlineInset)
            .padding(.vertical, KissmarkMetrics.hoverHintBlockInset)
            .background {
                shape.fill(palette?.chromeElevatedBackground ?? Color(nsColor: .controlBackgroundColor))
            }
            .overlay {
                shape.strokeBorder(
                    palette?.chromeBorder ?? Color(nsColor: .separatorColor),
                    lineWidth: KissmarkMetrics.iconButtonOutlineWidth
                )
            }
            .accessibilityHidden(true)
    }
}

/// Follows the pointer over its control with an `NSTrackingArea` (which fires for
/// disabled controls too) and never takes part in hit testing.
private struct KissmarkHoverHintAnchor: NSViewRepresentable {
    let label: KissmarkHoverHintLabel

    final class AnchorView: NSView {
        var label: KissmarkHoverHintLabel? {
            didSet { KissmarkHoverHintPresenter.shared.refresh(self) }
        }

        override init(frame frameRect: NSRect) {
            super.init(frame: frameRect)
            addTrackingArea(NSTrackingArea(
                rect: .zero,
                options: [.mouseEnteredAndExited, .activeInActiveApp, .inVisibleRect],
                owner: self,
                userInfo: nil
            ))
        }

        required init?(coder: NSCoder) {
            fatalError("init(coder:) is not supported")
        }

        override func hitTest(_ point: NSPoint) -> NSView? { nil }

        override func mouseEntered(with event: NSEvent) {
            KissmarkHoverHintPresenter.shared.hover(self)
        }

        override func mouseExited(with event: NSEvent) {
            KissmarkHoverHintPresenter.shared.unhover(self)
        }

        override func viewWillMove(toWindow newWindow: NSWindow?) {
            super.viewWillMove(toWindow: newWindow)
            if newWindow == nil {
                KissmarkHoverHintPresenter.shared.unhover(self)
            }
        }
    }

    func makeNSView(context: Context) -> AnchorView {
        let view = AnchorView(frame: .zero)
        view.label = label
        return view
    }

    func updateNSView(_ nsView: AnchorView, context: Context) {
        nsView.label = label
    }
}

/// One shared hint window: only one control is hovered at a time. Any click, key,
/// scroll, or app switch hides it until the pointer enters a control again.
private final class KissmarkHoverHintPresenter {
    static let shared = KissmarkHoverHintPresenter()

    private weak var anchor: KissmarkHoverHintAnchor.AnchorView?
    private var pendingShow: Task<Void, Never>?
    private var panel: NSPanel?
    private var hostingView: NSHostingView<KissmarkHoverHintLabel>?
    private var eventMonitor: Any?
    private var resignObserver: NSObjectProtocol?
    /// Whether a hint is shown (the panel stays `isVisible` while it fades out).
    private var isShown = false
    /// Final frame of the shown hint.
    private var shownFrame: NSRect?
    /// Bumped by every show and hide so a finished fade-out never orders out a newer hint.
    private var generation = 0
    /// Uptime when a shown hint closed because the pointer left its control.
    private var warmSince: TimeInterval?

    private var reduceMotion: Bool { NSWorkspace.shared.accessibilityDisplayShouldReduceMotion }

    func hover(_ view: KissmarkHoverHintAnchor.AnchorView) {
        pendingShow?.cancel()
        let isWarm = warmSince.map {
            ProcessInfo.processInfo.systemUptime - $0 < KissmarkMotion.hoverHintWarmWindow
        } ?? false
        warmSince = nil
        anchor = view
        installDismissTriggers()
        // Subsequent hints right after one closed appear at once, without an entrance.
        if isWarm {
            present(view, animated: false)
            return
        }
        hidePanel()
        pendingShow = Task { [weak self, weak view] in
            try? await Task.sleep(for: .seconds(KissmarkMotion.hoverHintDelay))
            guard !Task.isCancelled, let self, let view, self.anchor === view else { return }
            self.present(view, animated: true)
        }
    }

    func unhover(_ view: KissmarkHoverHintAnchor.AnchorView) {
        guard anchor === view else { return }
        let wasShown = isShown
        dismiss()
        if wasShown { warmSince = ProcessInfo.processInfo.systemUptime }
    }

    /// Re-renders a visible hint when its control's title changes (e.g. the sidebar toggle).
    func refresh(_ view: KissmarkHoverHintAnchor.AnchorView) {
        guard anchor === view, isShown else { return }
        present(view, animated: false)
    }

    private func present(_ view: KissmarkHoverHintAnchor.AnchorView, animated: Bool) {
        guard let window = view.window,
              let label = view.label,
              NSEvent.pressedMouseButtons == 0 else { return }
        let panel = self.panel ?? makePanel()
        let hostingView: NSHostingView<KissmarkHoverHintLabel>
        if let existing = self.hostingView {
            existing.rootView = label
            hostingView = existing
        } else {
            hostingView = NSHostingView(rootView: label)
            hostingView.sizingOptions = [.intrinsicContentSize]
            panel.contentView = hostingView
            self.hostingView = hostingView
        }
        panel.appearance = window.effectiveAppearance

        // Below the control, centered; flipped above and clamped to the screen's
        // usable area so it is never cut off at a window or screen edge.
        let size = hostingView.fittingSize
        let anchorRect = window.convertToScreen(view.convert(view.bounds, to: nil))
        let visible = window.screen?.visibleFrame ?? window.frame
        let gap = KissmarkMetrics.hoverHintGap
        var origin = NSPoint(x: anchorRect.midX - size.width / 2, y: anchorRect.minY - gap - size.height)
        // Screen y grows upward: below the control the hint rises from above, flipped
        // above it drops from below; either way it travels away from the control.
        var riseFromControl = KissmarkMotion.entranceRise
        if origin.y < visible.minY {
            origin.y = anchorRect.maxY + gap
            riseFromControl = -KissmarkMotion.entranceRise
        }
        origin.x = min(max(origin.x, visible.minX), visible.maxX - size.width)
        let frame = NSRect(origin: origin, size: size)
        let entersAnimated = animated && !isShown
        // A re-render of the same hint in place must not cut its entrance short.
        let isUnchanged = isShown && shownFrame == frame
        let reduceMotion = self.reduceMotion
        generation += 1
        isShown = true
        shownFrame = frame

        if entersAnimated {
            panel.alphaValue = 0
            panel.setFrame(
                reduceMotion ? frame : frame.offsetBy(dx: 0, dy: riseFromControl),
                display: true
            )
        } else if !isUnchanged {
            // Supersedes a running fade or rise; a plain assignment can lose to the animator.
            NSAnimationContext.runAnimationGroup { context in
                context.duration = 0
                panel.animator().alphaValue = 1
                panel.animator().setFrame(frame, display: true)
            }
        }

        if panel.parent !== window {
            panel.parent?.removeChildWindow(panel)
            window.addChildWindow(panel, ordered: .above)
        } else {
            panel.orderFront(nil)
        }
        panel.invalidateShadow()

        guard entersAnimated else { return }
        NSAnimationContext.runAnimationGroup { context in
            context.duration = reduceMotion ? KissmarkMotion.reducedFadeDuration : KissmarkMotion.quickDuration
            let curve = KissmarkMotion.easeOutControlPoints
            context.timingFunction = CAMediaTimingFunction(controlPoints: curve.0, curve.1, curve.2, curve.3)
            panel.animator().alphaValue = 1
            if !reduceMotion {
                panel.animator().setFrame(frame, display: true)
            }
        }
    }

    private func dismiss() {
        pendingShow?.cancel()
        pendingShow = nil
        anchor = nil
        warmSince = nil
        hidePanel()
        removeDismissTriggers()
    }

    private func hidePanel() {
        guard let panel, isShown else { return }
        isShown = false
        generation += 1
        let hidingGeneration = generation
        NSAnimationContext.runAnimationGroup { context in
            context.duration = reduceMotion ? KissmarkMotion.reducedFadeDuration : KissmarkMotion.quickDuration
            panel.animator().alphaValue = 0
        } completionHandler: {
            MainActor.assumeIsolated {
                KissmarkHoverHintPresenter.shared.finishHiding(hidingGeneration)
            }
        }
    }

    /// Orders the faded-out panel away unless a newer hint took it over during the fade.
    private func finishHiding(_ hidingGeneration: Int) {
        guard hidingGeneration == generation, let panel else { return }
        panel.parent?.removeChildWindow(panel)
        panel.orderOut(nil)
    }

    private func makePanel() -> NSPanel {
        let panel = NSPanel(
            contentRect: .zero,
            styleMask: [.borderless, .nonactivatingPanel],
            backing: .buffered,
            defer: true
        )
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.hasShadow = true
        panel.ignoresMouseEvents = true
        panel.isReleasedWhenClosed = false
        panel.hidesOnDeactivate = true
        panel.animationBehavior = .none
        panel.collectionBehavior = [.transient, .ignoresCycle]
        self.panel = panel
        return panel
    }

    private func installDismissTriggers() {
        if eventMonitor == nil {
            eventMonitor = NSEvent.addLocalMonitorForEvents(
                matching: [.leftMouseDown, .rightMouseDown, .otherMouseDown, .keyDown, .scrollWheel]
            ) { event in
                MainActor.assumeIsolated { KissmarkHoverHintPresenter.shared.dismiss() }
                return event
            }
        }
        if resignObserver == nil {
            resignObserver = NotificationCenter.default.addObserver(
                forName: NSApplication.didResignActiveNotification,
                object: nil,
                queue: .main
            ) { _ in
                MainActor.assumeIsolated { KissmarkHoverHintPresenter.shared.dismiss() }
            }
        }
    }

    private func removeDismissTriggers() {
        if let eventMonitor {
            NSEvent.removeMonitor(eventMonitor)
            self.eventMonitor = nil
        }
        if let resignObserver {
            NotificationCenter.default.removeObserver(resignObserver)
            self.resignObserver = nil
        }
    }
}
#endif
