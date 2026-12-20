import SwiftUI

struct KissmarkEmptyState: View {
    let icon: KissmarkLucide
    let title: LocalizedStringKey
    let message: LocalizedStringKey
    var actionTitle: LocalizedStringKey?
    var actionIcon: KissmarkLucide?
    var actionAccessibilityIdentifier: String?
    var action: (() -> Void)?
    @State private var hasEntered = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        VStack(spacing: 0) {
            VStack(spacing: KissmarkMetrics.emptyStateIconTitleGap) {
                KissmarkLucideImage(icon: icon, pointSize: KissmarkMetrics.emptyStateIconSize)
                    .foregroundStyle(.secondary)
                    .modifier(entrance(0))
                Text(title)
                    .font(KissmarkType.font(.title2, weight: .semibold))
                    .modifier(entrance(1))
            }

            Text(message)
                .font(KissmarkType.font(.body))
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)
                .frame(maxWidth: KissmarkMetrics.emptyStateMaxTextWidth)
                .padding(.top, KissmarkMetrics.emptyStateTitleBodyGap)
                .modifier(entrance(2))

            if let actionTitle, let action {
                KissmarkActionButton(
                    title: actionTitle,
                    icon: actionIcon,
                    prominent: true,
                    action: action
                )
                .accessibilityIdentifier(actionAccessibilityIdentifier ?? "")
                .padding(.top, KissmarkMetrics.emptyStateBodyActionGap)
                .modifier(entrance(3))
            }
        }
        .onAppear { hasEntered = true }
    }

    private func entrance(_ index: Int) -> KissmarkEntranceModifier {
        KissmarkEntranceModifier(index: index, hasEntered: hasEntered, reduceMotion: reduceMotion)
    }
}

/// Staggered entrance: rises from `entranceRise` and resolves from `entranceBlur`;
/// Reduce Motion keeps the fade only.
private struct KissmarkEntranceModifier: ViewModifier {
    let index: Int
    let hasEntered: Bool
    let reduceMotion: Bool

    private var isResting: Bool { hasEntered || reduceMotion }

    func body(content: Content) -> some View {
        content
            .opacity(hasEntered ? 1 : 0)
            .offset(y: isResting ? 0 : KissmarkMotion.entranceRise)
            .blur(radius: isResting ? 0 : KissmarkMotion.entranceBlur)
            .animation(KissmarkMotion.entrance(index: index, reduceMotion: reduceMotion), value: hasEntered)
    }
}
