// Release builds are GUI-subsystem apps: no console window.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod archive;
mod export;
mod files;
mod review;
#[cfg(windows)]
mod mirror;
mod search;
mod settings;
#[cfg(windows)]
#[path = "mcp/path.rs"]
mod document_path;
#[cfg(windows)]
mod connections;
#[cfg(windows)]
#[path = "mcp/discovery.rs"]
mod discovery;
#[cfg(windows)]
mod pipe;
#[cfg(windows)]
#[path = "mcp/transport.rs"]
mod transport;
#[cfg(windows)]
#[path = "mcp/wire.rs"]
mod wire;

use std::sync::Mutex;
use tauri::Manager;

/// Tauri has no app ACL manifest here (build.rs declares none), so every window may call every app command.
/// The window an invoke came from is checked instead, against the list of what that window's pages call
/// (ui/commands.test.mjs). A command on neither list is refused everywhere, so a new one has to be listed on
/// purpose. The editor frame shares the shell's label.
const MAIN_COMMANDS: &[&str] = &[
    "pick_folder", "list_dir", "existing", "load_settings", "save_settings", "open_settings",
    "read_document", "document_version", "open_document", "close_document",
    "write_document", "create_document", "rename_mirrored_document", "mirror_document",
    "save_draft_recovery", "delete_draft_recovery", "list_draft_recovery",
    "review_open", "review_action", "review_refresh",
    "take_external_open", "finish_external_open", "finish_external_review",
    "search_folder", "cancel_search", "reveal_in_explorer",
    "archive_document", "archive_source", "pick_archive_folder",
    "export_save", "export_notion", "export_google_device_code", "export_google_poll", "export_drive_upload",
    "export_secret_has", "export_secret_delete", "export_open_link",
    "system_appearance", "open_release_page",
];
const SETTINGS_COMMANDS: &[&str] = &[
    "load_preferences", "save_preferences", "show_localized_settings", "markdown_default_apps", "open_default_apps",
    "load_mirror", "pick_mirror_target", "remove_mirror_target", "send_mirror_all",
    "list_connection_instances", "probe_connection_instance", "discover_connection_clients",
    "load_connection_selections", "set_connection_selection", "connection_helper_path", "pick_connection_project",
    "archive_folder", "pick_archive_folder",
    "system_appearance", "open_release_page",
];

fn allowed(window: &str, command: &str) -> bool {
    match window {
        "main" => MAIN_COMMANDS.contains(&command),
        settings::WINDOW => SETTINGS_COMMANDS.contains(&command),
        _ => false,
    }
}

#[derive(serde::Serialize)]
struct SystemAppearance {
    accent: Option<String>,
    version: String,
}

#[tauri::command]
fn system_appearance(app: tauri::AppHandle) -> SystemAppearance {
    #[cfg(windows)]
    let accent = {
        use std::{mem::size_of_val, ptr::null_mut};
        use windows_sys::Win32::System::Registry::{RegGetValueW, HKEY_CURRENT_USER, RRF_RT_REG_DWORD};

        let mut abgr = 0u32;
        let mut size = size_of_val(&abgr) as u32;
        // SAFETY: The names are terminated wide strings. The output buffer holds one DWORD.
        let status = unsafe {
            RegGetValueW(
                HKEY_CURRENT_USER,
                windows_sys::w!("Software\\Microsoft\\Windows\\DWM"),
                windows_sys::w!("AccentColor"),
                RRF_RT_REG_DWORD,
                null_mut(),
                (&mut abgr as *mut u32).cast(),
                &mut size,
            )
        };
        let [red, green, blue, _alpha] = abgr.to_le_bytes();
        (status == 0).then(|| format!("#{red:02X}{green:02X}{blue:02X}"))
    };
    #[cfg(not(windows))]
    let accent = None;

    SystemAppearance {
        accent,
        version: app.package_info().version.to_string(),
    }
}

/// Hands a URL to the Windows shell to open. `false` when nothing could be started.
#[cfg(windows)]
pub(crate) fn shell_open(target: &str) -> bool {
    use std::ptr::{null, null_mut};
    use windows_sys::Win32::UI::{Shell::ShellExecuteW, WindowsAndMessaging::SW_SHOWNORMAL};

    let target: Vec<u16> = target.encode_utf16().chain(std::iter::once(0)).collect();
    // SAFETY: Both strings are terminated wide strings. The remaining pointers are optional.
    let result = unsafe { ShellExecuteW(null_mut(), windows_sys::w!("open"), target.as_ptr(), null(), null(), SW_SHOWNORMAL) };
    result as isize > 32
}

#[tauri::command]
fn open_release_page() -> Result<(), &'static str> {
    #[cfg(windows)]
    if shell_open("https://github.com/foxion37/kissmark-releases/releases/latest") {
        return Ok(());
    }
    Err("openReleaseFailed")
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct MarkdownDefaultApps {
    md: Option<String>,
    markdown: Option<String>,
    is_default: bool,
}

#[tauri::command]
fn markdown_default_apps() -> Result<MarkdownDefaultApps, &'static str> {
    #[cfg(windows)]
    {
        use windows_sys::Win32::UI::Shell::{ASSOCSTR_EXECUTABLE, ASSOCSTR_FRIENDLYAPPNAME};

        let md = windows_sys::w!(".md");
        let markdown = windows_sys::w!(".markdown");
        let current = std::env::current_exe().ok();
        let is_kissmark = |ext| {
            let executable = association(ext, ASSOCSTR_EXECUTABLE).ok().flatten();
            current.as_ref().and_then(|p| p.to_str()).zip(executable).is_some_and(|(a, b)| a.eq_ignore_ascii_case(&b))
        };
        return Ok(MarkdownDefaultApps {
            md: association(md, ASSOCSTR_FRIENDLYAPPNAME)?,
            markdown: association(markdown, ASSOCSTR_FRIENDLYAPPNAME)?,
            is_default: is_kissmark(md) && is_kissmark(markdown),
        });
    }
    #[cfg(not(windows))]
    Err("defaultAppQueryFailed")
}

#[cfg(windows)]
fn association(extension: *const u16, field: windows_sys::Win32::UI::Shell::ASSOCSTR) -> Result<Option<String>, &'static str> {
    use std::ptr::{null, null_mut};
    use windows_sys::Win32::UI::Shell::{AssocQueryStringW, ASSOCF_INIT_IGNOREUNKNOWN};

    let mut len = 0;
    // SAFETY: extension is a Windows wide string literal. A null buffer asks for the required length.
    let status = unsafe { AssocQueryStringW(ASSOCF_INIT_IGNOREUNKNOWN, field, extension, null(), null_mut(), &mut len) };
    match status as u32 {
        0x8007_0483 | 0x8007_0002 => return Ok(None), // ERROR_NO_ASSOCIATION / ERROR_FILE_NOT_FOUND
        1 if len > 0 => {} // S_FALSE: required length including the terminator
        _ => return Err("defaultAppQueryFailed"),
    }
    let mut buf = vec![0; len as usize];
    // SAFETY: the output buffer holds len wide characters and is exclusively borrowed here.
    let status = unsafe { AssocQueryStringW(ASSOCF_INIT_IGNOREUNKNOWN, field, extension, null(), buf.as_mut_ptr(), &mut len) };
    if status != 0 || len == 0 || len as usize > buf.len() {
        return Err("defaultAppQueryFailed");
    }
    buf.truncate(len as usize - 1);
    Ok(Some(String::from_utf16_lossy(&buf)))
}

#[tauri::command]
fn open_default_apps() -> Result<(), &'static str> {
    #[cfg(windows)]
    if shell_open("ms-settings:defaultapps") {
        return Ok(());
    }
    Err("openDefaultAppsFailed")
}

#[tauri::command]
async fn show_localized_settings(
    title: String,
    window: tauri::WebviewWindow,
    ready: tauri::State<'_, settings::SettingsReady>,
) -> Result<(), &'static str> {
    let _ = window.set_title(&title);
    settings::show_settings(window, ready).await.map_err(|_| "showSettingsFailed")
}

/// Wraps the generated handler. Plugin commands (`plugin:...`, the core window and event ones) never reach it;
/// the capability files cover those.
fn scoped<R: tauri::Runtime>(
    inner: impl Fn(tauri::ipc::Invoke<R>) -> bool + Send + Sync + 'static,
) -> impl Fn(tauri::ipc::Invoke<R>) -> bool + Send + Sync + 'static {
    move |invoke| {
        let ok = allowed(invoke.message.webview().label(), invoke.message.command());
        if !ok {
            let cmd = invoke.message.command().to_string();
            invoke.resolver.reject(format!("Command {cmd} is not available to this window"));
            return true;
        }
        inner(invoke)
    }
}

/// The pages a window may show as its own top-level page: the app's (`http://tauri.localhost`, the origin of
/// the bundled files; no dev server is configured) and `about:`. A dropped link or a frame's `parent.location`
/// must not replace the shell. WebView2 asks about the top-level frame only, so the editor and print frames
/// are not involved.
fn app_page(url: &tauri::Url) -> bool {
    url.scheme() == "about" || (url.scheme() == "http" && url.host_str() == Some("tauri.localhost") && url.port().is_none())
}

fn main() {
    tauri::Builder::default()
        // Registered first (the plugin requires it). A second launch exits at once; this brings the first window forward.
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.unminimize();
                let _ = w.set_focus();
            }
        }))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri::plugin::Builder::<_, ()>::new("navigation-guard").on_navigation(|_, url| app_page(url)).build())
        .manage(Mutex::new(files::State::default()))
        .manage(settings::SettingsReady::default())
        .manage(search::Searches::default())
        .manage(Mutex::new(review::ReviewState::default()))
        // Both title bars take the saved Appearance now, not the OS theme: the shell window is already built.
        .setup(|app| {
            settings::apply_saved_native_theme(app.handle());
            #[cfg(windows)]
            {
                app.manage(pipe::ExternalOpen::default());
                app.manage(mirror::Mirrors::default());
                pipe::start(app.handle().clone())?;
                let connections = connections::Registry::default();
                connections::start(connections.clone())?;
                app.manage(connections);
            }
            Ok(())
        })
        .invoke_handler(scoped(tauri::generate_handler![
            files::pick_folder,
            files::list_dir,
            files::read_document,
            files::document_version,
            files::open_document,
            files::close_document,
            review::review_open,
            review::review_action,
            review::review_refresh,
            #[cfg(windows)]
            pipe::take_external_open,
            #[cfg(windows)]
            pipe::finish_external_open,
            #[cfg(windows)]
            pipe::finish_external_review,
            #[cfg(windows)]
            connections::list_connection_instances,
            #[cfg(windows)]
            connections::probe_connection_instance,
            #[cfg(windows)]
            connections::discover_connection_clients,
            files::write_document,
            files::create_document,
            #[cfg(windows)]
            mirror::rename_mirrored_document,
            #[cfg(windows)]
            mirror::mirror_document,
            #[cfg(windows)]
            mirror::load_mirror,
            #[cfg(windows)]
            mirror::pick_mirror_target,
            #[cfg(windows)]
            mirror::remove_mirror_target,
            #[cfg(windows)]
            mirror::send_mirror_all,
            files::existing,
            settings::load_settings,
            settings::save_settings,
            settings::load_preferences,
            settings::save_preferences,
            settings::open_settings,
            show_localized_settings,
            settings::save_draft_recovery,
            settings::delete_draft_recovery,
            settings::list_draft_recovery,
            settings::load_connection_selections,
            settings::set_connection_selection,
            settings::connection_helper_path,
            settings::pick_connection_project,
            search::search_folder,
            search::cancel_search,
            files::reveal_in_explorer,
            archive::archive_document,
            archive::archive_source,
            archive::archive_folder,
            archive::pick_archive_folder,
            export::export_save,
            export::export_notion,
            export::export_google_device_code,
            export::export_google_poll,
            export::export_drive_upload,
            export::export_secret_has,
            export::export_secret_delete,
            export::export_open_link,
            system_appearance,
            open_release_page,
            markdown_default_apps,
            open_default_apps,
        ]))
        .on_window_event(|window, event| match (window.label(), event) {
            // The close button hides Settings instead of destroying it: the next open is the same window at the
            // same size. Its pending `save_preferences` also finishes, since the page lives on.
            (settings::WINDOW, tauri::WindowEvent::CloseRequested { api, .. }) => {
                api.prevent_close();
                let _ = window.hide();
            }
            // The shell going away takes Settings with it, so a hidden window never keeps the app running.
            ("main", tauri::WindowEvent::Destroyed) => {
                if let Some(w) = window.app_handle().get_webview_window(settings::WINDOW) {
                    let _ = w.destroy();
                }
            }
            _ => {}
        })
        .run(tauri::generate_context!())
        .expect("error while running Kissmark");
}

#[cfg(test)]
mod tests {
    use super::{allowed, app_page, MAIN_COMMANDS, SETTINGS_COMMANDS};
    use std::collections::BTreeSet;

    const EXPORT_COMMANDS: &[&str] = &[
        "export_save", "export_notion", "export_google_device_code", "export_google_poll", "export_drive_upload",
        "export_secret_has", "export_secret_delete", "export_open_link",
    ];

    /// No command may hand a stored credential to the webview, so a new export command has to be added here on purpose.
    #[test]
    fn the_registered_export_commands_are_the_listed_ones() {
        let registered: Vec<&str> = include_str!("main.rs")
            .lines()
            .filter_map(|line| line.trim().strip_prefix("export::")?.strip_suffix(','))
            .collect();
        assert_eq!(registered, EXPORT_COMMANDS);
    }

    #[test]
    fn every_registered_command_is_listed_for_a_window_and_the_reverse() {
        let handler = include_str!("main.rs").split_once("generate_handler![").unwrap().1.split_once("]))").unwrap().0;
        let registered: BTreeSet<&str> = handler
            .lines()
            .map(str::trim)
            .filter(|line| !line.is_empty() && !line.starts_with('#'))
            .map(|line| line.trim_end_matches(',').rsplit("::").next().unwrap())
            .collect();
        let listed: BTreeSet<&str> = MAIN_COMMANDS.iter().chain(SETTINGS_COMMANDS).copied().collect();
        assert_eq!(registered, listed);
    }

    #[test]
    fn only_the_app_pages_may_be_the_top_level_page() {
        let ok = |url: &str| app_page(&url.parse().unwrap());
        for url in ["http://tauri.localhost/", "http://tauri.localhost/index.html?settings", "about:blank"] {
            assert!(ok(url), "{url}");
        }
        for url in [
            "https://example.com/", "http://tauri.localhost.evil.test/", "http://tauri.localhost:8080/",
            "https://tauri.localhost/", "file:///C:/a.md", "data:text/html,x",
        ] {
            assert!(!ok(url), "{url}");
        }
    }

    #[test]
    fn each_window_reaches_only_its_own_commands() {
        for c in ["load_preferences", "save_preferences", "show_localized_settings", "markdown_default_apps", "open_default_apps"] {
            assert!(allowed("settings", c));
            assert!(!allowed("main", c), "{c} belongs to the Settings window alone");
        }
        for c in [
            "list_connection_instances", "probe_connection_instance", "discover_connection_clients",
            "load_connection_selections", "set_connection_selection", "connection_helper_path", "pick_connection_project",
        ] {
            assert!(allowed("settings", c));
            assert!(!allowed("main", c) && !allowed("other", c), "{c} belongs to the Settings window alone");
        }
        for c in ["load_settings", "save_settings", "read_document", "open_document", "close_document", "write_document", "pick_folder", "search_folder", "open_settings", "reveal_in_explorer", "archive_document", "archive_source"] {
            assert!(allowed("main", c));
            assert!(!allowed("settings", c), "{c}");
        }
        assert!(!allowed("other", "load_preferences") && !allowed("other", "load_settings"));
        for c in ["load_mirror", "pick_mirror_target", "remove_mirror_target", "send_mirror_all"] {
            assert!(allowed("settings", c));
            assert!(!allowed("main", c) && !allowed("other", c));
        }
        for c in EXPORT_COMMANDS {
            assert!(allowed("main", c), "{c} belongs to the shell");
            assert!(!allowed("settings", c) && !allowed("other", c), "{c}");
        }
        assert!(allowed("main", "mirror_document"));
        assert!(!allowed("settings", "mirror_document"));
        for c in ["system_appearance", "open_release_page", "pick_archive_folder"] {
            assert!(allowed("main", c) && allowed("settings", c), "{c} is shared by both windows");
            assert!(!allowed("other", c), "{c}");
        }
        assert!(allowed("settings", "archive_folder") && !allowed("main", "archive_folder"));
        for window in ["main", "settings", "other"] {
            assert!(!allowed(window, "a_command_on_no_list"), "{window}");
        }
    }
}
