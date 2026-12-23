//! Which container engines are installed, and how to start one that isn't running. The app only
//! starts what is already there, and only when the user asks: a first start that would download
//! a virtual machine is left to the user's terminal.

use crate::engine::{EngineKind, Os, Platform};
use serde::Serialize;
use std::path::{Path, PathBuf};
use std::process::Stdio;

/// Folders command line tools are installed in on macOS and Linux. An app started from the
/// desktop doesn't get the user's PATH.
const TOOL_FOLDERS: [&str; 5] = [
    "/opt/homebrew/bin",
    "/usr/local/bin",
    "/opt/podman/bin",
    "/usr/bin",
    "/home/linuxbrew/.linuxbrew/bin",
];

const COLIMA_FIRST_START: &str = "colima start";
const PODMAN_FIRST_START: &str = "podman machine init --now";
const DOCKER_ENGINE_START: &str = "sudo systemctl start docker";

const DOCKER_DESKTOP_EXE: &str = r"C:\Program Files\Docker\Docker\Docker Desktop.exe";
const PODMAN_EXE: &str = r"C:\Program Files\RedHat\Podman\podman.exe";

/// Keeps a console window from popping up for command line tools.
#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// The virtual machine kinds Podman keeps its default machine under.
const PODMAN_MACHINE_KINDS: [&str; 5] = ["applehv", "libkrun", "qemu", "wsl", "hyperv"];

/// An engine the user can choose, and what it takes to get it running.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EngineOption {
    pub kind: EngineKind,
    pub label: &'static str,
    pub setup: EngineSetup,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "name", rename_all = "camelCase")]
pub enum EngineSetup {
    NotInstalled,
    /// Installed; [`start_command`] starts it.
    Startable,
    /// Installed, but the user has to start it themselves.
    InTerminal {
        command: String,
    },
}

/// What to run to start an engine.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StartCommand {
    program: PathBuf,
    args: Vec<String>,
    /// The program is the engine itself, and only ends when the user quits it.
    keeps_running: bool,
}

/// How an engine that was found on disk is started.
enum Start {
    Run(StartCommand),
    InTerminal(&'static str),
}

/// The engines of this platform; `exists` checks a path (injected for tests).
pub fn options(platform: &Platform, exists: impl Fn(&str) -> bool) -> Vec<EngineOption> {
    platform
        .known_sockets()
        .into_iter()
        .map(|(kind, _)| EngineOption {
            kind,
            label: kind.label(),
            setup: match find_start(platform, kind, &exists) {
                None => EngineSetup::NotInstalled,
                Some(Start::Run(_)) => EngineSetup::Startable,
                Some(Start::InTerminal(command)) => EngineSetup::InTerminal {
                    command: command.to_string(),
                },
            },
        })
        .collect()
}

/// The command that starts an installed engine, if the app can start it.
pub fn start_command(
    platform: &Platform,
    kind: EngineKind,
    exists: impl Fn(&str) -> bool,
) -> Option<StartCommand> {
    match find_start(platform, kind, &exists) {
        Some(Start::Run(command)) => Some(command),
        _ => None,
    }
}

/// Where the makers of an engine explain how to install it.
pub fn install_page(kind: EngineKind) -> &'static str {
    match kind {
        EngineKind::OrbStack => "https://orbstack.dev/download",
        EngineKind::DockerDesktop => "https://www.docker.com/products/docker-desktop/",
        EngineKind::Colima => "https://github.com/abiosoft/colima#installation",
        EngineKind::Podman => "https://podman.io/docs/installation",
        EngineKind::Docker => "https://docs.docker.com/engine/install/",
    }
}

fn find_start(
    platform: &Platform,
    kind: EngineKind,
    exists: &impl Fn(&str) -> bool,
) -> Option<Start> {
    match (platform.os, kind) {
        (Os::MacOs, EngineKind::OrbStack) => mac_app(platform, "OrbStack.app", exists),
        (Os::MacOs, EngineKind::DockerDesktop) => mac_app(platform, "Docker.app", exists),
        (Os::Linux, EngineKind::DockerDesktop) => {
            exists("/opt/docker-desktop/bin/docker-desktop").then(|| user_service("docker-desktop"))
        }
        (Os::Windows, EngineKind::DockerDesktop) => exists(DOCKER_DESKTOP_EXE).then(|| {
            Start::Run(StartCommand {
                program: DOCKER_DESKTOP_EXE.into(),
                args: vec![],
                keeps_running: true,
            })
        }),
        (Os::Linux, EngineKind::Podman) => {
            find_tool("podman", exists).map(|_| user_service("podman.socket"))
        }
        (os, EngineKind::Podman) => {
            let podman = match os {
                Os::Windows => exists(PODMAN_EXE).then(|| PODMAN_EXE.to_string()),
                _ => find_tool("podman", exists),
            }?;
            Some(if has_podman_machine(platform, exists) {
                run(&podman, &["machine", "start"])
            } else {
                Start::InTerminal(PODMAN_FIRST_START)
            })
        }
        (_, EngineKind::Colima) => find_tool("colima", exists).map(|colima| {
            if has_colima_profile(platform, exists) {
                run(&colima, &["start"])
            } else {
                Start::InTerminal(COLIMA_FIRST_START)
            }
        }),
        (_, EngineKind::Docker) => {
            find_tool("dockerd", exists).map(|_| Start::InTerminal(DOCKER_ENGINE_START))
        }
        (_, EngineKind::OrbStack) => None,
    }
}

fn mac_app(platform: &Platform, name: &str, exists: &impl Fn(&str) -> bool) -> Option<Start> {
    [
        Path::new("/Applications"),
        &platform.home.join("Applications"),
    ]
    .into_iter()
    .map(|folder| folder.join(name).to_string_lossy().into_owned())
    .find(|app| exists(app))
    .map(|app| run("/usr/bin/open", &[&app]))
}

fn user_service(unit: &str) -> Start {
    run("systemctl", &["--user", "start", unit])
}

fn run(program: &str, args: &[&str]) -> Start {
    Start::Run(StartCommand {
        program: program.into(),
        args: args.iter().map(|arg| arg.to_string()).collect(),
        keeps_running: false,
    })
}

fn find_tool(name: &str, exists: &impl Fn(&str) -> bool) -> Option<String> {
    TOOL_FOLDERS
        .iter()
        .map(|folder| format!("{folder}/{name}"))
        .find(|tool| exists(tool))
}

fn has_colima_profile(platform: &Platform, exists: &impl Fn(&str) -> bool) -> bool {
    [".colima", ".config/colima"].iter().any(|folder| {
        let profile = platform.home.join(folder).join("default/colima.yaml");
        exists(&profile.to_string_lossy())
    })
}

fn has_podman_machine(platform: &Platform, exists: &impl Fn(&str) -> bool) -> bool {
    let machines = platform.home.join(".config/containers/podman/machine");
    PODMAN_MACHINE_KINDS.iter().any(|kind| {
        let machine = machines.join(kind).join("podman-machine-default.json");
        exists(&machine.to_string_lossy())
    })
}

impl StartCommand {
    /// Runs the command to its end, or only launches it if it is the engine itself. An engine
    /// may need longer than that before it answers.
    pub async fn run(&self) -> Result<(), String> {
        let failed = |error: std::io::Error| format!("{}: {error}", self.program.display());
        if self.keeps_running {
            // Without pipes: they would break under the engine when the app quits.
            return self
                .command()
                .stderr(Stdio::null())
                .spawn()
                .map(drop)
                .map_err(failed);
        }
        let running = self
            .command()
            .stderr(Stdio::piped())
            .spawn()
            .map_err(failed)?;
        let output = running.wait_with_output().await.map_err(failed)?;
        if output.status.success() {
            return Ok(());
        }
        let said = String::from_utf8_lossy(&output.stderr);
        Err(match said.lines().rev().find(|l| !l.trim().is_empty()) {
            Some(line) => line.trim().to_string(),
            None => format!("{} ended with {}", self.program.display(), output.status),
        })
    }

    fn command(&self) -> tokio::process::Command {
        let mut command = tokio::process::Command::new(&self.program);
        #[cfg(target_os = "linux")]
        if let Some(app_image) = crate::app_image::AppImage::running() {
            app_image.restore_environment(command.as_std_mut());
        }
        command
            .args(&self.args)
            .env("PATH", self.search_path())
            .stdin(Stdio::null())
            .stdout(Stdio::null());
        #[cfg(windows)]
        command.creation_flags(CREATE_NO_WINDOW);
        command
    }

    /// The app's PATH plus the program's own folder and, on macOS and Linux, the usual ones:
    /// colima needs limactl from next to it, and `docker` from wherever that is.
    fn search_path(&self) -> std::ffi::OsString {
        let current = std::env::var_os("PATH").unwrap_or_default();
        let folder = self.program.parent().map(Path::to_path_buf);
        let usual: &[&str] = if cfg!(unix) { &TOOL_FOLDERS } else { &[] };
        let folders = folder
            .into_iter()
            .filter(|folder| !folder.as_os_str().is_empty())
            .chain(std::env::split_paths(&current))
            .chain(usual.iter().map(PathBuf::from));
        std::env::join_paths(folders).unwrap_or(current)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn platform(os: Os, home: &str) -> Platform {
        Platform {
            os,
            home: home.into(),
            runtime_dir: None,
        }
    }

    #[cfg(unix)]
    fn mac() -> Platform {
        platform(Os::MacOs, "/Users/me")
    }

    fn option(platform: &Platform, kind: EngineKind, files: &[&str]) -> EngineOption {
        options(platform, |path| files.contains(&path))
            .into_iter()
            .find(|option| option.kind == kind)
            .expect("an engine of this platform")
    }

    fn command(program: &str, args: &[&str]) -> StartCommand {
        StartCommand {
            program: program.into(),
            args: args.iter().map(|arg| arg.to_string()).collect(),
            keeps_running: false,
        }
    }

    fn command_for(platform: &Platform, kind: EngineKind, files: &[&str]) -> Option<StartCommand> {
        start_command(platform, kind, |path| files.contains(&path))
    }

    #[test]
    fn offers_every_engine_of_the_platform_in_order_of_preference() {
        let labels = |os| -> Vec<_> {
            options(&platform(os, "/home/me"), |_| false)
                .iter()
                .map(|option| (option.label, option.setup.clone()))
                .collect()
        };

        assert_eq!(
            labels(Os::MacOs),
            ["OrbStack", "Docker Desktop", "Colima", "Podman"]
                .map(|label| (label, EngineSetup::NotInstalled))
        );
        assert_eq!(
            labels(Os::Windows).iter().map(|o| o.0).collect::<Vec<_>>(),
            ["Docker Desktop", "Podman"]
        );
    }

    #[cfg(unix)]
    #[test]
    fn starts_mac_apps_by_opening_them() {
        let app = "/Applications/OrbStack.app";

        assert_eq!(
            option(&mac(), EngineKind::OrbStack, &[app]).setup,
            EngineSetup::Startable
        );
        assert_eq!(
            command_for(&mac(), EngineKind::OrbStack, &[app]),
            Some(command("/usr/bin/open", &[app]))
        );
        let own = "/Users/me/Applications/Docker.app";
        assert_eq!(
            command_for(&mac(), EngineKind::DockerDesktop, &[own]),
            Some(command("/usr/bin/open", &[own]))
        );
        assert_eq!(command_for(&mac(), EngineKind::DockerDesktop, &[]), None);
    }

    #[cfg(unix)]
    #[test]
    fn starts_colima_and_podman_only_once_they_are_set_up() {
        let colima = "/opt/homebrew/bin/colima";
        let podman = "/opt/podman/bin/podman";
        assert_eq!(
            option(&mac(), EngineKind::Colima, &[colima]).setup,
            EngineSetup::InTerminal {
                command: "colima start".into()
            }
        );
        assert_eq!(
            option(&mac(), EngineKind::Podman, &[podman]).setup,
            EngineSetup::InTerminal {
                command: "podman machine init --now".into()
            }
        );

        let profile = "/Users/me/.colima/default/colima.yaml";
        assert_eq!(
            command_for(&mac(), EngineKind::Colima, &[colima, profile]),
            Some(command(colima, &["start"]))
        );
        let machine =
            "/Users/me/.config/containers/podman/machine/applehv/podman-machine-default.json";
        assert_eq!(
            command_for(&mac(), EngineKind::Podman, &[podman, machine]),
            Some(command(podman, &["machine", "start"]))
        );
    }

    #[test]
    fn leaves_what_needs_root_on_linux_to_the_terminal() {
        let linux = platform(Os::Linux, "/home/me");

        assert_eq!(
            option(&linux, EngineKind::Docker, &["/usr/bin/dockerd"]).setup,
            EngineSetup::InTerminal {
                command: "sudo systemctl start docker".into()
            }
        );
        assert_eq!(
            command_for(&linux, EngineKind::Docker, &["/usr/bin/dockerd"]),
            None
        );
        assert_eq!(
            command_for(
                &linux,
                EngineKind::DockerDesktop,
                &["/opt/docker-desktop/bin/docker-desktop"]
            ),
            Some(command("systemctl", &["--user", "start", "docker-desktop"]))
        );
        assert_eq!(
            command_for(&linux, EngineKind::Podman, &["/usr/bin/podman"]),
            Some(command("systemctl", &["--user", "start", "podman.socket"]))
        );
    }

    #[test]
    fn starts_docker_desktop_and_podman_on_windows() {
        let windows = platform(Os::Windows, r"C:\Users\me");
        let docker = r"C:\Program Files\Docker\Docker\Docker Desktop.exe";
        let podman = r"C:\Program Files\RedHat\Podman\podman.exe";

        assert_eq!(
            command_for(&windows, EngineKind::DockerDesktop, &[docker]),
            Some(StartCommand {
                keeps_running: true,
                ..command(docker, &[])
            })
        );
        assert_eq!(
            option(&windows, EngineKind::Podman, &[podman]).setup,
            EngineSetup::InTerminal {
                command: "podman machine init --now".into()
            }
        );
    }

    #[test]
    fn links_to_the_official_install_pages_only() {
        for kind in [
            EngineKind::OrbStack,
            EngineKind::DockerDesktop,
            EngineKind::Colima,
            EngineKind::Podman,
            EngineKind::Docker,
        ] {
            assert!(install_page(kind).starts_with("https://"), "{kind:?}");
        }
    }

    // Unix only, like the others about Mac and Linux: Windows joins paths with a backslash.
    #[cfg(unix)]
    #[test]
    fn serializes_for_the_guide() {
        let app = "/Applications/OrbStack.app";
        assert_eq!(
            serde_json::to_value(option(&mac(), EngineKind::OrbStack, &[app])).unwrap(),
            serde_json::json!({
                "kind": "orbstack",
                "label": "OrbStack",
                "setup": { "name": "startable" }
            })
        );
    }

    #[cfg(unix)]
    mod running {
        use super::*;

        #[tokio::test]
        async fn says_nothing_when_the_command_worked() {
            assert_eq!(command("/bin/sh", &["-c", "exit 0"]).run().await, Ok(()));
        }

        #[tokio::test]
        async fn passes_on_the_last_thing_the_command_said() {
            let failing = command("/bin/sh", &["-c", "echo one >&2; echo two >&2; exit 3"]);

            assert_eq!(failing.run().await, Err("two".into()));
        }

        #[tokio::test]
        async fn explains_a_command_that_failed_silently_or_is_missing() {
            let silent = command("/bin/sh", &["-c", "exit 3"]).run().await;
            assert!(silent.unwrap_err().contains('3'));

            assert!(command("/nowhere/colima", &["start"]).run().await.is_err());
        }

        #[tokio::test]
        async fn finds_programs_in_the_other_tool_folders() {
            // colima from Homebrew also needs `docker`, which Docker Desktop puts elsewhere.
            let path = command("/bin/sh", &["-c", "echo $PATH >&2; exit 1"])
                .run()
                .await
                .unwrap_err();

            for folder in TOOL_FOLDERS {
                assert!(path.split(':').any(|part| part == folder), "{path}");
            }
        }

        #[tokio::test]
        async fn does_not_wait_for_a_program_that_is_the_engine() {
            let engine = StartCommand {
                keeps_running: true,
                ..command("/bin/sh", &["-c", "sleep 30"])
            };

            let started = tokio::time::timeout(std::time::Duration::from_secs(5), engine.run());

            assert_eq!(started.await, Ok(Ok(())));
        }

        #[tokio::test]
        async fn lets_a_tool_find_the_programs_installed_next_to_it() {
            // An app started from the Finder doesn't have Homebrew's folder in its PATH, and
            // colima needs limactl from there.
            use std::os::unix::fs::PermissionsExt;
            let dir = tempfile::tempdir().unwrap();
            for (name, script) in [
                ("tool", "#!/bin/sh\nhelper"),
                ("helper", "#!/bin/sh\necho found >&2; exit 1"),
            ] {
                let path = dir.path().join(name);
                std::fs::write(&path, script).unwrap();
                std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
            }
            let tool = dir.path().join("tool");

            assert_eq!(
                command(tool.to_str().unwrap(), &[]).run().await,
                Err("found".into())
            );
        }
    }
}
