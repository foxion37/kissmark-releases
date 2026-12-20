import SwiftUI

struct KissmarkActionButton: View {
    let title: LocalizedStringKey
    var icon: KissmarkLucide?
    var prominent: Bool = false
    var disabled: Bool = false
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            if let icon {
                Label {
                    Text(title)
                } icon: {
                    KissmarkLucideImage(icon: icon, pointSize: KissmarkMetrics.treeIconSize)
                }
            } else {
                Text(title)
            }
        }
        .modifier(ActionButtonStyleModifier(prominent: prominent))
        .disabled(disabled)
        .kissmarkTapTarget()
    }

    private struct ActionButtonStyleModifier: ViewModifier {
        let prominent: Bool

        func body(content: Content) -> some View {
            if prominent {
                content.buttonStyle(.borderedProminent)
            } else {
                content.buttonStyle(.bordered)
            }
        }
    }
}
