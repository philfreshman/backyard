//! The container engine for the tests that are ignored because they "need a running container
//! engine". CI runs them, and `.github/workflows/ci.yml` names the few that it leaves out. On your
//! machine they use the same engine as the app: `cargo test -p backyard-core -- --ignored real_engine`

use backyard_core::engine::{
    detect, socket_exists, status, DetectedEngine, EngineChoice, EngineHealth, Platform,
};

/// Names another engine than the one the app would use.
const SOCKET_VARIABLE: &str = "BACKYARD_CI_ENGINE_SOCKET";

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
