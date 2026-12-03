import CoreGraphics
import Testing
@testable import Kissmark

struct KissmarkSidebarPresentationTests {
    @Test func responsiveBreakpointsCompressInTheAgreedOrder() {
        #expect(KissmarkMetrics.minimumWindowWidth < KissmarkMetrics.sidebarAutoCollapseWidth)
        #expect(KissmarkMetrics.sidebarAutoCollapseWidth < KissmarkMetrics.toolbarOverflowWidth)
    }

    @Test func macActionBarFitsWhileTheSidebarIsShown() {
        // A wider-than-window bar shifted the split view sideways: the header
        // separator and the sidebar's rules stopped lining up.
        #expect(KissmarkMetrics.macHeaderMinimumWidth <= KissmarkMetrics.sidebarAutoCollapseWidth)
    }

    @Test func macWideActionBarAddsExactlyThePrimaryButtonsAndTheWideFilenameFloor() {
        let limits = KissmarkMetrics.sidebarWidth(idiom: .mac)
        let added = CGFloat(KissmarkMetrics.macHeaderPrimaryActionCount)
            * (KissmarkMetrics.toolbarButtonSize + KissmarkMetrics.toolbarItemGap)
            + KissmarkMetrics.toolbarTitleMinWidth - KissmarkMetrics.toolbarTitleCompactMinWidth
        for sidebar in [nil, limits.min, limits.ideal, limits.max] as [CGFloat?] {
            #expect(
                KissmarkMetrics.macHeaderWideWidth(sidebarWidth: sidebar)
                    == KissmarkMetrics.macHeaderCollapsedWidth(sidebarWidth: sidebar) + added
            )
        }
        // A hidden sidebar leaves only the two toggles, so even the minimum window fits the collapsed bar.
        #expect(KissmarkMetrics.macHeaderCollapsedWidth(sidebarWidth: nil) <= KissmarkMetrics.minimumWindowWidth)
    }

    @Test func acceptedDesignContractUsesPrototypeABaselines() {
        #expect(KissmarkMetrics.toolbarItemGap == 12)
        #expect(KissmarkMetrics.sidebarInset == 12)
        #expect(KissmarkMetrics.treeIndent == 16)
        #expect(KissmarkMetrics.disclosureGlyphSize == 12)
        #expect(KissmarkMetrics.treeIconSize == 16)
        #expect(KissmarkMetrics.folderControlRadius == 8)
        #expect(KissmarkMetrics.emptyStateIconSize == 32)
        #expect((0.9 ... 1.1).contains(KissmarkMetrics.toolbarPlusOpticalScale))
        #expect((0.9 ... 1.1).contains(KissmarkMetrics.toolbarArchiveOpticalScale))
        #expect((0.9 ... 1.1).contains(KissmarkMetrics.toolbarCloseOpticalScale))
        #expect((0.9 ... 1.1).contains(KissmarkMetrics.toolbarModeOpticalScale))
        #expect(KissmarkMetrics.sidebarWidth(idiom: .mac).max == 360)
        #expect(KissmarkMetrics.sidebarWidth(idiom: .pad).min == 240)
    }

    @Test func widthCollapseRestoresTheUserChoiceWhenWidened() {
        var presentation = KissmarkSidebarPresentation()

        presentation.update(forWindowWidth: KissmarkMetrics.sidebarAutoCollapseWidth - 1)
        #expect(!presentation.isVisible)
        #expect(presentation.userWantsVisible)
        #expect(presentation.isTemporarilyCollapsed)

        presentation.update(forWindowWidth: KissmarkMetrics.sidebarAutoCollapseWidth + 1)
        #expect(presentation.isVisible)
        #expect(presentation.userWantsVisible)
        #expect(!presentation.isTemporarilyCollapsed)
    }

    @Test func userHiddenSidebarStaysHiddenAcrossResize() {
        var presentation = KissmarkSidebarPresentation()
        presentation.toggle()

        #expect(!presentation.isVisible)
        #expect(!presentation.userWantsVisible)

        presentation.update(forWindowWidth: KissmarkMetrics.minimumWindowWidth)
        presentation.update(forWindowWidth: KissmarkMetrics.toolbarOverflowWidth + 1)

        #expect(!presentation.isVisible)
        #expect(!presentation.userWantsVisible)
        #expect(!presentation.isTemporarilyCollapsed)
    }

    @Test func userCanReopenSidebarWhileItIsTemporarilyCollapsed() {
        var presentation = KissmarkSidebarPresentation()
        presentation.update(forWindowWidth: KissmarkMetrics.sidebarAutoCollapseWidth - 1)

        presentation.toggle()

        #expect(presentation.isVisible)
        #expect(presentation.userWantsVisible)
        #expect(!presentation.isTemporarilyCollapsed)
    }
}
