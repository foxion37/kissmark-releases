#if os(macOS)
import AppKit
import UniformTypeIdentifiers
import WebKit

/// File formats 내보내기 writes. Conversion runs in the shared export library
/// (`Resources/Export/*.js`, the same code the Windows app uses); this side only
/// asks where to save and writes the bytes, or prints the HTML for PDF.
enum ExportFileFormat: String, CaseIterable, Identifiable {
    case pdf, docx, pptx, hwpx

    var id: String { rawValue }

    var menuTitle: String {
        switch self {
        case .pdf: String.kissmarkLocalized("PDF…")
        case .docx: String.kissmarkLocalized("Word 문서(.docx)…")
        case .pptx: String.kissmarkLocalized("PowerPoint 프레젠테이션(.pptx)…")
        case .hwpx: String.kissmarkLocalized("한글 문서(.hwpx)…")
        }
    }
}

enum ExportError: LocalizedError {
    case missingResource
    case conversion(String)
    case printFailed

    var errorDescription: String? {
        switch self {
        case .missingResource: String.kissmarkLocalized("내보내기 구성 요소를 찾을 수 없습니다.")
        case .conversion(let detail):
            String(format: String.kissmarkLocalized("문서를 변환하지 못했습니다: %@"), detail)
        case .printFailed: String.kissmarkLocalized("PDF를 만들지 못했습니다.")
        }
    }
}

/// The answer to the question a PDF export asks about the Document's web images.
enum RemoteImageChoice {
    case exclude, include, cancel

    /// Only a PDF fetches the images a Document names, so only it asks.
    static func isNeeded(for format: ExportFileFormat, result: [String: Any]) -> Bool {
        format == .pdf && result["remoteImages"] as? Bool == true
    }

    /// The converter's `remoteImages` option, or `nil` to stop the export.
    var remoteImages: Bool? {
        switch self {
        case .exclude: false
        case .include: true
        case .cancel: nil
        }
    }
}

/// One hidden web view holding `export.html`, loaded on first use and kept.
@MainActor
final class ExportEngine: NSObject, WKNavigationDelegate {
    static let shared = ExportEngine()

    private var libraryView: WKWebView?
    private var libraryReady = false
    private var libraryWaiters: [CheckedContinuation<Void, Error>] = []

    /// One export at a time: the PDF path keeps per-job state in properties.
    private(set) var isExporting = false
    private var printView: WKWebView?
    private var printWindow: NSWindow?
    private var printWaiter: CheckedContinuation<Void, Error>?
    private var printDelegate: PrintCompletion?

    /// A4 at 72 dpi, and the page margins (about 18 mm / 16 mm).
    private static let paperSize = NSSize(width: 595.28, height: 841.89)
    private static let verticalMargin: CGFloat = 51
    private static let horizontalMargin: CGFloat = 45

    // MARK: Library

    private static func resourceURL(_ name: String, _ ext: String, subdirectory: String) -> URL? {
        Bundle.main.url(forResource: name, withExtension: ext, subdirectory: subdirectory)
            ?? Bundle.main.url(forResource: name, withExtension: ext)
    }

    private static func makeConfiguration() -> WKWebViewConfiguration {
        let configuration = WKWebViewConfiguration()
        configuration.defaultWebpagePreferences.allowsContentJavaScript = true
        configuration.preferences.javaScriptCanOpenWindowsAutomatically = false
        configuration.websiteDataStore = .nonPersistent()
        return configuration
    }

    private func library() async throws -> WKWebView {
        if let libraryView, libraryReady { return libraryView }
        if libraryView == nil {
            guard let page = Self.resourceURL("export", "html", subdirectory: "Export") else {
                throw ExportError.missingResource
            }
            let view = WKWebView(frame: .zero, configuration: Self.makeConfiguration())
            view.navigationDelegate = self
            libraryView = view
            let parent = page.deletingLastPathComponent()
            view.loadFileURL(page, allowingReadAccessTo: parent)
        }
        try await withCheckedThrowingContinuation { libraryWaiters.append($0) }
        guard let libraryView else { throw ExportError.missingResource }
        return libraryView
    }

    /// Calls `KissmarkExport[function](markdown, options)` and returns its JSON result.
    func call(_ function: String, markdown: String, options: [String: Any]) async throws -> [String: Any] {
        let view = try await library()
        do {
            let value = try await view.callAsyncJavaScript(
                "return KissmarkExport[fn](markdown, options);",
                arguments: ["fn": function, "markdown": markdown, "options": options],
                in: nil,
                contentWorld: .page
            )
            guard let result = value as? [String: Any] else { throw ExportError.conversion("empty result") }
            return result
        } catch let error as ExportError {
            throw error
        } catch {
            throw ExportError.conversion(Self.scriptMessage(error))
        }
    }

    func convert(
        _ format: ExportFileFormat, markdown: String, title: String, remoteImages: Bool = false
    ) async throws -> [String: Any] {
        let view = try await library()
        do {
            let value = try await view.callAsyncJavaScript(
                "return KissmarkExport.convert(format, markdown, { title: title, remoteImages: remoteImages });",
                arguments: [
                    "format": format.rawValue, "markdown": markdown, "title": title, "remoteImages": remoteImages,
                ],
                in: nil,
                contentWorld: .page
            )
            guard let result = value as? [String: Any] else { throw ExportError.conversion("empty result") }
            return result
        } catch let error as ExportError {
            throw error
        } catch {
            throw ExportError.conversion(Self.scriptMessage(error))
        }
    }

    private static func scriptMessage(_ error: Error) -> String {
        let info = (error as NSError).userInfo
        return (info["WKJavaScriptExceptionMessage"] as? String) ?? error.localizedDescription
    }

    // MARK: Export a file

    /// Converts the Document, asks where to save it, and writes it.
    /// Returns the saved file, or `nil` when the user cancelled.
    func export(_ format: ExportFileFormat, markdown: String, title: String) async throws -> URL? {
        guard !isExporting else { return nil }
        isExporting = true
        defer { isExporting = false }
        // The window to run the print job on, taken before the save panel changes the key window.
        let host = NSApp.keyWindow ?? NSApp.mainWindow
        var result = try await convert(format, markdown: markdown, title: title)
        if RemoteImageChoice.isNeeded(for: format, result: result) {
            guard let include = Self.askRemoteImages().remoteImages else { return nil }
            if include {
                result = try await convert(format, markdown: markdown, title: title, remoteImages: true)
            }
        }
        let fileName = (result["fileName"] as? String) ?? "\(title).\(format.rawValue)"
        guard let destination = Self.askDestination(fileName: fileName, extension: format.rawValue) else { return nil }

        if format == .pdf {
            guard let html = result["html"] as? String else { throw ExportError.conversion("no html") }
            try await printPDF(html: html, to: destination, host: host)
        } else {
            guard let base64 = result["base64"] as? String, let data = Data(base64Encoded: base64) else {
                throw ExportError.conversion("no data")
            }
            try data.write(to: destination, options: .atomic)
        }
        return destination
    }

    /// The buttons in order: leaving the images out is the default, Escape stops the export.
    private static func askRemoteImages() -> RemoteImageChoice {
        let alert = NSAlert()
        alert.messageText = String.kissmarkLocalized("웹 이미지를 PDF에 넣을까요?")
        alert.informativeText = String.kissmarkLocalized(
            "이 문서에는 웹 주소의 이미지가 있습니다. 포함하면 그 서버에 요청을 보내며, 서버는 IP 주소와 요청 시각을 알 수 있습니다."
        )
        alert.addButton(withTitle: String.kissmarkLocalized("이미지 빼고 내보내기"))
        alert.addButton(withTitle: String.kissmarkLocalized("이미지 포함해 내보내기"))
        alert.addButton(withTitle: String.kissmarkLocalized("취소")).keyEquivalent = "\u{1b}"
        switch alert.runModal() {
        case .alertFirstButtonReturn: return .exclude
        case .alertSecondButtonReturn: return .include
        default: return .cancel
        }
    }

    private static func askDestination(fileName: String, extension ext: String) -> URL? {
        let panel = NSSavePanel()
        panel.nameFieldStringValue = fileName
        panel.canCreateDirectories = true
        panel.isExtensionHidden = false
        if let type = UTType(filenameExtension: ext) { panel.allowedContentTypes = [type] }
        return panel.runModal() == .OK ? panel.url : nil
    }

    // MARK: PDF

    /// Prints `html` to a PDF file through WebKit, so the PDF keeps the web layout,
    /// the Korean fonts and real text. The view lives in an offscreen window:
    /// WebKit prints blank pages from a view that has never been laid out.
    private func printPDF(html: String, to destination: URL, host: NSWindow?) async throws {
        let frame = NSRect(x: 0, y: 0, width: Self.paperSize.width, height: Self.paperSize.height)
        let view = WKWebView(frame: frame, configuration: Self.makeConfiguration())
        view.navigationDelegate = self
        let window = NSWindow(contentRect: frame, styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = view
        printView = view
        printWindow = window
        defer {
            printView = nil
            printWindow = nil
            printDelegate = nil
            window.close()
        }

        let base = Self.resourceURL("PretendardVariable", "woff2", subdirectory: "Fonts")?.deletingLastPathComponent()
        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
            printWaiter = continuation
            view.loadHTMLString(html, baseURL: base)
        }
        // Web fonts load after `didFinish`; printing before they are ready falls back to system fonts.
        _ = try? await view.callAsyncJavaScript(
            "await document.fonts.ready; return true;", arguments: [:], in: nil, contentWorld: .defaultClient
        )

        // The HTML's @page margin (18 mm / 16 mm) matches these, so WebKit versions that honor
        // either one give the same page.
        let info = NSPrintInfo(dictionary: [.jobSavingURL: destination])
        info.jobDisposition = .save
        info.paperSize = Self.paperSize
        info.topMargin = Self.verticalMargin
        info.bottomMargin = Self.verticalMargin
        info.leftMargin = Self.horizontalMargin
        info.rightMargin = Self.horizontalMargin
        info.horizontalPagination = .fit
        info.verticalPagination = .automatic
        info.isHorizontallyCentered = false
        info.isVerticallyCentered = false

        let operation = view.printOperation(with: info)
        operation.showsPrintPanel = false
        operation.showsProgressPanel = false
        operation.view?.frame = frame

        let succeeded: Bool = await withCheckedContinuation { continuation in
            let completion = PrintCompletion { continuation.resume(returning: $0) }
            printDelegate = completion
            operation.runModal(
                for: host ?? window,
                delegate: completion,
                didRun: #selector(PrintCompletion.printOperationDidRun(_:success:contextInfo:)),
                contextInfo: nil
            )
        }
        guard succeeded, FileManager.default.fileExists(atPath: destination.path) else { throw ExportError.printFailed }
    }

    // MARK: WKNavigationDelegate

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        finish(webView, error: nil)
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        finish(webView, error: error)
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        finish(webView, error: error)
    }

    func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        // Only the export page itself and the print HTML load; links never navigate.
        let allowed = navigationAction.navigationType == .other && navigationAction.targetFrame?.isMainFrame == true
        decisionHandler(allowed ? .allow : .cancel)
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        // `finish` resumes whoever waits on this view (and drops a dead library view).
        finish(webView, error: ExportError.conversion("web content process ended"))
        if webView === libraryView {
            libraryView = nil
            libraryReady = false
        }
    }

    private func finish(_ webView: WKWebView, error: Error?) {
        if webView === libraryView {
            libraryReady = error == nil
            if error != nil { libraryView = nil }
            let waiters = libraryWaiters
            libraryWaiters = []
            for waiter in waiters {
                if let error { waiter.resume(throwing: error) } else { waiter.resume() }
            }
        } else if webView === printView, let waiter = printWaiter {
            printWaiter = nil
            if let error { waiter.resume(throwing: error) } else { waiter.resume() }
        }
    }
}

/// Receives `NSPrintOperation.runModal`'s completion selector.
private final class PrintCompletion: NSObject {
    private let done: (Bool) -> Void

    init(_ done: @escaping (Bool) -> Void) {
        self.done = done
    }

    @objc func printOperationDidRun(_ operation: NSPrintOperation, success: Bool, contextInfo: UnsafeMutableRawPointer?) {
        done(success)
    }
}
#endif
