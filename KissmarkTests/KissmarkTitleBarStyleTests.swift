import SwiftUI
import Testing
@testable import Kissmark

struct KissmarkTitleBarStyleTests {
    @Test func systemThemeKeepsTheNativeTitleBar() {
        let system = DocumentTheme.system.palette(for: .dark)
        #expect(KissmarkTitleBarStyle(palette: system) == .system)
    }

    @Test(arguments: [ColorScheme.light, .dark])
    func themedTitleBarUsesTheActionBarBackground(scheme: ColorScheme) throws {
        let palette = try #require(DocumentTheme.nord.palette(for: scheme))
        #expect(KissmarkTitleBarStyle(palette: palette) == .themed(backgroundHex: palette.bg))
    }

    @Test func appearanceSwitchChangesTheTitleBarBackground() throws {
        let light = KissmarkTitleBarStyle(palette: DocumentTheme.catppuccinLatte.palette(for: .light))
        let dark = KissmarkTitleBarStyle(palette: DocumentTheme.catppuccinLatte.palette(for: .dark))
        #expect(light == .themed(backgroundHex: "#EFF1F5"))
        #expect(dark == .themed(backgroundHex: "#1E1E2E"))
    }
}
