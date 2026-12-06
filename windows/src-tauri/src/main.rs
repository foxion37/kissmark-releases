// Release builds are GUI-subsystem apps: no console window.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod files;
mod search;
mod settings;

use std::sync::Mutex;
use tauri::Manager;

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
        .manage(Mutex::new(files::State::default()))
        .manage(search::Searches::default())
        .invoke_handler(tauri::generate_handler![
            files::pick_folder,
            files::list_dir,
            files::read_document,
            files::write_document,
            files::create_document,
            files::rename_document,
            files::existing,
            settings::load_settings,
            settings::save_settings,
            settings::save_draft_recovery,
            settings::delete_draft_recovery,
            settings::list_draft_recovery,
            search::search_folder,
            search::cancel_search,
        ])
        .run(tauri::generate_context!())
        .expect("error while running Kissmark");
}
