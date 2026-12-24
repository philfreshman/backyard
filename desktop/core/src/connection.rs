//! The device's WebSocket to the worker (docs/device-connection.md): answer the challenge,
//! send a heartbeat, and reconnect with backoff whenever the socket drops.

use crate::activity::{Activity, InProgress, Work};
use crate::device_key::DeviceKey;
use crate::log_events;
use crate::messages;
use crate::redact;
use crate::report_detail::ReportDetail;
use futures_util::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::{mpsc, watch, Notify};
use tokio_tungstenite::tungstenite::Message;
use url::Url;

/// What a worker names in `ready` if the device can ask it to send no new runs. An older worker
/// closes the connection over a message it doesn't know.
const PAUSE_FEATURE: &str = "pause";
/// The same for a worker that keeps news for this device until the device confirms it.
const DELIVERIES_FEATURE: &str = "deliveries";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum ConnectionStatus {
    /// Not authenticated with the worker; jobs fall back to GitHub.
    Offline,
    /// Authenticated; `pick` may send jobs here.
    Online,
}

impl ConnectionStatus {
    /// How the tray and dashboard show the status.
    pub fn label(self) -> &'static str {
        match self {
            Self::Offline => "Offline",
            Self::Online => "Online",
        }
    }
}

/// Worker → device frames this module handles. Job frames are left to the executor.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum WorkerMessage {
    Challenge {
        nonce: String,
    },
    Ready {
        /// What the worker can do that older ones couldn't; an older one names nothing.
        #[serde(default)]
        features: Vec<String>,
    },
    Pong,
    Prepare(RunApproval),
    RunRefused(RunRefusal),
    Job(JobAssignment),
    JobStatus(JobStatus),
    PauseState(PauseState),
    #[serde(other)]
    Other,
}

/// What a job is about, for the user to read. An older worker says none of it.
#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JobDetails {
    /// 1 for the first attempt of the run, higher for re-runs.
    pub run_attempt: Option<u32>,
    pub name: Option<String>,
    pub workflow: Option<String>,
    /// The branch or tag the run is for.
    pub branch: Option<String>,
    /// The full SHA of the commit.
    pub commit: Option<String>,
}

/// A job the worker made a just-in-time runner for (docs/runners.md).
#[derive(Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JobAssignment {
    pub run_id: u64,
    pub job_id: u64,
    pub repository: String,
    /// Login the run was approved for; the job must be triggered by it.
    pub triggering_actor: Option<String>,
    pub labels: Vec<String>,
    pub image: Option<String>,
    /// The runner's credential: pass it to the runner, never log or store it.
    #[serde(default, deserialize_with = "redact::remembered_if_any")]
    pub jit_config: Option<String>,
    #[serde(flatten)]
    pub details: JobDetails,
}

impl std::fmt::Debug for JobAssignment {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("JobAssignment")
            .field("run_id", &self.run_id)
            .field("job_id", &self.job_id)
            .field("repository", &self.repository)
            .field("triggering_actor", &self.triggering_actor)
            .field("labels", &self.labels)
            .field("image", &self.image)
            .field(
                "jit_config",
                &self.jit_config.as_ref().map(|_| "<redacted>"),
            )
            .field("details", &self.details)
            .finish()
    }
}

/// A run `pick` approved for this device; its image should be pulled now.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunApproval {
    pub run_id: u64,
    pub repository: String,
    /// The `image` input of the `pick` step, if set.
    pub image: Option<String>,
}

/// A run that `pick` sent to GitHub. An older worker says only the first three things.
#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunRefusal {
    pub run_id: u64,
    pub repository: String,
    /// One of the reasons in docs/pick.md, or one that a newer worker knows.
    pub reason: String,
    pub run_attempt: Option<u32>,
    /// The name of the workflow's file. Missing for a run that someone else started, or from a fork.
    pub workflow_file: Option<String>,
    /// In ms.
    pub refused_at: Option<u64>,
    /// The attempt that was meant for this device, if the worker moved the run.
    pub moved_from: Option<u32>,
    /// The worker keeps this message under that ID until it gets a `DeviceMessage::Received`.
    pub delivery: Option<String>,
}

/// What GitHub says about a job of a run `pick` sent here.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JobStatus {
    pub run_id: u64,
    pub job_id: u64,
    pub action: JobAction,
    /// How a completed job ended, e.g. `success`. Missing with an older worker.
    pub conclusion: Option<String>,
    /// When a runner took the job, in ms.
    pub started_at: Option<u64>,
    /// When the job ended, in ms.
    pub completed_at: Option<u64>,
    /// The worker keeps this message under that ID until it gets a `DeviceMessage::Received`.
    pub delivery: Option<String>,
    #[serde(flatten)]
    pub details: JobDetails,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum JobAction {
    Queued,
    InProgress,
    Completed,
}

/// The answer to `DeviceMessage::Pause` with the same `id`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PauseState {
    pub id: u64,
    /// `pick` sends no new runs here.
    pub paused: bool,
    /// Runs approved for this device that may still send jobs.
    pub open_runs: usize,
}

/// Whether a worker with these `features` can be asked to send no new runs.
pub fn can_pause(features: &[String]) -> bool {
    features.iter().any(|feature| feature == PAUSE_FEATURE)
}

/// What the app acts on or shows, passed on from the worker.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WorkerEvent {
    /// The device is online, with a worker that has these features.
    Ready {
        features: Vec<String>,
    },
    Prepare(RunApproval),
    RunRefused(RunRefusal),
    Job(JobAssignment),
    JobStatus(JobStatus),
    PauseState(PauseState),
}

/// The event a worker frame stands for, if it is one.
fn event_of(message: WorkerMessage) -> Option<WorkerEvent> {
    match message {
        WorkerMessage::Ready { features } => Some(WorkerEvent::Ready { features }),
        WorkerMessage::Prepare(approval) => Some(WorkerEvent::Prepare(approval)),
        WorkerMessage::RunRefused(refusal) => Some(WorkerEvent::RunRefused(refusal)),
        WorkerMessage::Job(job) => Some(WorkerEvent::Job(job)),
        WorkerMessage::JobStatus(status) => Some(WorkerEvent::JobStatus(status)),
        WorkerMessage::PauseState(state) => Some(WorkerEvent::PauseState(state)),
        WorkerMessage::Challenge { .. } | WorkerMessage::Pong | WorkerMessage::Other => None,
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum DeviceMessage {
    Auth {
        signature: String,
    },
    Ping,
    #[serde(rename_all = "camelCase")]
    JobFinished {
        run_id: u64,
        job_id: u64,
        outcome: JobOutcome,
        #[serde(skip_serializing_if = "Option::is_none")]
        detail: Option<ReportDetail>,
    },
    /// What the message with this `delivery` said is saved, so the worker needn't keep it.
    Received {
        delivery: String,
    },
    /// Asks for no new runs, for a while. `only_if_idle` changes nothing while a run is open.
    #[serde(rename_all = "camelCase")]
    Pause {
        id: u64,
        only_if_idle: bool,
    },
    Resume,
}

impl DeviceMessage {
    /// What the worker must name in `ready` to get this message.
    fn needed_feature(&self) -> Option<&'static str> {
        match self {
            Self::Pause { .. } | Self::Resume => Some(PAUSE_FEATURE),
            Self::Received { .. } => Some(DELIVERIES_FEATURE),
            Self::Auth { .. } | Self::Ping | Self::JobFinished { .. } => None,
        }
    }

    fn is_known_to(&self, features: &[String]) -> bool {
        self.needed_feature()
            .is_none_or(|needed| features.iter().any(|feature| feature == needed))
    }
}

/// A message on its way to the worker.
#[derive(Debug)]
pub struct Outgoing {
    message: DeviceMessage,
    /// Ends once the message is sent.
    _work: Option<InProgress>,
}

impl Outgoing {
    /// A message that counts as unfinished work until it is sent.
    pub fn report(message: DeviceMessage, activity: &Activity) -> Self {
        Self {
            message,
            _work: Some(activity.begin(Work::Report)),
        }
    }

    pub fn message(&self) -> &DeviceMessage {
        &self.message
    }
}

impl From<DeviceMessage> for Outgoing {
    fn from(message: DeviceMessage) -> Self {
        Self {
            message,
            _work: None,
        }
    }
}

/// How a job ended on this device. GitHub reports the job's own result; `NotStarted` tells the
/// worker the runner never came up, so it re-runs the run on GitHub right away.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum JobOutcome {
    Succeeded,
    Failed,
    NotStarted,
}

/// The answer to a worker frame, if it needs one.
pub fn answer(message: &WorkerMessage, key: &DeviceKey) -> Option<DeviceMessage> {
    match message {
        WorkerMessage::Challenge { nonce } => Some(DeviceMessage::Auth {
            signature: key.sign(&messages::connect(&key.device_id(), nonce)),
        }),
        _ => None,
    }
}

#[derive(Debug, Clone)]
pub struct ConnectionSettings {
    /// The worker expects a ping every 20 s and drops the device after 60 s of silence.
    pub ping_interval: Duration,
    /// Give up on a socket that hasn't said anything for this long.
    pub silence_timeout: Duration,
    pub first_retry: Duration,
    pub max_retry: Duration,
}

impl Default for ConnectionSettings {
    fn default() -> Self {
        Self {
            ping_interval: Duration::from_secs(20),
            silence_timeout: Duration::from_secs(60),
            first_retry: Duration::from_secs(1),
            max_retry: Duration::from_secs(60),
        }
    }
}

/// The wait before the next attempt: doubles up to `max_retry`.
pub fn next_retry(previous: Duration, settings: &ConnectionSettings) -> Duration {
    (previous * 2).min(settings.max_retry)
}

/// Keeps the device connected for as long as the task runs, reporting its status. `retry_now`
/// ends a wait early: the worker refuses a device until its first link, and by then the wait can
/// be so long that the first run would find the device offline.
pub async fn run(
    url: Url,
    key: Arc<DeviceKey>,
    settings: ConnectionSettings,
    status: watch::Sender<ConnectionStatus>,
    events: mpsc::UnboundedSender<WorkerEvent>,
    mut outgoing: mpsc::UnboundedReceiver<Outgoing>,
    retry_now: Arc<Notify>,
) {
    let mut retry = settings.first_retry;
    loop {
        let end = connect_once(&url, &key, &settings, &status, &events, &mut outgoing).await;
        log_events::connection_ended(&end);
        let was_online = end.unwrap_or(false);
        status.send_replace(ConnectionStatus::Offline);
        if was_online {
            retry = settings.first_retry;
        }
        tokio::select! {
            () = tokio::time::sleep(retry) => retry = next_retry(retry, &settings),
            () = retry_now.notified() => retry = settings.first_retry,
        }
    }
}

/// One socket from connect to close. Returns whether it got online.
async fn connect_once(
    url: &Url,
    key: &DeviceKey,
    settings: &ConnectionSettings,
    status: &watch::Sender<ConnectionStatus>,
    events: &mpsc::UnboundedSender<WorkerEvent>,
    outgoing: &mut mpsc::UnboundedReceiver<Outgoing>,
) -> Result<bool, tokio_tungstenite::tungstenite::Error> {
    let (socket, _) = tokio_tungstenite::connect_async(url.as_str()).await?;
    let (mut sink, mut stream) = socket.split();
    let mut online = false;
    let mut worker_features = Vec::new();
    let mut heartbeat = tokio::time::interval(settings.ping_interval);
    heartbeat.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);

    loop {
        tokio::select! {
            frame = tokio::time::timeout(settings.silence_timeout, stream.next()) => {
                let Ok(Some(frame)) = frame else { return Ok(online) };
                let text = match frame? {
                    Message::Text(text) => text,
                    Message::Close(_) => return Ok(online),
                    _ => continue,
                };
                let Ok(message) = serde_json::from_str::<WorkerMessage>(&text) else { continue };
                if let (WorkerMessage::Ready { features }, false) = (&message, online) {
                    online = true;
                    worker_features.clone_from(features);
                    status.send_replace(ConnectionStatus::Online);
                    heartbeat.reset();
                }
                if let Some(reply) = answer(&message, key) {
                    sink.send(text_frame(&reply)).await?;
                }
                if let Some(event) = event_of(message) {
                    // Nobody listening only means the app is shutting down.
                    let _ = events.send(event);
                }
            }
            _ = heartbeat.tick(), if online => {
                sink.send(text_frame(&DeviceMessage::Ping)).await?;
            }
            // Reports wait while offline. One lost to a broken socket is covered by the worker's
            // start timeout.
            Some(outgoing) = outgoing.recv(), if online => {
                if outgoing.message.is_known_to(&worker_features) {
                    sink.send(text_frame(&outgoing.message)).await?;
                }
            }
        }
    }
}

fn text_frame(message: &DeviceMessage) -> Message {
    Message::text(serde_json::to_string(message).expect("device messages serialize"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use base64::engine::general_purpose::URL_SAFE_NO_PAD;
    use base64::Engine;
    use ed25519_dalek::{Signature, Verifier, VerifyingKey};
    use std::path::Path;
    use tokio::net::TcpListener;

    fn key() -> Arc<DeviceKey> {
        Arc::new(DeviceKey::from_secret([7; 32]))
    }

    #[test]
    fn labels_the_status() {
        assert_eq!(ConnectionStatus::Online.label(), "Online");
        assert_eq!(ConnectionStatus::Offline.label(), "Offline");
        assert_eq!(
            serde_json::to_string(&ConnectionStatus::Online).unwrap(),
            r#""online""#
        );
    }

    #[test]
    fn parses_worker_frames() {
        let parse = |text: &str| serde_json::from_str::<WorkerMessage>(text).unwrap();

        assert_eq!(
            parse(r#"{"type":"challenge","nonce":"n1"}"#),
            WorkerMessage::Challenge { nonce: "n1".into() }
        );
        assert_eq!(
            parse(r#"{"type":"ready"}"#),
            WorkerMessage::Ready { features: vec![] }
        );
        assert_eq!(
            parse(r#"{"type":"ready","features":["run_refused"]}"#),
            WorkerMessage::Ready {
                features: vec!["run_refused".into()]
            }
        );
        assert_eq!(
            parse(r#"{"type":"pause_state","id":3,"paused":true,"openRuns":2}"#),
            WorkerMessage::PauseState(PauseState {
                id: 3,
                paused: true,
                open_runs: 2
            })
        );
        assert_eq!(parse(r#"{"type":"pong"}"#), WorkerMessage::Pong);
        // A newer worker may add fields.
        assert_eq!(parse(r#"{"type":"pong","since":[1]}"#), WorkerMessage::Pong);
        assert_eq!(
            parse(r#"{"type":"something_newer","runId":1}"#),
            WorkerMessage::Other
        );
        assert_eq!(
            parse(
                r#"{"type":"run_refused","runId":1,"repository":"octo/repo","reason":"actor_not_owner"}"#
            ),
            WorkerMessage::RunRefused(RunRefusal {
                run_id: 1,
                repository: "octo/repo".into(),
                reason: "actor_not_owner".into(),
                ..RunRefusal::default()
            })
        );
        assert_eq!(
            parse(
                r#"{"type":"run_refused","runId":1,"runAttempt":2,"repository":"octo/repo","workflowFile":"ci.yml","reason":"device_lost","movedFrom":1,"refusedAt":1000,"delivery":"run:1:2"}"#
            ),
            WorkerMessage::RunRefused(RunRefusal {
                run_id: 1,
                repository: "octo/repo".into(),
                reason: "device_lost".into(),
                run_attempt: Some(2),
                workflow_file: Some("ci.yml".into()),
                refused_at: Some(1000),
                moved_from: Some(1),
                delivery: Some("run:1:2".into()),
            })
        );
        let status = |conclusion: Option<&str>| {
            WorkerMessage::JobStatus(JobStatus {
                run_id: 1,
                job_id: 2,
                action: JobAction::Completed,
                conclusion: conclusion.map(Into::into),
                started_at: None,
                completed_at: None,
                delivery: None,
                details: JobDetails::default(),
            })
        };
        assert_eq!(
            parse(
                r#"{"type":"job_status","runId":1,"jobId":2,"repository":"octo/repo","action":"completed","conclusion":"failure"}"#
            ),
            status(Some("failure"))
        );
        // An older worker doesn't say how the job ended.
        assert_eq!(
            parse(
                r#"{"type":"job_status","runId":1,"jobId":2,"repository":"octo/repo","action":"completed"}"#
            ),
            status(None)
        );
        let job = parse(
            r#"{"type":"job","runId":1,"jobId":2,"repository":"octo/repo","triggeringActor":"octocat","labels":["backyard-1"],"jitConfig":"secret"}"#,
        );
        let WorkerMessage::Job(job) = job else {
            panic!("not a job: {job:?}")
        };
        assert_eq!(job.job_id, 2);
        assert_eq!(job.triggering_actor.as_deref(), Some("octocat"));
        assert!(!format!("{job:?}").contains("secret"));
        assert_eq!(
            parse(r#"{"type":"prepare","runId":42,"repository":"octo/repo","image":"node:22"}"#),
            WorkerMessage::Prepare(RunApproval {
                run_id: 42,
                repository: "octo/repo".into(),
                image: Some("node:22".into())
            })
        );
        assert_eq!(
            parse(r#"{"type":"prepare","runId":42,"repository":"octo/repo"}"#),
            WorkerMessage::Prepare(RunApproval {
                run_id: 42,
                repository: "octo/repo".into(),
                image: None
            })
        );
    }

    #[test]
    fn a_runner_credential_can_be_told_from_other_text_once_it_arrived() {
        let job = r#"{"type":"job","runId":1,"jobId":2,"repository":"octo/repo","labels":[],"jitConfig":"for one job"}"#;

        serde_json::from_str::<WorkerMessage>(job).unwrap();

        assert_eq!(
            crate::redact::without_secrets("bad value: for one job"),
            "bad value: [hidden]"
        );
        let without = r#"{"type":"job","runId":1,"jobId":2,"repository":"octo/repo","labels":[]}"#;
        assert!(serde_json::from_str::<WorkerMessage>(without).is_ok());
    }

    #[test]
    fn parses_what_a_job_is_about_and_when_it_ran() {
        let details = JobDetails {
            run_attempt: Some(2),
            name: Some("test (22)".into()),
            workflow: Some("CI".into()),
            branch: Some("main".into()),
            commit: Some("0123abc".into()),
        };

        let job = r#"{"type":"job","runId":1,"jobId":2,"runAttempt":2,"repository":"octo/repo","name":"test (22)","workflow":"CI","branch":"main","commit":"0123abc","labels":[]}"#;
        let WorkerMessage::Job(job) = serde_json::from_str(job).unwrap() else {
            panic!("not a job: {job}")
        };
        assert_eq!(job.details, details);

        let status = r#"{"type":"job_status","runId":1,"jobId":2,"runAttempt":2,"action":"completed","conclusion":"failure","startedAt":1000,"completedAt":61000,"delivery":"job:2"}"#;
        assert_eq!(
            serde_json::from_str::<WorkerMessage>(status).unwrap(),
            WorkerMessage::JobStatus(JobStatus {
                run_id: 1,
                job_id: 2,
                action: JobAction::Completed,
                conclusion: Some("failure".into()),
                started_at: Some(1_000),
                completed_at: Some(61_000),
                delivery: Some("job:2".into()),
                // A result that waited on the worker comes without names.
                details: JobDetails {
                    run_attempt: Some(2),
                    ..JobDetails::default()
                },
            })
        );
    }

    #[test]
    fn answers_the_challenge_with_a_signature_the_worker_checks() {
        let key = key();

        let reply = answer(&WorkerMessage::Challenge { nonce: "n1".into() }, &key);

        let expected = key.sign(&format!("backyard-ci:connect:{}:n1", key.device_id()));
        assert_eq!(
            reply,
            Some(DeviceMessage::Auth {
                signature: expected
            })
        );
        assert_eq!(
            serde_json::to_string(&reply.unwrap()).unwrap(),
            format!(
                r#"{{"type":"auth","signature":"{}"}}"#,
                key.sign(&format!("backyard-ci:connect:{}:n1", key.device_id()))
            )
        );
        assert_eq!(answer(&WorkerMessage::Pong, &key), None);
        assert_eq!(
            serde_json::to_string(&DeviceMessage::Ping).unwrap(),
            r#"{"type":"ping"}"#
        );
    }

    #[test]
    fn backs_off_up_to_the_maximum() {
        let settings = ConnectionSettings::default();

        assert_eq!(
            next_retry(Duration::from_secs(1), &settings),
            Duration::from_secs(2)
        );
        assert_eq!(
            next_retry(Duration::from_secs(40), &settings),
            Duration::from_secs(60)
        );
    }

    fn fast_settings() -> ConnectionSettings {
        ConnectionSettings {
            ping_interval: Duration::from_millis(50),
            silence_timeout: Duration::from_secs(5),
            first_retry: Duration::from_millis(20),
            max_retry: Duration::from_millis(100),
        }
    }

    type WorkerSocket = tokio_tungstenite::WebSocketStream<tokio::net::TcpStream>;

    /// A fake worker: challenge, check the signature, ready, then hand back the socket.
    async fn accept_device(listener: &TcpListener, key: &DeviceKey) -> WorkerSocket {
        accept_device_as(listener, key, r#"{"type":"ready"}"#).await
    }

    async fn accept_device_as(
        listener: &TcpListener,
        key: &DeviceKey,
        ready: &str,
    ) -> WorkerSocket {
        let (tcp, _) = listener.accept().await.unwrap();
        let mut socket = tokio_tungstenite::accept_async(tcp).await.unwrap();
        socket
            .send(Message::text(r#"{"type":"challenge","nonce":"n1"}"#))
            .await
            .unwrap();
        let auth = socket.next().await.unwrap().unwrap().into_text().unwrap();
        let auth: serde_json::Value = serde_json::from_str(&auth).unwrap();
        assert_eq!(auth["type"], "auth");
        let public: [u8; 32] = URL_SAFE_NO_PAD
            .decode(key.public_key_text())
            .unwrap()
            .try_into()
            .unwrap();
        let signature: [u8; 64] = URL_SAFE_NO_PAD
            .decode(auth["signature"].as_str().unwrap())
            .unwrap()
            .try_into()
            .unwrap();
        VerifyingKey::from_bytes(&public)
            .unwrap()
            .verify(
                messages::connect(&key.device_id(), "n1").as_bytes(),
                &Signature::from_bytes(&signature),
            )
            .expect("valid connect signature");
        socket.send(Message::text(ready)).await.unwrap();
        socket
    }

    /// The next message of the device that isn't a heartbeat.
    async fn next_message(socket: &mut WorkerSocket) -> String {
        loop {
            let frame = socket.next().await.unwrap().unwrap().into_text().unwrap();
            if frame.as_str() != r#"{"type":"ping"}"# {
                return frame.to_string();
            }
        }
    }

    async fn wait_for(status: &mut watch::Receiver<ConnectionStatus>, expected: ConnectionStatus) {
        tokio::time::timeout(Duration::from_secs(5), status.wait_for(|s| *s == expected))
            .await
            .expect("status in time")
            .unwrap();
    }

    #[tokio::test]
    async fn authenticates_sends_heartbeats_and_reconnects() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = Url::parse(&format!(
            "ws://{}/devices/connect",
            listener.local_addr().unwrap()
        ))
        .unwrap();
        let key = key();
        let (status_tx, mut status) = watch::channel(ConnectionStatus::Offline);
        let (events_tx, mut events) = mpsc::unbounded_channel();
        let (outgoing_tx, outgoing) = mpsc::unbounded_channel();
        // Queued while offline, sent once online.
        outgoing_tx.send(finished(70).into()).unwrap();
        let client = tokio::spawn(run(
            url,
            key.clone(),
            fast_settings(),
            status_tx,
            events_tx,
            outgoing,
            Arc::default(),
        ));

        let mut socket = accept_device(&listener, &key).await;
        wait_for(&mut status, ConnectionStatus::Online).await;
        let mut frames = Vec::new();
        for _ in 0..2 {
            frames.push(
                socket
                    .next()
                    .await
                    .unwrap()
                    .unwrap()
                    .into_text()
                    .unwrap()
                    .to_string(),
            );
        }
        assert!(frames.contains(&r#"{"type":"ping"}"#.to_string()));
        assert!(frames.contains(
            &r#"{"type":"job_finished","runId":7,"jobId":70,"outcome":"not_started","detail":"pull failed"}"#
                .to_string()
        ));
        socket
            .send(Message::text(
                r#"{"type":"prepare","runId":7,"repository":"octo/repo"}"#,
            ))
            .await
            .unwrap();
        assert_eq!(
            events.recv().await,
            Some(WorkerEvent::Ready { features: vec![] })
        );
        assert_eq!(
            events.recv().await,
            Some(WorkerEvent::Prepare(RunApproval {
                run_id: 7,
                repository: "octo/repo".into(),
                image: None
            }))
        );

        drop(socket);
        wait_for(&mut status, ConnectionStatus::Offline).await;
        let _again = accept_device(&listener, &key).await;
        wait_for(&mut status, ConnectionStatus::Online).await;

        client.abort();
    }

    fn finished(job_id: u64) -> DeviceMessage {
        DeviceMessage::JobFinished {
            run_id: 7,
            job_id,
            outcome: JobOutcome::NotStarted,
            detail: Some(ReportDetail::new("pull failed", Path::new("/Users/mira"))),
        }
    }

    /// A connection to a fake worker, with everything the tests look at.
    struct Connected {
        listener: TcpListener,
        key: Arc<DeviceKey>,
        outgoing: mpsc::UnboundedSender<Outgoing>,
        events: mpsc::UnboundedReceiver<WorkerEvent>,
        client: tokio::task::JoinHandle<()>,
    }

    async fn connecting() -> Connected {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = Url::parse(&format!("ws://{}/", listener.local_addr().unwrap())).unwrap();
        let key = key();
        let (status, _) = watch::channel(ConnectionStatus::Offline);
        let (events_tx, events) = mpsc::unbounded_channel();
        let (outgoing, outgoing_rx) = mpsc::unbounded_channel();
        let client = tokio::spawn(run(
            url,
            key.clone(),
            fast_settings(),
            status,
            events_tx,
            outgoing_rx,
            Arc::default(),
        ));
        Connected {
            listener,
            key,
            outgoing,
            events,
            client,
        }
    }

    #[tokio::test]
    async fn asks_a_worker_that_can_to_pause() {
        let mut device = connecting().await;
        let ready = r#"{"type":"ready","features":["pause"]}"#;
        let mut socket = accept_device_as(&device.listener, &device.key, ready).await;

        let pause = |only_if_idle| DeviceMessage::Pause {
            id: 1,
            only_if_idle,
        };
        for message in [pause(true), pause(false), DeviceMessage::Resume] {
            device.outgoing.send(message.into()).unwrap();
        }

        assert_eq!(
            next_message(&mut socket).await,
            r#"{"type":"pause","id":1,"onlyIfIdle":true}"#
        );
        assert_eq!(
            next_message(&mut socket).await,
            r#"{"type":"pause","id":1,"onlyIfIdle":false}"#
        );
        assert_eq!(next_message(&mut socket).await, r#"{"type":"resume"}"#);
        socket
            .send(Message::text(
                r#"{"type":"pause_state","id":1,"paused":true,"openRuns":0}"#,
            ))
            .await
            .unwrap();
        assert!(matches!(
            device.events.recv().await,
            Some(WorkerEvent::Ready { .. })
        ));
        assert_eq!(
            device.events.recv().await,
            Some(WorkerEvent::PauseState(PauseState {
                id: 1,
                paused: true,
                open_runs: 0
            }))
        );
        device.client.abort();
    }

    #[tokio::test]
    async fn confirms_a_delivery_only_to_a_worker_that_keeps_it() {
        let received = || DeviceMessage::Received {
            delivery: "job:70".into(),
        };
        let device = connecting().await;
        let ready = r#"{"type":"ready","features":["deliveries"]}"#;
        let mut socket = accept_device_as(&device.listener, &device.key, ready).await;
        device.outgoing.send(received().into()).unwrap();
        assert_eq!(
            next_message(&mut socket).await,
            r#"{"type":"received","delivery":"job:70"}"#
        );
        drop(socket);

        // The worker went back to an older version meanwhile.
        let mut socket = accept_device(&device.listener, &device.key).await;
        device.outgoing.send(received().into()).unwrap();
        device.outgoing.send(finished(70).into()).unwrap();
        assert!(next_message(&mut socket).await.contains("job_finished"));
        device.client.abort();
    }

    #[tokio::test]
    async fn never_asks_an_older_worker_to_pause() {
        let device = connecting().await;
        let mut socket = accept_device(&device.listener, &device.key).await;

        // It would close the connection over a message it doesn't know.
        let pause = DeviceMessage::Pause {
            id: 1,
            only_if_idle: false,
        };
        for message in [pause, DeviceMessage::Resume, finished(70)] {
            device.outgoing.send(message.into()).unwrap();
        }

        assert!(next_message(&mut socket).await.contains("job_finished"));
        device.client.abort();
    }

    #[tokio::test]
    async fn a_report_counts_as_work_until_it_is_sent() {
        let device = connecting().await;
        let activity = Activity::default();
        let mut running = activity.watch();

        device
            .outgoing
            .send(Outgoing::report(finished(70), &activity))
            .unwrap();
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert_eq!(running.borrow().reports, 1);

        let mut socket = accept_device(&device.listener, &device.key).await;
        assert!(next_message(&mut socket).await.contains("job_finished"));
        tokio::time::timeout(
            Duration::from_secs(5),
            running.wait_for(|running| running.is_idle()),
        )
        .await
        .expect("the report counts as sent")
        .unwrap();
        device.client.abort();
    }

    #[tokio::test]
    async fn retries_right_away_when_asked() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = Url::parse(&format!("ws://{}/", listener.local_addr().unwrap())).unwrap();
        let (status_tx, mut status) = watch::channel(ConnectionStatus::Offline);
        let (events_tx, _events) = mpsc::unbounded_channel();
        let (_outgoing_tx, outgoing) = mpsc::unbounded_channel();
        let retry_now = Arc::new(Notify::new());
        let key = key();
        let client = tokio::spawn(run(
            url,
            key.clone(),
            ConnectionSettings {
                first_retry: Duration::from_secs(600),
                ..fast_settings()
            },
            status_tx,
            events_tx,
            outgoing,
            retry_now.clone(),
        ));
        // Refused, like a device the worker doesn't know until its first link.
        drop(listener.accept().await.unwrap());

        retry_now.notify_one();

        let _socket = tokio::time::timeout(Duration::from_secs(5), accept_device(&listener, &key))
            .await
            .expect("a retry before the backoff ends");
        wait_for(&mut status, ConnectionStatus::Online).await;
        client.abort();
    }

    #[tokio::test]
    async fn stays_offline_until_the_worker_says_ready() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = Url::parse(&format!("ws://{}/", listener.local_addr().unwrap())).unwrap();
        let (status_tx, status) = watch::channel(ConnectionStatus::Offline);
        let (events_tx, _events) = mpsc::unbounded_channel();
        let (_outgoing_tx, outgoing) = mpsc::unbounded_channel();
        let client = tokio::spawn(run(
            url,
            key(),
            fast_settings(),
            status_tx,
            events_tx,
            outgoing,
            Arc::default(),
        ));

        let (tcp, _) = listener.accept().await.unwrap();
        let mut socket = tokio_tungstenite::accept_async(tcp).await.unwrap();
        socket
            .send(Message::text(r#"{"type":"challenge","nonce":"n1"}"#))
            .await
            .unwrap();
        socket.next().await.unwrap().unwrap();
        tokio::time::sleep(Duration::from_millis(100)).await;

        assert_eq!(*status.borrow(), ConnectionStatus::Offline);
        client.abort();
    }
}
