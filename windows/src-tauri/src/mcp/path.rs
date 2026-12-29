use crate::wire::Reason;
use std::{fs, io, path::{Component, Path, PathBuf, Prefix}};
use windows_sys::Win32::Storage::FileSystem::GetDriveTypeW;

/// User paths must be relative to the helper's cwd, or ordinary absolute DOS paths.
// The app only receives absolute paths; it shares the validator below.
#[allow(dead_code)]
pub(crate) fn from_helper(raw: &str, cwd: &Path) -> Result<PathBuf, Reason> {
    let raw = Path::new(raw);
    check_components(raw)?;
    let absolute = match raw.components().next() {
        Some(Component::Prefix(p)) if matches!(p.kind(), Prefix::Disk(_)) && raw.is_absolute() => raw.to_path_buf(),
        Some(Component::Prefix(_) | Component::RootDir) | None => return Err(Reason::InvalidPath),
        _ => cwd.join(raw),
    };
    validate_absolute(&absolute)
}

/// The app repeats validation at the trust boundary. Only a local drive prefix is
/// accepted. A canonical verbatim drive path is allowed for long paths on the wire.
pub(crate) fn validate_absolute(path: &Path) -> Result<PathBuf, Reason> {
    check_components(path)?;
    check_drive(path)?;
    // Canonicalizing follows links: one that leads off the drives is refused before the server is contacted.
    if crate::files::links_elsewhere(path, |_| false) {
        return Err(Reason::InvalidPath);
    }
    let canonical = fs::canonicalize(path).map_err(filesystem_error)?;
    check_components(&canonical)?;
    check_drive(&canonical)?;
    let canonical = dunce::simplified(&canonical);
    if !crate::files::is_markdown(canonical) {
        return Err(Reason::NotMarkdown);
    }
    if !fs::metadata(canonical).map_err(filesystem_error)?.is_file() {
        return Err(Reason::NotMarkdown);
    }
    Ok(canonical.to_path_buf())
}

fn filesystem_error(error: io::Error) -> Reason {
    if error.kind() == io::ErrorKind::NotFound { Reason::NotFound } else { Reason::InvalidPath }
}

fn check_drive(path: &Path) -> Result<(), Reason> {
    let mut parts = path.components();
    let drive = match (parts.next(), parts.next()) {
        (Some(Component::Prefix(p)), Some(Component::RootDir)) => match p.kind() {
            Prefix::Disk(drive) | Prefix::VerbatimDisk(drive) => drive,
            _ => return Err(Reason::InvalidPath),
        },
        _ => return Err(Reason::InvalidPath),
    };
    let root = [u16::from(drive), b':' as u16, b'\\' as u16, 0];
    // SAFETY: root is a terminated DOS root. 2/3/5/6 are removable/fixed/optical/RAM.
    if !matches!(unsafe { GetDriveTypeW(root.as_ptr()) }, 2 | 3 | 5 | 6) {
        return Err(Reason::InvalidPath);
    }
    Ok(())
}

fn check_components(path: &Path) -> Result<(), Reason> {
    for part in path.components() {
        let Component::Normal(name) = part else { continue; };
        let name = name.to_str().ok_or(Reason::InvalidPath)?;
        if name.ends_with(['.', ' ']) || name.chars().any(|c| c.is_control() || "<>:\"|?*".contains(c)) {
            return Err(Reason::InvalidPath);
        }
        let stem = name.split('.').next().unwrap_or("").trim_end().to_ascii_uppercase();
        if matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$")
            || (stem.starts_with("COM") || stem.starts_with("LPT"))
                && matches!(&stem[3..], "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³")
        {
            return Err(Reason::InvalidPath);
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::Command;

    #[test]
    fn resolves_a_relative_markdown_file_and_rejects_directories_and_other_extensions() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        fs::write(root.join("report.MARKDOWN"), "report").unwrap();
        fs::write(root.join("report.txt"), "report").unwrap();
        fs::create_dir(root.join("dir.md")).unwrap();
        assert_eq!(from_helper(r".\report.MARKDOWN", root).unwrap(), dunce::canonicalize(root.join("report.MARKDOWN")).unwrap());
        assert_eq!(from_helper("report.txt", root), Err(Reason::NotMarkdown));
        assert_eq!(from_helper("dir.md", root), Err(Reason::NotMarkdown));
        assert_eq!(from_helper("missing.md", root), Err(Reason::NotFound));
    }

    #[test]
    fn refuses_unc_device_and_drive_relative_paths() {
        for path in [r"\\host\share\file.md", r"//host/share/file.md", r"\\?\C:\file.md", r"\\.\C:\file.md", r"C:file.md", r"\file.md", "NUL.md", "file.md:stream", "a\0.md"] {
            assert_eq!(from_helper(path, Path::new(r"C:\")), Err(Reason::InvalidPath), "{path}");
        }
    }

    #[test]
    fn refuses_a_link_to_a_share_without_looking_the_share_up() {
        let dir = tempfile::tempdir().unwrap();
        let link = dir.path().join("remote.md");
        // Making a symlink needs developer mode or elevation.
        if std::os::windows::fs::symlink_file(r"\\km-no-such-host.invalid\share\note.md", &link).is_err() {
            return;
        }
        // A lookup of this host would answer NotFound.
        assert_eq!(from_helper("remote.md", dir.path()), Err(Reason::InvalidPath));
        let dotted = PathBuf::from(format!(r"\\?\{}\remote.md\..\note.md", dir.path().display()));
        assert_eq!(validate_absolute(&dotted), Err(Reason::InvalidPath));
    }

    #[test]
    fn validates_the_final_path_through_a_directory_junction() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let target = root.join("real");
        let junction = root.join("alias.md");
        fs::create_dir(&target).unwrap();
        fs::write(target.join("note.md"), "note").unwrap();
        fs::write(target.join("note.txt"), "text").unwrap();
        assert!(Command::new("cmd.exe").args(["/d", "/c", "mklink", "/J"]).arg(&junction).arg(&target)
            .output().unwrap().status.success());
        let md = from_helper(r"alias.md\note.md", root);
        let non_md = from_helper(r"alias.md\note.txt", root);
        fs::remove_dir(junction).unwrap();
        assert_eq!(md.unwrap(), dunce::canonicalize(target.join("note.md")).unwrap());
        assert_eq!(non_md, Err(Reason::NotMarkdown));
    }
}
