import SwiftUI
import WebKit
#if os(macOS)
import AppKit
#else
import UIKit
#endif

/// Shared Document surface for Read Mode and Edit Mode (one WKWebView + Milkdown).
struct DocumentSurfaceView: View {
    @Binding var text: String
    var mode: DocumentMode
    var viewMode: DocumentViewMode = .render
    var changes = DocumentChanges(enabled: false, baseline: "")
    /// Document info for the surface's in-flow `#docinfo` header (`nil` = nothing pushed).
    var info: DocumentInfo?
    /// Called when the user toggles the info accordion in the surface.
    var onInfoExpanded: ((Bool) -> Void)? = nil
    /// 검토 card payload (`nil` = nothing pushed), its accordion toggle, and its actions.
    var review: DocumentReview? = nil
    var onReviewExpanded: ((Bool) -> Void)? = nil
    var onReviewAction: ((ReviewAction) -> Void)? = nil
    /// 본 것으로 표시 on the 지난번 본 뒤 바뀐 곳 card.
    var onChangesSeen: (() -> Void)? = nil
    /// Find-in-Document state (`nil` = no find). Its requests are sent to the surface.
    var find: DocumentFindModel? = nil
    @State private var surfaceError: String?
    @State private var surfaceOpacity = 0.0
    @State private var isSurfaceReady = false
    @State private var surfaceTransitionTask: Task<Void, Never>?
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @AppStorage(KissmarkTextSize.storageKey) private var textSizeID = KissmarkTextSize.medium.rawValue
    @AppStorage(KissmarkTextAlignment.storageKey) private var textAlignID = KissmarkTextAlignment.start.rawValue
    @AppStorage(DesignOverrides.storageKey) private var designJSON = ""
    @AppStorage(DocumentTheme.storageKey) private var themeID = DocumentTheme.system.rawValue
    @AppStorage(ThemeAccentOverrides.storageKey) private var accentJSON = ""
    @AppStorage(DocumentZoom.storageKey) private var zoom = DocumentZoom.actualSize

    private var theme: DocumentTheme { DocumentTheme(rawValue: themeID) ?? .system }
    private var accentHex: String {
        ThemeAccentOverrides.decode(accentJSON).accent(for: theme, scheme: colorScheme) ?? ""
    }
    private var systemPalette: ThemePalette { DocumentThemeResolver.systemPalette(for: colorScheme) }
    private var paperColor: Color {
        Color(kissmarkHex: DocumentThemeResolver.palette(theme: theme, scheme: colorScheme, system: systemPalette).bg) ?? Color.clear
    }

    var body: some View {
        ZStack {
            // Paper sits behind the (initially transparent) surface so no white
            // or window-colored frame shows before the editor reports ready.
            paperColor

            DocumentSurfaceRepresentable(
                text: $text,
                mode: mode,
                viewMode: viewMode,
                changes: changes,
                info: info,
                review: review,
                onReviewExpanded: onReviewExpanded,
                onReviewAction: onReviewAction,
                onChangesSeen: onChangesSeen,
                onInfoExpanded: onInfoExpanded,
                findRequest: find?.request ?? DocumentFindRequest(),
                onFindResult: { find?.receive($0) },
                textSize: KissmarkTextSize(rawValue: textSizeID) ?? .medium,
                zoom: DocumentZoom.clamped(zoom),
                textAlign: KissmarkTextAlignment(rawValue: textAlignID) ?? .start,
                design: DesignOverrides.decode(designJSON),
                theme: theme,
                accentHex: accentHex,
                colorScheme: colorScheme,
                isReady: $isSurfaceReady,
                surfaceError: $surfaceError
            )
            .opacity(surfaceOpacity)
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier(mode == .read ? "document-reader" : "document-editor")

            if let surfaceError {
                VStack(spacing: KissmarkMetrics.emptyStateIconTitleGap) {
                    Text("문서 화면을 불러오지 못했습니다")
                        .font(KissmarkType.font(.headline))
                    Text(surfaceError)
                        .font(KissmarkType.font(.caption))
                        .foregroundStyle(.secondary)
                        .multilineTextAlignment(.center)
                    Button(String.kissmarkLocalized("새로고침")) {
                        NotificationCenter.default.post(name: .kissmarkReload, object: nil)
                    }
                    .accessibilityIdentifier("document-surface-error-reload")
                }
                .padding(KissmarkMetrics.surfaceErrorCardInset)
                .frame(maxWidth: KissmarkMetrics.emptyStateMaxTextWidth)
                .background(.regularMaterial, in: RoundedRectangle(cornerRadius: KissmarkMetrics.surfaceErrorCardRadius))
                .accessibilityIdentifier("document-surface-error")
            }
        }
        .onAppear {
            // Re-appearing after a ready must not stay transparent: the fade-in
            // only runs on the false → true edge.
            if isSurfaceReady { surfaceOpacity = 1 }
            if !designJSON.isEmpty, DesignOverrides.decode(designJSON).isEmpty {
                designJSON = ""
            }
        }
        .onChange(of: isSurfaceReady) { _, ready in
            guard ready else { return }
            surfaceTransitionTask?.cancel()
            surfaceTransitionTask = nil
            withAnimation(KissmarkMotion.documentOpen(reduceMotion: reduceMotion)) {
                surfaceOpacity = 1
            }
        }
        .onChange(of: mode) { _, _ in
            // The surface itself never reloads on Lock/Unlock; this is only the dip.
            surfaceTransitionTask?.cancel()
            guard isSurfaceReady else { return }
            surfaceOpacity = KissmarkMotion.documentSurfaceTransitionOpacity
            surfaceTransitionTask = Task { @MainActor in
                do {
                    try await Task.sleep(
                        nanoseconds: KissmarkMotion.documentSurfaceFadeDelayNanoseconds
                    )
                } catch {
                    return
                }
                guard !Task.isCancelled else { return }
                withAnimation(KissmarkMotion.documentOpen(reduceMotion: reduceMotion)) {
                    surfaceOpacity = 1
                }
            }
        }
        .onDisappear {
            surfaceTransitionTask?.cancel()
            surfaceTransitionTask = nil
        }
    }
}

#if os(macOS)
private typealias PlatformViewRepresentable = NSViewRepresentable
private typealias PlatformColor = NSColor
#else
private typealias PlatformViewRepresentable = UIViewRepresentable
private typealias PlatformColor = UIColor
#endif

extension DocumentSurfaceView {
    /// The page's document-start script: the mode and view the editor boots in,
    /// the UI copy, the style, and the text (base64 so any byte survives quoting).
    static func bootstrapScript(
        text: String, mode: DocumentMode, viewMode: DocumentViewMode, style: [String: String], ui: String
    ) -> String {
        """
        (function(){
          window.__KISSMARK_INITIAL_MODE__ = '\(mode == .read ? "read" : "edit")';
          window.__KISSMARK_INITIAL_VIEW__ = '\(viewMode == .source ? "source" : "render")';
          window.__KISSMARK_UI__ = \(ui);
          if (document.documentElement) { \(SurfaceStyleScript.styleScript(applying: style, removing: [])) }
          try {
            \(decodingStatements(text, into: "window.__KISSMARK_INITIAL_MARKDOWN__", indent: "    "))
          } catch (e) {
            window.__KISSMARK_INITIAL_MARKDOWN__ = '';
          }
        })();
        """
    }

    static func setMarkdownScript(_ markdown: String) -> String {
        """
        (function(){
          \(decodingStatements(markdown, into: "var text", indent: "  "))
          if (window.KissmarkEditor) { window.KissmarkEditor.setMarkdown(text); }
        })();
        """
    }

    static func setChangesScript(_ changes: DocumentChanges) -> String {
        """
        (function(){
          \(decodingStatements(changes.baseline, into: "var baseline", indent: "  "))
          if (window.KissmarkEditor) { window.KissmarkEditor.setChanges({ enabled: \(changes.enabled ? "true" : "false"), baseline: baseline, notice: \(changes.notice ? "true" : "false") }); }
        })();
        """
    }

    /// A call of the editor's `function` with `value` as its JSON argument; `nil` when it does not encode.
    static func editorCallScript(_ function: String, _ value: some Encodable) -> String? {
        guard let data = try? JSONEncoder().encode(value),
              let json = String(data: data, encoding: .utf8) else { return nil }
        return "window.KissmarkEditor && window.KissmarkEditor.\(function)(\(json));"
    }

    /// The statements that decode `text` into `target`, joined at the caller's `indent`.
    private static func decodingStatements(_ text: String, into target: String, indent: String) -> String {
        [
            "var raw = atob('\(text.data(using: .utf8)?.base64EncodedString() ?? "")');",
            "var bytes = Uint8Array.from(raw, function(c){ return c.charCodeAt(0); });",
            "\(target) = new TextDecoder('utf-8').decode(bytes);",
        ].joined(separator: "\n" + indent)
    }
}

private struct DocumentSurfaceRepresentable: PlatformViewRepresentable {
    @Binding var text: String
    var mode: DocumentMode
    var viewMode: DocumentViewMode
    var changes: DocumentChanges
    var info: DocumentInfo?
    var review: DocumentReview?
    var onReviewExpanded: ((Bool) -> Void)?
    var onReviewAction: ((ReviewAction) -> Void)?
    var onChangesSeen: (() -> Void)?
    var onInfoExpanded: ((Bool) -> Void)?
    var findRequest = DocumentFindRequest()
    var onFindResult: ((DocumentFindResult) -> Void)?
    var textSize: KissmarkTextSize
    var zoom: Double
    var textAlign: KissmarkTextAlignment
    var design: DesignOverrides
    var theme: DocumentTheme
    var accentHex: String
    var colorScheme: ColorScheme
    @Binding var isReady: Bool
    @Binding var surfaceError: String?

    func makeCoordinator() -> Coordinator {
        Coordinator(text: $text, isReady: $isReady, surfaceError: $surfaceError)
    }

    #if os(macOS)
    func makeNSView(context: Context) -> WKWebView { makeWebView(context: context) }
    func updateNSView(_ webView: WKWebView, context: Context) { update(webView, context: context) }
    #else
    func makeUIView(context: Context) -> WKWebView { makeWebView(context: context) }
    func updateUIView(_ webView: WKWebView, context: Context) { update(webView, context: context) }
    #endif

    private var systemPalette: ThemePalette {
        DocumentThemeResolver.systemPalette(for: colorScheme)
    }

    private var style: [String: String] {
        var vars = DocumentThemeResolver.cssVariables(
            theme: theme,
            accentHex: accentHex,
            scheme: colorScheme,
            system: systemPalette
        )
        vars.merge(design.cssVariables(for: colorScheme)) { _, user in user }
        vars["--km-font-scale"] = String(textSize.scale)
        vars["--km-text-align"] = textAlign.cssValue
        if let family = KissmarkType.webBodyFontFamily { vars["--km-font-body"] = family }
        return vars
    }

    private var paperHex: String {
        DocumentThemeResolver.palette(theme: theme, scheme: colorScheme, system: systemPalette).bg
    }

    private func update(_ webView: WKWebView, context: Context) {
        context.coordinator.onInfoExpanded = onInfoExpanded
        context.coordinator.onReviewExpanded = onReviewExpanded
        context.coordinator.onReviewAction = onReviewAction
        context.coordinator.onChangesSeen = onChangesSeen
        context.coordinator.onFindResult = onFindResult
        context.coordinator.update(find: findRequest)
        context.coordinator.update(text: text, mode: mode, viewMode: viewMode, style: style, info: info, review: review)
        context.coordinator.bridge.update(changes: changes)
        applyPaperColor(to: webView)
        if webView.pageZoom != CGFloat(zoom) { webView.pageZoom = CGFloat(zoom) }
    }

    private func makeWebView(context: Context) -> WKWebView {
        let configuration = WKWebViewConfiguration()
        configuration.defaultWebpagePreferences.allowsContentJavaScript = true
        configuration.preferences.javaScriptCanOpenWindowsAutomatically = false
        configuration.websiteDataStore = .nonPersistent()
        configuration.userContentController.add(context.coordinator, name: "kissmark")

        #if os(macOS)
        let webView = DocumentWebView(frame: .zero, configuration: configuration)
        #else
        let webView = WKWebView(frame: .zero, configuration: configuration)
        #endif
        webView.navigationDelegate = context.coordinator
        context.coordinator.onInfoExpanded = onInfoExpanded
        context.coordinator.onReviewExpanded = onReviewExpanded
        context.coordinator.onReviewAction = onReviewAction
        context.coordinator.onChangesSeen = onChangesSeen
        applyPaperColor(to: webView)
        context.coordinator.attach(
            webView,
            initialText: text,
            initialMode: mode,
            initialViewMode: viewMode,
            initialStyle: style,
            initialInfo: info,
            initialReview: review
        )
        context.coordinator.bridge.update(changes: changes)
        return webView
    }

    private func applyPaperColor(to webView: WKWebView) {
        let paper = PlatformColor(Color(kissmarkHex: paperHex) ?? .clear)
        #if os(macOS)
        webView.setValue(false, forKey: "drawsBackground")
        webView.underPageBackgroundColor = paper
        #else
        webView.isOpaque = false
        webView.backgroundColor = .clear
        webView.scrollView.backgroundColor = .clear
        webView.underPageBackgroundColor = paper
        #endif
    }

    @MainActor
    final class Coordinator: NSObject, WKNavigationDelegate, WKScriptMessageHandler, SurfaceCommands {
        private(set) var bridge: SurfaceBridge!
        private let textBinding: Binding<String>
        private let isReady: Binding<Bool>
        private let surfaceError: Binding<String?>
        private weak var webView: WKWebView?
        var onInfoExpanded: ((Bool) -> Void)?
        var onReviewExpanded: ((Bool) -> Void)?
        var onReviewAction: ((ReviewAction) -> Void)?
        var onChangesSeen: (() -> Void)?
        var onFindResult: ((DocumentFindResult) -> Void)?
        private var findRequest = DocumentFindRequest()
        private var sentFindID = 0
        private var readyTimeoutTask: Task<Void, Never>?
        /// Runs 텍스트 정리 (Edit Mode only — the surface's JS guards the mode).
        /// The 일반 tab's toggle gates the whole feature.
        @AppStorage(KissmarkTextLint.storageKey) private var isTextLintEnabled = true
        private var lintObserver: NSObjectProtocol?
        private var bootstrap: (
            text: String,
            mode: DocumentMode,
            viewMode: DocumentViewMode,
            style: [String: String],
            info: DocumentInfo?,
            review: DocumentReview?
        ) = ("", .read, .render, [:], nil, nil)
        private var appliedStyleKeys: Set<String> = []

        init(text: Binding<String>, isReady: Binding<Bool>, surfaceError: Binding<String?>) {
            textBinding = text
            self.isReady = isReady
            self.surfaceError = surfaceError
            super.init()
            bridge = SurfaceBridge(
                commands: self,
                onTextChange: { [textBinding] in textBinding.wrappedValue = $0 },
                onError: { [surfaceError] in surfaceError.wrappedValue = $0 },
                onReady: { [isReady, weak self] in
                    isReady.wrappedValue = true
                    self?.resendFind()
                }
            )
        }

        func attach(
            _ webView: WKWebView,
            initialText: String,
            initialMode: DocumentMode,
            initialViewMode: DocumentViewMode,
            initialStyle: [String: String],
            initialInfo: DocumentInfo?,
            initialReview: DocumentReview?
        ) {
            self.webView = webView
            lintObserver = NotificationCenter.default.addObserver(
                forName: .kissmarkCleanTypography, object: nil, queue: .main
            ) { [weak self] _ in
                MainActor.assumeIsolated { self?.cleanTypography() }
            }
            update(text: initialText, mode: initialMode, viewMode: initialViewMode, style: initialStyle, info: initialInfo, review: initialReview)
            loadSurface()
        }

        deinit {
            if let lintObserver {
                NotificationCenter.default.removeObserver(lintObserver)
            }
        }

        /// Keeps the bootstrap payload in sync with the latest Swift state so a
        /// reload after WebContent termination remounts the current document.
        func update(
            text: String,
            mode: DocumentMode,
            viewMode: DocumentViewMode,
            style: [String: String],
            info: DocumentInfo?,
            review: DocumentReview?
        ) {
            bootstrap = (text, mode, viewMode, style, info, review)
            bridge.update(text: text, mode: mode, viewMode: viewMode, style: style)
            if let info { bridge.update(info: info) }
            if let review { bridge.update(review: review) }
        }

        // MARK: SurfaceCommands

        func setMode(_ mode: DocumentMode) {
            evaluate("window.KissmarkEditor && window.KissmarkEditor.setMode('\(mode == .read ? "read" : "edit")');")
        }

        func setViewMode(_ mode: DocumentViewMode) {
            evaluate("window.KissmarkEditor && window.KissmarkEditor.setViewMode('\(mode == .source ? "source" : "render")');")
        }

        func setMarkdown(_ markdown: String) {
            evaluate(DocumentSurfaceView.setMarkdownScript(markdown))
        }

        func setStyle(_ variables: [String: String], crossfade: Bool) {
            let body = SurfaceStyleScript.styleScript(applying: variables, removing: appliedStyleKeys)
            evaluate(SurfaceStyleScript.queued(body, crossfade: crossfade))
            appliedStyleKeys = Set(variables.keys)
        }

        func setDocumentInfo(_ info: DocumentInfo) {
            evaluate(call: "setDocumentInfo", info)
        }

        func setReview(_ review: DocumentReview) {
            evaluate(call: "setReview", review)
        }

        func setChanges(_ changes: DocumentChanges) {
            evaluate(DocumentSurfaceView.setChangesScript(changes))
        }

        func reload() {
            loadSurface()
        }

        /// 텍스트 정리: the surface's JS replaces banned punctuation in prose
        /// (never code) as one undoable transaction and reports the change back
        /// through the normal `change` path, so Autosave picks it up. The
        /// 일반 tab's toggle turns the whole feature off.
        func cleanTypography() {
            guard isTextLintEnabled else { return }
            evaluate("window.KissmarkEditor && window.KissmarkEditor.cleanTypography();")
        }

        // MARK: Find

        /// Latest find command from the model; sent once per `id`, after the surface is ready.
        func update(find request: DocumentFindRequest) {
            findRequest = request
            sendFindIfNeeded()
        }

        /// A (re)loaded page knows no query: re-send the current command.
        private func resendFind() {
            sentFindID = 0
            sendFindIfNeeded()
        }

        private func sendFindIfNeeded() {
            guard bridge.isReady, findRequest.id != sentFindID else { return }
            sentFindID = findRequest.id
            evaluate(call: "find", findRequest)
        }

        // MARK: Loading

        private func loadSurface() {
            guard let webView else { return }
            guard let pageURL = EditorNavigationPolicy.page else {
                surfaceError.wrappedValue = .kissmarkLocalized("editor.html을 찾을 수 없습니다.")
                return
            }
            let parent = pageURL.deletingLastPathComponent()
            let accessRoot = parent.lastPathComponent == "Editor" ? parent.deletingLastPathComponent() : parent
            appliedStyleKeys = Set(bootstrap.style.keys)
            let script = WKUserScript(
                source: DocumentSurfaceView.bootstrapScript(
                    text: bootstrap.text, mode: bootstrap.mode, viewMode: bootstrap.viewMode,
                    style: bootstrap.style, ui: Self.uiJSON
                ),
                injectionTime: .atDocumentStart,
                forMainFrameOnly: true
            )
            webView.configuration.userContentController.removeAllUserScripts()
            webView.configuration.userContentController.addUserScript(script)
            bridge.didStartLoading(viewMode: bootstrap.viewMode)
            scheduleReadyTimeout()
            webView.loadFileURL(pageURL, allowingReadAccessTo: accessRoot)
        }

        private func scheduleReadyTimeout() {
            readyTimeoutTask?.cancel()
            readyTimeoutTask = Task { @MainActor [weak self] in
                try? await Task.sleep(nanoseconds: SurfaceBridge.readyTimeoutSeconds * 1_000_000_000)
                guard let self, !Task.isCancelled else { return }
                self.bridge.readyTimedOut()
            }
        }

        private func evaluate(_ js: String) {
            webView?.evaluateJavaScript(js, completionHandler: nil)
        }

        private func evaluate(call function: String, _ value: some Encodable) {
            guard let js = DocumentSurfaceView.editorCallScript(function, value) else { return }
            evaluate(js)
        }

        /// Native-resolved editor copy; a JSON object literal is valid JavaScript.
        private static let uiJSON: String = {
            let encoder = JSONEncoder()
            encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
            guard let data = try? encoder.encode(DocumentUILocalization.current),
                  let json = String(data: data, encoding: .utf8) else { return "{}" }
            return json
        }()

        private static func pointID(_ body: [String: Any]) -> Int64? {
            (body["id"] as? NSNumber)?.int64Value
        }

        // MARK: WKScriptMessageHandler

        func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
            guard message.name == "kissmark",
                  let body = message.body as? [String: Any],
                  let type = body["type"] as? String else { return }
            switch type {
            case "ready":
                readyTimeoutTask?.cancel()
                readyTimeoutTask = nil
                let mode = (body["mode"] as? String).map { $0 == "read" ? DocumentMode.read : .edit }
                bridge.receive(.ready(markdown: body["markdown"] as? String, mode: mode))
            case "change":
                guard let markdown = body["markdown"] as? String else { return }
                bridge.receive(.change(markdown: markdown, isFinal: (body["final"] as? Bool) == true))
            case "error":
                bridge.receive(.error(message: body["message"] as? String ?? .kissmarkLocalized("편집기 오류")))
            case "infoExpanded":
                guard let expanded = body["expanded"] as? Bool else { return }
                onInfoExpanded?(expanded)
            case "reviewCheck", "reviewUncheck":
                guard let id = Self.pointID(body) else { return }
                onReviewAction?(type == "reviewCheck" ? .check(id: id) : .uncheck(id: id))
            case "reviewComment":
                guard let id = Self.pointID(body), let comment = body["comment"] as? String else { return }
                onReviewAction?(.comment(id: id, comment: comment))
            case "reviewComplete":
                onReviewAction?(.complete)
            case "reviewAddUser":
                guard let quote = body["quote"] as? String,
                      !quote.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return }
                onReviewAction?(.addUser(
                    quote: quote, comment: body["comment"] as? String, heading: body["heading"] as? String
                ))
            case "reviewRemove":
                guard let id = Self.pointID(body), id > 0 else { return }
                onReviewAction?(.remove(id: id))
            case "reviewResolve":
                guard let id = Self.pointID(body), let resolved = body["resolved"] as? Bool else { return }
                onReviewAction?(.resolve(id: id, resolved: resolved))
            case "changesSeen":
                onChangesSeen?()
            case "reviewExpanded":
                guard let expanded = body["expanded"] as? Bool else { return }
                onReviewExpanded?(expanded)
            case "find":
                guard let id = (body["id"] as? NSNumber)?.intValue,
                      let total = (body["total"] as? NSNumber)?.intValue,
                      let active = (body["active"] as? NSNumber)?.intValue else { return }
                onFindResult?(DocumentFindResult(
                    id: id, total: total, active: active,
                    invalidRegex: (body["error"] as? String) == "invalid-regex"
                ))
            default:
                break
            }
        }

        // MARK: WKNavigationDelegate

        func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction,
                     decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
            let allowed = EditorNavigationPolicy.allows(navigationAction.request.url, type: navigationAction.navigationType)
            decisionHandler(allowed ? .allow : .cancel)
        }

        func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
            bridge.receive(.error(message: error.localizedDescription))
        }

        func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
            bridge.receive(.error(message: error.localizedDescription))
        }

        func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
            bridge.processDidTerminate()
        }
    }
}
