//! The app as Windows has it: a folder that the installer filled.
// fallow-ignore-file code-duplication -- each system has a whole file of its own, and only one of them is compiled

use backyard_core::updates::Place;
use std::fs::OpenOptions;
use std::os::windows::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};
use tauri_plugin_updater::Update;

/// The installer puts it next to the app.
const UNINSTALLER: &str = "uninstall.exe";
const PROBE: &str = ".backyard-can-write";
/// Windows deletes the file as soon as it is closed.
const FILE_FLAG_DELETE_ON_CLOSE: u32 = 0x0400_0000;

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
        executable
            .with_file_name(UNINSTALLER)
            .is_file()
            .then_some(Self { executable })
    }

    pub fn path(&self) -> &Path {
        &self.executable
    }

    /// The installer runs as the user, so it can only replace what the user can.
    pub fn place(&self) -> Place {
        if can_write_to(self.executable.parent().unwrap_or(&self.executable)) {
            Place::Replaceable
        } else {
            Place::ByHand
        }
    }

    /// Starts the installer and ends the app. The installer starts the new version. Returns only
    /// if the installer didn't start.
    pub fn replace(&self, update: &Update, package: &[u8]) -> Result<(), String> {
        update.install(package).map_err(|error| error.to_string())
    }
}

/// Windows has no simple question for this, so it tries.
fn can_write_to(folder: &Path) -> bool {
    OpenOptions::new()
        .write(true)
        .create(true)
        .custom_flags(FILE_FLAG_DELETE_ON_CLOSE)
        .open(folder.join(PROBE))
        .is_ok()
}
