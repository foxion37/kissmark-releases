#if os(macOS)
import AppKit
import SwiftUI

/// Window shortcuts the Document web view would otherwise swallow: find/search, the
/// Folder browser's 새 문서 (⌘N) · 저장 (⌘S) · 수정 (⌘E), and the Document zoom (⌘+ ⌘- ⌘0).
@MainActor
final class KissmarkSearchShortcuts {
    static let shared = KissmarkSearchShortcuts()
    private final class Actions {
        weak var find: DocumentFindModel?
        weak var search: DocumentSearchPresentation?
        weak var workspace: FolderBrowserWorkspace?
    }
    private let windows = NSMapTable<NSWindow, Actions>(keyOptions: .weakMemory, valueOptions: .strongMemory)
    private var monitor: Any?

    init() {
        monitor = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { [weak self] event in
            let handled = MainActor.assumeIsolated { self?.handle(event, for: NSApp.keyWindow) == true }
            return handled ? nil : event
        }
    }
    deinit { if let monitor { NSEvent.removeMonitor(monitor) } }

    /// Handle before WKWebView or an inactive menu snapshot consumes the shortcut.
    /// A known search key without an owner stays disabled, rather than reaching another window.
    func handle(_ event: NSEvent, for window: NSWindow?) -> Bool {
        guard event.type == .keyDown else { return false }
        let flags = event.modifierFlags.intersection([.command, .shift, .control, .option])
        let key = Self.shortcutKey(of: event)
        let actions = window.flatMap { windows.object(forKey: $0) }
        if flags.isEmpty, event.keyCode == 53, let find = actions?.find, find.isPresented {
            find.close()
            return true
        }
        // Zoom is app-wide, so its keys work in every window (⌘= has no menu item of its
        // own). A key that changes nothing (at a bound) goes on to the disabled menu item.
        if let zoom = DocumentZoom.Command(key: key, flags: flags) {
            return DocumentZoom.perform(zoom)
        }
        if flags == .command {
            if key == "f" { actions?.find?.present(); return true }
            if key == "g" { actions?.find?.next(); return true }
            // Without a Folder browser (Settings, an empty window) these keys stay with the system.
            if let workspace = actions?.workspace {
                let undoManager = window?.undoManager
                switch key {
                case "s": workspace.saveDocument(undoManager: undoManager); return true
                // ⌘E passes through outside Read Mode (the editor's own ⌘E keeps working).
                case "e" where workspace.session?.mode == .read:
                    workspace.editDocument(undoManager: undoManager); return true
                case "n": workspace.newDraft(undoManager: undoManager); return true
                default: break
                }
            }
        } else if flags == [.command, .shift] {
            if key == "f" { actions?.search?.present(); return true }
            if key == "g" { actions?.find?.previous(); return true }
            if key == "d", let workspace = actions?.workspace {
                workspace.toggleDocumentChanges(undoManager: window?.undoManager); return true
            }
        }
        return false
    }

    /// The key a shortcut is matched by. `charactersIgnoringModifiers` is the layout's own
    /// character, so with a non-Latin input source (한글 두벌식: ⌘F reads "ㄹ") no shortcut
    /// here matched and the Document web view kept the key. `characters` carries the
    /// Latin letter the system matches menu shortcuts by while ⌘ is held, so it stands
    /// in whenever the layout's character is not ASCII.
    private static func shortcutKey(of event: NSEvent) -> String? {
        let plain = event.charactersIgnoringModifiers?.lowercased()
        if let plain, !plain.isEmpty, plain.unicodeScalars.allSatisfy(\.isASCII) { return plain }
        if let typed = event.characters?.lowercased(), !typed.isEmpty,
           typed.unicodeScalars.allSatisfy(\.isASCII) {
            return typed
        }
        return plain
    }

    func register(
        window: NSWindow,
        find: DocumentFindModel? = nil,
        search: DocumentSearchPresentation? = nil,
        workspace: FolderBrowserWorkspace? = nil
    ) {
        let entry = windows.object(forKey: window) ?? Actions()
        if let find { entry.find = find }
        if let search { entry.search = search }
        if let workspace { entry.workspace = workspace }
        windows.setObject(entry, forKey: window)
    }
    func unregister(
        window: NSWindow,
        find: DocumentFindModel? = nil,
        search: DocumentSearchPresentation? = nil,
        workspace: FolderBrowserWorkspace? = nil
    ) {
        guard let entry = windows.object(forKey: window) else { return }
        if let find, entry.find === find { entry.find = nil }
        if let search, entry.search === search { entry.search = nil }
        if let workspace, entry.workspace === workspace { entry.workspace = nil }
        if entry.find == nil && entry.search == nil && entry.workspace == nil { windows.removeObject(forKey: window) }
    }
}

struct KissmarkSearchShortcutBridge: NSViewRepresentable {
    var find: DocumentFindModel? = nil
    var search: DocumentSearchPresentation? = nil
    var workspace: FolderBrowserWorkspace? = nil
    func makeNSView(context: Context) -> BindingView {
        let view = BindingView()
        view.configure(find: find, search: search, workspace: workspace)
        return view
    }
    func updateNSView(_ view: BindingView, context: Context) { view.configure(find: find, search: search, workspace: workspace) }
    static func dismantleNSView(_ view: BindingView, coordinator: ()) { view.detach() }

    final class BindingView: NSView {
        private weak var registeredWindow: NSWindow?
        private var find: DocumentFindModel?
        private var search: DocumentSearchPresentation?
        private var workspace: FolderBrowserWorkspace?
        override func viewDidMoveToWindow() { super.viewDidMoveToWindow(); attach() }
        func configure(find: DocumentFindModel?, search: DocumentSearchPresentation?, workspace: FolderBrowserWorkspace?) {
            guard self.find !== find || self.search !== search || self.workspace !== workspace else { return }
            detach()
            self.find = find
            self.search = search
            self.workspace = workspace
            attach()
        }
        private func attach() {
            guard registeredWindow !== window else { return }
            detach()
            guard let window else { return }
            KissmarkSearchShortcuts.shared.register(window: window, find: find, search: search, workspace: workspace)
            registeredWindow = window
        }
        func detach() {
            if let registeredWindow {
                KissmarkSearchShortcuts.shared.unregister(window: registeredWindow, find: find, search: search, workspace: workspace)
            }
            registeredWindow = nil
        }
    }
}
#endif
