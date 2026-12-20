//
//  KissmarkApp.swift
//  Kissmark
//
//  Created by 김성규 on 7/14/26.
//

import SwiftUI
#if os(macOS)
import AppKit
#endif

@main
struct KissmarkApp: App {
    @State private var updateController = KissmarkUpdateController()
    @State private var mirror = MirrorCoordinator()

    init() {
        KissmarkLocalization.captureLaunchPreferences()
        KissmarkType.registerFontsIfNeeded()
    }

    var body: some Scene {
        #if os(macOS)
        WindowGroup {
            AppRootView()
                .environment(updateController)
                .environment(mirror)
                .defaultAppStorage(KissmarkDefaults.app)
                .frame(
                    minWidth: KissmarkWindowChrome.minimumContentSize.width,
                    minHeight: KissmarkWindowChrome.minimumContentSize.height
                )
                #if DEBUG
                .onAppear {
                    if AppLaunchRoute.isUITestGate() {
                        NSApp.setActivationPolicy(.regular)
                        NSApp.activate(ignoringOtherApps: true)
                    }
                }
                #endif
        }
        .windowStyle(.titleBar)
        .defaultSize(width: launchWindowSize.width, height: launchWindowSize.height)
        .windowResizability(.contentMinSize)
        .commands {
            openCommands
            KissmarkSearchCommands()
        }

        // A plain `Window` scene instead of `Settings`: SwiftUI's Settings scene
        // ignores `windowResizability`, reports a finite content maximum, and
        // re-fits itself on every tab switch, so the user could not resize it.
        // ⌘, is restored by the `.appSettings` command below.
        Window(String.kissmarkLocalized("설정"), id: KissmarkWindowChrome.settingsWindowID) {
            KissmarkSettingsView()
                .environment(updateController)
                .environment(mirror)
                .defaultAppStorage(KissmarkDefaults.app)
        }
        .defaultSize(
            width: KissmarkMetrics.settingsDefaultSize.width,
            height: KissmarkMetrics.settingsDefaultSize.height
        )
        .windowResizability(.contentMinSize)
        #else
        WindowGroup {
            AppRootView()
                .environment(updateController)
                .environment(mirror)
                .defaultAppStorage(KissmarkDefaults.app)
        }
        .commands {
            openCommands
            KissmarkSearchCommands()
        }
        #endif
    }

    #if os(macOS)
    /// The window opens at the Document reading column width; the Folder browser
    /// re-applies the same size once its window exists, clamped to the screen.
    private var launchWindowSize: CGSize { KissmarkWindowChrome.launchContentSize() }
    #endif

    @CommandsBuilder
    private var openCommands: some Commands {
        CommandGroup(replacing: .newItem) {
            KissmarkNewDocumentCommand()
            Button(String.kissmarkLocalized("열기")) {
                NotificationCenter.default.post(name: .kissmarkChooseFolder, object: nil)
            }
            .keyboardShortcut("o", modifiers: [.command])
        }
        // After New/Open, not replacing `.saveItem`: that group also holds Close (⌘W).
        CommandGroup(after: .newItem) {
            KissmarkSaveCommands()
        }
        CommandGroup(before: .toolbar) {
            Button(String.kissmarkLocalized("새로고침")) {
                NotificationCenter.default.post(name: .kissmarkReload, object: nil)
            }
            .keyboardShortcut("r", modifiers: [.command])
        }
        #if os(macOS)
        CommandGroup(after: .saveItem) {
            KissmarkExportCommands()
        }
        CommandGroup(before: .toolbar) {
            KissmarkChangesCommand()
            Divider()
            KissmarkZoomCommands()
            Divider()
        }
        CommandGroup(replacing: .sidebar) {
            KissmarkSidebarCommand()
        }
        #endif
        #if os(macOS)
        CommandGroup(after: .undoRedo) {
            Button(String.kissmarkLocalized("텍스트 정리")) {
                NotificationCenter.default.post(name: .kissmarkCleanTypography, object: nil)
            }
            .keyboardShortcut("l", modifiers: [.command, .shift])
        }
        CommandGroup(replacing: .appSettings) {
            KissmarkSettingsCommand()
        }
        #endif
    }
}

extension FocusedValues {
    /// The focused window's Folder browser, for 새 문서 · 저장 · 수정.
    @Entry var documentWorkspace: FolderBrowserWorkspace?
    /// The focused macOS window's sidebar, for 사이드바 보기 · 숨기기 (⌃⌘S).
    @Entry var sidebarPresentation: Binding<KissmarkSidebarPresentation>?
}

private struct KissmarkNewDocumentCommand: View {
    @FocusedValue(\.documentWorkspace) private var workspace: FolderBrowserWorkspace?

    var body: some View {
        Button(String.kissmarkLocalized("새 문서")) { [workspace] in workspace?.newDraft() }
            .keyboardShortcut("n", modifiers: .command)
            .disabled(workspace == nil)
    }
}

/// 변경 표시 in the View menu: checked while on, disabled without a Document.
private struct KissmarkChangesCommand: View {
    @FocusedValue(\.documentWorkspace) private var workspace: FolderBrowserWorkspace?

    var body: some View {
        Toggle(String.kissmarkLocalized("변경 표시"), isOn: Binding(
            get: { workspace?.session?.showsChanges == true },
            set: { _ in workspace?.toggleDocumentChanges() }
        ))
        .keyboardShortcut("d", modifiers: [.command, .shift])
        .disabled(workspace?.session == nil)
    }
}

/// 저장 in Edit Mode, 수정 in Read Mode; the other one is disabled.
private struct KissmarkSaveCommands: View {
    @FocusedValue(\.documentWorkspace) private var workspace: FolderBrowserWorkspace?

    var body: some View {
        Group {
            Button(String.kissmarkLocalized("저장")) { [workspace] in workspace?.saveDocument() }
                .keyboardShortcut("s", modifiers: .command)
                .disabled(workspace?.session?.mode != .edit)
            Button(String.kissmarkLocalized("수정")) { [workspace] in workspace?.editDocument() }
                .keyboardShortcut("e", modifiers: .command)
                .disabled(workspace?.session?.mode != .read)
        }
    }
}

#if os(macOS)
/// Replaces the standard Settings item so ⌘, opens the Kissmark settings window.
private struct KissmarkSettingsCommand: View {
    @Environment(\.openWindow) private var openWindow

    var body: some View {
        Button(String.kissmarkLocalized("설정…")) {
            openWindow(id: KissmarkWindowChrome.settingsWindowID)
        }
        .keyboardShortcut(",", modifiers: [.command])
    }
}

/// 사이드바 보기 · 숨기기 in the View menu, the standard ⌃⌘S.
private struct KissmarkSidebarCommand: View {
    @FocusedValue(\.sidebarPresentation) private var sidebar: Binding<KissmarkSidebarPresentation>?

    var body: some View {
        Button(String.kissmarkLocalized(sidebar?.wrappedValue.isVisible == false ? "사이드바 보기" : "사이드바 숨기기")) {
            let reduceMotion = NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
            withAnimation(KissmarkMotion.spring(reduceMotion: reduceMotion)) { sidebar?.wrappedValue.toggle() }
        }
        .keyboardShortcut("s", modifiers: [.control, .command])
        .disabled(sidebar == nil)
    }
}

/// 실제 크기 · 확대 · 축소 in the View menu: the app-wide `DocumentZoom`. The key monitor
/// (`KissmarkSearchShortcuts`) handles the keys first so the web view cannot take them.
private struct KissmarkZoomCommands: View {
    // Commands sit outside the window's view environment, so the store is named here.
    @AppStorage(DocumentZoom.storageKey, store: KissmarkDefaults.app) private var zoom = DocumentZoom.actualSize

    var body: some View {
        Group {
            item("실제 크기", .actualSize, key: "0")
            item("확대", .zoomIn, key: "+")
            item("축소", .zoomOut, key: "-")
        }
    }

    private func item(_ title: String.LocalizationValue, _ command: DocumentZoom.Command, key: KeyEquivalent) -> some View {
        Button(String.kissmarkLocalized(title)) { DocumentZoom.perform(command) }
            .keyboardShortcut(key, modifiers: .command)
            .disabled(DocumentZoom.target(of: command, from: DocumentZoom.clamped(zoom)) == nil)
    }
}
#endif
