//! Who uses an image, as the window shows it.

use crate::history::{JobHistory, JobRecord};
use serde::Serialize;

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
    use crate::images::Deletion;
    use serde_json::json;

    const NOW: u64 = 1_798_000_000_000;

    #[test]
    fn says_which_jobs_use_an_image() {
        let dir = tempfile::tempdir().unwrap();
        let history = JobHistory::load(dir.path().join("jobs.json"), NOW);
        let job = json!({
            "runId": 1, "jobId": 7, "repository": "octo/repo", "triggeringActor": "octocat",
            "labels": [], "jitConfig": "words for one job", "name": "test",
        });
        let job = serde_json::from_value(job).unwrap();
        history.on_event(&WorkerEvent::Job(job), NOW);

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
