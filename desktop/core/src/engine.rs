//! Which container engine runs jobs. Docker Desktop, OrbStack, Colima and Podman all expose a
//! Docker-compatible API on a socket (a named pipe on Windows); the app finds them by their
//! well-known paths, or uses a socket path the user sets.

use bollard::Docker;
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::time::Duration;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum EngineKind {
    #[serde(rename = "orbstack")]
    OrbStack,
    DockerDesktop,
    Colima,
    Podman,
    /// Docker Engine installed natively on Linux.
    Docker,
}

impl EngineKind {
    pub fn label(self) -> &'static str {
        match self {
            Self::OrbStack => "OrbStack",
            Self::DockerDesktop => "Docker Desktop",
            Self::Colima => "Colima",
            Self::Podman => "Podman",
            Self::Docker => "Docker Engine",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Os {
    MacOs,
    Linux,
    Windows,
}

/// Where to look for sockets.
#[derive(Debug, Clone)]
pub struct Platform {
    pub os: Os,
    pub home: PathBuf,
    /// `$XDG_RUNTIME_DIR` on Linux, where rootless Podman puts its socket.
    pub runtime_dir: Option<PathBuf>,
}

impl Platform {
    pub fn current() -> Self {
        let os = if cfg!(target_os = "macos") {
            Os::MacOs
        } else if cfg!(windows) {
            Os::Windows
        } else {
            Os::Linux
        };
        let home = std::env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" })
            .map(PathBuf::from)
            .unwrap_or_default();
        Self {
            os,
            home,
            runtime_dir: std::env::var_os("XDG_RUNTIME_DIR").map(PathBuf::from),
        }
    }

    /// The engines this platform can have and their sockets, in the order `Auto` prefers them.
    pub fn known_sockets(&self) -> Vec<(EngineKind, Vec<String>)> {
        let home = |relative: &str| path_text(&self.home.join(relative));
        match self.os {
            Os::MacOs => vec![
                (
                    EngineKind::OrbStack,
                    vec![home(".orbstack/run/docker.sock")],
                ),
                (
                    EngineKind::DockerDesktop,
                    vec![home(".docker/run/docker.sock")],
                ),
                (
                    EngineKind::Colima,
                    vec![
                        home(".colima/default/docker.sock"),
                        home(".config/colima/default/docker.sock"),
                    ],
                ),
                (
                    EngineKind::Podman,
                    vec![
                        home(".local/share/containers/podman/machine/podman.sock"),
                        home(".local/share/containers/podman/machine/qemu/podman.sock"),
                    ],
                ),
            ],
            Os::Linux => {
                let mut podman = Vec::new();
                if let Some(runtime) = &self.runtime_dir {
                    podman.push(path_text(&runtime.join("podman/podman.sock")));
                }
                podman.push("/run/podman/podman.sock".into());
                vec![
                    (
                        EngineKind::DockerDesktop,
                        vec![home(".docker/desktop/docker.sock")],
                    ),
                    (
                        EngineKind::Colima,
                        vec![
                            home(".colima/default/docker.sock"),
                            home(".config/colima/default/docker.sock"),
                        ],
                    ),
                    (EngineKind::Podman, podman),
                    (EngineKind::Docker, vec!["/var/run/docker.sock".into()]),
                ]
            }
            Os::Windows => vec![
                (
                    EngineKind::DockerDesktop,
                    vec![r"\\.\pipe\docker_engine".into()],
                ),
                (
                    EngineKind::Podman,
                    vec![r"\\.\pipe\podman-machine-default".into()],
                ),
            ],
        }
    }
}

fn path_text(path: &Path) -> String {
    path.to_string_lossy().into_owned()
}

/// One engine the platform can have, and its socket if it was found.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DetectedEngine {
    pub kind: EngineKind,
    pub label: &'static str,
    pub socket: Option<String>,
}

/// Looks for each known engine's socket; `exists` checks a path (injected for tests).
pub fn detect(platform: &Platform, exists: impl Fn(&str) -> bool) -> Vec<DetectedEngine> {
    platform
        .known_sockets()
        .into_iter()
        .map(|(kind, sockets)| DetectedEngine {
            kind,
            label: kind.label(),
            socket: sockets.into_iter().find(|socket| exists(socket)),
        })
        .collect()
}

/// What the user picked in Settings.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "mode", rename_all = "kebab-case")]
pub enum EngineChoice {
    /// The first engine that answers, in the platform's preference order.
    #[default]
    Auto,
    Engine {
        kind: EngineKind,
    },
    Socket {
        path: String,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum EngineError {
    #[error("no container engine found; install Docker Desktop, OrbStack, Colima or Podman, or set a socket path")]
    NoneFound,
    #[error("{0} was not found on this machine")]
    NotFound(&'static str),
    #[error("the socket path is empty")]
    EmptySocket,
}

/// The socket to use for `choice`.
pub fn resolve(choice: &EngineChoice, detected: &[DetectedEngine]) -> Result<String, EngineError> {
    match choice {
        EngineChoice::Auto => detected
            .iter()
            .find_map(|engine| engine.socket.clone())
            .ok_or(EngineError::NoneFound),
        EngineChoice::Engine { kind } => detected
            .iter()
            .find(|engine| engine.kind == *kind)
            .and_then(|engine| engine.socket.clone())
            .ok_or(EngineError::NotFound(kind.label())),
        EngineChoice::Socket { path } => {
            let path = path.trim();
            if path.is_empty() {
                return Err(EngineError::EmptySocket);
            }
            Ok(path.to_string())
        }
    }
}

/// Like [`resolve`], but `Auto` skips engines that don't answer: a stopped engine can leave its
/// socket behind, and would hide the one that runs.
pub async fn resolve_answering(
    choice: &EngineChoice,
    detected: &[DetectedEngine],
) -> Result<String, EngineError> {
    let sockets: Vec<_> = detected
        .iter()
        .filter_map(|engine| engine.socket.as_ref())
        .collect();
    if *choice == EngineChoice::Auto && sockets.len() > 1 {
        for socket in sockets {
            if matches!(check_health(socket).await, EngineHealth::Healthy { .. }) {
                return Ok(socket.clone());
            }
        }
    }
    resolve(choice, detected)
}

/// The result of asking the engine for its version.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "state", rename_all = "camelCase")]
pub enum EngineHealth {
    #[serde(rename_all = "camelCase")]
    Healthy {
        /// What the engine calls itself, e.g. "Docker Engine - Community" or "Podman Engine".
        product: String,
        version: String,
        api_version: String,
    },
    Unreachable {
        error: String,
    },
}

const HEALTH_TIMEOUT: Duration = Duration::from_secs(5);

/// Connects to the engine's Docker API and reads its version.
pub async fn check_health(socket: &str) -> EngineHealth {
    match tokio::time::timeout(HEALTH_TIMEOUT, version(socket)).await {
        Ok(Ok(health)) => health,
        Ok(Err(error)) => EngineHealth::Unreachable {
            error: error.to_string(),
        },
        Err(_) => EngineHealth::Unreachable {
            error: format!("no answer within {} s", HEALTH_TIMEOUT.as_secs()),
        },
    }
}

async fn version(socket: &str) -> Result<EngineHealth, bollard::errors::Error> {
    let docker = connect(socket)?;
    let version = docker.version().await?;
    let product = version
        .platform
        .map(|platform| platform.name)
        .filter(|name| !name.is_empty())
        .unwrap_or_else(|| "Docker API".into());
    Ok(EngineHealth::Healthy {
        product,
        version: version.version.unwrap_or_default(),
        api_version: version.api_version.unwrap_or_default(),
    })
}

/// Everything the Settings screen shows about the engine.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EngineStatus {
    pub choice: EngineChoice,
    pub engines: Vec<DetectedEngine>,
    /// The socket jobs will use, if `choice` resolves to one.
    pub socket: Option<String>,
    pub health: EngineHealth,
}

/// Resolves `choice` against the detected engines and checks the engine it points to.
pub async fn status(choice: EngineChoice, engines: Vec<DetectedEngine>) -> EngineStatus {
    let (socket, health) = match resolve_answering(&choice, &engines).await {
        Ok(socket) => {
            let health = check_health(&socket).await;
            (Some(socket), health)
        }
        Err(error) => (
            None,
            EngineHealth::Unreachable {
                error: error.to_string(),
            },
        ),
    };
    EngineStatus {
        choice,
        engines,
        socket,
        health,
    }
}

/// The Docker API version the app speaks: Docker 20.10, which every supported engine accepts.
/// bollard's default is the newest API, which older engines refuse with `400`.
pub const API_VERSION: &bollard::ClientVersion = &bollard::ClientVersion {
    major_version: 1,
    minor_version: 41,
};

/// Per-request timeout of the Docker API client (bollard's default). The health check has its
/// own, much shorter deadline; pulls and job containers must not inherit that one.
pub const REQUEST_TIMEOUT: Duration = Duration::from_secs(120);

/// A Docker API client for a unix socket or a Windows named pipe.
pub fn connect(socket: &str) -> Result<Docker, bollard::errors::Error> {
    connect_with_version(socket, API_VERSION)
}

/// A client that speaks the newest API the engine and bollard share, for the few answers
/// [`API_VERSION`] doesn't carry in a form bollard reads (volume sizes).
pub async fn connect_newest(socket: &str) -> Result<Docker, bollard::errors::Error> {
    connect_with_version(socket, bollard::API_DEFAULT_VERSION)?
        .negotiate_version()
        .await
}

fn connect_with_version(
    socket: &str,
    version: &bollard::ClientVersion,
) -> Result<Docker, bollard::errors::Error> {
    let timeout = REQUEST_TIMEOUT.as_secs();
    #[cfg(windows)]
    {
        Docker::connect_with_named_pipe(socket, timeout, version)
    }
    #[cfg(not(windows))]
    {
        Docker::connect_with_socket(socket, timeout, version)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    #[test]
    fn engine_requests_are_not_limited_by_the_health_check_timeout() {
        // `connect` is the client for pulls and job containers too (#12, #13), which take far
        // longer than the 5 s the health check allows.
        let dir = tempfile::tempdir().unwrap();
        let socket = dir.path().join("docker.sock");
        let _listener = std::os::unix::net::UnixListener::bind(&socket).unwrap();
        let docker = connect(&path_text(&socket)).unwrap();
        let client_timeout = format!("{docker:?}");

        assert!(
            client_timeout.contains(&format!("client_timeout: {}", REQUEST_TIMEOUT.as_secs())),
            "{client_timeout}"
        );
        assert!(REQUEST_TIMEOUT > HEALTH_TIMEOUT);
    }

    fn mac() -> Platform {
        Platform {
            os: Os::MacOs,
            home: "/Users/me".into(),
            runtime_dir: None,
        }
    }

    fn linux() -> Platform {
        Platform {
            os: Os::Linux,
            home: "/home/me".into(),
            runtime_dir: Some("/run/user/1000".into()),
        }
    }

    fn found<'a>(sockets: &'a [&'a str]) -> impl Fn(&str) -> bool + 'a {
        move |path| sockets.contains(&path)
    }

    #[test]
    fn finds_docker_desktop_and_orbstack_on_macos() {
        let detected = detect(
            &mac(),
            found(&[
                "/Users/me/.docker/run/docker.sock",
                "/Users/me/.orbstack/run/docker.sock",
            ]),
        );

        let socket_of = |kind| {
            detected
                .iter()
                .find(|engine| engine.kind == kind)
                .unwrap()
                .socket
                .clone()
        };
        assert_eq!(
            socket_of(EngineKind::OrbStack).as_deref(),
            Some("/Users/me/.orbstack/run/docker.sock")
        );
        assert_eq!(
            socket_of(EngineKind::DockerDesktop).as_deref(),
            Some("/Users/me/.docker/run/docker.sock")
        );
        assert_eq!(socket_of(EngineKind::Colima), None);
        assert_eq!(socket_of(EngineKind::Podman), None);
    }

    #[test]
    fn lists_every_engine_of_the_platform_with_its_label() {
        let labels: Vec<_> = detect(&mac(), |_| false)
            .into_iter()
            .map(|engine| engine.label)
            .collect();

        assert_eq!(labels, ["OrbStack", "Docker Desktop", "Colima", "Podman"]);
    }

    #[test]
    fn finds_colima_under_xdg_config_too() {
        let detected = detect(
            &mac(),
            found(&["/Users/me/.config/colima/default/docker.sock"]),
        );

        assert_eq!(
            resolve(&EngineChoice::Auto, &detected),
            Ok("/Users/me/.config/colima/default/docker.sock".into())
        );
    }

    #[test]
    fn finds_rootless_podman_and_docker_engine_on_linux() {
        let detected = detect(
            &linux(),
            found(&["/run/user/1000/podman/podman.sock", "/var/run/docker.sock"]),
        );

        assert_eq!(
            resolve(
                &EngineChoice::Engine {
                    kind: EngineKind::Podman
                },
                &detected
            ),
            Ok("/run/user/1000/podman/podman.sock".into())
        );
        assert_eq!(
            resolve(
                &EngineChoice::Engine {
                    kind: EngineKind::Docker
                },
                &detected
            ),
            Ok("/var/run/docker.sock".into())
        );
    }

    #[test]
    fn uses_named_pipes_on_windows() {
        let windows = Platform {
            os: Os::Windows,
            home: r"C:\Users\me".into(),
            runtime_dir: None,
        };

        let detected = detect(&windows, found(&[r"\\.\pipe\docker_engine"]));

        assert_eq!(
            resolve(&EngineChoice::Auto, &detected),
            Ok(r"\\.\pipe\docker_engine".into())
        );
    }

    #[test]
    fn auto_prefers_orbstack_then_docker_desktop() {
        let both = detect(
            &mac(),
            found(&[
                "/Users/me/.docker/run/docker.sock",
                "/Users/me/.orbstack/run/docker.sock",
            ]),
        );
        let docker_only = detect(&mac(), found(&["/Users/me/.docker/run/docker.sock"]));

        assert_eq!(
            resolve(&EngineChoice::Auto, &both),
            Ok("/Users/me/.orbstack/run/docker.sock".into())
        );
        assert_eq!(
            resolve(&EngineChoice::Auto, &docker_only),
            Ok("/Users/me/.docker/run/docker.sock".into())
        );
    }

    #[test]
    fn reports_a_missing_engine() {
        let nothing = detect(&mac(), |_| false);

        assert_eq!(
            resolve(&EngineChoice::Auto, &nothing),
            Err(EngineError::NoneFound)
        );
        assert_eq!(
            resolve(
                &EngineChoice::Engine {
                    kind: EngineKind::OrbStack
                },
                &nothing
            ),
            Err(EngineError::NotFound("OrbStack"))
        );
    }

    #[test]
    fn uses_a_manual_socket_path_as_given() {
        let nothing = detect(&mac(), |_| false);

        assert_eq!(
            resolve(
                &EngineChoice::Socket {
                    path: " /tmp/engine.sock ".into()
                },
                &nothing
            ),
            Ok("/tmp/engine.sock".into())
        );
        assert_eq!(
            resolve(&EngineChoice::Socket { path: "  ".into() }, &nothing),
            Err(EngineError::EmptySocket)
        );
    }

    #[test]
    fn serializes_the_choice_for_the_settings_file_and_ui() {
        let json = |choice: &EngineChoice| serde_json::to_string(choice).unwrap();

        assert_eq!(json(&EngineChoice::Auto), r#"{"mode":"auto"}"#);
        assert_eq!(
            json(&EngineChoice::Engine {
                kind: EngineKind::OrbStack
            }),
            r#"{"mode":"engine","kind":"orbstack"}"#
        );
        assert_eq!(
            json(&EngineChoice::Engine {
                kind: EngineKind::DockerDesktop
            }),
            r#"{"mode":"engine","kind":"docker-desktop"}"#
        );
        assert_eq!(
            json(&EngineChoice::Socket {
                path: "/x.sock".into()
            }),
            r#"{"mode":"socket","path":"/x.sock"}"#
        );
    }

    #[cfg(unix)]
    mod health {
        use super::super::*;
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::UnixListener;

        /// Answers every request on a unix socket with `body` as JSON.
        fn fake_engine(path: &Path, body: &'static str) {
            let listener = UnixListener::bind(path).unwrap();
            tokio::spawn(async move {
                loop {
                    let (mut stream, _) = listener.accept().await.unwrap();
                    tokio::spawn(async move {
                        let mut buffer = [0u8; 4096];
                        let _ = stream.read(&mut buffer).await;
                        let response = format!(
                            "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\n\r\n{body}",
                            body.len()
                        );
                        let _ = stream.write_all(response.as_bytes()).await;
                    });
                }
            });
        }

        #[tokio::test]
        async fn reads_the_engine_version() {
            let dir = tempfile::tempdir().unwrap();
            let socket = dir.path().join("docker.sock");
            fake_engine(
                &socket,
                r#"{"Platform":{"Name":"OrbStack"},"Components":[{"Name":"Engine","Version":"27.3.1"}],"Version":"27.3.1","ApiVersion":"1.47"}"#,
            );

            let health = check_health(&path_text(&socket)).await;

            assert_eq!(
                health,
                EngineHealth::Healthy {
                    product: "OrbStack".into(),
                    version: "27.3.1".into(),
                    api_version: "1.47".into()
                }
            );
        }

        #[tokio::test]
        async fn status_checks_the_chosen_socket() {
            let dir = tempfile::tempdir().unwrap();
            let socket = path_text(&dir.path().join("engine.sock"));
            fake_engine(
                Path::new(&socket),
                r#"{"Platform":{"Name":"Podman Engine"},"Version":"5.2.0","ApiVersion":"1.41"}"#,
            );
            let choice = EngineChoice::Socket {
                path: socket.clone(),
            };

            let status = status(choice.clone(), vec![]).await;

            assert_eq!(status.choice, choice);
            assert_eq!(status.socket, Some(socket));
            assert!(
                matches!(status.health, EngineHealth::Healthy { ref product, .. } if product == "Podman Engine")
            );
        }

        fn detected(kind: EngineKind, socket: &str) -> DetectedEngine {
            DetectedEngine {
                kind,
                label: kind.label(),
                socket: Some(socket.to_string()),
            }
        }

        #[tokio::test]
        async fn auto_skips_an_engine_that_left_its_socket_behind() {
            let dir = tempfile::tempdir().unwrap();
            let stopped = path_text(&dir.path().join("orbstack.sock"));
            let running = path_text(&dir.path().join("docker.sock"));
            fake_engine(
                Path::new(&running),
                r#"{"Version":"27.3.1","ApiVersion":"1.47"}"#,
            );
            let engines = vec![
                detected(EngineKind::OrbStack, &stopped),
                detected(EngineKind::DockerDesktop, &running),
            ];

            assert_eq!(
                resolve_answering(&EngineChoice::Auto, &engines).await,
                Ok(running.clone())
            );
            let status = status(EngineChoice::Auto, engines.clone()).await;
            assert_eq!(status.socket, Some(running));
            // A choice the user made is never replaced.
            let chosen = EngineChoice::Engine {
                kind: EngineKind::OrbStack,
            };
            assert_eq!(resolve_answering(&chosen, &engines).await, Ok(stopped));
        }

        #[tokio::test]
        async fn auto_names_the_first_engine_when_none_answers() {
            let engines = vec![
                detected(EngineKind::OrbStack, "/nowhere/orbstack.sock"),
                detected(EngineKind::DockerDesktop, "/nowhere/docker.sock"),
            ];

            assert_eq!(
                resolve_answering(&EngineChoice::Auto, &engines).await,
                Ok("/nowhere/orbstack.sock".into())
            );
        }

        #[tokio::test]
        async fn status_explains_when_no_engine_is_found() {
            let engines = detect(&super::mac(), |_| false);

            let status = status(EngineChoice::Auto, engines).await;

            assert_eq!(status.socket, None);
            assert_eq!(
                status.health,
                EngineHealth::Unreachable {
                    error: EngineError::NoneFound.to_string()
                }
            );
        }

        /// `BACKYARD_CI_ENGINE_SOCKET=/var/run/docker.sock cargo test -- --ignored real_engine`
        #[tokio::test]
        #[ignore = "needs a running container engine"]
        async fn real_engine() {
            let detected = detect(&Platform::current(), |path| Path::new(path).exists());
            let socket = std::env::var("BACKYARD_CI_ENGINE_SOCKET")
                .or_else(|_| resolve(&EngineChoice::Auto, &detected))
                .unwrap();

            let health = check_health(&socket).await;

            println!("{socket}: {health:?}");
            assert!(matches!(health, EngineHealth::Healthy { .. }));
        }

        #[tokio::test]
        async fn reports_a_socket_nobody_listens_on() {
            let dir = tempfile::tempdir().unwrap();

            let health = check_health(&path_text(&dir.path().join("missing.sock"))).await;

            assert!(matches!(health, EngineHealth::Unreachable { .. }));
        }
    }
}
