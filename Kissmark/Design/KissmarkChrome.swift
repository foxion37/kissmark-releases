import SwiftUI
#if os(macOS)
import AppKit
#endif

extension View {
    func kissmarkTapTarget() -> some View {
        #if os(iOS)
        frame(minWidth: KissmarkMetrics.minTapTarget, minHeight: KissmarkMetrics.minTapTarget)
        #else
        self
        #endif
    }

    /// Glass fill for chrome controls (ADR 0024): the outline geometry and state
    /// colors stay, the fill becomes the system Liquid Glass effect on
    /// macOS/iOS 26+ and an ultra-thin material below. The fill carries no
    /// color — hover wash, active outline, and disabled states draw over it.
    @ViewBuilder
    func kissmarkGlass<S: Shape>(in shape: S) -> some View {
        if #available(macOS 26.0, iOS 26.0, *) {
            self.glassEffect(in: shape)
        } else {
            self.background(.ultraThinMaterial, in: shape)
        }
    }
}

enum KissmarkChromeIcon: Equatable {
    /// Lucide asset (shadcn icon set) — preferred for all chrome.
    case lucide(KissmarkLucide)
}

/// Plain chrome button that dips to `pressedScale` while pressed. Disabled buttons
/// and Reduce Motion keep the label still.
struct KissmarkPressButtonStyle: ButtonStyle {
    let pressedScale: CGFloat

    func makeBody(configuration: Configuration) -> some View {
        PressedLabel(configuration: configuration, pressedScale: pressedScale)
    }

    private struct PressedLabel: View {
        let configuration: ButtonStyleConfiguration
        let pressedScale: CGFloat
        @Environment(\.isEnabled) private var isEnabled
        @Environment(\.accessibilityReduceMotion) private var reduceMotion

        private var isDipped: Bool { configuration.isPressed && isEnabled && !reduceMotion }

        var body: some View {
            configuration.label
                .scaleEffect(isDipped ? pressedScale : 1)
                .animation(KissmarkMotion.snappy(reduceMotion: reduceMotion), value: isDipped)
        }
    }
}

/// Overflow popover row: a rounded wash fades in under the hovered row (the tree
/// rows' radius) and the row dips like the FolderControl while pressed.
private struct KissmarkMenuRowButtonStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        Row(configuration: configuration)
    }

    private struct Row: View {
        let configuration: ButtonStyleConfiguration
        @State private var isHovered = false
        @Environment(\.isEnabled) private var isEnabled
        @Environment(\.accessibilityReduceMotion) private var reduceMotion

        private var isDipped: Bool { configuration.isPressed && isEnabled && !reduceMotion }

        var body: some View {
            configuration.label
                .foregroundStyle(isEnabled ? AnyShapeStyle(.primary) : AnyShapeStyle(.tertiary))
                .background {
                    RoundedRectangle(cornerRadius: KissmarkMetrics.treeSelectionRadius, style: .continuous)
                        .fill(Color.primary.opacity(KissmarkMetrics.iconButtonHoverOpacity))
                        .opacity(isHovered && isEnabled ? 1 : 0)
                }
                .scaleEffect(isDipped ? KissmarkMotion.pressedWideScale : 1)
                .onHover { isHovered = $0 }
                .animation(KissmarkMotion.fade(reduceMotion: reduceMotion), value: isHovered)
                .animation(KissmarkMotion.snappy(reduceMotion: reduceMotion), value: isDipped)
        }
    }
}

/// Icon-only toolbar row; collapses to a single `>` control when narrow. On macOS at
/// wide widths (`showsPrimaryOnly`) the `primary` items stay in the bar and only the
/// rest sits behind `>`.
struct KissmarkToolbarCluster: View {
    struct Item: Identifiable {
        let id: String
        let title: LocalizedStringKey
        let icon: KissmarkChromeIcon
        var active: Bool = false
        var disabled: Bool = false
        var opticalScale: CGFloat = 1
        var accessibilityIdentifier: String?
        var accessibilityValue: String?
        /// Stays visible in the bar when there is room (macOS wide layout).
        var primary: Bool = false
        let action: () -> Void
    }

    let items: [Item]
    var collapsesOverflow: Bool = false
    var showsPrimaryOnly: Bool = false
    @State private var isOverflowPresented = false

    var body: some View {
        Group {
            if collapsesOverflow {
                overflowControl(items)
            } else if showsPrimaryOnly {
                HStack(spacing: KissmarkMetrics.toolbarItemGap) {
                    ForEach(items.filter(\.primary)) { toolbarButton($0) }
                    overflowControl(items.filter { !$0.primary })
                }
            } else {
                iconRow
            }
        }
        // Pull the whole action package in from the trailing window edge.
        .padding(.trailing, KissmarkMetrics.toolbarActionsTrailingInset)
    }

    private var iconRow: some View {
        HStack(spacing: KissmarkMetrics.toolbarItemGap) {
            ForEach(items) { item in
                toolbarButton(item)
            }
        }
    }

    /// The given items behind one rotating `>` button (all of them when narrow, the
    /// non-primary rest when wide). Toggles that are on (코드 보기, 변경 표시, 고정, 수정 중)
    /// carry a trailing check, since their outlined icons are not on screen.
    private func overflowControl(_ overflowItems: [Item]) -> some View {
        KissmarkIconButton(
            title: "더보기",
            lucide: .chevronRight,
            opticalScale: KissmarkMetrics.toolbarChevronOpticalScale,
            rotation: .degrees(isOverflowPresented ? 90 : 0),
            accessibilityIdentifier: "toolbar-overflow-menu"
        ) {
            isOverflowPresented.toggle()
        }
        .accessibilityValue(Text(isOverflowPresented ? "expanded" : "collapsed"))
        .popover(isPresented: $isOverflowPresented, arrowEdge: .top) {
            VStack(alignment: .leading, spacing: 2) {
                ForEach(overflowItems) { item in
                    Button {
                        item.action()
                        isOverflowPresented = false
                    } label: {
                        HStack(spacing: KissmarkMetrics.iconLabelGap) {
                            Label {
                                Text(item.title)
                            } icon: {
                                if case .lucide(let lucide) = item.icon {
                                    KissmarkLucideImage(icon: lucide, pointSize: 15)
                                }
                            }
                            Spacer(minLength: 0)
                            if item.active {
                                KissmarkLucideImage(icon: .check, pointSize: 15)
                                    .foregroundStyle(.tint)
                                    .accessibilityHidden(true)
                            }
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(.horizontal, 10)
                        .padding(.vertical, 6)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(KissmarkMenuRowButtonStyle())
                    .disabled(item.disabled)
                    .accessibilityValue(Text(item.active ? "on" : "off"))
                    // Same identifier as the bar button: an item is in the bar or behind `>`, never both.
                    .accessibilityIdentifier(item.accessibilityIdentifier ?? item.id)
                }
            }
            .padding(6)
            .frame(minWidth: KissmarkMetrics.toolbarOverflowPopoverMinWidth)
        }
    }

    @ViewBuilder
    private func toolbarButton(_ item: Item) -> some View {
        let button = KissmarkIconButton(
            title: item.title,
            icon: item.icon,
            disabled: item.disabled,
            active: item.active,
            opticalScale: item.opticalScale,
            accessibilityIdentifier: item.accessibilityIdentifier ?? item.id,
            action: item.action
        )

        if let value = item.accessibilityValue {
            button.accessibilityValue(Text(value))
        } else {
            button
        }
    }
}
