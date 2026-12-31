#if os(macOS)
import AppKit
import Testing
import WebKit
@testable import Kissmark

@MainActor
struct DocumentWebViewTests {

    @Test("Dropped text arrives although its app empties the pasteboard at once, as Word does")
    func dropSurvivesAnEmptiedPasteboard() async throws {
        let view = DocumentWebView(frame: NSRect(x: 0, y: 0, width: 300, height: 200))
        let window = NSWindow(contentRect: view.frame, styleMask: [.titled], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = view
        window.orderBack(nil)
        defer { window.orderOut(nil) }
        view.loadHTMLString("""
        <body style="margin:0;height:200px"><script>
        var over = false, got = null;
        ondragover = e => { e.preventDefault(); over = true; };
        ondrop = e => { e.preventDefault(); got = e.dataTransfer.getData('text/plain') + '|' + /<b[ >]/.test(e.dataTransfer.getData('text/html')); };
        var loaded = true;
        </script>
        """, baseURL: nil)
        #expect(try await value("window.loaded", in: view) as? Bool == true)

        let pasteboard = NSPasteboard.withUniqueName()
        defer { pasteboard.releaseGlobally() }
        let item = NSPasteboardItem()
        item.setString("DROP", forType: .string)
        item.setString("<b>DROP</b>", forType: .html)
        pasteboard.clearContents()
        pasteboard.writeObjects([item])

        let drag = DragFromAnotherApp(pasteboard, over: window)
        _ = view.draggingEntered(drag)
        _ = view.draggingUpdated(drag)
        #expect(try await value("window.over || null", in: view) as? Bool == true)
        #expect(view.prepareForDragOperation(drag))
        #expect(view.performDragOperation(drag))
        pasteboard.clearContents()

        #expect(try await value("window.got", in: view) as? String == "DROP|true")
    }

    /// The value once the page has one, or nil after ten seconds.
    private func value(_ script: String, in view: WKWebView) async throws -> Any? {
        for _ in 0..<100 {
            if let value = try? await view.evaluateJavaScript(script), !(value is NSNull) { return value }
            try await Task.sleep(for: .milliseconds(100))
        }
        return nil
    }
}

private final class DragFromAnotherApp: NSObject, NSDraggingInfo {
    let draggingPasteboard: NSPasteboard
    let draggingDestinationWindow: NSWindow?
    let draggingSourceOperationMask: NSDragOperation = .copy
    let draggingLocation = NSPoint(x: 100, y: 100)
    let draggedImageLocation = NSPoint(x: 100, y: 100)
    let draggedImage: NSImage? = nil
    let draggingSource: Any? = nil
    let draggingSequenceNumber = 1
    let springLoadingHighlight = NSSpringLoadingHighlight.none
    var draggingFormation = NSDraggingFormation.default
    var animatesToDestination = false
    var numberOfValidItemsForDrop = 1

    init(_ pasteboard: NSPasteboard, over window: NSWindow) {
        draggingPasteboard = pasteboard
        draggingDestinationWindow = window
    }

    func slideDraggedImage(to screenPoint: NSPoint) {}
    func resetSpringLoading() {}
    func enumerateDraggingItems(
        options: NSDraggingItemEnumerationOptions, for view: NSView?, classes: [AnyClass],
        searchOptions: [NSPasteboard.ReadingOptionKey: Any],
        using block: @escaping (NSDraggingItem, Int, UnsafeMutablePointer<ObjCBool>) -> Void
    ) {}
}
#endif
