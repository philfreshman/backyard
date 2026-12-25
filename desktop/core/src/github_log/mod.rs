//! Logs of jobs that ran on GitHub (docs/live-log.md). The app has no access to GitHub, so the
//! worker says where a log is, and the app downloads it from there itself. Nothing of it is saved.

mod address;
mod download;

pub use address::LogAddress;
pub use download::{DownloadError, Downloads};

use crate::history::{FAILURE, STARTUP_FAILURE, TIMED_OUT};
use crate::job_log::{DownloadedLog, KnownStep, StepState};
use crate::linking::{Linker, LinkingError};
use crate::log_archive::Transcript;
use serde::{Deserialize, Serialize};

/// GitHub's words for a job or step that failed.
const FAILURES: [&str; 3] = [FAILURE, STARTUP_FAILURE, TIMED_OUT];

/// A run on GitHub, or one attempt of it.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunAttempt {
    pub repository: String,
    pub run_id: u64,
    /// The latest one if nobody knows which.
    pub attempt: Option<u32>,
}

/// One job of a run, as GitHub describes it. Times are in ms since 1970.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunJob {
    pub job_id: u64,
    pub name: Option<String>,
    /// GitHub's word, such as `in_progress` or `completed`.
    pub status: Option<String>,
    /// GitHub's word, such as `success`. Missing while the job isn't over.
    pub conclusion: Option<String>,
    pub started_at: Option<u64>,
    pub completed_at: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RunJobs {
    pub jobs: Vec<RunJob>,
    /// How many there are, also those that the worker left out because there are too many.
    pub total: u64,
}

/// A step as GitHub describes it.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JobStep {
    pub name: Option<String>,
    pub conclusion: Option<String>,
    pub started_at: Option<u64>,
    pub completed_at: Option<u64>,
}

/// Where a log is and what it is about.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct JobLogSource {
    pub address: LogAddress,
    pub job: RunJob,
    pub steps: Vec<JobStep>,
}

/// A whole log from GitHub.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GithubLog {
    pub repository: String,
    pub job: RunJob,
    pub log: Transcript,
}

#[derive(Debug, thiserror::Error)]
pub enum GithubLogError {
    #[error(transparent)]
    Linking(#[from] LinkingError),
    #[error("GitHub doesn't know this run any more, so there is no log of it.")]
    RunGone,
    #[error(
        "GitHub has no log of this job. It deletes logs after a while, usually after 90 days, \
         and a job that never began has none."
    )]
    LogGone,
    #[error("This job isn't over yet. GitHub hands out its log once it is.")]
    NotFinished,
    #[error("Backyard stopped this download, because another log was opened or the saved logs were deleted.")]
    Stopped,
    #[error(transparent)]
    Download(DownloadError),
}

impl From<DownloadError> for GithubLogError {
    fn from(error: DownloadError) -> Self {
        match error {
            DownloadError::Missing => Self::LogGone,
            other => Self::Download(other),
        }
    }
}

/// Asks the worker where the log is and downloads it.
pub async fn fetch(
    linker: &Linker,
    downloads: &Downloads,
    repository: &str,
    job_id: u64,
    now_ms: impl Fn() -> u64,
) -> Result<GithubLog, GithubLogError> {
    let fetch = || fetch_once(linker, downloads, repository, job_id, now_ms());
    match fetch().await {
        // An address is only valid for a minute, which can pass while the computer sleeps.
        Err(GithubLogError::Download(DownloadError::Expired)) => fetch().await,
        result => result,
    }
}

async fn fetch_once(
    linker: &Linker,
    downloads: &Downloads,
    repository: &str,
    job_id: u64,
    now_ms: u64,
) -> Result<GithubLog, GithubLogError> {
    let source = linker.job_log(repository, job_id, now_ms).await?;
    let mut log = DownloadedLog::new(source.known_steps(), source.job.state());
    let on_bytes = |bytes: &[u8]| log.push(bytes);
    downloads.get(&source.address, on_bytes).await?;
    Ok(GithubLog {
        repository: repository.into(),
        job: source.job,
        log: log.finish(),
    })
}

impl JobLogSource {
    fn known_steps(&self) -> Vec<KnownStep> {
        let steps = self.steps.iter().cloned();
        steps
            .map(|step| KnownStep {
                state: state_of(step.conclusion.as_deref()),
                name: step.name,
                started_at: step.started_at,
                ended_at: step.completed_at,
            })
            .collect()
    }
}

impl RunJob {
    pub fn has_failed(&self) -> bool {
        self.state() == StepState::Failed
    }

    /// The name that the user sees, also if GitHub didn't say one.
    pub fn shown_name(&self) -> String {
        let name = self.name.clone();
        name.unwrap_or_else(|| format!("Job {}", self.job_id))
    }

    fn state(&self) -> StepState {
        state_of(self.conclusion.as_deref())
    }
}

/// GitHub's words for how a job or step ended.
fn state_of(conclusion: Option<&str>) -> StepState {
    match conclusion {
        Some("success") => StepState::Succeeded,
        Some("cancelled") => StepState::Cancelled,
        Some("skipped") => StepState::Skipped,
        Some(word) if FAILURES.contains(&word) => StepState::Failed,
        _ => StepState::Unknown,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::device_key::DeviceKey;
    use crate::install::InstallFlow;
    use crate::links::{LinkedInstallation, LinksFile};
    use crate::worker_client::WorkerClient;
    use serde_json::{json, Value};
    use std::sync::Arc;
    use url::Url;
    use wiremock::matchers::{body_partial_json, method, path};
    use wiremock::{Mock, MockServer, ResponseTemplate};

    const NOW: u64 = 1_800_000_000_000;
    const JOB: u64 = 7;
    const MAX_BYTES: u64 = 10_000;

    /// The worker and GitHub's server for logs in one, and an app that is linked to octo/one.
    struct Fixture {
        server: MockServer,
        linker: Linker,
        _dir: tempfile::TempDir,
    }

    async fn fixture() -> Fixture {
        let server = MockServer::start().await;
        let dir = tempfile::tempdir().unwrap();
        let links = LinksFile::new(dir.path().join("links.json"));
        let link = LinkedInstallation {
            installation_id: 555,
            repositories: vec!["octo/one".into()],
        };
        links.upsert(link).unwrap();
        let linker = Linker::new(
            Arc::new(DeviceKey::from_secret([7; 32])),
            WorkerClient::new(Url::parse(&server.uri()).unwrap()),
            InstallFlow::new("backyard-ci"),
            links,
        );
        Fixture {
            server,
            linker,
            _dir: dir,
        }
    }

    impl Fixture {
        async fn worker_says(&self, route: &str, answer: ResponseTemplate) {
            Mock::given(method("POST"))
                .and(path(route))
                .respond_with(answer)
                .mount(&self.server)
                .await;
        }

        /// The worker names an address on this server, which answers with `log`.
        async fn github_has(&self, log: ResponseTemplate) {
            let source = json!({
                "state": "linked",
                "address": format!("{}/log?sig=horse", self.server.uri()),
                "job": { "jobId": JOB, "name": "test", "conclusion": "failure" },
                "steps": [
                    { "name": "Set up job", "conclusion": "success",
                      "startedAt": NOW, "completedAt": NOW },
                    { "name": "Deploy", "conclusion": "skipped",
                      "startedAt": NOW, "completedAt": NOW },
                    { "name": "Test", "conclusion": "failure",
                      "startedAt": NOW + 1000, "completedAt": NOW + 2000 },
                ],
            });
            self.worker_says(
                "/links/job-log",
                ResponseTemplate::new(200).set_body_json(source),
            )
            .await;
            Mock::given(path("/log"))
                .respond_with(log)
                .mount(&self.server)
                .await;
        }

        async fn fetch(&self) -> Result<GithubLog, GithubLogError> {
            let downloads = Downloads::from_anywhere(MAX_BYTES);
            fetch(&self.linker, &downloads, "octo/one", JOB, || NOW).await
        }

        async fn requests_to(&self, route: &str) -> usize {
            let requests = self.server.received_requests().await.unwrap();
            let paths = requests.iter().map(|request| request.url.path());
            paths.filter(|path| *path == route).count()
        }
    }

    fn state(name: &str) -> ResponseTemplate {
        ResponseTemplate::new(200).set_body_json(json!({ "state": name }))
    }

    fn some_run() -> RunAttempt {
        RunAttempt {
            repository: "octo/one".into(),
            run_id: 42,
            attempt: Some(2),
        }
    }

    #[tokio::test]
    async fn fetches_the_log_of_a_job_with_its_steps() {
        let f = fixture().await;
        let text = "2027-01-15T08:00:00.5Z ready\n2027-01-15T08:00:01.5Z ##[error]broken\n";
        f.github_has(ResponseTemplate::new(200).set_body_string(text))
            .await;

        let fetched = f.fetch().await.unwrap();

        assert_eq!(fetched.repository, "octo/one");
        assert_eq!(fetched.job.shown_name(), "test");
        assert!(fetched.job.has_failed());
        let steps: Vec<_> = fetched
            .log
            .steps
            .iter()
            .map(|s| (s.state, s.lines.len()))
            .collect();
        assert_eq!(
            steps,
            [
                (StepState::Succeeded, 1),
                (StepState::Skipped, 0),
                (StepState::Failed, 1)
            ]
        );
    }

    #[tokio::test]
    async fn tells_the_server_of_the_log_nothing_about_the_device() {
        let f = fixture().await;
        f.github_has(ResponseTemplate::new(200)).await;

        f.fetch().await.unwrap();

        let requests = f.server.received_requests().await.unwrap();
        let download = requests.iter().find(|r| r.url.path() == "/log").unwrap();
        assert!(download.body.is_empty());
        for (name, _) in &download.headers {
            assert!(["accept", "host"].contains(&name.as_str()), "{name}");
        }
    }

    #[tokio::test]
    async fn asks_once_more_if_the_address_has_expired() {
        let f = fixture().await;
        Mock::given(path("/log"))
            .respond_with(ResponseTemplate::new(403))
            .up_to_n_times(1)
            .mount(&f.server)
            .await;
        f.github_has(ResponseTemplate::new(200).set_body_string("done"))
            .await;

        assert!(f.fetch().await.is_ok());
        assert_eq!(f.requests_to("/links/job-log").await, 2);
    }

    #[tokio::test]
    async fn does_not_ask_for_ever() {
        let f = fixture().await;
        f.github_has(ResponseTemplate::new(403)).await;

        let error = f.fetch().await.unwrap_err();

        assert!(matches!(
            error,
            GithubLogError::Download(DownloadError::Expired)
        ));
        assert_eq!(f.requests_to("/links/job-log").await, 2);
    }

    #[tokio::test]
    async fn says_that_github_has_no_log_whoever_noticed() {
        let by_worker = fixture().await;
        by_worker.worker_says("/links/job-log", state("gone")).await;
        let by_download = fixture().await;
        by_download.github_has(ResponseTemplate::new(404)).await;

        for f in [by_worker, by_download] {
            let error = f.fetch().await.unwrap_err();
            assert!(matches!(error, GithubLogError::LogGone));
            assert!(error
                .to_string()
                .starts_with("GitHub has no log of this job."));
        }
    }

    #[tokio::test]
    async fn passes_on_why_the_worker_names_no_address() {
        for (answer, expected) in [
            ("not_finished", "isn't over yet"),
            ("no_access", "no access to this repository"),
            ("not_linked", "no longer linked to this device"),
            ("linked_elsewhere", "linked to another device"),
        ] {
            let f = fixture().await;
            f.worker_says("/links/job-log", state(answer)).await;
            f.worker_says("/links/run-jobs", state(answer)).await;

            let error = f.fetch().await.unwrap_err().to_string();
            assert!(error.contains(expected), "{error}");
            assert_eq!(f.requests_to("/log").await, 0);
        }
    }

    #[tokio::test]
    async fn says_when_the_worker_is_too_old() {
        let f = fixture().await;

        let log = f.fetch().await.unwrap_err().to_string();
        let jobs = f.linker.run_jobs(&some_run(), NOW).await;

        assert!(log.contains("the Backyard worker is too old"), "{log}");
        assert_eq!(jobs.unwrap_err().to_string(), log);
    }

    #[tokio::test]
    async fn lists_the_jobs_of_a_run() {
        let f = fixture().await;
        let asked = json!({
            "installationId": 555, "repository": "octo/one", "runId": 42, "attempt": 2,
        });
        let answer = json!({
            "state": "linked",
            "jobs": [
                { "jobId": 7, "name": "test", "status": "completed", "conclusion": "success",
                  "startedAt": NOW, "completedAt": NOW + 1 },
                { "jobId": 8, "status": "queued", "somethingNew": true },
            ],
            "total": 600,
        });
        Mock::given(path("/links/run-jobs"))
            .and(body_partial_json(asked))
            .respond_with(ResponseTemplate::new(200).set_body_json(answer))
            .mount(&f.server)
            .await;

        let run = f.linker.run_jobs(&some_run(), NOW).await.unwrap();

        assert_eq!(run.total, 600);
        assert_eq!(run.jobs[0].completed_at, Some(NOW + 1));
        assert_eq!(run.jobs[1].name, None);
        assert_eq!(run.jobs[1].status.as_deref(), Some("queued"));
    }

    #[tokio::test]
    async fn does_not_name_an_attempt_that_nobody_knows() {
        let f = fixture().await;
        f.worker_says("/links/run-jobs", state("gone")).await;
        let latest = RunAttempt {
            attempt: None,
            ..some_run()
        };

        let error = f.linker.run_jobs(&latest, NOW).await.unwrap_err();

        assert!(matches!(error, GithubLogError::RunGone));
        let requests = f.server.received_requests().await.unwrap();
        let body: Value = requests[0].body_json().unwrap();
        assert!(body.get("attempt").is_none());
    }

    #[tokio::test]
    async fn looks_again_for_a_repository_that_the_link_does_not_have_yet() {
        let f = fixture().await;
        let repositories = json!({ "state": "linked", "repositories": ["octo/one", "octo/new"] });
        f.worker_says(
            "/links/repositories",
            ResponseTemplate::new(200).set_body_json(repositories),
        )
        .await;
        f.worker_says("/links/job-log", state("not_finished")).await;

        let found = f.linker.job_log("octo/new", JOB, NOW).await;
        let unknown = f.linker.job_log("octo/other", JOB, NOW).await;

        assert!(matches!(found, Err(GithubLogError::NotFinished)));
        assert!(matches!(
            unknown,
            Err(GithubLogError::Linking(LinkingError::NotLinked))
        ));
        assert_eq!(f.requests_to("/links/job-log").await, 1);
    }
}
