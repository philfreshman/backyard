//! What the app writes down before it replaces itself, so that the next start knows how it went.

use crate::json_file::{self, JsonFileError};
use semver::Version;
use serde::{Deserialize, Serialize};
use std::path::PathBuf;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Record {
    version: String,
    outcome: Outcome,
    window_open: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
enum Outcome {
    /// Written before the update is installed. Still there afterwards if that never finished.
    Installing,
    Failed,
}

/// How the last update went, as far as this start has to know.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct LastUpdate {
    /// This is the first start of the version that was installed.
    pub updated: bool,
    /// The update restarted the app while its window was closed, so it stays closed.
    pub keep_window_closed: bool,
    /// The version that couldn't be installed. The app doesn't try it again by itself: it would
    /// restart over and over.
    pub failed_version: Option<String>,
}

pub struct RecordFile {
    path: PathBuf,
}

impl RecordFile {
    pub fn new(path: impl Into<PathBuf>) -> Self {
        Self { path: path.into() }
    }

    /// Reads how the last update went, now that version `current` has started.
    pub fn finish(&self, current: &Version) -> LastUpdate {
        // Without a readable record the app only doesn't mention the update.
        let Ok(Some(record)) = json_file::read::<Record>(&self.path) else {
            return LastUpdate::default();
        };
        let is_still_missing = record
            .version
            .parse::<Version>()
            .is_ok_and(|version| version > *current);
        if is_still_missing {
            // If this can't be written, the old record says the same at the next start.
            let _ = self.failed(&record.version);
            return LastUpdate {
                failed_version: Some(record.version),
                ..LastUpdate::default()
            };
        }
        self.clear();
        let updated =
            record.outcome == Outcome::Installing && record.version == current.to_string();
        LastUpdate {
            updated,
            keep_window_closed: updated && !record.window_open,
            failed_version: None,
        }
    }

    pub(super) fn installing(&self, version: &str, window_open: bool) -> Result<(), JsonFileError> {
        self.write(version, Outcome::Installing, window_open)
    }

    pub(super) fn failed(&self, version: &str) -> Result<(), JsonFileError> {
        self.write(version, Outcome::Failed, true)
    }

    fn write(
        &self,
        version: &str,
        outcome: Outcome,
        window_open: bool,
    ) -> Result<(), JsonFileError> {
        json_file::write(
            &self.path,
            &Record {
                version: version.to_string(),
                outcome,
                window_open,
            },
        )
    }

    fn clear(&self) {
        // A record that stays is read again and means the same.
        let _ = std::fs::remove_file(&self.path);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Fixture {
        _dir: tempfile::TempDir,
        file: RecordFile,
    }

    fn fixture() -> Fixture {
        let dir = tempfile::tempdir().unwrap();
        let file = RecordFile::new(dir.path().join("update.json"));
        Fixture { _dir: dir, file }
    }

    fn start(file: &RecordFile, version: &str) -> LastUpdate {
        file.finish(&version.parse().unwrap())
    }

    #[test]
    fn says_nothing_without_an_update() {
        assert_eq!(start(&fixture().file, "0.1.0"), LastUpdate::default());
    }

    #[test]
    fn says_once_that_the_app_was_updated() {
        let Fixture { file, _dir } = fixture();
        file.installing("0.2.0", false).unwrap();

        assert_eq!(
            start(&file, "0.2.0"),
            LastUpdate {
                updated: true,
                keep_window_closed: true,
                failed_version: None
            }
        );
        assert_eq!(start(&file, "0.2.0"), LastUpdate::default());
    }

    #[test]
    fn shows_the_window_again_if_it_was_open() {
        let Fixture { file, _dir } = fixture();
        file.installing("0.2.0", true).unwrap();

        assert!(!start(&file, "0.2.0").keep_window_closed);
    }

    #[test]
    fn remembers_a_version_that_never_started() {
        let Fixture { file, _dir } = fixture();
        file.installing("0.2.0", false).unwrap();
        let failed = LastUpdate {
            failed_version: Some("0.2.0".into()),
            ..LastUpdate::default()
        };

        assert_eq!(start(&file, "0.1.0"), failed);
        assert_eq!(start(&file, "0.1.0"), failed);
    }

    #[test]
    fn forgets_a_failed_version_once_a_newer_one_runs() {
        let Fixture { file, _dir } = fixture();
        file.failed("0.2.0").unwrap();

        assert_eq!(start(&file, "0.3.0"), LastUpdate::default());
        assert_eq!(start(&file, "0.1.0"), LastUpdate::default());
    }

    #[test]
    fn a_version_installed_by_hand_is_no_update_of_the_app() {
        let Fixture { file, _dir } = fixture();
        file.failed("0.2.0").unwrap();

        assert!(!start(&file, "0.2.0").updated);
    }
}
