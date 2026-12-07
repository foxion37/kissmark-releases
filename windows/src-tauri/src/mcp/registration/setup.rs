//! `kissmark-mcp setup` (H1): checks the current user's install and writes nothing.
//!
//! The Windows helper is installed next to the app (NSIS, T19H4) and registrations record its absolute
//! path, so there is no per-user link to create (the Mac links `~/.local/bin/kissmark-mcp`). What setup
//! can honestly verify is that this helper is a real local executable (done by `env::helper_path`) and
//! that the app it must start is installed: `kissmark.exe` in the helper's directory, else
//! `%LOCALAPPDATA%\Kissmark\kissmark.exe`. The broker, its identity file and any auto start are T19H2.

use super::env::{same_path, Env};
use super::Failure;
use std::path::{Path, PathBuf};

const APP_EXE: &str = "kissmark.exe";

pub(super) struct Report {
    pub(super) app: PathBuf,
    /// The helper sits in the standard per-user install directory, so registrations survive reboots and updates.
    pub(super) stable: bool,
}

pub(super) fn verify(helper: &Path, env: &Env) -> Result<Report, Failure> {
    let dir = helper.parent().ok_or(Failure::HelperUnresolved)?;
    let standard = env.local_app_data().join("Kissmark");
    let app = [dir.join(APP_EXE), standard.join(APP_EXE)]
        .into_iter()
        .find(|candidate| candidate.is_file())
        .ok_or(Failure::AppNotFound)?;
    let stable = same_path(&dir.to_string_lossy(), &standard.to_string_lossy());
    Ok(Report { app, stable })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn app_is_found_beside_the_helper_or_in_the_standard_directory() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path().join("home");
        let env = Env::fixture(&home, &home, &[], true);
        let elsewhere = dir.path().join("dev");
        std::fs::create_dir_all(&elsewhere).unwrap();
        let helper = elsewhere.join("kissmark-mcp.exe");
        assert_eq!(verify(&helper, &env).err(), Some(Failure::AppNotFound));

        let standard = home.join("AppData").join("Local").join("Kissmark");
        std::fs::create_dir_all(&standard).unwrap();
        std::fs::write(standard.join(APP_EXE), b"MZ").unwrap();
        let report = verify(&helper, &env).unwrap();
        assert_eq!(report.app, standard.join(APP_EXE));
        assert!(!report.stable);
        assert!(verify(&standard.join("kissmark-mcp.exe"), &env).unwrap().stable);

        std::fs::write(elsewhere.join(APP_EXE), b"MZ").unwrap();
        assert_eq!(verify(&helper, &env).unwrap().app, elsewhere.join(APP_EXE));
    }
}
