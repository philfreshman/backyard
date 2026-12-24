//! Small JSON files in the app's data folder, written atomically.

use serde::de::DeserializeOwned;
use serde::Serialize;
use std::fs::File;
use std::io::Write;
use std::path::Path;

#[derive(Debug, thiserror::Error)]
pub enum JsonFileError {
    #[error("could not read or write {path}: {source}")]
    Io {
        path: String,
        source: std::io::Error,
    },
    #[error("{path} is corrupt: {source}")]
    Corrupt {
        path: String,
        source: serde_json::Error,
    },
}

/// The file's value, or `None` if the file doesn't exist yet.
pub fn read<T: DeserializeOwned>(path: &Path) -> Result<Option<T>, JsonFileError> {
    match std::fs::read(path) {
        Ok(bytes) => {
            serde_json::from_slice(&bytes)
                .map(Some)
                .map_err(|source| JsonFileError::Corrupt {
                    path: path.display().to_string(),
                    source,
                })
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(source) => Err(io_error(path, source)),
    }
}

/// Writes then renames, so a crash never leaves half a file. The content must be on disk before the
/// rename, or a power cut could leave an empty file in place of the old one.
pub fn write<T: Serialize>(path: &Path, value: &T) -> Result<(), JsonFileError> {
    let bytes = serde_json::to_vec_pretty(value).expect("app data serializes");
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).map_err(|source| io_error(path, source))?;
    }
    let temporary = path.with_extension("json.tmp");
    write_to_disk(&temporary, &bytes).map_err(|source| io_error(path, source))?;
    std::fs::rename(&temporary, path).map_err(|source| io_error(path, source))
}

fn write_to_disk(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let mut file = File::create(path)?;
    file.write_all(bytes)?;
    file.sync_all()
}

fn io_error(path: &Path, source: std::io::Error) -> JsonFileError {
    JsonFileError::Io {
        path: path.display().to_string(),
        source,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_nothing_before_the_first_write() {
        let dir = tempfile::tempdir().unwrap();

        assert_eq!(read::<Vec<u8>>(&dir.path().join("a.json")).unwrap(), None);
    }

    #[test]
    fn round_trips_a_value_into_a_new_folder() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("nested/a.json");

        write(&path, &vec![1, 2]).unwrap();

        assert_eq!(read::<Vec<u8>>(&path).unwrap(), Some(vec![1, 2]));
        assert!(!dir.path().join("nested/a.json.tmp").exists());
    }

    #[test]
    fn reports_a_corrupt_file() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("a.json");
        std::fs::write(&path, "{").unwrap();

        assert!(matches!(
            read::<Vec<u8>>(&path),
            Err(JsonFileError::Corrupt { .. })
        ));
    }
}
