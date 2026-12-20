import SwiftUI

/// Plain sidebar show/hide — Lucide `panel-left`, not glass ≫.
struct KissmarkSidebarToggleButton: View {
    let isSidebarVisible: Bool
    let action: () -> Void

    var body: some View {
        KissmarkIconButton(
            title: isSidebarVisible ? "사이드바 숨기기" : "사이드바 보기",
            lucide: .panelLeft,
            opticalScale: KissmarkMetrics.toolbarPanelOpticalScale,
            accessibilityIdentifier: "sidebar-toggle-button",
            action: action
        )
        .accessibilityValue(Text(isSidebarVisible ? "visible" : "hidden"))
    }
}
