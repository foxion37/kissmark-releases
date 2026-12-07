use crate::files::{refresh_pending_pins, FileError, State};
use crate::settings;
use std::fs;
use std::io::{self, ErrorKind};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use tauri_plugin_dialog::DialogExt;

fn archive_subdirectory(parent: &Path, name: &str) -> Result<PathBuf, FileError> {
    let path = parent.join(name);
    match fs::create_dir(&path) {
        Ok(()) => {}
        Err(e) if e.kind() == ErrorKind::AlreadyExists => {}
        Err(_) => return Err(FileError::WriteFailed),
    }
    let canonical = dunce::canonicalize(&path).map_err(|_| FileError::WriteFailed)?;
    if canonical.parent() != Some(parent)
        || !canonical.file_name().and_then(|n| n.to_str()).is_some_and(|n| n.eq_ignore_ascii_case(name))
        || !canonical.is_dir()
    {
        return Err(FileError::OutsideFolder);
    }
    Ok(canonical)
}

fn copy_document(state: &State, path: &str, archive_folder: &Path) -> Result<PathBuf, FileError> {
    let source = state.reveal_target(path)?;
    let mut input = fs::File::open(&source).map_err(|_| FileError::NotFound)?;
    let inbox = archive_subdirectory(archive_folder, "Inbox")?;
    let directory = archive_subdirectory(&inbox, "Kissmark")?;
    let name = source.file_name().ok_or(FileError::InvalidName)?;
    let stem = source.file_stem().ok_or(FileError::InvalidName)?;
    let ext = source.extension();

    let mut file = tempfile::NamedTempFile::new_in(&directory).map_err(|_| FileError::WriteFailed)?;
    io::copy(&mut input, &mut file).map_err(|_| FileError::WriteFailed)?;
    for index in 0.. {
        let destination = if index == 0 {
            directory.join(name)
        } else {
            let mut numbered = stem.to_os_string();
            numbered.push(format!(" ({index})"));
            if let Some(ext) = ext {
                numbered.push(".");
                numbered.push(ext);
            }
            directory.join(numbered)
        };
        match fs::symlink_metadata(&destination) {
            Ok(_) => continue,
            Err(e) if e.kind() == ErrorKind::NotFound => {}
            Err(_) => return Err(FileError::WriteFailed),
        }
        match file.persist_noclobber(&destination) {
            Ok(_) => return Ok(destination),
            Err(e) if e.error.kind() == ErrorKind::AlreadyExists => file = e.file,
            Err(_) => return Err(FileError::WriteFailed),
        }
    }
    unreachable!()
}

// Pin rows can still carry the spelling saved before a case-only rename. Resolve it
// with the same access check as the copy, so a case-sensitive sibling stays distinct.
#[tauri::command]
pub async fn archive_source(path: String, state: tauri::State<'_, Mutex<State>>) -> Result<String, FileError> {
    refresh_pending_pins(&state, std::iter::once(path.as_str()));
    let snapshot = state.lock().unwrap_or_else(|e| e.into_inner()).clone();
    snapshot.reveal_target(&path).map(|p| p.to_string_lossy().into_owned())
}

#[tauri::command]
pub async fn archive_folder(app: tauri::AppHandle, state: tauri::State<'_, Mutex<State>>) -> Result<Option<String>, FileError> {
    let _guard = state.lock().unwrap_or_else(|e| e.into_inner());
    settings::load_archive_folder(&settings::config_dir(&app)?)
}

#[tauri::command]
pub async fn pick_archive_folder(title: String, app: tauri::AppHandle, state: tauri::State<'_, Mutex<State>>) -> Result<Option<String>, FileError> {
    let Some(picked) = app.dialog().file().set_title(title).blocking_pick_folder() else {
        return Ok(None);
    };
    let selected = picked.into_path().map_err(|_| FileError::NotFound)?;
    let canonical = dunce::canonicalize(selected).map_err(|_| FileError::NotFound)?;
    if !canonical.is_dir() {
        return Err(FileError::NotFound);
    }
    let folder = canonical.into_os_string().into_string().map_err(|_| FileError::InvalidName)?;
    let _guard = state.lock().unwrap_or_else(|e| e.into_inner());
    settings::save_archive_folder(&settings::config_dir(&app)?, &folder)?;
    Ok(Some(folder))
}

/// None asks the shell to prompt for an archive folder and retry.
#[tauri::command]
pub async fn archive_document(path: String, app: tauri::AppHandle, state: tauri::State<'_, Mutex<State>>) -> Result<Option<String>, FileError> {
    refresh_pending_pins(&state, std::iter::once(path.as_str()));
    let (folder, snapshot) = {
        let guard = state.lock().unwrap_or_else(|e| e.into_inner());
        let Some(folder) = settings::load_archive_folder(&settings::config_dir(&app)?)? else { return Ok(None) };
        (PathBuf::from(folder), guard.clone())
    };
    if !folder.is_absolute() {
        return Ok(None);
    }
    match dunce::canonicalize(&folder) {
        Ok(current) if current == folder && current.is_dir() => {}
        Ok(_) => return Ok(None),
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err(FileError::WriteFailed),
    }
    let destination = copy_document(&snapshot, &path, &folder)?;
    #[cfg(windows)]
    if let Ok(source) = snapshot.reveal_target(&path) {
        let _ = crate::mirror::send_document(app, snapshot, source.to_string_lossy().into_owned(), None).await;
    }
    Ok(Some(destination.to_string_lossy().into_owned()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn archive_keeps_original_and_existing_copies_and_numbers_collisions() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("notes");
        fs::create_dir(&root).unwrap();
        let source = root.join("문서.markdown");
        fs::write(&source, b"first\r\n").unwrap();
        let mut state = State::default();
        state.set_root(&root).unwrap();
        let target = dunce::canonicalize(temp.path()).unwrap();
        let path = source.to_str().unwrap();

        let first = copy_document(&state, path, &target).unwrap();
        fs::write(&source, b"second\r\n").unwrap();
        let second = copy_document(&state, path, &target).unwrap();
        assert_eq!(first, target.join("Inbox").join("Kissmark").join("문서.markdown"));
        assert_eq!(second, first.with_file_name("문서 (1).markdown"));
        assert_eq!(fs::read(first).unwrap(), b"first\r\n");
        assert_eq!(fs::read(second).unwrap(), b"second\r\n");
        assert_eq!(fs::read(source).unwrap(), b"second\r\n");
    }

    #[test]
    fn outside_document_is_refused_before_creating_destination() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("notes");
        fs::create_dir(&root).unwrap();
        let outside = temp.path().join("outside.md");
        fs::write(&outside, b"outside").unwrap();
        let mut state = State::default();
        state.set_root(&root).unwrap();
        assert_eq!(copy_document(&state, outside.to_str().unwrap(), temp.path()), Err(FileError::OutsideFolder));
        assert!(!temp.path().join("Inbox").exists());
    }
}
