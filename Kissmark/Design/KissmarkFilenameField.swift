import SwiftUI

/// Filename field; locked in Read Mode, renamable in Edit Mode.
struct KissmarkFilenameField: View {
    @Binding var text: String
    var isFocused: FocusState<Bool>.Binding
    var isEditable: Bool = true
    var minWidth: CGFloat = KissmarkMetrics.toolbarTitleMinWidth
    let onSubmit: () -> Void
    @Environment(\.chromePalette) private var chromePalette

    var body: some View {
        Group {
            if isEditable {
                TextField("파일 이름", text: $text)
                    .textFieldStyle(.plain)
                    .font(KissmarkType.font(.title3, weight: KissmarkType.chromeTitleWeight))
                    .lineLimit(1)
                    .focused(isFocused)
                    .onSubmit(onSubmit)
                    .accessibilityIdentifier("document-title-field")
                    .help(Text("문서 이름 바꾸기"))
            } else {
                Text(text.isEmpty ? String.kissmarkLocalized("제목 없음") : text)
                    .font(KissmarkType.font(.title3, weight: KissmarkType.chromeTitleWeight))
                    .lineLimit(1)
                    .truncationMode(.middle)
                    .accessibilityIdentifier("document-title-field")
                    .help(Text("수정을 눌러 이름을 바꾸세요"))
            }
        }
        .frame(
            minWidth: minWidth,
            idealWidth: 280,
            maxWidth: 480,
            alignment: .leading
        )
        .layoutPriority(1)
        .foregroundStyle(chromePalette?.chromePrimary ?? .primary)
    }
}
