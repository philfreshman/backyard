//! Who uses an image, as the window shows it.

use crate::history::{JobHistory, JobRecord, KEPT_DAYS};
use crate::images::{short_name, CachedImage, ImageCache, LastUses};
use crate::jobs::choose_image;
use crate::links::LinkedInstallation;
use crate::settings::Settings;
use serde::Serialize;
use std::collections::{BTreeMap, BTreeSet};

/// The app's images, and who uses each.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UsedImages {
    pub images: Vec<UsedImage>,
    /// See [`ImageCache::total_size`].
    pub total_size: u64,
    /// How far back `ran_for` goes.
    pub kept_days: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UsedImage {
    #[serde(flatten)]
    pub image: CachedImage,
    /// The linked repositories whose jobs get it unless their workflow names another.
    pub chosen_for: Vec<String>,
    /// Other repositories whose jobs ran in it, as far as the history goes back. Their workflow
    /// names it, or it was chosen for them before.
    pub ran_for: Vec<String>,
    /// When a job last started in it, in ms since 1970. `None` if nothing was noted yet.
    pub last_used: Option<u64>,
}

/// What the app knows about the use of images. All of it goes by the [`short_name`] of an image.
pub struct ImageUses {
    chosen_for: RepositoriesByImage,
    ran_for: RepositoriesByImage,
    last_used: BTreeMap<String, u64>,
}

type RepositoriesByImage = BTreeMap<String, BTreeSet<String>>;

impl ImageUses {
    /// `last_used` is about the engine that the images are on.
    pub fn new(
        settings: &Settings,
        links: &[LinkedInstallation],
        jobs: &[JobRecord],
        last_used: &LastUses,
    ) -> Self {
        let linked = links.iter().flat_map(|link| &link.repositories);
        let chosen_for = linked.map(|name| (choose_image(settings, name, None), name));
        let ran_for = jobs
            .iter()
            .filter_map(|job| Some((job.image.clone()?, &job.repository)));
        let last_used = last_used.iter().map(|(name, at)| (short_name(name), *at));
        Self {
            chosen_for: by_image(chosen_for),
            ran_for: by_image(ran_for),
            last_used: last_used.collect(),
        }
    }

    pub fn of(&self, cache: ImageCache) -> UsedImages {
        UsedImages {
            images: cache.images.into_iter().map(|i| self.of_one(i)).collect(),
            total_size: cache.total_size,
            kept_days: KEPT_DAYS,
        }
    }

    fn of_one(&self, image: CachedImage) -> UsedImage {
        let names = image.tags.iter().chain(&image.digests);
        let names: Vec<String> = names.map(|name| short_name(name)).collect();
        let chosen_for = repositories(&self.chosen_for, &names);
        let mut ran_for = repositories(&self.ran_for, &names);
        ran_for.retain(|ran| !chosen_for.iter().any(|name| name.eq_ignore_ascii_case(ran)));
        let last_used = names.iter().filter_map(|name| self.last_used.get(name));
        UsedImage {
            chosen_for,
            ran_for,
            last_used: last_used.max().copied(),
            image,
        }
    }
}

fn by_image<'a>(uses: impl Iterator<Item = (String, &'a String)>) -> RepositoriesByImage {
    let mut repositories = RepositoriesByImage::new();
    for (image, repository) in uses {
        let of_image = repositories.entry(short_name(&image)).or_default();
        of_image.insert(repository.clone());
    }
    repositories
}

/// The repositories of an image with these `names`, each once. GitHub doesn't tell `octo/repo` from
/// `Octo/Repo`.
fn repositories(by_image: &RepositoriesByImage, names: &[String]) -> Vec<String> {
    let mut found: Vec<String> = names
        .iter()
        .filter_map(|name| by_image.get(name))
        .flatten()
        .cloned()
        .collect();
    found.sort_by_key(|repository| repository.to_ascii_lowercase());
    found.dedup_by(|one, other| one.eq_ignore_ascii_case(other));
    found
}

/// A job that keeps an image from being deleted.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct UsingJob {
    pub name: String,
    /// `owner/name`. `None` if the history doesn't have the job, or not any more.
    pub repository: Option<String>,
}

impl UsingJob {
    pub fn find(job_id: u64, history: &JobHistory) -> Self {
        match history.job(job_id) {
            Some(job) => Self {
                name: job.shown_name(),
                repository: Some(job.repository),
            },
            None => Self {
                name: JobRecord::name_without_record(job_id),
                repository: None,
            },
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::connection::WorkerEvent;
    use crate::images::{Deletion, DEFAULT_IMAGE};
    use serde_json::json;

    const NOW: u64 = 1_798_000_000_000;

    fn job_arrives(history: &JobHistory, job_id: u64, repository: &str) {
        let job = json!({
            "runId": 1, "jobId": job_id, "repository": repository, "triggeringActor": "octocat",
            "labels": [], "jitConfig": "words for one job", "name": "test",
        });
        let job = serde_json::from_value(job).unwrap();
        history.on_event(&WorkerEvent::Job(job), NOW);
    }

    fn cached(tags: &[&str], digests: &[&str]) -> CachedImage {
        let owned = |names: &[&str]| names.iter().map(|name| name.to_string()).collect();
        CachedImage {
            id: "sha256:any".into(),
            tags: owned(tags),
            digests: owned(digests),
            size: 1,
            containers: None,
        }
    }

    /// What is known of one image, if jobs ran in these images.
    fn uses_of(image: CachedImage, ran: &[(&str, &str)], last_used: &[(&str, u64)]) -> UsedImage {
        let mut settings = Settings::default();
        settings
            .set_repository_image("octo/python", Some("docker.io/library/python:3"))
            .unwrap();
        let links = [LinkedInstallation {
            installation_id: 5,
            repositories: vec!["octo/python".into(), "octo/default".into()],
        }];
        let dir = tempfile::tempdir().unwrap();
        let history = JobHistory::load(dir.path().join("jobs.json"), NOW);
        for (job_id, (repository, image)) in (1..).zip(ran) {
            job_arrives(&history, job_id, repository);
            history.job_started(job_id, image, NOW);
        }
        // Its container never started, so it has no image.
        job_arrives(&history, 100, "octo/unlucky");
        let last_used = last_used.iter().map(|(name, at)| (name.to_string(), *at));

        let uses = ImageUses::new(
            &settings,
            &links,
            &history.view(NOW).jobs,
            &last_used.collect(),
        );
        let cache = ImageCache {
            images: vec![image],
            total_size: 1,
        };
        uses.of(cache).images.remove(0)
    }

    #[test]
    fn knows_the_repositories_that_an_image_is_chosen_for() {
        let default = uses_of(cached(&[DEFAULT_IMAGE], &[]), &[], &[]);
        assert_eq!(default.chosen_for, ["octo/default"]);

        // The user wrote its name in another way than the engine.
        let python = uses_of(cached(&["python:3"], &[]), &[], &[]);
        assert_eq!(python.chosen_for, ["octo/python"]);

        let ruby = uses_of(cached(&["ruby:4"], &[]), &[], &[]);
        assert!(ruby.chosen_for.is_empty());
    }

    #[test]
    fn knows_the_other_repositories_whose_jobs_ran_in_an_image() {
        let ran = [
            ("octo/web", "python:3"),
            ("Octo/Python", "python:3"),
            ("octo/api", "docker.io/library/python:3"),
            ("Octo/API", "python@sha256:abc"),
            ("octo/pinned", "python@sha256:abc"),
            ("octo/other", "python:3.14"),
        ];

        let python = uses_of(cached(&["python:3"], &["python@sha256:abc"]), &ran, &[]);

        assert_eq!(python.chosen_for, ["octo/python"]);
        let names: Vec<_> = python
            .ran_for
            .iter()
            .map(|n| n.to_ascii_lowercase())
            .collect();
        assert_eq!(names, ["octo/api", "octo/pinned", "octo/web"]);
    }

    #[test]
    fn knows_when_a_job_last_started_in_an_image() {
        let last_used = [
            ("docker.io/library/python:3", 5),
            ("python:3.14", 7),
            ("ruby:4", 9),
        ];

        let python = uses_of(cached(&["python:3"], &[]), &[], &last_used);
        assert_eq!(python.last_used, Some(5));

        let python = uses_of(cached(&["python:3", "python:3.14"], &[]), &[], &last_used);
        assert_eq!(python.last_used, Some(7));

        let node = uses_of(cached(&["node:24"], &[]), &[], &last_used);
        assert_eq!(node.last_used, None);
    }

    #[test]
    fn tells_the_window_about_an_image_and_its_use() {
        let python = uses_of(cached(&["python:3"], &[]), &[("octo/web", "python:3")], &[]);

        assert_eq!(
            serde_json::to_value(python).unwrap(),
            json!({
                "id": "sha256:any",
                "tags": ["python:3"],
                "size": 1,
                "containers": null,
                "chosenFor": ["octo/python"],
                "ranFor": ["octo/web"],
                "lastUsed": null,
            })
        );
    }

    #[test]
    fn says_which_jobs_use_an_image() {
        let dir = tempfile::tempdir().unwrap();
        let history = JobHistory::load(dir.path().join("jobs.json"), NOW);
        job_arrives(&history, 7, "octo/repo");

        let deletion = Deletion::UsedByJobs { jobs: vec![7, 8] };
        let named = deletion.map_jobs(|job_id| UsingJob::find(job_id, &history));

        assert_eq!(
            serde_json::to_value(named).unwrap(),
            json!({
                "name": "usedByJobs",
                "jobs": [
                    { "name": "test", "repository": "octo/repo" },
                    { "name": "Job 8", "repository": null },
                ],
            })
        );
    }

    #[test]
    fn tells_the_window_how_a_deletion_went() {
        let of_container = Deletion::UsedByContainer {
            container: "quiet_otter".into(),
        };
        for (deletion, expected) in [
            (
                Deletion::Deleted { space_reclaimed: 5 },
                json!({ "name": "deleted", "spaceReclaimed": 5 }),
            ),
            (Deletion::Kept, json!({ "name": "kept" })),
            (
                of_container,
                json!({ "name": "usedByContainer", "container": "quiet_otter" }),
            ),
            (Deletion::Missing, json!({ "name": "missing" })),
        ] {
            let named = deletion.map_jobs(|job_id: u64| job_id);
            assert_eq!(serde_json::to_value(named).unwrap(), expected);
        }
    }
}
