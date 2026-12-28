//! HTTP calls from the device to the worker's linking endpoints (docs/linking.md).

use crate::device_key::DeviceKey;
use crate::github_log::{JobLogSource, RunAttempt, RunJobs};
use crate::messages;
use crate::workflow::{ProjectFiles, WorkflowFile};
use serde::de::DeserializeOwned;
use serde::Deserialize;
use serde_json::json;
use std::time::Duration;
use url::Url;

/// The worker the published App and action use.
pub const DEFAULT_WORKER_URL: &str = "https://backyard-ci.philipswiezak.workers.dev";

/// The worker asks GitHub for up to 40 files; without a limit a lost answer would look like a
/// check that never ends.
const WORKFLOW_FILES_TIMEOUT: Duration = Duration::from_secs(30);
/// The worker asks GitHub up to six times for these.
const GITHUB_LOG_TIMEOUT: Duration = Duration::from_secs(30);

#[derive(Debug, thiserror::Error)]
pub enum WorkerError {
    #[error("the link request expired or was already used; please link again")]
    LinkExpired,
    #[error("the worker refused the request ({status}): {message}")]
    Refused { status: u16, message: String },
    #[error("the Backyard worker is too old for this and has to be updated first")]
    Outdated,
    #[error("could not reach the worker: {0}")]
    Unreachable(#[from] reqwest::Error),
}

/// A link the worker confirmed.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConfirmedLink {
    pub installation_id: u64,
    pub device_id: String,
}

/// What the worker says about one of this device's links.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LinkState {
    Linked {
        repositories: Vec<String>,
    },
    /// The installation is gone (uninstalled or unlinked).
    NotLinked,
    /// Another device confirmed a newer link for it.
    LinkedElsewhere,
}

/// What the worker says when asked for a repository's workflow files.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum WorkflowFiles {
    Linked {
        /// Missing with a worker that doesn't name it yet.
        #[serde(rename = "defaultBranch")]
        default_branch: Option<String>,
        files: Vec<WorkflowFile>,
        /// Missing if the worker couldn't list the root folder, or is too old to look at it. An
        /// older one looks only if there are no workflows.
        project: Option<ProjectFiles>,
    },
    /// The App isn't installed on this repository (anymore).
    NoAccess,
    NotLinked,
    LinkedElsewhere,
}

/// What the worker says when asked for the jobs of a run on GitHub.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum RunJobsAnswer {
    Linked(RunJobs),
    /// GitHub doesn't know the run, or not this attempt of it.
    Gone,
    NoAccess,
    NotLinked,
    LinkedElsewhere,
}

/// What the worker says when asked where the log of a job is.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum JobLogAnswer {
    Linked(JobLogSource),
    /// The job isn't over, so GitHub has no log to hand out yet.
    NotFinished,
    /// GitHub has no such job or log, or deleted it.
    Gone,
    NoAccess,
    NotLinked,
    LinkedElsewhere,
}

pub struct WorkerClient {
    base: Url,
    http: reqwest::Client,
}

impl WorkerClient {
    pub fn new(base: Url) -> Self {
        Self {
            base,
            http: reqwest::Client::new(),
        }
    }

    pub fn base_url(&self) -> &Url {
        &self.base
    }

    /// The device's WebSocket URL (`wss://…/devices/connect?device=…`).
    pub fn connect_url(&self, device_id: &str) -> Url {
        let mut url = self.endpoint("devices/connect");
        let scheme = if url.scheme() == "http" { "ws" } else { "wss" };
        url.set_scheme(scheme).expect("http(s) maps to ws(s)");
        url.query_pairs_mut().append_pair("device", device_id);
        url
    }

    /// Binds the installation from a deep link to this device.
    pub async fn confirm_link(
        &self,
        key: &DeviceKey,
        nonce: &str,
    ) -> Result<ConfirmedLink, WorkerError> {
        let response = self
            .post(
                "links/confirm",
                json!({
                    "nonce": nonce,
                    "publicKey": key.public_key_text(),
                    "signature": key.sign(&messages::link(nonce)),
                }),
            )
            .await?;
        if response.status() == reqwest::StatusCode::GONE {
            return Err(WorkerError::LinkExpired);
        }
        Ok(checked(response).await?.json().await?)
    }

    /// Removes the link; succeeds if it is already gone.
    pub async fn unlink(
        &self,
        key: &DeviceKey,
        installation_id: u64,
        now_ms: u64,
    ) -> Result<(), WorkerError> {
        let message = messages::unlink(installation_id, now_ms);
        let body = signed(key, installation_id, now_ms, &message);
        checked(self.post("links/unlink", body).await?).await?;
        Ok(())
    }

    /// The installation's repositories, if it is still linked to this device.
    pub async fn link_state(
        &self,
        key: &DeviceKey,
        installation_id: u64,
        now_ms: u64,
    ) -> Result<LinkState, WorkerError> {
        let message = messages::repositories(installation_id, now_ms);
        let body = signed(key, installation_id, now_ms, &message);
        let response = checked(self.post("links/repositories", body).await?).await?;
        // Only an explicit answer drops a link; any error status is reported as an error.
        #[derive(Deserialize)]
        #[serde(tag = "state", rename_all = "snake_case")]
        enum Answer {
            Linked { repositories: Vec<String> },
            NotLinked,
            LinkedElsewhere,
        }
        Ok(match response.json::<Answer>().await? {
            Answer::Linked { repositories } => LinkState::Linked { repositories },
            Answer::NotLinked => LinkState::NotLinked,
            Answer::LinkedElsewhere => LinkState::LinkedElsewhere,
        })
    }

    /// The files in `.github/workflows/` of one repository of the installation.
    pub async fn workflow_files(
        &self,
        key: &DeviceKey,
        installation_id: u64,
        repository: &str,
        now_ms: u64,
    ) -> Result<WorkflowFiles, WorkerError> {
        let message = messages::workflows(installation_id, repository, now_ms);
        let mut body = signed(key, installation_id, now_ms, &message);
        body["repository"] = repository.into();
        self.ask("links/workflows", body, WORKFLOW_FILES_TIMEOUT)
            .await
    }

    /// The jobs of a run on GitHub.
    pub async fn run_jobs(
        &self,
        key: &DeviceKey,
        installation_id: u64,
        run: &RunAttempt,
        now_ms: u64,
    ) -> Result<RunJobsAnswer, WorkerError> {
        let message = messages::run_jobs(installation_id, run, now_ms);
        let mut body = signed(key, installation_id, now_ms, &message);
        body["repository"] = run.repository.as_str().into();
        body["runId"] = run.run_id.into();
        if let Some(attempt) = run.attempt {
            body["attempt"] = attempt.into();
        }
        self.ask("links/run-jobs", body, GITHUB_LOG_TIMEOUT).await
    }

    /// Where the log of a job on GitHub is. The log itself doesn't come through the worker.
    pub async fn job_log(
        &self,
        key: &DeviceKey,
        installation_id: u64,
        repository: &str,
        job_id: u64,
        now_ms: u64,
    ) -> Result<JobLogAnswer, WorkerError> {
        let message = messages::job_log(installation_id, repository, job_id, now_ms);
        let mut body = signed(key, installation_id, now_ms, &message);
        body["repository"] = repository.into();
        body["jobId"] = job_id.into();
        self.ask("links/job-log", body, GITHUB_LOG_TIMEOUT).await
    }

    /// Asks on a route that not every worker has. Such a route never answers 404 itself, so a
    /// worker that does is one that doesn't have it yet.
    async fn ask<T: DeserializeOwned>(
        &self,
        path: &str,
        body: serde_json::Value,
        timeout: Duration,
    ) -> Result<T, WorkerError> {
        let response = self.request(path, body).timeout(timeout).send().await?;
        if response.status() == reqwest::StatusCode::NOT_FOUND {
            return Err(WorkerError::Outdated);
        }
        Ok(checked(response).await?.json().await?)
    }

    async fn post(
        &self,
        path: &str,
        body: serde_json::Value,
    ) -> Result<reqwest::Response, WorkerError> {
        Ok(self.request(path, body).send().await?)
    }

    fn request(&self, path: &str, body: serde_json::Value) -> reqwest::RequestBuilder {
        self.http.post(self.endpoint(path)).json(&body)
    }

    fn endpoint(&self, path: &str) -> Url {
        let mut base = self.base.clone();
        if !base.path().ends_with('/') {
            base.set_path(&format!("{}/", base.path()));
        }
        base.join(path).expect("relative endpoint path")
    }
}

fn signed(
    key: &DeviceKey,
    installation_id: u64,
    timestamp_ms: u64,
    message: &str,
) -> serde_json::Value {
    json!({
        "installationId": installation_id,
        "publicKey": key.public_key_text(),
        "timestamp": timestamp_ms,
        "signature": key.sign(message),
    })
}

async fn checked(response: reqwest::Response) -> Result<reqwest::Response, WorkerError> {
    if response.status().is_success() {
        return Ok(response);
    }
    Err(WorkerError::Refused {
        status: response.status().as_u16(),
        message: response.text().await.unwrap_or_default(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::workflow::{FileContent, SkipReason};
    use wiremock::matchers::{body_json, method, path};
    use wiremock::{Mock, MockServer, ResponseTemplate};

    const NOW: u64 = 1_800_000_000_000;

    fn key() -> DeviceKey {
        DeviceKey::from_secret([7; 32])
    }

    async fn worker() -> (MockServer, WorkerClient) {
        let server = MockServer::start().await;
        let client = WorkerClient::new(Url::parse(&server.uri()).unwrap());
        (server, client)
    }

    #[tokio::test]
    async fn confirms_a_link_with_a_signed_nonce() {
        let (server, client) = worker().await;
        let key = key();
        Mock::given(method("POST"))
            .and(path("/links/confirm"))
            .and(body_json(json!({
                "nonce": "n1",
                "publicKey": key.public_key_text(),
                "signature": key.sign("backyard-ci:link:n1"),
            })))
            .respond_with(
                ResponseTemplate::new(201)
                    .set_body_json(json!({"installationId": 555, "deviceId": key.device_id()})),
            )
            .mount(&server)
            .await;

        let link = client.confirm_link(&key, "n1").await.unwrap();

        assert_eq!(
            link,
            ConfirmedLink {
                installation_id: 555,
                device_id: key.device_id()
            }
        );
    }

    #[tokio::test]
    async fn reports_a_spent_nonce() {
        let (server, client) = worker().await;
        Mock::given(path("/links/confirm"))
            .respond_with(ResponseTemplate::new(410))
            .mount(&server)
            .await;

        assert!(matches!(
            client.confirm_link(&key(), "n1").await,
            Err(WorkerError::LinkExpired)
        ));
    }

    #[tokio::test]
    async fn unlinks_with_a_signed_timestamp() {
        let (server, client) = worker().await;
        let key = key();
        Mock::given(method("POST"))
            .and(path("/links/unlink"))
            .and(body_json(json!({
                "installationId": 555,
                "publicKey": key.public_key_text(),
                "timestamp": NOW,
                "signature": key.sign(&format!("backyard-ci:unlink:555:{NOW}")),
            })))
            .respond_with(ResponseTemplate::new(204))
            .expect(1)
            .mount(&server)
            .await;

        client.unlink(&key, 555, NOW).await.unwrap();
    }

    #[tokio::test]
    async fn reports_a_refused_unlink() {
        let (server, client) = worker().await;
        Mock::given(path("/links/unlink"))
            .respond_with(ResponseTemplate::new(403).set_body_string("another device"))
            .mount(&server)
            .await;

        let error = client.unlink(&key(), 555, NOW).await.unwrap_err();

        assert!(
            matches!(error, WorkerError::Refused { status: 403, ref message } if message == "another device")
        );
    }

    #[tokio::test]
    async fn lists_the_repositories_of_a_link() {
        let (server, client) = worker().await;
        let key = key();
        Mock::given(path("/links/repositories"))
            .and(body_json(json!({
                "installationId": 555,
                "publicKey": key.public_key_text(),
                "timestamp": NOW,
                "signature": key.sign(&format!("backyard-ci:repositories:555:{NOW}")),
            })))
            .respond_with(
                ResponseTemplate::new(200)
                    .set_body_json(json!({"state": "linked", "repositories": ["octo/one"]})),
            )
            .mount(&server)
            .await;

        assert_eq!(
            client.link_state(&key, 555, NOW).await.unwrap(),
            LinkState::Linked {
                repositories: vec!["octo/one".into()]
            }
        );
    }

    #[tokio::test]
    async fn tells_gone_and_moved_links_apart() {
        let (server, client) = worker().await;
        Mock::given(path("/links/repositories"))
            .and(wiremock::matchers::body_partial_json(
                json!({"installationId": 1}),
            ))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({"state": "not_linked"})))
            .mount(&server)
            .await;
        Mock::given(path("/links/repositories"))
            .and(wiremock::matchers::body_partial_json(
                json!({"installationId": 2}),
            ))
            .respond_with(
                ResponseTemplate::new(200).set_body_json(json!({"state": "linked_elsewhere"})),
            )
            .mount(&server)
            .await;

        assert_eq!(
            client.link_state(&key(), 1, NOW).await.unwrap(),
            LinkState::NotLinked
        );
        assert_eq!(
            client.link_state(&key(), 2, NOW).await.unwrap(),
            LinkState::LinkedElsewhere
        );
    }

    #[tokio::test]
    async fn treats_error_statuses_as_errors_not_as_removed_links() {
        // A worker without the route (not redeployed yet) answers 404; that must not make the
        // app forget links that still exist.
        let (server, client) = worker().await;
        Mock::given(path("/links/repositories"))
            .respond_with(ResponseTemplate::new(404).set_body_string("not found"))
            .mount(&server)
            .await;

        assert!(matches!(
            client.link_state(&key(), 1, NOW).await,
            Err(WorkerError::Refused { status: 404, .. })
        ));
    }

    #[tokio::test]
    async fn reads_the_workflow_files_of_a_repository() {
        let (server, client) = worker().await;
        let key = key();
        Mock::given(method("POST"))
            .and(path("/links/workflows"))
            .and(body_json(json!({
                "installationId": 555,
                "repository": "octo/one",
                "publicKey": key.public_key_text(),
                "timestamp": NOW,
                "signature": key.sign(&format!("backyard-ci:workflows:555:octo/one:{NOW}")),
            })))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "state": "linked",
                "defaultBranch": "trunk",
                "files": [
                    { "name": "ci.yml", "text": "on: push" },
                    { "name": "huge.yml", "skipped": "too_large" },
                ]
            })))
            .mount(&server)
            .await;

        let answer = client.workflow_files(&key, 555, "octo/one", NOW).await;

        assert_eq!(
            answer.unwrap(),
            WorkflowFiles::Linked {
                default_branch: Some("trunk".into()),
                files: vec![
                    WorkflowFile {
                        name: "ci.yml".into(),
                        content: FileContent::Text("on: push".into()),
                    },
                    WorkflowFile {
                        name: "huge.yml".into(),
                        content: FileContent::Skipped(SkipReason::TooLarge),
                    },
                ],
                project: None,
            }
        );
    }

    #[tokio::test]
    async fn says_when_the_worker_is_too_old_to_read_workflows() {
        let (server, client) = worker().await;
        Mock::given(path("/links/workflows"))
            .respond_with(ResponseTemplate::new(404).set_body_string("not found"))
            .mount(&server)
            .await;

        let answer = client.workflow_files(&key(), 555, "octo/one", NOW).await;

        assert!(matches!(answer, Err(WorkerError::Outdated)));
    }

    #[test]
    fn builds_the_device_websocket_url() {
        let client = WorkerClient::new(Url::parse("https://worker.test").unwrap());
        assert_eq!(
            client.connect_url("dev-1").as_str(),
            "wss://worker.test/devices/connect?device=dev-1"
        );

        let local = WorkerClient::new(Url::parse("http://127.0.0.1:8787/base").unwrap());
        assert_eq!(
            local.connect_url("dev-1").as_str(),
            "ws://127.0.0.1:8787/base/devices/connect?device=dev-1"
        );
    }
}
