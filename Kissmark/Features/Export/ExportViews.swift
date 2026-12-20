#if os(macOS)
import AppKit
import Observation
import SwiftUI

// MARK: - File menu

/// 파일 › 내보내기: PDF, Word, PowerPoint, 한글, then Google 드라이브 and Notion.
struct KissmarkExportCommands: View {
    @FocusedValue(\.documentWorkspace) private var workspace: FolderBrowserWorkspace?

    var body: some View {
        Menu(String.kissmarkLocalized("내보내기")) {
            ForEach(ExportFileFormat.allCases) { format in
                Button(format.menuTitle) { [workspace] in
                    guard let workspace else { return }
                    DocumentExportAction.exportFile(format, from: workspace)
                }
            }
            Divider()
            Button(String.kissmarkLocalized("Google 드라이브…")) { [workspace] in
                guard let workspace else { return }
                DocumentExportAction.exportToCloud(.googleDrive, from: workspace)
            }
            Button(String.kissmarkLocalized("Notion…")) { [workspace] in
                guard let workspace else { return }
                DocumentExportAction.exportToCloud(.notion, from: workspace)
            }
        }
        .disabled(workspace?.session == nil)
    }
}

/// Exports the open Document's current text (unsaved edits included). Nothing
/// is written back to the Document or its Folder.
@MainActor
enum DocumentExportAction {
    static func exportFile(_ format: ExportFileFormat, from workspace: FolderBrowserWorkspace) {
        guard let session = workspace.session else { return }
        let markdown = session.text
        let title = session.title
        Task { @MainActor in
            do {
                _ = try await ExportEngine.shared.export(format, markdown: markdown, title: title)
            } catch {
                showError(error)
            }
        }
    }

    static func exportToCloud(_ destination: CloudExportModel.Destination, from workspace: FolderBrowserWorkspace) {
        guard let session = workspace.session else { return }
        let model = CloudExportModel(destination: destination, markdown: session.text, title: session.title)
        let host = NSHostingController(rootView: CloudExportView(model: model))
        let sheet = NSWindow(contentViewController: host)
        sheet.isReleasedWhenClosed = false
        sheet.title = destination.title
        // The closure keeps the window alive until it closes, then lets it go.
        model.close = { [weak model] in
            if let parent = sheet.sheetParent { parent.endSheet(sheet) } else { sheet.close() }
            model?.close = {}
        }
        if let parent = NSApp.keyWindow ?? NSApp.mainWindow {
            parent.beginSheet(sheet)
        } else {
            sheet.center()
            sheet.makeKeyAndOrderFront(nil)
        }
    }

    static func showError(_ error: Error) {
        let alert = NSAlert()
        alert.alertStyle = .warning
        alert.messageText = String.kissmarkLocalized("내보내지 못했습니다")
        alert.informativeText = error.localizedDescription
        alert.runModal()
    }
}

// MARK: - Google 드라이브 and Notion sheet

@MainActor
@Observable
final class CloudExportModel {
    enum Destination {
        case googleDrive, notion

        var title: String {
            switch self {
            case .googleDrive: String.kissmarkLocalized("Google 드라이브로 내보내기")
            case .notion: String.kissmarkLocalized("Notion으로 내보내기")
            }
        }
    }

    enum Phase: Equatable {
        case editing
        case working
        case googleCode(GoogleDriveExport.DeviceCode)
        case done(URL?)
        case failed(String)
    }

    let destination: Destination
    let markdown: String
    let title: String
    var phase: Phase = .editing

    var notionToken = ""
    var notionPage = UserDefaults.standard.string(forKey: NotionExport.pageDefaultsKey) ?? ""
    var hasSavedNotionToken = ExportKeychain.read(NotionExport.tokenAccount) != nil

    var googleClientID = UserDefaults.standard.string(forKey: GoogleDriveExport.clientIDDefaultsKey) ?? ""
    var googleClientSecret = UserDefaults.standard.string(forKey: GoogleDriveExport.clientSecretDefaultsKey) ?? ""
    var googleSignedIn = GoogleDriveExport.isSignedIn
    /// Whether the build carries its own Google OAuth client.
    let buildHasGoogleClient = !((Bundle.main.object(forInfoDictionaryKey: "KissmarkGoogleClientID") as? String) ?? "").isEmpty

    @ObservationIgnored var close: () -> Void = {}
    @ObservationIgnored private var task: Task<Void, Never>?

    init(destination: Destination, markdown: String, title: String) {
        self.destination = destination
        self.markdown = markdown
        self.title = title
    }

    var isBusy: Bool {
        switch phase {
        case .working, .googleCode: true
        default: false
        }
    }

    var canExport: Bool {
        guard !isBusy else { return false }
        switch destination {
        case .notion:
            return (hasSavedNotionToken || !notionToken.trimmingCharacters(in: .whitespaces).isEmpty)
                && !notionPage.trimmingCharacters(in: .whitespaces).isEmpty
        case .googleDrive:
            return googleSignedIn || buildHasGoogleClient || !googleClientID.trimmingCharacters(in: .whitespaces).isEmpty
        }
    }

    func start() {
        task?.cancel()
        task = Task { @MainActor [weak self] in
            guard let self else { return }
            do {
                let link: URL?
                switch destination {
                case .notion: link = try await exportToNotion()
                case .googleDrive: link = try await exportToDrive()
                }
                phase = .done(link)
            } catch where Task.isCancelled {
                phase = .editing
            } catch {
                phase = .failed(error.localizedDescription)
            }
        }
    }

    func cancel() {
        task?.cancel()
        task = nil
        close()
    }

    func forgetNotionToken() {
        ExportKeychain.delete(NotionExport.tokenAccount)
        hasSavedNotionToken = false
    }

    func signOutGoogle() {
        GoogleDriveExport.signOut()
        googleSignedIn = false
    }

    private func exportToNotion() async throws -> URL? {
        phase = .working
        let typed = notionToken.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let token = typed.isEmpty ? ExportKeychain.read(NotionExport.tokenAccount) : typed else {
            throw CloudExportError.notSignedIn
        }
        let page = notionPage.trimmingCharacters(in: .whitespacesAndNewlines)
        UserDefaults.standard.set(page, forKey: NotionExport.pageDefaultsKey)
        let plan = try await ExportEngine.shared.call(
            "notionRequest", markdown: markdown, options: ["title": title, "parentPageId": page]
        )
        let link = try await NotionExport.send(plan: plan, token: token)
        // A typed token is kept only once Notion accepted it.
        if !typed.isEmpty {
            ExportKeychain.write(typed, account: NotionExport.tokenAccount)
            hasSavedNotionToken = true
            notionToken = ""
        }
        return link
    }

    private func exportToDrive() async throws -> URL? {
        UserDefaults.standard.set(googleClientID.trimmingCharacters(in: .whitespaces), forKey: GoogleDriveExport.clientIDDefaultsKey)
        UserDefaults.standard.set(googleClientSecret.trimmingCharacters(in: .whitespaces), forKey: GoogleDriveExport.clientSecretDefaultsKey)
        if !GoogleDriveExport.isSignedIn {
            phase = .working
            let code = try await GoogleDriveExport.requestCode()
            phase = .googleCode(code)
            NSWorkspace.shared.open(code.verificationURL)
            try await GoogleDriveExport.waitForApproval(code)
            googleSignedIn = true
        }
        phase = .working
        let upload = try await ExportEngine.shared.call("driveUpload", markdown: markdown, options: ["title": title])
        return try await GoogleDriveExport.upload(upload)
    }
}

struct CloudExportView: View {
    @Bindable var model: CloudExportModel

    var body: some View {
        VStack(alignment: .leading, spacing: KissmarkMetrics.settingsContentGap) {
            Text(model.destination.title)
                .font(.headline)
            Text(String(format: String.kissmarkLocalized("문서: %@"), model.title))
                .foregroundStyle(.secondary)
                .lineLimit(1)
                .truncationMode(.middle)

            switch model.destination {
            case .notion: notionFields
            case .googleDrive: googleFields
            }

            status

            HStack {
                Spacer()
                if case .done = model.phase {
                    Button(String.kissmarkLocalized("닫기")) { model.close() }
                        .keyboardShortcut(.defaultAction)
                } else {
                    Button(String.kissmarkLocalized("취소")) { model.cancel() }
                        .keyboardShortcut(.cancelAction)
                    Button(String.kissmarkLocalized("내보내기")) { model.start() }
                        .keyboardShortcut(.defaultAction)
                        .disabled(!model.canExport)
                }
            }
        }
        .padding(KissmarkMetrics.settingsSheetInset)
        .frame(width: KissmarkMetrics.settingsMinimumSize.width)
    }

    @ViewBuilder
    private var notionFields: some View {
        Text(String.kissmarkLocalized("Notion에서 내부 통합을 만들고, 내보낼 상위 페이지의 … 메뉴 › 연결에서 그 통합을 추가하세요. 토큰은 이 Mac의 키체인에만 저장됩니다."))
            .font(.callout)
            .foregroundStyle(.secondary)
            .fixedSize(horizontal: false, vertical: true)
        Form {
            SecureField(
                String.kissmarkLocalized("통합 토큰"),
                text: $model.notionToken,
                prompt: Text(verbatim: model.hasSavedNotionToken ? String.kissmarkLocalized("저장된 토큰 사용") : "ntn_…")
            )
            TextField(
                String.kissmarkLocalized("상위 페이지 링크"),
                text: $model.notionPage,
                prompt: Text(verbatim: "https://www.notion.so/…")
            )
        }
        .disabled(model.isBusy)
        if model.hasSavedNotionToken {
            Button(String.kissmarkLocalized("저장된 토큰 지우기")) { model.forgetNotionToken() }
                .disabled(model.isBusy)
        }
    }

    @ViewBuilder
    private var googleFields: some View {
        Text(String.kissmarkLocalized("문서를 Google 문서로 변환해 내 드라이브에 올립니다. Kissmark는 자신이 만든 파일만 볼 수 있습니다."))
            .font(.callout)
            .foregroundStyle(.secondary)
            .fixedSize(horizontal: false, vertical: true)
        if model.googleSignedIn {
            HStack {
                Text(String.kissmarkLocalized("Google에 로그인되어 있습니다."))
                Spacer()
                Button(String.kissmarkLocalized("로그아웃")) { model.signOutGoogle() }
                    .disabled(model.isBusy)
            }
        } else {
            DisclosureGroup(String.kissmarkLocalized("내 OAuth 클라이언트 사용")) {
                Form {
                    TextField(String.kissmarkLocalized("클라이언트 ID"), text: $model.googleClientID)
                    SecureField(String.kissmarkLocalized("클라이언트 보안 비밀"), text: $model.googleClientSecret)
                }
                Text(String.kissmarkLocalized("Google Cloud에서 'TV 및 입력이 제한된 기기' 유형 OAuth 클라이언트를 만들고 Drive API를 켜세요."))
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .disabled(model.isBusy)
        }
    }

    @ViewBuilder
    private var status: some View {
        switch model.phase {
        case .editing:
            EmptyView()
        case .working:
            HStack(spacing: KissmarkMetrics.iconLabelGap) {
                ProgressView().controlSize(.small)
                Text(String.kissmarkLocalized("내보내는 중…"))
            }
        case .googleCode(let code):
            VStack(alignment: .leading, spacing: KissmarkMetrics.iconLabelGap) {
                Text(String.kissmarkLocalized("브라우저에서 아래 코드를 입력하고 허용하세요."))
                HStack(spacing: KissmarkMetrics.settingsRowGap) {
                    Text(code.userCode)
                        .font(.system(.title2, design: .monospaced).weight(.semibold))
                        .textSelection(.enabled)
                    Button(String.kissmarkLocalized("복사")) {
                        NSPasteboard.general.clearContents()
                        NSPasteboard.general.setString(code.userCode, forType: .string)
                    }
                    Button(String.kissmarkLocalized("브라우저 열기")) {
                        NSWorkspace.shared.open(code.verificationURL)
                    }
                }
                HStack(spacing: KissmarkMetrics.iconLabelGap) {
                    ProgressView().controlSize(.small)
                    Text(String.kissmarkLocalized("허용을 기다리는 중…"))
                        .foregroundStyle(.secondary)
                }
            }
        case .done(let link):
            HStack {
                Text(String.kissmarkLocalized("내보냈습니다."))
                Spacer()
                if let link {
                    Button(String.kissmarkLocalized("열기")) { NSWorkspace.shared.open(link) }
                }
            }
        case .failed(let message):
            Text(message)
                .foregroundStyle(.red)
                .fixedSize(horizontal: false, vertical: true)
        }
    }
}
#endif
