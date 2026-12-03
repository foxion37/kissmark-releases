// Real WKWebView check of 변경 표시 against a built app's flattened Resources.
// xcrun swiftc -parse-as-library scripts/check-document-changes.swift -o /tmp/kissmark-changes-check
// /tmp/kissmark-changes-check <Kissmark.app/Contents/Resources> <screenshot.png>
// Uses fixture text and a non-persistent website store, never user documents.
import AppKit
import WebKit

@MainActor
final class ChangesProbe: NSObject, WKScriptMessageHandler, WKNavigationDelegate {
    static let baseline = "# 변경 검증\n\n오늘은 날씨가 좋다.\n\n- 첫 항목\n- 둘째 항목\n\n```js\nconst value = 1;\n```\n"
    static let modified = "# 변경 검증\n\n오늘은 날씨가 아주 나쁘다.\n\n- 첫 항목\n- 둘째 항목\n\n```js\nconst value = 2;\n```\n"

    let resources: URL
    let output: URL
    let webView: WKWebView
    let window: NSWindow
    var finished = false
    var started = false
    var changes = 0

    init(resources: URL, output: URL) {
        self.resources = resources
        self.output = output
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        let data = try! JSONSerialization.data(withJSONObject: ["text": Self.baseline])
        let payload = String(decoding: data, as: UTF8.self)
        config.userContentController.addUserScript(WKUserScript(source: "window.__KISSMARK_INITIAL_MARKDOWN__ = (\(payload)).text; window.__KISSMARK_INITIAL_MODE__ = 'read';", injectionTime: .atDocumentStart, forMainFrameOnly: true))
        webView = WKWebView(frame: NSRect(x: 0, y: 0, width: 900, height: 650), configuration: config)
        window = NSWindow(contentRect: webView.frame, styleMask: [.titled, .closable], backing: .buffered, defer: false)
        super.init()
        config.userContentController.add(self, name: "kissmark")
        webView.navigationDelegate = self
        window.title = "Kissmark Changes QA (isolated)"
        window.contentView = webView
    }

    func start() {
        window.orderFront(nil)
        webView.loadFileURL(resources.appendingPathComponent("editor.html"), allowingReadAccessTo: resources)
        Task { @MainActor in
            try? await Task.sleep(for: .seconds(30))
            if !finished { finish("FAIL: WebKit smoke timeout", code: 2) }
        }
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard let value = message.body as? [String: Any], let type = value["type"] as? String else { return }
        if type == "change" { changes += 1 }
        guard type == "ready", !started else { return }
        started = true
        Task { @MainActor in
            do { try await exercise(); finish("PASS: real WebKit change highlight, rendered/code/source, clear and nonmutation", code: 0) }
            catch { finish("FAIL: \(error)", code: 1) }
        }
    }

    func js(_ code: String, _ args: [String: Any] = [:]) async throws -> Any? {
        try await webView.callAsyncJavaScript(code, arguments: args, in: nil, contentWorld: .page)
    }

    func require(_ condition: Bool, _ label: String) throws {
        if !condition { throw NSError(domain: label, code: 1) }
    }

    func setChanges(_ enabled: Bool) async throws {
        _ = try await js("window.KissmarkEditor.setChanges({ enabled, baseline });", ["enabled": enabled, "baseline": Self.baseline])
    }

    /// Texts of `selector` inside `scope`, in document order.
    func texts(_ selector: String, in scope: String = "body") async throws -> [String] {
        try await js("return Array.from(document.querySelector(scope)?.querySelectorAll(selector) ?? [], (el) => el.textContent);", ["scope": scope, "selector": selector]) as? [String] ?? []
    }

    func waitFor(_ label: String, attempts: Int = 60, _ condition: () async throws -> Bool) async throws {
        for _ in 0..<attempts {
            if try await condition() { return }
            try await Task.sleep(for: .milliseconds(50))
        }
        throw NSError(domain: label, code: 1)
    }

    func exercise() async throws {
        try await setChanges(true)
        try require(try await texts(".km-change-ins, .km-change-del").isEmpty, "opened-document-has-no-highlights")

        // An outside edit arrives while the baseline stays at the opened text.
        _ = try await js("await window.KissmarkEditor.setMarkdown(text);", ["text": Self.modified])
        try await waitFor("rendered-word-highlights") {
            let ins = try await texts(".ProseMirror .km-change-ins").joined(separator: "|")
            return ins.contains("아주") && ins.contains("나쁘다")
        }
        try require(try await texts(".ProseMirror p .km-change-del").contains("좋다"), "rendered-deleted-word")
        try require(!(try await texts(".ProseMirror .km-change-ins").joined().contains("첫 항목")), "untouched-list-unmarked")
        try await waitFor("code-block-highlight") {
            let ins = try await texts(".milkdown-code-block .cm-content .km-change-ins")
            let del = try await texts(".milkdown-code-block .cm-content .km-change-del")
            return ins == ["2"] && del == ["1"]
        }

        let image = try await webView.takeSnapshot(configuration: nil)
        if let tiff = image.tiffRepresentation, let bitmap = NSBitmapImageRep(data: tiff), let png = bitmap.representation(using: .png, properties: [:]) {
            try png.write(to: output)
        } else { throw NSError(domain: "snapshot", code: 1) }
        print("SCREENSHOT=\(output.path)")
        window.appearance = NSAppearance(named: .darkAqua)
        try await Task.sleep(for: .milliseconds(300))
        let dark = try await webView.takeSnapshot(configuration: nil)
        let darkURL = output.deletingPathExtension().appendingPathExtension("dark.png")
        if let tiff = dark.tiffRepresentation, let bitmap = NSBitmapImageRep(data: tiff), let png = bitmap.representation(using: .png, properties: [:]) {
            try png.write(to: darkURL)
        } else { throw NSError(domain: "snapshot-dark", code: 1) }
        print("SCREENSHOT_DARK=\(darkURL.path)")

        try await setChanges(false)
        try require(try await texts(".km-change-ins, .km-change-del").isEmpty, "off-clears-rendered-and-code")

        try await setChanges(true)
        _ = try await js("await window.KissmarkEditor.setViewMode('source');")
        try await waitFor("source-highlights") {
            try await texts(".km-change-ins", in: "#source").joined().contains("나쁘다")
        }
        try require(try await texts(".km-change-del", in: "#source").contains("좋다"), "source-deleted-word")
        _ = try await js("await window.KissmarkEditor.setViewMode('render');")
        try await waitFor("render-after-source") {
            try await texts(".ProseMirror .km-change-ins").joined().contains("나쁘다")
        }

        let markdown = try await js("return window.KissmarkEditor.getMarkdown();") as? String
        try require(markdown == Self.modified && changes == 0, "highlight-must-not-edit-document")

        _ = try await js("await window.KissmarkEditor.setMode('edit');")
        let inserted = try await js("window.KissmarkEditor.focus(); const el=document.querySelector('.ProseMirror h1'); const range=document.createRange(); range.selectNodeContents(el); range.collapse(false); const selection=window.getSelection(); selection.removeAllRanges(); selection.addRange(range); return document.execCommand('insertText',false,' 추가');") as? Bool
        try require(inserted == true, "real-dom-edit")
        try await waitFor("edit-refreshes-highlights") {
            try await texts(".ProseMirror h1 .km-change-ins").joined().contains("추가")
        }
        print("RENDERED_CODE_SOURCE_EDIT_CLEAR_NONMUTATION=PASS")
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) { finish("FAIL: WebKit navigation", code: 2) }

    func finish(_ message: String, code: Int32) {
        guard !finished else { return }
        finished = true
        print(message)
        window.orderOut(nil)
        exit(code)
    }
}

@main
struct Runner {
    @MainActor static func main() {
        guard CommandLine.arguments.count == 3 else {
            print("Usage: kissmark-changes-check <Kissmark.app/Contents/Resources> <screenshot.png>")
            exit(64)
        }
        let app = NSApplication.shared
        app.setActivationPolicy(.accessory)
        let probe = ChangesProbe(resources: URL(fileURLWithPath: CommandLine.arguments[1], isDirectory: true), output: URL(fileURLWithPath: CommandLine.arguments[2]))
        probe.start()
        withExtendedLifetime(probe) { app.run() }
    }
}
