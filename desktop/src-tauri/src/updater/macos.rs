//! The app as macOS has it: a folder that looks like one file.

use backyard_core::updates::Place;
use rustix::fs::{access, statvfs, Access, StatVfsMountFlags};
use std::path::{Path, PathBuf};
use tauri_plugin_updater::Update;

/// macOS starts an app that was never moved out of the downloads from a hidden copy.
const HIDDEN_COPY: &str = "AppTranslocation";

/// The app that is running.
#[derive(Debug, Clone)]
pub struct Installed {
    executable: PathBuf,
}

impl Installed {
    /// `None` for a program in a build folder, which must not be replaced.
    pub fn find() -> Option<Self> {
        Self::of(std::env::current_exe().ok()?)
    }

    pub(super) fn of(executable: PathBuf) -> Option<Self> {
        bundle_of(&executable)?;
        Some(Self { executable })
    }

    /// What the updater plugin finds the app by.
    pub fn path(&self) -> &Path {
        &self.executable
    }

    /// The plugin puts the new app in the place of the old one, so both the app and the folder it
    /// is in must be writable.
    pub fn place(&self) -> Place {
        let Some(app) = bundle_of(&self.executable) else {
            return Place::ReadOnly;
        };
        if app.components().any(|part| part.as_os_str() == HIDDEN_COPY) {
            return Place::ReadOnly;
        }
        let is_read_only =
            |disk: rustix::fs::StatVfs| disk.f_flag.contains(StatVfsMountFlags::RDONLY);
        if statvfs(app).is_ok_and(is_read_only) {
            return Place::ReadOnly;
        }
        let folder = app.parent().unwrap_or(app);
        let is_writable = |path: &Path| access(path, Access::WRITE_OK).is_ok();
        if is_writable(app) && is_writable(folder) {
            Place::Replaceable
        } else {
            Place::NeedsPermission
        }
    }

    pub fn replace(&self, update: &Update, package: &[u8]) -> Result<(), String> {
        update.install(package).map_err(|error| error.to_string())
    }
}

/// The `.app` folder that `executable` is in.
fn bundle_of(executable: &Path) -> Option<&Path> {
    executable
        .ancestors()
        .find(|folder| folder.extension().is_some_and(|end| end == "app"))
}
