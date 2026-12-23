//! The app as Linux has it: an AppImage, which is one file, or a package of the system.

use backyard_core::app_image::{self, AppImage};
use backyard_core::updates::Place;
use rustix::fs::{access, Access};
use std::path::{Path, PathBuf};
use tauri::utils::config::BundleType;
use tauri::utils::platform::bundle_type;
use tauri_plugin_updater::Update;

/// The app that is running.
#[derive(Debug, Clone)]
pub enum Installed {
    AppImage(PathBuf),
    /// Belongs to the system. The updater plugin could install a new package, but asks for a
    /// password up to three times in different ways, and can leave the package half installed.
    Package(PathBuf),
}

impl Installed {
    /// `None` for a program in a build folder, which must not be replaced.
    pub fn find() -> Option<Self> {
        if let Some(app_image) = AppImage::running() {
            return Some(Self::AppImage(app_image.file));
        }
        let executable = std::env::current_exe().ok()?;
        // The bundler writes the format into the program.
        (bundle_type() == Some(BundleType::Deb)).then_some(Self::Package(executable))
    }

    pub fn path(&self) -> &Path {
        match self {
            Self::AppImage(file) | Self::Package(file) => file,
        }
    }

    /// An AppImage is replaced by renaming a file in its folder.
    pub fn place(&self) -> Place {
        match self {
            Self::AppImage(file) => {
                let folder = file.parent().unwrap_or(file);
                if access(folder, Access::WRITE_OK).is_ok() {
                    Place::Replaceable
                } else {
                    Place::ByHand
                }
            }
            Self::Package(_) => Place::ByHand,
        }
    }

    /// The updater plugin would write into the file, which leaves half an app after a power cut.
    pub fn replace(&self, _update: &Update, package: &[u8]) -> Result<(), String> {
        match self {
            Self::AppImage(file) => {
                app_image::replace(file, package).map_err(|error| error.to_string())
            }
            Self::Package(_) => Err("the system's package manager has to do it".into()),
        }
    }
}
