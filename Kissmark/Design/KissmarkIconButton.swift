import SwiftUI

/// Icon-first chrome control with localized accessibility label.
struct KissmarkIconButton: View {
    let title: LocalizedStringKey
    let icon: KissmarkChromeIcon
    var disabled: Bool = false
    var active: Bool = false
    /// Per-glyph optical scale (plus reads small; × / archive read large).
    var opticalScale: CGFloat = 1
    var rotation: Angle = .zero
    var accessibilityIdentifier: String?
    let action: () -> Void
    @State private var isHovered = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.chromePalette) private var chromePalette

    private var inkColor: Color { chromePalette?.chromePrimary ?? .primary }
    private var outlineColor: Color { chromePalette?.chromeMuted ?? .secondary }

    init(
        title: LocalizedStringKey,
        lucide: KissmarkLucide,
        disabled: Bool = false,
        active: Bool = false,
        opticalScale: CGFloat = 1,
        rotation: Angle = .zero,
        accessibilityIdentifier: String? = nil,
        action: @escaping () -> Void
    ) {
        self.title = title
        self.icon = .lucide(lucide)
        self.disabled = disabled
        self.active = active
        self.opticalScale = opticalScale
        self.rotation = rotation
        self.accessibilityIdentifier = accessibilityIdentifier
        self.action = action
    }

    init(
        title: LocalizedStringKey,
        icon: KissmarkChromeIcon,
        disabled: Bool = false,
        active: Bool = false,
        opticalScale: CGFloat = 1,
        rotation: Angle = .zero,
        accessibilityIdentifier: String? = nil,
        action: @escaping () -> Void
    ) {
        self.title = title
        self.icon = icon
        self.disabled = disabled
        self.active = active
        self.opticalScale = opticalScale
        self.rotation = rotation
        self.accessibilityIdentifier = accessibilityIdentifier
        self.action = action
    }

    var body: some View {
        Button(action: action) {
            ZStack {
                Circle()
                    .strokeBorder(
                        disabled ? AnyShapeStyle(.tertiary) :
                            AnyShapeStyle(active ? Color.accentColor : outlineColor.opacity(isHovered
                                ? KissmarkMetrics.iconButtonHoverOutlineOpacity
                                : KissmarkMetrics.iconButtonOutlineOpacity)),
                        lineWidth: KissmarkMetrics.iconButtonOutlineWidth
                    )
                Circle()
                    .fill(isHovered && !disabled ? inkColor.opacity(KissmarkMetrics.iconButtonHoverOpacity) : .clear)
                if case .lucide(let lucide) = icon {
                    KissmarkLucideImage(
                        icon: lucide,
                        pointSize: KissmarkMetrics.toolbarIconPointSize,
                        opticalScale: opticalScale
                    )
                    .foregroundStyle(disabled ? AnyShapeStyle(.tertiary) : AnyShapeStyle(active ? Color.accentColor : inkColor))
                    .rotationEffect(reduceMotion ? .zero : rotation)
                    .animation(KissmarkMotion.spring(reduceMotion: reduceMotion), value: rotation)
                }
            }
            .frame(width: KissmarkMetrics.toolbarButtonSize, height: KissmarkMetrics.toolbarButtonSize)
            .kissmarkGlass(in: Circle())
            .contentShape(Circle())
            .animation(KissmarkMotion.fade(reduceMotion: reduceMotion), value: isHovered)
            .animation(KissmarkMotion.snappy(reduceMotion: reduceMotion), value: active)
        }
        .buttonStyle(KissmarkPressButtonStyle(pressedScale: KissmarkMotion.pressedScale))
        .disabled(disabled)
        .onHover { isHovered = $0 && !disabled }
        .kissmarkTapTarget()
        .contentShape(Rectangle())
        .accessibilityLabel(Text(title))
        .accessibilityIdentifier(accessibilityIdentifier ?? "")
        #if os(macOS)
        .kissmarkHoverHint(Text(title))
        #else
        .help(Text(title))
        #endif
    }
}
