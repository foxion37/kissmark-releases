import SwiftUI
import UniformTypeIdentifiers
#if os(macOS)
import AppKit
#endif

/// Draft and discard confirmations, 보관 폴더 picker, error alert, and notice — shared by every platform layout.
struct FolderBrowserDialogs: ViewModifier {
    @Bindable var workspace: FolderBrowserWorkspace

    func body(content: Content) -> some View {
        content
            .confirmationDialog(
                "새 문서를 저장할까요?",
                isPresented: Binding(
                    get: { workspace.pendingConfirmation == .saveDraft },
                    // Only hides the prompt: SwiftUI may dismiss before running the
                    // chosen button, which still needs the parked action.
                    set: { if !$0 { workspace.dismissDraftPrompt() } }
                ),
                titleVisibility: .visible
            ) {
                Button("저장") { workspace.saveDraftAndContinue() }
                Button("저장 안 함", role: .destructive) { workspace.discardDraftAndContinue() }
                Button("취소", role: .cancel) { workspace.cancelConfirmation() }
            } message: {
                Text("저장하지 않으면 새 문서의 내용이 사라집니다.")
            }
            #if os(macOS)
            // Not `fileImporter`: `AppRootView` already carries one, and on macOS 26 the
            // inner of two nested importers never shows its panel.
            .onChange(of: workspace.isArchiveFolderPickerPresented) { _, isPresented in
                if isPresented { presentArchiveFolderPanel() }
            }
            #else
            .fileImporter(
                isPresented: $workspace.isArchiveFolderPickerPresented,
                allowedContentTypes: [.folder],
                allowsMultipleSelection: false,
                onCompletion: { workspace.chooseArchiveFolder($0) },
                onCancellation: { workspace.archiveRequest = nil }
            )
            #endif
            .confirmationDialog(
                "저장하지 않은 변경을 버릴까요?",
                isPresented: Binding(
                    get: { workspace.pendingConfirmation == .discardChanges },
                    set: { if !$0 { workspace.cancelConfirmation() } }
                ),
                titleVisibility: .visible
            ) {
                Button("계속 편집", role: .cancel) { workspace.cancelConfirmation() }
                Button("변경 버리기", role: .destructive) { workspace.confirmDiscard() }
            }
            .alert(
                "작업을 완료하지 못했습니다",
                isPresented: Binding(
                    get: { workspace.errorMessage != nil },
                    set: { if !$0 { workspace.dismissError() } }
                )
            ) {
                Button("확인", role: .cancel) { workspace.dismissError() }
            } message: {
                Text(workspace.errorMessage ?? "")
            }
            .alert(
                workspace.notice?.title ?? "",
                isPresented: Binding(
                    get: { workspace.notice != nil },
                    set: { if !$0 { workspace.dismissNotice() } }
                )
            ) {
                Button("확인", role: .cancel) { workspace.dismissNotice() }
            } message: {
                Text(workspace.notice?.message ?? "")
            }
    }

    #if os(macOS)
    private func presentArchiveFolderPanel() {
        let panel = NSOpenPanel()
        panel.canChooseDirectories = true
        panel.canChooseFiles = false
        panel.allowsMultipleSelection = false
        panel.canCreateDirectories = true
        let finish: (NSApplication.ModalResponse) -> Void = { response in
            Task { @MainActor in
                workspace.isArchiveFolderPickerPresented = false
                guard response == .OK, let url = panel.url else {
                    workspace.archiveRequest = nil
                    return
                }
                workspace.chooseArchiveFolder(.success([url]))
                if !workspace.hasStarted { showOutcomeWithoutView() }
            }
        }
        // A sheet keeps the Document from being switched while the folder is picked. The main
        // window, not the key one: that can be the overflow popover 보관 was clicked in.
        if let window = NSApp.mainWindow {
            panel.beginSheetModal(for: window, completionHandler: finish)
        } else {
            panel.begin(completionHandler: finish)
        }
    }

    /// Another Folder opened behind the panel replaced this view, so its alerts can no longer show.
    private func showOutcomeWithoutView() {
        let alert = NSAlert()
        alert.messageText = workspace.notice?.title ?? String.kissmarkLocalized("작업을 완료하지 못했습니다")
        alert.informativeText = workspace.notice?.message ?? workspace.errorMessage ?? ""
        alert.runModal()
    }
    #endif
}
