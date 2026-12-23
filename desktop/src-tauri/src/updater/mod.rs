//! Connects the updates (`backyard_core::updates`) to Tauri's updater plugin, which finds,
//! downloads, verifies and installs a new version.

#[cfg_attr(target_os = "macos", path = "macos.rs")]
#[cfg_attr(target_os = "linux", path = "linux.rs")]
#[cfg_attr(windows, path = "windows.rs")]
mod installed;
#[cfg(test)]
mod tests;

pub use installed::Installed;

use backyard_core::updates::{is_update, DownloadError, Offer, Place, Updater, WindowUse};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Manager, Runtime};
use tauri_plugin_updater::{Error, Update, UpdaterExt};

/// Give up on a server that sends nothing for this long.
const SILENCE_TIMEOUT: Duration = Duration::from_secs(60);
const MAX_NOTES_LENGTH: usize = 10_000;

/// An update with its package, whose signature was right.
struct Downloaded {
    update: Update,
    package: Vec<u8>,
}

pub struct PluginUpdater<R: Runtime> {
    app: AppHandle<R>,
    /// The running app, which an update replaces.
    installed: Installed,
    found: Mutex<Option<Update>>,
    downloaded: Mutex<Option<Arc<Downloaded>>>,
    window_used: Mutex<Instant>,
}

impl<R: Runtime> PluginUpdater<R> {
    pub fn new(app: AppHandle<R>, installed: Installed) -> Self {
        Self {
            app,
            installed,
            found: Mutex::default(),
            downloaded: Mutex::default(),
            window_used: Mutex::new(Instant::now()),
        }
    }

    /// The window has just been in front.
    pub fn note_window_use(&self) {
        *self.window_used.lock().unwrap() = Instant::now();
    }

    async fn find(&self) -> Result<Option<Update>, Error> {
        self.app
            .updater_builder()
            .executable_path(self.installed.path())
            .version_comparator(|current, release| is_update(&current, &release.version))
            .configure_client(|client| {
                client
                    .connect_timeout(SILENCE_TIMEOUT)
                    .read_timeout(SILENCE_TIMEOUT)
            })
            .build()?
            .check()
            .await
    }
}

impl<R: Runtime> Updater for PluginUpdater<R> {
    async fn check(&self) -> Result<Option<Offer>, String> {
        *self.downloaded.lock().unwrap() = None;
        let found = self.find().await.map_err(|error| check_error(&error))?;
        let offer = found.as_ref().map(offer_of);
        *self.found.lock().unwrap() = found;
        Ok(offer)
    }

    async fn download(&self) -> Result<(), DownloadError> {
        let update = self.found.lock().unwrap().clone();
        let update = update.ok_or_else(|| DownloadError::Failed("no update was found".into()))?;
        let package = update
            .download(|_, _| {}, || {})
            .await
            .map_err(download_error)?;
        *self.downloaded.lock().unwrap() = Some(Arc::new(Downloaded { update, package }));
        Ok(())
    }

    async fn install(&self) -> Result<(), String> {
        let downloaded = self.downloaded.lock().unwrap().clone();
        let downloaded = downloaded.ok_or("no update was downloaded")?;
        let installed = self.installed.clone();
        // Unpacks the archive, and may wait for the user to type a password.
        tauri::async_runtime::spawn_blocking(move || {
            installed.replace(&downloaded.update, &downloaded.package)
        })
        .await
        .map_err(|error| error.to_string())?
    }

    fn place(&self) -> Place {
        self.installed.place()
    }

    fn window(&self) -> WindowUse {
        let window = self.app.get_webview_window("main");
        let is = |state: tauri::Result<bool>| state.unwrap_or(false);
        if window.as_ref().is_some_and(|w| is(w.is_focused())) {
            self.note_window_use();
        }
        WindowUse {
            open: window.is_some_and(|w| is(w.is_visible())),
            unused_for: self.window_used.lock().unwrap().elapsed(),
        }
    }

    fn restart(&self) {
        self.app.request_restart();
    }
}

/// Whether the app was built with the key that updates are checked with. Without it, nothing could
/// tell a real update from a changed one.
pub fn has_public_key<R: Runtime>(app: &AppHandle<R>) -> bool {
    let updater = app.config().plugins.0.get("updater");
    updater
        .and_then(|config| config["pubkey"].as_str())
        .is_some_and(is_public_key)
}

fn is_public_key(key: &str) -> bool {
    !key.trim().is_empty()
}

fn offer_of(update: &Update) -> Offer {
    let notes = update.body.as_deref().unwrap_or_default().trim();
    Offer {
        version: update.version.clone(),
        notes: notes.chars().take(MAX_NOTES_LENGTH).collect(),
    }
}

fn check_error(error: &Error) -> String {
    match error {
        Error::ReleaseNotFound => "GitHub has no information about a newer version".into(),
        Error::TargetNotFound(_) | Error::TargetsNotFound(_) => {
            "the newest version isn't available for this computer".into()
        }
        error => error.to_string(),
    }
}

fn download_error(error: Error) -> DownloadError {
    let detail = error.to_string();
    match error {
        Error::Minisign(_)
        | Error::Base64(_)
        | Error::SignatureUtf8(_)
        | Error::SignedVersionMismatch { .. }
        | Error::MissingSignedVersion => DownloadError::Refused(detail),
        _ => DownloadError::Failed(detail),
    }
}
