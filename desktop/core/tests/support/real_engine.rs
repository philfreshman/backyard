//! The container engine for the tests that are ignored because they "need a running container
//! engine". CI runs them, and `.github/workflows/ci.yml` names the few that it leaves out. On your
//! machine they use the same engine as the app: `cargo test -p backyard-core -- --ignored real_engine`

use backyard_core::engine::{
    detect, socket_exists, status, DetectedEngine, EngineChoice, EngineHealth, Platform,
};
use backyard_core::images::{ensure, Ensured, ImageStore};
use std::time::Duration;

/// Names another engine than the one the app would use.
const SOCKET_VARIABLE: &str = "BACKYARD_CI_ENGINE_SOCKET";

/// A registry that is away for a moment says nothing about the app, and must not block a merge.
const PULL_ATTEMPTS: u32 = 3;
const PAUSE_BETWEEN_PULLS: Duration = Duration::from_secs(10);

/// The socket of an engine that answers.
pub async fn socket() -> String {
    let engines = detect(&Platform::current(), socket_exists);
    find(std::env::var(SOCKET_VARIABLE).ok(), engines)
        .await
        .unwrap_or_else(|problem| panic!("{problem}"))
}

/// `named` is what the variable says, which wins over the `engines` found on this machine.
pub async fn find(named: Option<String>, engines: Vec<DetectedEngine>) -> Result<String, String> {
    let choice = match named {
        Some(path) => EngineChoice::Socket { path },
        None => EngineChoice::Auto,
    };
    let status = status(choice, engines).await;
    let problem = match (status.socket, status.health) {
        (Some(socket), EngineHealth::Healthy { .. }) => return Ok(socket),
        (Some(socket), EngineHealth::Unreachable { error }) => {
            format!("The container engine at {socket} doesn't answer: {error}.")
        }
        (None, EngineHealth::Unreachable { error }) => format!("There is {error}."),
        (None, EngineHealth::Healthy { .. }) => unreachable!("nothing was asked"),
    };
    Err(format!(
        "{problem} This test needs a running one. Start it, or set {SOCKET_VARIABLE} to its socket."
    ))
}

/// Makes sure that the image is on the engine. It stays there after the test, since it may have been
/// there before.
pub async fn image(images: &impl ImageStore, reference: &str) -> Ensured {
    let mut attempt = 1;
    loop {
        match ensure(images, reference, &|_| {}).await {
            Ok(ensured) => return ensured,
            Err(error) if attempt == PULL_ATTEMPTS => panic!("could not get {reference}: {error}"),
            Err(error) => println!("attempt {attempt} to get {reference} failed: {error}"),
        }
        attempt += 1;
        tokio::time::sleep(PAUSE_BETWEEN_PULLS).await;
    }
}
