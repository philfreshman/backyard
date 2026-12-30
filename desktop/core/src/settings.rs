//! The user's settings, kept in `settings.json` in the app's data folder.

use crate::engine::EngineChoice;
use crate::history::KEPT_DAYS;
use crate::images::{is_valid_reference, short_name};
use crate::json_file::{self, JsonFileError};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};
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
    /// Whether the images that the app downloaded are updated at night.
    pub automatic_image_updates: bool,
    /// When a repository's jobs send a notification (`owner/name`, lowercase → when). GitHub
    /// names are case-insensitive, and a choice has to outlast a change of the case.
    pub notifications: BTreeMap<String, NotifyWhen>,
    /// For how many days the logs of jobs stay on this machine.
    pub keep_logs_days: u32,
    /// The images that the user added to the list, by their [`short_name`].
    pub added_images: Vec<String>,
    /// The repositories (`owner/name`, lowercase like in `notifications`) for which the user
    /// dismissed the suggested image, the latest last.
    pub dismissed_images: Vec<String>,
    /// How many bytes the images and caches may take up on the engine in use. See
    /// [`crate::space_limit`].
    pub max_space: Option<u64>,
}

/// Together with the longest name of an image, this limits the size of the file.
const MAX_ADDED_IMAGES: usize = 50;
/// Also limits the size of the file, as GitHub limits the length of a name.
const MAX_DISMISSED_IMAGES: usize = 500;

const DEFAULT_LOG_DAYS: u32 = 14;
/// What the window offers. A log can't stay longer than its job stays in the history.
pub const LOG_DAYS_CHOICES: [u32; 6] = [1, 3, 7, DEFAULT_LOG_DAYS, 30, KEPT_DAYS as u32];

const GB: u64 = 1_000_000_000;
/// What the window offers.
pub const MAX_SPACE_CHOICES: [u64; 5] = [20 * GB, 50 * GB, 100 * GB, 200 * GB, 500 * GB];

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
            automatic_image_updates: false,
            notifications: BTreeMap::new(),
            keep_logs_days: DEFAULT_LOG_DAYS,
            added_images: Vec::new(),
            dismissed_images: Vec::new(),
            max_space: None,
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

    /// The images that jobs of `repository` may download with the user's login. The default image of
    /// another repository isn't one, so a workflow can't get at it by its name.
    pub fn images_with_login(&self, repository: &str) -> BTreeSet<String> {
        let default = self.repository_images.get(repository);
        default
            .into_iter()
            .chain(&self.added_images)
            .cloned()
            .collect()
    }

    /// Every image that the user chose, for a download that they start themselves.
    pub fn chosen_images(&self) -> BTreeSet<String> {
        let defaults = self.repository_images.values();
        defaults.chain(&self.added_images).cloned().collect()
    }

    /// Adds an image to the list, unless it is there under any spelling.
    pub fn add_image(&mut self, reference: &str) -> Result<(), SettingsError> {
        if !is_valid_reference(reference) {
            return Err(InvalidImage(reference.to_string()).into());
        }
        let name = short_name(reference);
        if !self.added_images.contains(&name) {
            self.require_room_for_image()?;
            self.added_images.push(name);
        }
        Ok(())
    }

    pub fn require_room_for_image(&self) -> Result<(), TooManyImages> {
        if self.added_images.len() < MAX_ADDED_IMAGES {
            Ok(())
        } else {
            Err(TooManyImages)
        }
    }

    pub fn remove_image(&mut self, reference: &str) {
        let name = short_name(reference);
        self.added_images.retain(|added| *added != name);
    }

    /// Remembers never to suggest an image for the repository again. If there are too many, the one
    /// dismissed first is forgotten.
    pub fn dismiss_image(&mut self, repository: &str) {
        let name = repository.to_lowercase();
        if self.dismissed_images.contains(&name) {
            return;
        }
        self.dismissed_images.push(name);
        let surplus = self
            .dismissed_images
            .len()
            .saturating_sub(MAX_DISMISSED_IMAGES);
        self.dismissed_images.drain(..surplus);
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

    /// `None` for no maximum.
    pub fn set_max_space(&mut self, maximum: Option<u64>) -> Result<(), InvalidMaxSpace> {
        if let Some(bytes) = maximum {
            if !MAX_SPACE_CHOICES.contains(&bytes) {
                return Err(InvalidMaxSpace(bytes));
            }
        }
        self.max_space = maximum;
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
#[error("the list can have {MAX_ADDED_IMAGES} images of your own at most, so remove one first")]
pub struct TooManyImages;

#[derive(Debug, PartialEq, Eq, thiserror::Error)]
#[error("logs can't be kept for {0} days")]
pub struct InvalidLogDays(pub u32);

#[derive(Debug, PartialEq, Eq, thiserror::Error)]
#[error("{0} bytes is not one of the maximums to choose from")]
pub struct InvalidMaxSpace(pub u64);

/// Why a change wasn't saved.
#[derive(Debug, thiserror::Error)]
pub enum SettingsError {
    #[error(transparent)]
    File(#[from] JsonFileError),
    #[error(transparent)]
    Image(#[from] InvalidImage),
    #[error(transparent)]
    TooManyImages(#[from] TooManyImages),
    #[error(transparent)]
    LogDays(#[from] InvalidLogDays),
    #[error(transparent)]
    MaxSpace(#[from] InvalidMaxSpace),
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
            automatic_image_updates: true,
            notifications: BTreeMap::from([("octo/repo".into(), NotifyWhen::Never)]),
            keep_logs_days: 30,
            added_images: vec!["fedora:latest".into()],
            dismissed_images: vec!["octo/other".into()],
            max_space: Some(50 * GB),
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
    fn a_login_is_for_the_images_that_the_user_chose() {
        let mut settings = Settings::default();
        for (repository, image) in [("octo/a", "ghcr.io/octo/a"), ("octo/b", "ghcr.io/octo/b")] {
            let set = settings.set_repository_image(repository, Some(image));
            set.unwrap();
        }
        settings.add_image("fedora:43").unwrap();
        let images = |names: &[&str]| names.iter().map(ToString::to_string).collect();

        let of_a: BTreeSet<String> = images(&["ghcr.io/octo/a", "fedora:43"]);
        assert_eq!(settings.images_with_login("octo/a"), of_a);
        assert_eq!(settings.images_with_login("octo/c"), images(&["fedora:43"]));
        let of_all = images(&["ghcr.io/octo/a", "ghcr.io/octo/b", "fedora:43"]);
        assert_eq!(settings.chosen_images(), of_all);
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

    #[test]
    fn refuses_a_maximum_that_is_not_offered() {
        let mut settings = Settings::default();
        assert_eq!(settings.set_max_space(Some(1)), Err(InvalidMaxSpace(1)));
        assert_eq!(settings.max_space, None);

        settings.set_max_space(Some(20 * GB)).unwrap();
        assert_eq!(settings.max_space, Some(20 * GB));
        settings.set_max_space(None).unwrap();
        assert_eq!(settings.max_space, None);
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
    fn images_are_updated_at_night_only_if_the_user_says_so() {
        let dir = tempfile::tempdir().unwrap();

        assert!(!Settings::default().automatic_image_updates);
        let file = saved_by_an_older_version(&dir);
        assert!(!file.load().unwrap().automatic_image_updates);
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
    fn an_older_version_added_no_images() {
        let dir = tempfile::tempdir().unwrap();
        let file = saved_by_an_older_version(&dir);
        assert!(file.load().unwrap().added_images.is_empty());

        file.change(|settings| settings.add_image("fedora"))
            .unwrap();

        assert_eq!(file.load().unwrap().added_images, ["fedora:latest"]);
    }

    #[test]
    fn has_an_added_image_once_whatever_its_spelling() {
        let mut settings = Settings::default();

        for spelling in ["octo/ci:1", "docker.io/octo/ci:1", "ghcr.io/octo/ci:1"] {
            settings.add_image(spelling).unwrap();
        }
        assert_eq!(settings.added_images, ["octo/ci:1", "ghcr.io/octo/ci:1"]);

        settings.remove_image("index.docker.io/octo/ci:1");
        assert_eq!(settings.added_images, ["ghcr.io/octo/ci:1"]);
    }

    #[test]
    fn refuses_to_add_more_images_than_the_list_can_have() {
        let mut settings = Settings::default();
        for number in 0..MAX_ADDED_IMAGES {
            settings.add_image(&format!("octo/ci:{number}")).unwrap();
        }

        let refused = settings.add_image("octo/one-more").unwrap_err();
        assert!(matches!(refused, SettingsError::TooManyImages(_)));
        // One that is there needs no room.
        settings.add_image("octo/ci:0").unwrap();

        assert_eq!(settings.added_images.len(), MAX_ADDED_IMAGES);
        settings.remove_image("octo/ci:0");
        settings.add_image("octo/one-more").unwrap();
    }

    #[test]
    fn adds_no_image_with_an_invalid_name() {
        let mut settings = Settings::default();

        let refused = settings.add_image("node 22").unwrap_err();

        assert_eq!(refused.to_string(), "\"node 22\" is not an image reference");
        assert_eq!(settings, Settings::default());
    }

    #[test]
    fn remembers_a_dismissed_image_whatever_the_case_of_the_name() {
        let dir = tempfile::tempdir().unwrap();
        let file = saved_by_an_older_version(&dir);
        assert!(file.load().unwrap().dismissed_images.is_empty());

        for spelling in ["Octo/Repo", "octo/repo", "octo/other"] {
            file.change(|settings| {
                settings.dismiss_image(spelling);
                Ok(())
            })
            .unwrap();
        }

        assert_eq!(
            file.load().unwrap().dismissed_images,
            ["octo/repo", "octo/other"]
        );
    }

    #[test]
    fn forgets_the_oldest_dismissed_image_when_there_are_too_many() {
        let mut settings = Settings::default();

        for number in 0..=MAX_DISMISSED_IMAGES {
            settings.dismiss_image(&format!("octo/{number}"));
        }

        assert_eq!(settings.dismissed_images.len(), MAX_DISMISSED_IMAGES);
        assert_eq!(settings.dismissed_images[0], "octo/1");
        let latest = format!("octo/{MAX_DISMISSED_IMAGES}");
        assert_eq!(settings.dismissed_images.last(), Some(&latest));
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
