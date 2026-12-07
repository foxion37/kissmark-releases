//! Client executable lookup shared by the registration CLI and app-local discovery.
//!
//! Included with `#[path]` by both, so it depends on nothing else in either crate.

use std::ffi::OsStr;
use std::path::{Path, PathBuf};

/// First `name.exe`, `name.cmd` or `name.bat` in an absolute PATH entry or a conventional install directory
/// (`~\.local\bin`, `~\.bun\bin`, `~\.claude\local`, `%APPDATA%\npm`).
pub(crate) fn find_executable(name: &str, path_var: impl AsRef<OsStr>, home: &Path, roaming: &Path) -> Option<PathBuf> {
    let mut dirs: Vec<PathBuf> = std::env::split_paths(path_var.as_ref()).filter(|p| p.is_absolute()).collect();
    dirs.extend([
        home.join(".local").join("bin"),
        home.join(".bun").join("bin"),
        home.join(".claude").join("local"),
        roaming.join("npm"),
    ]);
    dirs.iter()
        .flat_map(|dir| ["exe", "cmd", "bat"].map(|ext| dir.join(format!("{name}.{ext}"))))
        .find(|candidate| candidate.is_file())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn path_before_conventional_and_relative_entries_ignored() {
        let dir = tempfile::tempdir().unwrap();
        let (path, home) = (dir.path().join("path"), dir.path().join("home"));
        std::fs::create_dir_all(&path).unwrap();
        std::fs::create_dir_all(home.join(".local").join("bin")).unwrap();
        std::fs::write(path.join("omp.cmd"), b"x").unwrap();
        std::fs::write(home.join(".local").join("bin").join("omp.exe"), b"x").unwrap();
        let var = std::env::join_paths([Path::new("relative"), path.as_path()]).unwrap();
        assert_eq!(find_executable("omp", &var, &home, &home), Some(path.join("omp.cmd")));
        assert_eq!(
            find_executable("omp", "", &home, &home),
            Some(home.join(".local").join("bin").join("omp.exe"))
        );
        assert_eq!(find_executable("codex", &var, &home, &home), None);
    }
}
