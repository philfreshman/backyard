//! Which container engine runs jobs. Docker Desktop, OrbStack, Colima and Podman all expose a
//! Docker-compatible API on a socket (a named pipe on Windows); the app finds them by their
//! well-known paths, or uses a socket path the user sets.

use bollard::models::SystemVersion;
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
        match self.os {
            Os::MacOs => vec![
                (
                    EngineKind::OrbStack,
                    vec![self.in_home(".orbstack/run/docker.sock")],
                ),
                (
                    EngineKind::DockerDesktop,
                    vec![self.in_home(".docker/run/docker.sock")],
                ),
                (EngineKind::Colima, self.colima_sockets()),
                (
                    EngineKind::Podman,
                    vec![
                        self.in_home(".local/share/containers/podman/machine/podman.sock"),
                        self.in_home(".local/share/containers/podman/machine/qemu/podman.sock"),
                    ],
                ),
            ],
            Os::Linux => vec![
                (
                    EngineKind::DockerDesktop,
                    vec![self.in_home(".docker/desktop/docker.sock")],
                ),
                (EngineKind::Colima, self.colima_sockets()),
                (EngineKind::Podman, self.podman_sockets_on_linux()),
                (EngineKind::Docker, vec!["/var/run/docker.sock".into()]),
            ],
            Os::Windows => vec![
                (
                    EngineKind::DockerDesktop,
                    vec![
                        // Always leads to Linux containers. The other one follows Docker
                        // Desktop's setting, which can be Windows containers.
                        r"\\.\pipe\dockerDesktopLinuxEngine".into(),
                        r"\\.\pipe\docker_engine".into(),
                    ],
                ),
                (
                    EngineKind::Podman,
                    vec![r"\\.\pipe\podman-machine-default".into()],
                ),
            ],
        }
    }

    fn colima_sockets(&self) -> Vec<String> {
        vec![
            self.in_home(".colima/default/docker.sock"),
            self.in_home(".config/colima/default/docker.sock"),
        ]
    }

    fn podman_sockets_on_linux(&self) -> Vec<String> {
        let of_user = self.runtime_dir.as_ref();
        let of_user = of_user.map(|runtime| path_text(&runtime.join("podman/podman.sock")));
        let of_system = "/run/podman/podman.sock".into();
        of_user.into_iter().chain([of_system]).collect()
    }

    fn in_home(&self, relative: &str) -> String {
        path_text(&self.home.join(relative))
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

/// Whether there is a socket, or on Windows a named pipe, at `path`.
pub fn socket_exists(path: &str) -> bool {
    #[cfg(windows)]
    if let Some(name) = pipe_name(path) {
        return pipe_exists(name);
    }
    Path::new(path).exists()
}

#[cfg(windows)]
const PIPE_FOLDER: &str = r"\\.\pipe\";

/// Windows doesn't care about capital letters in the path of a pipe.
#[cfg(windows)]
fn pipe_name(path: &str) -> Option<&str> {
    let (folder, name) = path.split_at_checked(PIPE_FOLDER.len())?;
    folder.eq_ignore_ascii_case(PIPE_FOLDER).then_some(name)
}

/// Looks the pipe up in the list of all pipes. Asking for the pipe itself would connect to it, and
/// say there is none while all its connections are taken.
#[cfg(windows)]
fn pipe_exists(name: &str) -> bool {
    std::fs::read_dir(PIPE_FOLDER).is_ok_and(|pipes| {
        pipes
            .flatten()
            .any(|pipe| pipe.file_name().eq_ignore_ascii_case(name))
    })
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

/// The socket of the engine that `choice` leads to on this machine now.
pub async fn find_answering(choice: &EngineChoice) -> Result<String, EngineError> {
    resolve_answering(choice, &detect(&Platform::current(), socket_exists)).await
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

/// What the engine says it runs on when its containers are Windows ones.
const WINDOWS_CONTAINERS: &str = "windows";

pub(crate) const HEALTH_TIMEOUT: Duration = Duration::from_secs(5);

/// Connects to the engine's Docker API and reads its version.
pub async fn check_health(socket: &str) -> EngineHealth {
    match tokio::time::timeout(HEALTH_TIMEOUT, version(socket)).await {
        Ok(Ok(health)) => health,
        Ok(Err(error)) => EngineHealth::Unreachable {
            error: error.to_string(),
        },
        Err(_) => EngineHealth::Unreachable { error: no_answer() },
    }
}

async fn version(socket: &str) -> Result<EngineHealth, bollard::errors::Error> {
    let docker = connect(socket)?;
    let version = docker.version().await?;
    if version.os.as_deref() == Some(WINDOWS_CONTAINERS) {
        return Ok(EngineHealth::Unreachable {
            error: "This engine runs Windows containers, but jobs need Linux containers. Choose \"Switch to Linux containers\" in Docker Desktop's menu.".into(),
        });
    }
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

/// Tells one engine from another, for as long as it keeps its images.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
pub struct EngineId(pub String);

/// The component that only Podman lists in its version.
const PODMAN_COMPONENT: &str = "Podman Engine";

/// Finds out which engine `docker`, a client for `socket`, talks to.
///
/// Docker's own ID is the best answer: a socket such as `/var/run/docker.sock` can lead to another
/// engine tomorrow. Podman makes up a new ID for every answer, so it is known by its socket and the
/// folder of its images. That folder tells rootful from rootless Podman, which can share a socket.
pub async fn identify(docker: &Docker, socket: &str) -> Result<EngineId, String> {
    let answers = async { tokio::try_join!(docker.version(), docker.info()) };
    let (version, info) = tokio::time::timeout(HEALTH_TIMEOUT, answers)
        .await
        .map_err(|_| no_answer())?
        .map_err(|error| error.to_string())?;
    let own_id = info
        .id
        .filter(|id| !id.is_empty() && !is_of_podman(&version));
    Ok(EngineId(own_id.unwrap_or_else(|| {
        let images = info.docker_root_dir.unwrap_or_default();
        format!("{} {images}", real_path(socket))
    })))
}

/// Whether the engine is Podman. One that doesn't answer isn't, as far as anybody knows.
pub(crate) async fn is_podman(docker: &Docker) -> bool {
    let version = tokio::time::timeout(HEALTH_TIMEOUT, docker.version()).await;
    version.is_ok_and(|version| version.is_ok_and(|version| is_of_podman(&version)))
}

fn is_of_podman(version: &SystemVersion) -> bool {
    let components = version.components.iter().flatten();
    components
        .into_iter()
        .any(|component| component.name == PODMAN_COMPONENT)
}

/// Where a link to a socket leads. A named pipe on Windows is never a link.
fn real_path(socket: &str) -> String {
    if cfg!(windows) {
        return socket.to_string();
    }
    std::fs::canonicalize(socket).map_or_else(|_| socket.to_string(), |path| path_text(&path))
}

fn no_answer() -> String {
    format!("no answer within {} s", HEALTH_TIMEOUT.as_secs())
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
    let timeout = REQUEST_TIMEOUT.as_secs();
    #[cfg(windows)]
    {
        Docker::connect_with_named_pipe(socket, timeout, API_VERSION)
    }
    #[cfg(not(windows))]
    {
        Docker::connect_with_socket(socket, timeout, API_VERSION)
    }
}

/// Asks the engine on `socket` for `path` of its API, and gives the answer as it is. For the few answers
/// that [`API_VERSION`] has and bollard leaves out.
pub(crate) async fn get_json<Answer: serde::de::DeserializeOwned>(
    socket: &str,
    path: &str,
) -> reqwest::Result<Answer> {
    let client = reqwest::Client::builder().timeout(REQUEST_TIMEOUT);
    #[cfg(windows)]
    let client = client.windows_named_pipe(socket.trim_start_matches("npipe://"));
    #[cfg(not(windows))]
    let client = client.unix_socket(socket.trim_start_matches("unix://"));
    // The socket decides who answers, so the name of the host doesn't matter.
    let url = format!("http://localhost/v{API_VERSION}{path}");
    let answer = client.build()?.get(url).send().await?;
    answer.error_for_status()?.json().await
}

#[cfg(test)]
pub(crate) mod tests {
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

    #[cfg(unix)]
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

    // Unix only, like the others about Mac and Linux: Windows joins paths with a backslash.
    #[cfg(unix)]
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

    #[cfg(unix)]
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

    #[cfg(unix)]
    #[test]
    fn finds_colima_on_linux() {
        let detected = detect(&linux(), found(&["/home/me/.colima/default/docker.sock"]));

        assert_eq!(
            resolve(&EngineChoice::Auto, &detected),
            Ok("/home/me/.colima/default/docker.sock".into())
        );
    }

    #[cfg(unix)]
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

    /// Docker Desktop's other pipe leads to Windows containers once the user switches to those.
    #[test]
    fn prefers_docker_desktops_pipe_for_linux_containers() {
        let windows = Platform {
            os: Os::Windows,
            home: r"C:\Users\me".into(),
            runtime_dir: None,
        };
        let pipes = [
            r"\\.\pipe\docker_engine",
            r"\\.\pipe\dockerDesktopLinuxEngine",
        ];

        assert_eq!(
            resolve(&EngineChoice::Auto, &detect(&windows, found(&pipes))),
            Ok(r"\\.\pipe\dockerDesktopLinuxEngine".into())
        );
    }

    #[test]
    fn finds_a_socket_only_where_there_is_one() {
        let dir = tempfile::tempdir().unwrap();
        let socket = dir.path().join("docker.sock");
        assert!(!socket_exists(&path_text(&socket)));

        std::fs::write(&socket, "").unwrap();
        assert!(socket_exists(&path_text(&socket)));
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn finds_a_named_pipe_even_while_all_its_connections_are_taken() {
        use tokio::net::windows::named_pipe::{ClientOptions, ServerOptions};
        let name = format!(r"\\.\pipe\backyard-ci-test-{}", std::process::id());
        assert!(!socket_exists(&name));

        let _server = ServerOptions::new().max_instances(1).create(&name).unwrap();
        assert!(socket_exists(&name));
        let client = ClientOptions::new()
            .open(&name)
            .expect("looking takes no connection");

        assert!(socket_exists(&name));
        assert!(socket_exists(&name.to_uppercase()));
        drop(client);
    }

    /// GitHub's Windows machines have a Docker for Windows containers.
    #[cfg(windows)]
    #[tokio::test]
    #[ignore = "needs a Docker that runs Windows containers"]
    async fn finds_a_real_docker_and_sees_that_it_cannot_run_jobs() {
        let status = status(
            EngineChoice::Auto,
            detect(&Platform::current(), socket_exists),
        )
        .await;

        assert_eq!(status.socket.as_deref(), Some(r"\\.\pipe\docker_engine"));
        assert!(
            matches!(&status.health, EngineHealth::Unreachable { error } if error.contains("Windows containers")),
            "{:?}",
            status.health
        );
    }

    #[cfg(unix)]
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
    pub(crate) mod health {
        use super::super::*;
        use crate::real_engine;
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::UnixListener;

        /// Answers every request on a unix socket with `body` as JSON.
        pub(crate) fn fake_engine(path: &Path, body: &'static str) {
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

        /// Docker Desktop on Windows can be switched to Windows containers, which can't run jobs.
        #[tokio::test]
        async fn refuses_an_engine_that_runs_windows_containers() {
            let dir = tempfile::tempdir().unwrap();
            let socket = path_text(&dir.path().join("docker.sock"));
            fake_engine(
                Path::new(&socket),
                r#"{"Platform":{"Name":"Docker Desktop"},"Version":"29.1.0","ApiVersion":"1.52","Os":"windows"}"#,
            );

            let EngineHealth::Unreachable { error } = check_health(&socket).await else {
                panic!("it can't run a job");
            };

            assert!(error.contains("Switch to Linux containers"), "{error}");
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

        /// Who `socket` says it is once an engine that answers with `body` listens there.
        async fn identity(socket: &Path, body: &'static str) -> EngineId {
            let _ = std::fs::remove_file(socket);
            fake_engine(socket, body);
            let socket = path_text(socket);
            identify(&connect(&socket).unwrap(), &socket).await.unwrap()
        }

        #[tokio::test]
        async fn knows_a_docker_engine_by_its_own_id() {
            let dir = tempfile::tempdir().unwrap();
            let (first, second) = (dir.path().join("a.sock"), dir.path().join("b.sock"));
            const ONE: &str =
                r#"{"ID":"engine-1","Components":[{"Name":"Engine","Version":"27"}]}"#;
            const TWO: &str =
                r#"{"ID":"engine-2","Components":[{"Name":"Engine","Version":"27"}]}"#;

            let id = identity(&first, ONE).await;

            assert_eq!(identity(&second, ONE).await, id);
            // /var/run/docker.sock can lead to another engine tomorrow.
            assert_ne!(identity(&first, TWO).await, id);
        }

        #[tokio::test]
        async fn knows_podman_by_its_socket_and_storage() {
            let dir = tempfile::tempdir().unwrap();
            let (socket, other) = (dir.path().join("a.sock"), dir.path().join("b.sock"));
            const ROOTLESS: &str = r#"{"ID":"random-1","DockerRootDir":"/home/core/storage","Isolation":"","CgroupDriver":"systemd","CgroupVersion":"2","Components":[{"Name":"Podman Engine","Version":"5"}]}"#;
            // Podman makes up a new ID for every answer.
            const ROOTLESS_AGAIN: &str = r#"{"ID":"random-2","DockerRootDir":"/home/core/storage","Components":[{"Name":"Podman Engine","Version":"5"}]}"#;
            const ROOTFUL: &str = r#"{"ID":"random-3","DockerRootDir":"/var/lib/containers/storage","Components":[{"Name":"Podman Engine","Version":"5"}]}"#;

            let id = identity(&socket, ROOTLESS).await;

            assert_eq!(identity(&socket, ROOTLESS_AGAIN).await, id);
            assert_ne!(identity(&socket, ROOTFUL).await, id);
            assert_ne!(identity(&other, ROOTLESS).await, id);
        }

        #[tokio::test]
        async fn tells_podman_from_docker() {
            let dir = tempfile::tempdir().unwrap();
            for (name, body, expected) in [
                (
                    "a.sock",
                    r#"{"Components":[{"Name":"Podman Engine","Version":"5"}]}"#,
                    true,
                ),
                (
                    "b.sock",
                    r#"{"Components":[{"Name":"Engine","Version":"27"}]}"#,
                    false,
                ),
                ("c.sock", "{}", false),
            ] {
                let socket = dir.path().join(name);
                fake_engine(&socket, body);
                let docker = connect(&path_text(&socket)).unwrap();
                assert_eq!(is_podman(&docker).await, expected, "{body}");
            }
        }

        #[tokio::test]
        async fn follows_a_link_to_the_socket_of_an_engine_without_an_id() {
            let dir = tempfile::tempdir().unwrap();
            let (socket, link) = (dir.path().join("a.sock"), dir.path().join("link.sock"));
            let id = identity(&socket, "{}").await;
            std::os::unix::fs::symlink(&socket, &link).unwrap();
            let link = path_text(&link);

            assert_eq!(identify(&connect(&link).unwrap(), &link).await, Ok(id));
        }

        #[tokio::test]
        async fn does_not_guess_who_a_silent_engine_is() {
            let dir = tempfile::tempdir().unwrap();
            let left_behind = dir.path().join("docker.sock");
            drop(UnixListener::bind(&left_behind).unwrap());
            let socket = path_text(&left_behind);

            assert!(identify(&connect(&socket).unwrap(), &socket).await.is_err());
        }

        fn detected(kind: EngineKind, socket: &str) -> DetectedEngine {
            DetectedEngine {
                kind,
                label: kind.label(),
                socket: Some(socket.to_string()),
            }
        }

        /// OrbStack, which left its socket behind, and Docker Desktop, which answers.
        fn stopped_and_running(folder: &Path) -> [DetectedEngine; 2] {
            let stopped = path_text(&folder.join("orbstack.sock"));
            let running = path_text(&folder.join("docker.sock"));
            fake_engine(
                Path::new(&running),
                r#"{"Version":"27.3.1","ApiVersion":"1.47"}"#,
            );
            [
                detected(EngineKind::OrbStack, &stopped),
                detected(EngineKind::DockerDesktop, &running),
            ]
        }

        #[tokio::test]
        async fn auto_skips_an_engine_that_left_its_socket_behind() {
            let dir = tempfile::tempdir().unwrap();
            let engines = stopped_and_running(dir.path());
            let [stopped, running] = engines.clone().map(|engine| engine.socket.unwrap());

            assert_eq!(
                resolve_answering(&EngineChoice::Auto, &engines).await,
                Ok(running.clone())
            );
            let status = status(EngineChoice::Auto, engines.to_vec()).await;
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

        #[tokio::test]
        async fn tests_with_a_real_engine_find_it_like_the_app() {
            let dir = tempfile::tempdir().unwrap();
            let engines = stopped_and_running(dir.path());
            let running = engines[1].socket.clone().unwrap();

            assert_eq!(real_engine::find(None, engines.to_vec()).await, Ok(running));
        }

        #[tokio::test]
        async fn tests_with_a_real_engine_take_the_one_that_the_variable_names() {
            let dir = tempfile::tempdir().unwrap();
            let named = path_text(&dir.path().join("named.sock"));
            let found = path_text(&dir.path().join("found.sock"));
            for socket in [&named, &found] {
                fake_engine(
                    Path::new(socket),
                    r#"{"Version":"27.3.1","ApiVersion":"1.47"}"#,
                );
            }
            let engines = vec![detected(EngineKind::OrbStack, &found)];

            let socket = real_engine::find(Some(named.clone()), engines).await;

            assert_eq!(socket, Ok(named));
        }

        #[tokio::test]
        async fn tests_with_a_real_engine_say_what_to_do_without_one() {
            let none = real_engine::find(None, vec![]).await.unwrap_err();
            let silent = real_engine::find(Some("/nowhere/docker.sock".into()), vec![])
                .await
                .unwrap_err();

            assert!(none.contains("no container engine found"), "{none}");
            assert!(silent.contains("/nowhere/docker.sock"), "{silent}");
            for error in [none, silent] {
                assert!(error.contains("BACKYARD_CI_ENGINE_SOCKET"), "{error}");
            }
        }

        #[tokio::test]
        #[ignore = "needs a running container engine"]
        async fn real_engine() {
            let socket = real_engine::socket().await;

            let health = check_health(&socket).await;

            println!("{socket}: {health:?}");
            assert!(matches!(health, EngineHealth::Healthy { .. }));

            let docker = connect(&socket).unwrap();
            let id = identify(&docker, &socket).await.unwrap();
            assert_eq!(identify(&docker, &socket).await, Ok(id));
        }

        #[tokio::test]
        async fn reports_a_socket_nobody_listens_on() {
            let dir = tempfile::tempdir().unwrap();

            let health = check_health(&path_text(&dir.path().join("missing.sock"))).await;

            assert!(matches!(health, EngineHealth::Unreachable { .. }));
        }
    }
}
