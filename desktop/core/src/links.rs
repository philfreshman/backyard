//! The installations linked to this device, kept in a JSON file in the app's data folder.
//! The worker is the source of truth; this list is what the dashboard shows between refreshes.

use crate::json_file::{self, JsonFileError};
use serde::{Deserialize, Serialize};
use std::path::PathBuf;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LinkedInstallation {
    pub installation_id: u64,
    /// `owner/name`, empty until the worker has been asked.
    #[serde(default)]
    pub repositories: Vec<String>,
}

pub type LinksError = JsonFileError;

pub struct LinksFile {
    path: PathBuf,
}

impl LinksFile {
    pub fn new(path: impl Into<PathBuf>) -> Self {
        Self { path: path.into() }
    }

    /// The saved links, sorted by installation ID; none if the file doesn't exist yet.
    pub fn load(&self) -> Result<Vec<LinkedInstallation>, LinksError> {
        Ok(json_file::read(&self.path)?.unwrap_or_default())
    }

    /// Adds or replaces the link for its installation.
    pub fn upsert(&self, link: LinkedInstallation) -> Result<Vec<LinkedInstallation>, LinksError> {
        let mut links = self.load()?;
        links.retain(|existing| existing.installation_id != link.installation_id);
        links.push(link);
        self.save(links)
    }

    pub fn remove(&self, installation_id: u64) -> Result<Vec<LinkedInstallation>, LinksError> {
        let mut links = self.load()?;
        links.retain(|link| link.installation_id != installation_id);
        self.save(links)
    }

    fn save(
        &self,
        mut links: Vec<LinkedInstallation>,
    ) -> Result<Vec<LinkedInstallation>, LinksError> {
        links.sort_by_key(|link| link.installation_id);
        json_file::write(&self.path, &links)?;
        Ok(links)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn link(installation_id: u64, repositories: &[&str]) -> LinkedInstallation {
        LinkedInstallation {
            installation_id,
            repositories: repositories.iter().map(|r| r.to_string()).collect(),
        }
    }

    fn file() -> (tempfile::TempDir, LinksFile) {
        let dir = tempfile::tempdir().unwrap();
        let file = LinksFile::new(dir.path().join("nested/links.json"));
        (dir, file)
    }

    #[test]
    fn starts_empty() {
        let (_dir, file) = file();

        assert_eq!(file.load().unwrap(), vec![]);
    }

    #[test]
    fn keeps_links_sorted_and_persisted() {
        let (_dir, file) = file();
        file.upsert(link(9, &[])).unwrap();
        file.upsert(link(5, &["octo/a"])).unwrap();

        assert_eq!(
            file.load().unwrap(),
            vec![link(5, &["octo/a"]), link(9, &[])]
        );
    }

    #[test]
    fn replaces_a_link_for_the_same_installation() {
        let (_dir, file) = file();
        file.upsert(link(5, &[])).unwrap();

        let links = file.upsert(link(5, &["octo/a", "octo/b"])).unwrap();

        assert_eq!(links, vec![link(5, &["octo/a", "octo/b"])]);
    }

    #[test]
    fn removes_a_link() {
        let (_dir, file) = file();
        file.upsert(link(5, &[])).unwrap();
        file.upsert(link(9, &[])).unwrap();

        assert_eq!(file.remove(5).unwrap(), vec![link(9, &[])]);
        assert_eq!(file.load().unwrap(), vec![link(9, &[])]);
    }

    #[test]
    fn reports_a_corrupt_file() {
        let (dir, file) = file();
        std::fs::create_dir_all(dir.path().join("nested")).unwrap();
        std::fs::write(dir.path().join("nested/links.json"), "{").unwrap();

        assert!(matches!(file.load(), Err(LinksError::Corrupt { .. })));
    }
}
