import Foundation
import Testing
import WebKit
@testable import Kissmark

@MainActor
struct DocumentSurfacePolicyTests {

    @Test("Document surface HTML stays local-only")
    func documentSurfaceHTMLIsLocal() throws {
        let url = try #require(Bundle.main.url(forResource: "editor", withExtension: "html"))
        let html = try String(contentsOf: url, encoding: .utf8)
        #expect(!html.contains("https://"))
        #expect(!html.contains("cdn."))
    }

    @Test("Editor bundle assets are present for WYSIWYG Edit Mode")
    func editorAssetsPresent() {
        #expect(Bundle.main.url(forResource: "editor", withExtension: "html") != nil)
        #expect(Bundle.main.url(forResource: "editor.bundle", withExtension: "js") != nil)
        #expect(Bundle.main.url(forResource: "editor.bundle", withExtension: "css") != nil)
        #expect(Bundle.main.url(forResource: "reader", withExtension: "css") != nil)
    }

    @Test("Editor navigation stays on the bundled editor page")
    func editorNavigationStaysOnItsPage() throws {
        let page = try #require(EditorNavigationPolicy.page)
        let anchor = try #require(URL(string: page.absoluteString + "#title"))
        #expect(EditorNavigationPolicy.allows(page, type: .other))
        #expect(EditorNavigationPolicy.allows(page, type: .reload))
        #expect(EditorNavigationPolicy.allows(anchor, type: .linkActivated))
        #expect(!EditorNavigationPolicy.allows(page, type: .linkActivated))
        #expect(!EditorNavigationPolicy.allows(URL(string: page.absoluteString + "?q#title"), type: .linkActivated))

        let sibling = page.deletingLastPathComponent().appendingPathComponent("other.md")
        #expect(!EditorNavigationPolicy.allows(sibling, type: .linkActivated))
        #expect(!EditorNavigationPolicy.allows(URL(fileURLWithPath: "/tmp/editor.html"), type: .other))

        for remote in ["https://example.com", "http://localhost:3000", "javascript:alert(1)", "about:blank"] {
            #expect(!EditorNavigationPolicy.allows(URL(string: remote), type: .other))
        }
        #expect(!EditorNavigationPolicy.allows(nil, type: .other))
    }

    @Test("Editor HTML CSP forbids network and remote script loads")
    func editorHTMLHasRestrictiveCSP() throws {
        let url = try #require(Bundle.main.url(forResource: "editor", withExtension: "html"))
        let html = try String(contentsOf: url, encoding: .utf8)
        #expect(html.contains("Content-Security-Policy"))
        #expect(html.contains("default-src 'none'"))
        #expect(html.contains("script-src 'self'"))
        #expect(html.contains("connect-src 'none'"))
        #expect(html.contains("img-src 'none'"))
        #expect(!html.contains("https://"))
        #expect(!html.contains("cdn."))
    }

    @Test("Reader fixture route needs both DEBUG and the UI test gate")
    func readerFixtureRouteIsGated() {
        let arguments = ["Kissmark", "-ui-test-state", "reader-fixture"]
        #expect(AppLaunchRoute.resolve(arguments: arguments, environment: [:], isDebug: true) == .folderSelection)
        #expect(AppLaunchRoute.resolve(arguments: arguments, environment: ["KISSMARK_UI_TEST": "1"], isDebug: false) == .folderSelection)
        #expect(AppLaunchRoute.resolve(arguments: arguments, environment: ["KISSMARK_UI_TEST": "1"], isDebug: true) == .readerFixture)
        #expect(AppLaunchRoute.resolve(arguments: ["Kissmark", "-KISSMARK_UI_TEST", "1", "-ui-test-state", "editor-fixture"], environment: [:], isDebug: true) == .editorFixture)
        #expect(AppLaunchRoute.resolve(arguments: ["Kissmark", "-ui-test-state", "editor-fixture"], environment: ["KISSMARK_UI_TEST": "1"], isDebug: true) == .editorFixture)
    }

    @Test("The bootstrap script boots the page in the Document's view")
    func bootstrapCarriesTheInitialView() {
        let limit = DocumentSession.sourceOnlyByteLimit
        let large = DocumentSession(snapshot: DocumentFileSnapshot(
            url: URL(fileURLWithPath: "/tmp/Large.md"),
            text: String(repeating: "a", count: limit + 1),
            version: DocumentFileVersion(modificationDate: .distantPast, fileSize: 0)
        ))
        let script = { (view: DocumentViewMode) in
            DocumentSurfaceView.bootstrapScript(text: "# A", mode: .read, viewMode: view, style: [:], ui: "{}")
        }
        #expect(script(large.viewMode).contains("window.__KISSMARK_INITIAL_VIEW__ = 'source';"))
        #expect(script(.render).contains("window.__KISSMARK_INITIAL_VIEW__ = 'render';"))
    }
}
