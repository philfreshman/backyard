//! The device's WebSocket to the worker (docs/device-connection.md): answer the challenge,
//! send a heartbeat, and reconnect with backoff whenever the socket drops.

use crate::device_key::DeviceKey;
use crate::messages;
use futures_util::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::{mpsc, watch};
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
    Ready,
    Pong,
    Prepare(RunApproval),
    #[serde(other)]
    Other,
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

/// What the device has to act on, passed on from the worker.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WorkerEvent {
    Prepare(RunApproval),
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum DeviceMessage {
    Auth { signature: String },
    Ping,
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

/// Keeps the device connected for as long as the task runs, reporting its status.
pub async fn run(
    url: Url,
    key: Arc<DeviceKey>,
    settings: ConnectionSettings,
    status: watch::Sender<ConnectionStatus>,
    events: mpsc::UnboundedSender<WorkerEvent>,
) {
    let mut retry = settings.first_retry;
    loop {
        let was_online = connect_once(&url, &key, &settings, &status, &events)
            .await
            .unwrap_or(false);
        status.send_replace(ConnectionStatus::Offline);
        if was_online {
            retry = settings.first_retry;
        }
        tokio::time::sleep(retry).await;
        retry = next_retry(retry, &settings);
    }
}

/// One socket from connect to close. Returns whether it got online.
async fn connect_once(
    url: &Url,
    key: &DeviceKey,
    settings: &ConnectionSettings,
    status: &watch::Sender<ConnectionStatus>,
    events: &mpsc::UnboundedSender<WorkerEvent>,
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
                if message == WorkerMessage::Ready && !online {
                    online = true;
                    status.send_replace(ConnectionStatus::Online);
                    heartbeat.reset();
                }
                if let WorkerMessage::Prepare(approval) = &message {
                    // Nobody listening only means the app is shutting down.
                    let _ = events.send(WorkerEvent::Prepare(approval.clone()));
                }
                if let Some(reply) = answer(&message, key) {
                    sink.send(text_frame(&reply)).await?;
                }
            }
            _ = heartbeat.tick(), if online => {
                sink.send(text_frame(&DeviceMessage::Ping)).await?;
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
        assert_eq!(parse(r#"{"type":"ready"}"#), WorkerMessage::Ready);
        assert_eq!(parse(r#"{"type":"pong"}"#), WorkerMessage::Pong);
        assert_eq!(
            parse(r#"{"type":"job","runId":1,"jitConfig":"x"}"#),
            WorkerMessage::Other
        );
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
        assert_eq!(answer(&WorkerMessage::Ready, &key), None);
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
        let client = tokio::spawn(run(url, key.clone(), fast_settings(), status_tx, events_tx));

        let mut socket = accept_device(&listener, &key).await;
        wait_for(&mut status, ConnectionStatus::Online).await;
        let ping = socket.next().await.unwrap().unwrap().into_text().unwrap();
        assert_eq!(ping.as_str(), r#"{"type":"ping"}"#);
        socket
            .send(Message::text(
                r#"{"type":"prepare","runId":7,"repository":"octo/repo"}"#,
            ))
            .await
            .unwrap();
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
    async fn stays_offline_until_the_worker_says_ready() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = Url::parse(&format!("ws://{}/", listener.local_addr().unwrap())).unwrap();
        let (status_tx, status) = watch::channel(ConnectionStatus::Offline);
        let (events_tx, _events) = mpsc::unbounded_channel();
        let client = tokio::spawn(run(url, key(), fast_settings(), status_tx, events_tx));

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
