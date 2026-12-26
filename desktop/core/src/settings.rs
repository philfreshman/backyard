//! The user's settings, kept in `settings.json` in the app's data folder.

use crate::engine::EngineChoice;
use crate::history::KEPT_DAYS;
use crate::images::is_valid_reference;
use crate::json_file::{self, JsonFileError};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Settings {
    pub engine: EngineChoice,
    /// Default job image per linked repository (`owner/name` → image reference).
    pub repository_images: BTreeMap<String, String>,
    /// Whether updates of the app install by themselves.
    pub automatic_updates: bool,
    /// When a repository's jobs send a notification (`owner/name`, lowercase → when). GitHub
    /// names are case-insensitive, and a choice has to outlast a change of the case.
    pub notifications: BTreeMap<String, NotifyWhen>,
    /// For how many days the logs of jobs stay on this machine.
    pub keep_logs_days: u32,
}

const DEFAULT_LOG_DAYS: u32 = 14;
/// What the window offers. A log can't stay longer than its job stays in the history.
pub const LOG_DAYS_CHOICES: [u32; 6] = [1, 3, 7, DEFAULT_LOG_DAYS, 30, KEPT_DAYS as u32];

/// Which results of a repository's jobs send a notification.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum NotifyWhen {
    #[default]
    Failures,
    Always,
    Never,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            engine: EngineChoice::default(),
            repository_images: BTreeMap::new(),
            automatic_updates: true,
            notifications: BTreeMap::new(),
            keep_logs_days: DEFAULT_LOG_DAYS,
        }
    }
}

impl Settings {
    /// Sets or (with `None` or an empty string) clears a repository's default image.
    pub fn set_repository_image(
        &mut self,
        repository: &str,
        image: Option<&str>,
    ) -> Result<(), InvalidImage> {
        match image.map(str::trim).filter(|image| !image.is_empty()) {
            None => {
                self.repository_images.remove(repository);
            }
            Some(image) if is_valid_reference(image) => {
                self.repository_images
                    .insert(repository.to_string(), image.to_string());
            }
            Some(image) => return Err(InvalidImage(image.to_string())),
        }
        Ok(())
    }

    pub fn notify_when(&self, repository: &str) -> NotifyWhen {
        self.notifications
            .get(&repository.to_lowercase())
            .copied()
            .unwrap_or_default()
    }

    pub fn set_log_days(&mut self, days: u32) -> Result<(), InvalidLogDays> {
        if !LOG_DAYS_CHOICES.contains(&days) {
            return Err(InvalidLogDays(days));
        }
        self.keep_logs_days = days;
        Ok(())
    }

    pub fn set_notifications(&mut self, repository: &str, when: NotifyWhen) {
        self.notifications.insert(repository.to_lowercase(), when);
    }
}

#[derive(Debug, PartialEq, Eq, thiserror::Error)]
#[error("\"{0}\" is not an image reference")]
pub struct InvalidImage(pub String);

#[derive(Debug, PartialEq, Eq, thiserror::Error)]
#[error("logs can't be kept for {0} days")]
pub struct InvalidLogDays(pub u32);

/// Why a change wasn't saved.
#[derive(Debug, thiserror::Error)]
pub enum SettingsError {
    #[error(transparent)]
    File(#[from] JsonFileError),
    #[error(transparent)]
    Image(#[from] InvalidImage),
    #[error(transparent)]
    LogDays(#[from] InvalidLogDays),
}

pub struct SettingsFile {
    /// Locked from reading to writing. Otherwise, of two changes at the same time, the later one
    /// to be written would undo the other.
    path: Mutex<PathBuf>,
}

impl SettingsFile {
    pub fn new(path: impl Into<PathBuf>) -> Self {
        Self {
            path: Mutex::new(path.into()),
        }
    }

    /// The saved settings; defaults before the first save.
    pub fn load(&self) -> Result<Settings, JsonFileError> {
        saved_or_default(&self.path.lock().unwrap())
    }

    /// Changes the saved settings and returns them as they are now. If `change` refuses, nothing
    /// is written. It can't use this file itself, which is locked until the change is saved.
    pub fn change(
        &self,
        change: impl FnOnce(&mut Settings) -> Result<(), SettingsError>,
    ) -> Result<Settings, SettingsError> {
        let path = self.path.lock().unwrap();
        let mut settings = saved_or_default(&path)?;
        change(&mut settings)?;
        json_file::write(&path, &settings)?;
        Ok(settings)
    }
}

fn saved_or_default(path: &Path) -> Result<Settings, JsonFileError> {
    Ok(json_file::read(path)?.unwrap_or_default())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::engine::EngineKind;
    use std::sync::Barrier;

    #[test]
    fn defaults_to_automatic_engine_detection() {
        let dir = tempfile::tempdir().unwrap();

        let settings = SettingsFile::new(dir.path().join("settings.json"))
            .load()
            .unwrap();

        assert_eq!(settings.engine, EngineChoice::Auto);
    }

    #[test]
    fn keeps_the_engine_choice() {
        let dir = tempfile::tempdir().unwrap();
        let file = SettingsFile::new(dir.path().join("settings.json"));
        let settings = Settings {
            engine: EngineChoice::Engine {
                kind: EngineKind::OrbStack,
            },
            repository_images: BTreeMap::from([("octo/repo".into(), "node:22".into())]),
            automatic_updates: false,
            notifications: BTreeMap::from([("octo/repo".into(), NotifyWhen::Never)]),
            keep_logs_days: 30,
        };

        file.change(|saved| {
            *saved = settings.clone();
            Ok(())
        })
        .unwrap();

        assert_eq!(file.load().unwrap(), settings);
    }

    #[test]
    fn sets_and_clears_a_repository_image() {
        let mut settings = Settings::default();

        settings
            .set_repository_image("octo/repo", Some(" node:22 "))
            .unwrap();
        assert_eq!(settings.repository_images["octo/repo"], "node:22");

        settings
            .set_repository_image("octo/repo", Some(""))
            .unwrap();
        assert!(settings.repository_images.is_empty());
    }

    #[test]
    fn refuses_an_invalid_repository_image() {
        let mut settings = Settings::default();

        assert_eq!(
            settings.set_repository_image("octo/repo", Some("node 22")),
            Err(InvalidImage("node 22".into()))
        );
        assert!(settings.repository_images.is_empty());
    }

    #[test]
    fn refuses_a_number_of_days_that_is_not_offered() {
        let mut settings = Settings::default();

        assert_eq!(settings.set_log_days(5), Err(InvalidLogDays(5)));
        assert_eq!(settings, Settings::default());
    }

    /// Settings from before the app had the ones that the tests are about.
    fn saved_by_an_older_version(dir: &tempfile::TempDir) -> SettingsFile {
        let path = dir.path().join("settings.json");
        std::fs::write(&path, r#"{"engine":{"mode":"auto"}}"#).unwrap();
        SettingsFile::new(path)
    }

    #[test]
    fn updates_install_by_themselves_unless_the_user_says_no() {
        let dir = tempfile::tempdir().unwrap();
        let file = SettingsFile::new(dir.path().join("settings.json"));
        assert!(file.load().unwrap().automatic_updates);

        let file = saved_by_an_older_version(&dir);
        assert!(file.load().unwrap().automatic_updates);

        file.change(|settings| {
            settings.automatic_updates = false;
            Ok(())
        })
        .unwrap();
        assert!(!file.load().unwrap().automatic_updates);
    }

    #[test]
    fn a_repository_tells_about_failures_unless_the_user_says_otherwise() {
        let dir = tempfile::tempdir().unwrap();
        let file = saved_by_an_older_version(&dir);
        let settings = file.load().unwrap();
        assert_eq!(settings.notify_when("octo/repo"), NotifyWhen::Failures);

        file.change(|settings| {
            settings.set_notifications("octo/repo", NotifyWhen::Always);
            settings.set_notifications("octo/quiet", NotifyWhen::Never);
            Ok(())
        })
        .unwrap();

        let settings = file.load().unwrap();
        assert_eq!(settings.notify_when("octo/repo"), NotifyWhen::Always);
        assert_eq!(settings.notify_when("octo/quiet"), NotifyWhen::Never);
        assert_eq!(settings.notify_when("octo/other"), NotifyWhen::Failures);
    }

    #[test]
    fn logs_stay_two_weeks_unless_the_user_says_otherwise() {
        let dir = tempfile::tempdir().unwrap();
        let file = saved_by_an_older_version(&dir);
        assert_eq!(file.load().unwrap().keep_logs_days, 14);

        file.change(|settings| Ok(settings.set_log_days(7)?))
            .unwrap();
        for days in [0, 5, 91] {
            let refused = file.change(|settings| Ok(settings.set_log_days(days)?));
            assert_eq!(
                refused.unwrap_err().to_string(),
                format!("logs can't be kept for {days} days")
            );
        }

        assert_eq!(file.load().unwrap().keep_logs_days, 7);
    }

    #[test]
    fn fills_in_settings_added_later() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("settings.json"), "{}").unwrap();

        let settings = SettingsFile::new(dir.path().join("settings.json"))
            .load()
            .unwrap();

        assert_eq!(settings, Settings::default());
    }

    #[test]
    fn the_first_change_starts_from_the_defaults() {
        let dir = tempfile::tempdir().unwrap();
        let file = SettingsFile::new(dir.path().join("settings.json"));

        let changed = file
            .change(|settings| Ok(settings.set_log_days(7)?))
            .unwrap();

        let expected = Settings {
            keep_logs_days: 7,
            ..Settings::default()
        };
        assert_eq!(changed, expected);
        assert_eq!(file.load().unwrap(), expected);
    }

    #[test]
    fn keeps_every_change_made_at_the_same_time() {
        const CHANGES: usize = 8;
        let dir = tempfile::tempdir().unwrap();
        let file = SettingsFile::new(dir.path().join("settings.json"));
        let start = Barrier::new(CHANGES);

        std::thread::scope(|scope| {
            for number in 0..CHANGES {
                let (file, start) = (&file, &start);
                scope.spawn(move || {
                    start.wait();
                    file.change(|settings| {
                        settings.set_notifications(&format!("octo/{number}"), NotifyWhen::Never);
                        Ok(())
                    })
                    .unwrap();
                });
            }
        });

        assert_eq!(file.load().unwrap().notifications.len(), CHANGES);
    }

    #[test]
    fn a_refused_change_leaves_the_file_as_it_was() {
        let dir = tempfile::tempdir().unwrap();
        let file = saved_by_an_older_version(&dir);
        let path = dir.path().join("settings.json");
        let before = std::fs::read(&path).unwrap();

        let refused = file.change(|settings| {
            settings.automatic_updates = false;
            Ok(settings.set_repository_image("octo/repo", Some("node 22"))?)
        });

        assert_eq!(
            refused.unwrap_err().to_string(),
            "\"node 22\" is not an image reference"
        );
        assert_eq!(std::fs::read(&path).unwrap(), before);
    }

    #[test]
    fn a_change_leaves_an_unreadable_file_alone() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("settings.json");
        std::fs::write(&path, "{").unwrap();

        let error = SettingsFile::new(&path)
            .change(|settings| Ok(settings.set_log_days(7)?))
            .unwrap_err();

        assert!(matches!(
            error,
            SettingsError::File(JsonFileError::Corrupt { .. })
        ));
        assert_eq!(std::fs::read(&path).unwrap(), b"{");
    }

    #[test]
    fn a_change_that_cannot_be_written_is_an_error() {
        let dir = tempfile::tempdir().unwrap();
        let file = SettingsFile::new(dir.path().join("settings.json"));
        let saved = file
            .change(|settings| Ok(settings.set_log_days(7)?))
            .unwrap();
        // In the way of the file that is written first and then renamed.
        std::fs::create_dir(dir.path().join("settings.json.tmp")).unwrap();

        let error = file
            .change(|settings| Ok(settings.set_log_days(30)?))
            .unwrap_err();

        assert!(matches!(
            error,
            SettingsError::File(JsonFileError::Io { .. })
        ));
        assert_eq!(file.load().unwrap(), saved);
    }
}
