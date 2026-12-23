//! The device's WebSocket to the worker (docs/device-connection.md): answer the challenge,
//! send a heartbeat, and reconnect with backoff whenever the socket drops.

use crate::device_key::DeviceKey;
use crate::messages;
use futures_util::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::{mpsc, watch, Notify};
use tokio_tungstenite::tungstenite::Message;
use url::Url;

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
        /// What the worker can tell that older ones couldn't; an older one names nothing.
        #[serde(default)]
        features: Vec<String>,
    },
    Pong,
    Prepare(RunApproval),
    RunRefused(RunRefusal),
    Job(JobAssignment),
    JobStatus(JobStatus),
    #[serde(other)]
    Other,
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
    pub jit_config: Option<String>,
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

/// A run that `pick` sent to GitHub.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunRefusal {
    pub run_id: u64,
    pub repository: String,
    /// One of `pick`'s reasons (docs/pick.md), or one that a newer worker knows.
    pub reason: String,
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
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum JobAction {
    Queued,
    InProgress,
    Completed,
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
}

/// The event a worker frame stands for, if it is one.
fn event_of(message: WorkerMessage) -> Option<WorkerEvent> {
    match message {
        WorkerMessage::Ready { features } => Some(WorkerEvent::Ready { features }),
        WorkerMessage::Prepare(approval) => Some(WorkerEvent::Prepare(approval)),
        WorkerMessage::RunRefused(refusal) => Some(WorkerEvent::RunRefused(refusal)),
        WorkerMessage::Job(job) => Some(WorkerEvent::Job(job)),
        WorkerMessage::JobStatus(status) => Some(WorkerEvent::JobStatus(status)),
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
        detail: Option<String>,
    },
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
    mut outgoing: mpsc::UnboundedReceiver<DeviceMessage>,
    retry_now: Arc<Notify>,
) {
    let mut retry = settings.first_retry;
    loop {
        let was_online = connect_once(&url, &key, &settings, &status, &events, &mut outgoing)
            .await
            .unwrap_or(false);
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
    outgoing: &mut mpsc::UnboundedReceiver<DeviceMessage>,
) -> Result<bool, tokio_tungstenite::tungstenite::Error> {
    let (socket, _) = tokio_tungstenite::connect_async(url.as_str()).await?;
    let (mut sink, mut stream) = socket.split();
    let mut online = false;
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
                if matches!(message, WorkerMessage::Ready { .. }) && !online {
                    online = true;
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
            Some(message) = outgoing.recv(), if online => {
                sink.send(text_frame(&message)).await?;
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
                reason: "actor_not_owner".into()
            })
        );
        let status = |conclusion: Option<&str>| {
            WorkerMessage::JobStatus(JobStatus {
                run_id: 1,
                job_id: 2,
                action: JobAction::Completed,
                conclusion: conclusion.map(Into::into),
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

    /// A fake worker: challenge, check the signature, ready, then hand back the socket.
    async fn accept_device(
        listener: &TcpListener,
        key: &DeviceKey,
    ) -> tokio_tungstenite::WebSocketStream<tokio::net::TcpStream> {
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
        socket
            .send(Message::text(r#"{"type":"ready"}"#))
            .await
            .unwrap();
        socket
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
        outgoing_tx
            .send(DeviceMessage::JobFinished {
                run_id: 7,
                job_id: 70,
                outcome: JobOutcome::NotStarted,
                detail: Some("pull failed".into()),
            })
            .unwrap();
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
