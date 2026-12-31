#if os(macOS)
import AppKit
import WebKit

/// WebKit accepts a drop at once and its web process reads the text afterwards. Word empties the drag pasteboard
/// as soon as the drop is accepted, so the page got a drop without text. Text from another app is therefore
/// handed over as a copy that its source cannot empty.
final class DocumentWebView: WKWebView {
    /// What the web process may read as text or HTML.
    private static let textTypes: [NSPasteboard.PasteboardType] = [
        .string, .html, .URL, .init("public.url-name"),
        .init("com.apple.webarchive"), .init("com.apple.WebKit.custom-pasteboard-data"),
    ]
    /// WebKit makes HTML from these, but only when the source has no HTML.
    private static let richTextTypes: [NSPasteboard.PasteboardType] = [.rtf, .rtfd]

    /// Holds the last drop until the next one: WebKit does not say when it has read it.
    private var dropped: NSPasteboard?

    deinit { dropped?.releaseGlobally() }

    override func performDragOperation(_ sender: any NSDraggingInfo) -> Bool {
        guard let copy = copyOfText(in: sender) else { return super.performDragOperation(sender) }
        return super.performDragOperation(DropInfo(sender, pasteboard: copy))
    }

    /// Nil for drags inside the app and for files, whose access is tied to the original pasteboard.
    private func copyOfText(in sender: any NSDraggingInfo) -> NSPasteboard? {
        let source = sender.draggingPasteboard
        guard sender.draggingSource == nil,
              let items = source.pasteboardItems, items.count == 1,
              items[0].availableType(from: [.string]) != nil,
              source.availableType(from: Self.fileTypes) == nil
        else { return nil }
        let item = NSPasteboardItem()
        let types = items[0].types.contains(.html) ? Self.textTypes : Self.textTypes + Self.richTextTypes
        for type in types {
            if let data = items[0].data(forType: type) { item.setData(data, forType: type) }
        }
        let board = dropped ?? .withUniqueName()
        dropped = board
        board.clearContents()
        return board.writeObjects([item]) ? board : nil
    }

    private static let fileTypes = [
        .fileURL, .init("NSFilenamesPboardType"), .init("Apple files promise pasteboard type"),
    ] + NSFilePromiseReceiver.readableDraggedTypes.map { NSPasteboard.PasteboardType($0) }
}

/// The drag as AppKit describes it, with another pasteboard.
private final class DropInfo: NSObject, NSDraggingInfo {
    private let original: any NSDraggingInfo
    let draggingPasteboard: NSPasteboard

    init(_ original: any NSDraggingInfo, pasteboard: NSPasteboard) {
        self.original = original
        draggingPasteboard = pasteboard
    }

    var draggingDestinationWindow: NSWindow? { original.draggingDestinationWindow }
    var draggingSourceOperationMask: NSDragOperation { original.draggingSourceOperationMask }
    var draggingLocation: NSPoint { original.draggingLocation }
    var draggedImageLocation: NSPoint { original.draggedImageLocation }
    var draggedImage: NSImage? { nil }
    var draggingSource: Any? { original.draggingSource }
    var draggingSequenceNumber: Int { original.draggingSequenceNumber }
    var springLoadingHighlight: NSSpringLoadingHighlight { original.springLoadingHighlight }
    var draggingFormation: NSDraggingFormation {
        get { original.draggingFormation }
        set { original.draggingFormation = newValue }
    }
    var animatesToDestination: Bool {
        get { original.animatesToDestination }
        set { original.animatesToDestination = newValue }
    }
    var numberOfValidItemsForDrop: Int {
        get { original.numberOfValidItemsForDrop }
        set { original.numberOfValidItemsForDrop = newValue }
    }
    func slideDraggedImage(to screenPoint: NSPoint) { original.slideDraggedImage(to: screenPoint) }
    func resetSpringLoading() { original.resetSpringLoading() }
    func enumerateDraggingItems(
        options: NSDraggingItemEnumerationOptions, for view: NSView?, classes: [AnyClass],
        searchOptions: [NSPasteboard.ReadingOptionKey: Any],
        using block: @escaping (NSDraggingItem, Int, UnsafeMutablePointer<ObjCBool>) -> Void
    ) {
        original.enumerateDraggingItems(options: options, for: view, classes: classes, searchOptions: searchOptions, using: block)
    }
}
#endif
