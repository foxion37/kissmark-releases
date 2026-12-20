import SwiftUI

/// Control that names the current root Folder and switches it: a glass fill under
/// the one 1pt outline (ADR 0024). A single-file workspace offers separate actions
/// for granting the Document's parent and choosing another Folder. Sits in the
/// action bar's sidebar lane (macOS) and the sidebar header (iOS).
struct KissmarkFolderControl: View {
    let folderName: String
    var isSingleFileWorkspace: Bool = false
    let action: () -> Void
    let openParentFolder: () -> Void

    private var actionTitle: LocalizedStringKey {
        isSingleFileWorkspace ? "폴더 열기" : "폴더 선택"
    }

    @State private var isHovered = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.chromePalette) private var chromePalette
    /// 폴더 아이콘과 스위치 꺽쇠는 라벨과 같은 잉크 색으로 그린다. 흐린
    /// muted 색은 유리 채움 위에서 잘 보이지 않는다.
    private var inkColor: Color { chromePalette?.chromePrimary ?? .primary }

    var body: some View {
        Group {
            if isSingleFileWorkspace {
                // AppKit flattens Menu labels, so keep the chrome outside its hit target.
                controlLabel
                    .accessibilityHidden(true)
                    .overlay {
                        Menu {
                            Button("현재 문서의 폴더 열기…", action: openParentFolder)
                                .accessibilityIdentifier("open-document-folder")
                            Button("다른 폴더 열기…", action: action)
                                .accessibilityIdentifier("choose-another-folder")
                        } label: {
                            Color.clear
                        }
                        #if os(macOS)
                        .menuStyle(.borderlessButton)
                        .menuIndicator(.hidden)
                        #endif
                        // The Menu is the control's only accessibility element here (its
                        // drawn label is hidden above); on macOS 27 the label set on the
                        // enclosing Group no longer reached it and the menu button was unnamed.
                        .accessibilityLabel(Text(actionTitle))
                        .accessibilityValue(Text(folderName))
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                    }
            } else {
                Button(action: action) {
                    controlLabel
                }
            }
        }
        .buttonStyle(KissmarkPressButtonStyle(pressedScale: KissmarkMotion.pressedWideScale))
        .onHover { isHovered = $0 }
        .kissmarkTapTarget()
        #if os(macOS)
        .kissmarkHoverHint(Text(actionTitle))
        #else
        .help(Text(actionTitle))
        #endif
        .accessibilityLabel(Text(actionTitle))
        .accessibilityValue(Text(folderName))
        .accessibilityIdentifier("choose-folder-button")
    }

    private var controlLabel: some View {
        HStack(spacing: KissmarkMetrics.iconLabelGap) {
            KissmarkLucideImage(
                icon: .folderOpen,
                pointSize: KissmarkMetrics.folderControlIconSize
            )
            .foregroundStyle(inkColor)

            if isSingleFileWorkspace {
                Text(actionTitle)
                    .font(KissmarkType.font(.body, weight: KissmarkType.controlWeight))
                    .lineLimit(1)
            } else {
                Text(folderName)
                    .font(KissmarkType.font(.body, weight: KissmarkType.controlWeight))
                    .lineLimit(1)
                    .truncationMode(.tail)
            }

            Spacer(minLength: 0)

            KissmarkLucideImage(
                icon: .chevronsUpDown,
                pointSize: KissmarkMetrics.folderControlSwitchIconSize
            )
            .foregroundStyle(inkColor)
        }
        .padding(.horizontal, KissmarkMetrics.folderControlInlineInset)
        .frame(maxWidth: .infinity, alignment: .leading)
        .frame(height: KissmarkMetrics.folderControlHeight)
        .contentShape(Rectangle())
        .kissmarkGlass(in: Capsule())
        .overlay {
            Capsule().fill(inkColor.opacity(isHovered ? KissmarkMetrics.iconButtonHoverOpacity : 0))
        }
        .overlay {
            Capsule()
            .strokeBorder(
                Color.secondary.opacity(isHovered
                    ? KissmarkMetrics.iconButtonHoverOutlineOpacity
                    : KissmarkMetrics.iconButtonOutlineOpacity),
                lineWidth: KissmarkMetrics.iconButtonOutlineWidth
            )
        }
        .animation(KissmarkMotion.fade(reduceMotion: reduceMotion), value: isHovered)
    }
}
