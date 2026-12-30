//! When a job last used each cache volume, kept in `caches.json` in the app's data folder. The engine
//! knows only when a volume was made.

use crate::cache::{CacheContent, CacheKind, CacheUsage, CacheVolume};
use crate::engine::EngineId;
use crate::executor::RUNNER_CACHE_VOLUME;
use crate::json_file::{self, JsonFileError};
use serde::{Deserialize, Serialize};
use std::cmp::Reverse;
use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

/// So that the file can't grow without end. An engine that somebody sets up again is a new one.
const MAX_ENGINES: usize = 10;
const MAX_VOLUMES: usize = 1000;

pub struct CacheDates {
    /// Locked from reading the file until it is written.
    path: Mutex<PathBuf>,
}

#[derive(Clone, Default, PartialEq, Serialize, Deserialize)]
struct Saved {
    #[serde(default)]
    engines: BTreeMap<EngineId, Volumes>,
}

/// By the name of the volume.
type Volumes = BTreeMap<String, Use>;

#[derive(Clone, PartialEq, Serialize, Deserialize)]
struct Use {
    /// `None` for the volume with the runner.
    repository: Option<String>,
    /// The last start of a job with the volume, or when the app first saw it, in ms since 1970.
    at: u64,
}

impl CacheDates {
    pub fn new(path: impl Into<PathBuf>) -> Self {
        Self {
            path: Mutex::new(path.into()),
        }
    }

    /// Notes that a job of `repository` started at `now`.
    pub fn note_use(
        &self,
        engine: &EngineId,
        repository: &str,
        now: u64,
    ) -> Result<(), JsonFileError> {
        let caches = CacheKind::ALL.map(|kind| CacheVolume::of(repository, kind));
        let caches = caches.map(|volume| (volume.name, Some(volume.repository)));
        let runners = (RUNNER_CACHE_VOLUME.to_string(), None);
        self.change(|saved| {
            let noted = saved.engines.entry(engine.clone()).or_default();
            for (name, repository) in caches.into_iter().chain([runners]) {
                // The note of a job that started before can come later.
                let before = noted.get(&name).map_or(0, |noted| noted.at);
                let at = now.max(before);
                noted.insert(name, Use { repository, at });
            }
        })
    }

    /// Since when each of the engine's `volumes` wasn't used, by its name. One without a date is first
    /// seen `now`. The volumes that aren't on the engine any more are forgotten.
    pub fn unused_since(
        &self,
        engine: &EngineId,
        volumes: &[CacheUsage],
        now: u64,
    ) -> Result<BTreeMap<String, u64>, JsonFileError> {
        let there: BTreeMap<_, _> = volumes
            .iter()
            .map(|volume| (&volume.name, &volume.content))
            .collect();
        let mut dates = BTreeMap::new();
        self.change(|saved| {
            let noted = saved.engines.entry(engine.clone()).or_default();
            noted.retain(|name, _| there.contains_key(name));
            for (name, content) in there {
                let first_seen = || Use {
                    repository: repository_of(content),
                    at: now,
                };
                let at = noted.entry(name.clone()).or_insert_with(first_seen).at;
                dates.insert(name.clone(), at);
            }
        })?;
        Ok(dates)
    }

    /// The date that [`Self::unused_since`] gave to a volume, or the one of a later job.
    pub fn date(&self, engine: &EngineId, name: &str) -> Result<Option<u64>, JsonFileError> {
        let saved = read(&self.path.lock().unwrap())?;
        let volumes = saved.engines.get(engine);
        Ok(volumes
            .and_then(|volumes| volumes.get(name))
            .map(|noted| noted.at))
    }

    /// Each repository once. A problem report hides the names it finds here.
    pub fn repositories(&self) -> Result<BTreeSet<String>, JsonFileError> {
        let saved = read(&self.path.lock().unwrap())?;
        let uses = saved.engines.into_values().flat_map(Volumes::into_values);
        Ok(uses.filter_map(|noted| noted.repository).collect())
    }

    fn change(&self, change: impl FnOnce(&mut Saved)) -> Result<(), JsonFileError> {
        let path = self.path.lock().unwrap();
        let before = read(&path)?;
        let mut saved = before.clone();
        change(&mut saved);
        for volumes in saved.engines.values_mut() {
            keep_newest(volumes, MAX_VOLUMES, |noted| noted.at);
        }
        let last_use = |volumes: &Volumes| volumes.values().map(|noted| noted.at).max();
        keep_newest(&mut saved.engines, MAX_ENGINES, last_use);
        if saved == before {
            return Ok(());
        }
        json_file::write(&path, &saved)
    }
}

fn read(path: &Path) -> Result<Saved, JsonFileError> {
    Ok(json_file::read(path)?.unwrap_or_default())
}

fn repository_of(content: &CacheContent) -> Option<String> {
    match content {
        CacheContent::OfRepository { repository, .. } => Some(repository.clone()),
        CacheContent::Runners => None,
    }
}

fn keep_newest<Key: Ord + Clone, Value, Date: Ord>(
    entries: &mut BTreeMap<Key, Value>,
    most: usize,
    date: impl Fn(&Value) -> Date,
) {
    if entries.len() <= most {
        return;
    }
    let mut dates: Vec<_> = entries
        .iter()
        .map(|(key, value)| (Reverse(date(value)), key.clone()))
        .collect();
    dates.sort();
    for (_, key) in &dates[most..] {
        entries.remove(key);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const REPOSITORY: &str = "Octo/Repo";
    const TOOLS: &str = "backyard-ci-cache-octo--repo-tools";

    fn engine() -> EngineId {
        EngineId("orbstack".into())
    }

    fn volume(name: &str, repository: &str) -> CacheUsage {
        CacheUsage {
            name: name.into(),
            content: CacheContent::OfRepository {
                repository: repository.into(),
                kind: CacheKind::Tools,
            },
            size: None,
        }
    }

    fn runners() -> CacheUsage {
        CacheUsage {
            name: RUNNER_CACHE_VOLUME.into(),
            content: CacheContent::Runners,
            size: None,
        }
    }

    /// The folder is gone once the first value is dropped.
    fn no_dates_yet() -> (tempfile::TempDir, CacheDates) {
        let dir = tempfile::tempdir().unwrap();
        let dates = CacheDates::new(dir.path().join("caches.json"));
        (dir, dates)
    }

    fn unused_since<const N: usize>(
        dates: &CacheDates,
        volumes: [CacheUsage; N],
        now: u64,
    ) -> [u64; N] {
        let since = dates.unused_since(&engine(), &volumes, now).unwrap();
        volumes.map(|volume| since[&volume.name])
    }

    #[test]
    fn remembers_when_a_job_last_started_with_a_volume() {
        let (dir, dates) = no_dates_yet();

        dates.note_use(&engine(), REPOSITORY, 7).unwrap();
        // The job before, whose note came later.
        dates.note_use(&engine(), REPOSITORY, 5).unwrap();

        let dates = CacheDates::new(dir.path().join("caches.json"));
        let volumes = [volume(TOOLS, "octo/repo"), runners()];
        assert_eq!(unused_since(&dates, volumes, 9), [7, 7]);
    }

    #[test]
    fn a_volume_without_a_date_counts_from_when_the_app_first_sees_it() {
        let (_dir, dates) = no_dates_yet();
        let old = || [volume("a-tools", "octo/a"), runners()];

        assert_eq!(unused_since(&dates, old(), 5), [5, 5]);
        assert_eq!(unused_since(&dates, old(), 9), [5, 5]);

        let other = EngineId("docker".into());
        let on_other = dates.unused_since(&other, &old(), 9).unwrap();
        assert_eq!(on_other["a-tools"], 9);
        assert_eq!(unused_since(&dates, old(), 10), [5, 5]);
    }

    #[test]
    fn writes_only_what_is_new() {
        let (dir, dates) = no_dates_yet();
        let path = dir.path().join("caches.json");
        unused_since(&dates, [runners()], 5);
        // Writing the file again would lose the spaces.
        let written = std::fs::read_to_string(&path).unwrap() + "   ";
        std::fs::write(&path, &written).unwrap();

        assert_eq!(unused_since(&dates, [runners()], 6), [5]);

        assert_eq!(std::fs::read_to_string(&path).unwrap(), written);
    }

    #[test]
    fn forgets_a_volume_that_is_gone() {
        let (_dir, dates) = no_dates_yet();
        let a = || volume("a-tools", "octo/a");
        let b = || volume("b-tools", "octo/b");
        unused_since(&dates, [a(), b()], 5);

        unused_since(&dates, [b()], 6);

        let left = BTreeSet::from(["octo/b".to_string()]);
        assert_eq!(dates.repositories().unwrap(), left);
        assert_eq!(unused_since(&dates, [a(), b()], 7), [7, 5]);
    }

    #[test]
    fn keeps_no_more_than_the_newest_volumes_and_engines() {
        let (_dir, dates) = no_dates_yet();
        let volumes = |count| -> Vec<_> {
            let numbers = 0..count;
            let volume = |number| volume(&format!("{number:04}-tools"), &format!("octo/{number}"));
            numbers.map(volume).collect()
        };
        dates.unused_since(&engine(), &volumes(1), 1).unwrap();
        let all = volumes(MAX_VOLUMES + 1);
        dates.unused_since(&engine(), &all, 2).unwrap();
        let repositories = dates.repositories().unwrap();
        assert_eq!(repositories.len(), MAX_VOLUMES);
        assert!(!repositories.contains("octo/0"));

        for number in 0..MAX_ENGINES {
            let engine = EngineId(format!("engine-{number}"));
            let repository = format!("octo/on-{number}");
            let now = 10 + number as u64;
            dates.note_use(&engine, &repository, now).unwrap();
        }
        let repositories = dates.repositories().unwrap();
        assert_eq!(repositories.len(), MAX_ENGINES);
        assert!(repositories.contains("octo/on-0"));
    }
}
