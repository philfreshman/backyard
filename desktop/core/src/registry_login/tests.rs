//! Looks for logins in a home folder that is made for each test. The helpers are scripts in it, so
//! none of these tests reads a login of whoever runs them.

use super::*;
use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use serde_json::{json, Value};
use std::os::unix::fs::PermissionsExt;
use tempfile::TempDir;

const USER: &str = "mira";
const WORDS: &str = "correct-horse/batteries";
const OTHER_WORDS: &str = "staple-lighthouse/pebble";
const IMAGE: &str = "ghcr.io/octo/ci:1";
/// No helper that somebody has installed is called this.
const HELPER: &str = "made-up-for-backyard";

/// What `docker login` writes for a user without a helper.
fn entry(words: &str) -> Value {
    json!({ "auth": STANDARD.encode(format!("{USER}:{words}")) })
}

struct Machine {
    home: TempDir,
    os: Os,
    tool: LoginTool,
}

impl Machine {
    fn with(tool: LoginTool) -> Self {
        let home = tempfile::tempdir().unwrap();
        let os = Os::MacOs;
        Self { home, os, tool }
    }

    fn path(&self, name: &str) -> PathBuf {
        self.home.path().join(name)
    }

    fn has(self, file: &str, contents: impl ToString) -> Self {
        let path = self.path(file);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, contents.to_string()).unwrap();
        self
    }

    fn has_docker_file(self, contents: impl ToString) -> Self {
        self.has(".docker/config.json", contents)
    }

    /// In the script, `$folder` is one where it can leave files.
    fn has_helper(self, script: &str) -> Self {
        let file = format!(".docker/bin/docker-credential-{HELPER}");
        let start = format!("#!/bin/sh\nfolder='{}'\n", self.home.path().display());
        let machine = self.has(&file, start + script);
        let runs = std::fs::Permissions::from_mode(0o755);
        std::fs::set_permissions(machine.path(&file), runs).unwrap();
        machine
    }

    /// The helper has all logins, and does this when it is asked.
    fn with_helper(script: &str) -> Self {
        Self::with(LoginTool::Docker)
            .has_docker_file(json!({ "auths": { "ghcr.io": {} }, "credsStore": HELPER }))
            .has_helper(script)
    }

    fn places(&self) -> Places {
        Places {
            platform: Platform {
                os: self.os,
                home: self.home.path().into(),
                runtime_dir: Some(self.path("runtime")),
            },
            docker_config: None,
            path: OsString::new(),
        }
    }

    fn logins(&self) -> RegistryLogins {
        RegistryLogins::new(self.tool, &self.places())
    }

    async fn finds(&self, reference: &str) -> Result<Option<DockerCredentials>, LoginProblem> {
        found(&self.logins(), reference).await
    }
}

async fn found(
    logins: &RegistryLogins,
    reference: &str,
) -> Result<Option<DockerCredentials>, LoginProblem> {
    let login = logins.find(reference).await?;
    Ok(login.map(|login| login.credentials()))
}

fn login(address: &str, words: &str) -> Result<Option<DockerCredentials>, LoginProblem> {
    Ok(Some(DockerCredentials {
        username: Some(USER.into()),
        password: Some(words.into()),
        serveraddress: Some(address.into()),
        ..Default::default()
    }))
}

fn token_login(address: &str, words: &str) -> Result<Option<DockerCredentials>, LoginProblem> {
    Ok(Some(DockerCredentials {
        identitytoken: Some(words.into()),
        serveraddress: Some(address.into()),
        ..Default::default()
    }))
}

#[tokio::test]
async fn finds_nothing_on_a_machine_without_logins() {
    for tool in [LoginTool::Docker, LoginTool::Podman] {
        assert_eq!(Machine::with(tool).finds(IMAGE).await, Ok(None));
        let logged_out = Machine::with(tool).has_docker_file("{}");
        assert_eq!(logged_out.finds(IMAGE).await, Ok(None));
    }
}

#[tokio::test]
async fn reads_a_login_from_the_file_of_docker() {
    let machine = Machine::with(LoginTool::Docker).has_docker_file(json!({
        "auths": {
            "ghcr.io": entry(WORDS),
            "https://index.docker.io/v1/": entry(OTHER_WORDS),
            "https://registry.example.com/v2/": entry(WORDS),
            "plain.example.com": { "username": USER, "password": WORDS },
            "token.example.com": { "auth": STANDARD.encode("mira:"), "identitytoken": WORDS },
        },
        "HttpHeaders": { "User-Agent": "Docker-Client" },
    }));

    for (reference, expected) in [
        (IMAGE, login("ghcr.io", WORDS)),
        ("octo/ci", login(DOCKER_HUB_ADDRESS, OTHER_WORDS)),
        ("docker.io/octo/ci", login(DOCKER_HUB_ADDRESS, OTHER_WORDS)),
        (
            "registry.example.com/ci",
            login("registry.example.com", WORDS),
        ),
        ("plain.example.com/ci", login("plain.example.com", WORDS)),
        (
            "token.example.com/ci",
            token_login("token.example.com", WORDS),
        ),
        ("quay.io/octo/ci", Ok(None)),
        // Not the one for Docker Hub: this is a machine called `Octo`.
        ("Octo/ci", Ok(None)),
        ("ghcr.io.example.com/ci", Ok(None)),
    ] {
        assert_eq!(machine.finds(reference).await, expected, "{reference}");
    }
}

#[tokio::test]
async fn docker_can_have_its_file_elsewhere() {
    let machine = Machine::with(LoginTool::Docker)
        .has_docker_file(json!({ "auths": { "ghcr.io": entry(WORDS) } }))
        .has(
            "elsewhere/config.json",
            json!({ "auths": { "ghcr.io": entry(OTHER_WORDS) } }),
        );
    let places = Places {
        docker_config: Some(machine.path("elsewhere")),
        ..machine.places()
    };

    let logins = RegistryLogins::new(LoginTool::Docker, &places);

    assert_eq!(found(&logins, IMAGE).await, login("ghcr.io", OTHER_WORDS));
}

const PODMAN_FILE: &str = ".config/containers/auth.json";

#[tokio::test]
async fn podman_takes_the_login_for_the_smallest_part_of_a_registry() {
    let machine = Machine::with(LoginTool::Podman).has(
        PODMAN_FILE,
        json!({ "auths": {
            "ghcr.io/octo": entry(WORDS),
            "ghcr.io": entry(OTHER_WORDS),
            "quay.io/octo": entry(WORDS),
            "docker.io": entry(OTHER_WORDS),
            "docker.io/library/python": entry(WORDS),
        } }),
    );

    for (reference, expected) in [
        (IMAGE, login("ghcr.io", WORDS)),
        ("ghcr.io/octo/ci@sha256:abc", login("ghcr.io", WORDS)),
        ("ghcr.io/octo-org/ci:1", login("ghcr.io", OTHER_WORDS)),
        // The login is only for another part of it.
        ("quay.io/other/ci", Ok(None)),
        ("python:3", login(DOCKER_HUB_ADDRESS, WORDS)),
        ("ruby:4", login(DOCKER_HUB_ADDRESS, OTHER_WORDS)),
    ] {
        assert_eq!(machine.finds(reference).await, expected, "{reference}");
    }
}

#[tokio::test]
async fn the_logins_of_docker_count_for_podman_but_not_the_other_way_round() {
    let has_both = |tool| {
        Machine::with(tool)
            .has(
                PODMAN_FILE,
                json!({ "auths": { "ghcr.io": entry(WORDS), "quay.io": entry(WORDS) } }),
            )
            .has_docker_file(json!({ "auths": {
                "ghcr.io": entry(OTHER_WORDS),
                "https://index.docker.io/v1/": entry(OTHER_WORDS),
            } }))
    };

    let podman = has_both(LoginTool::Podman);
    assert_eq!(podman.finds(IMAGE).await, login("ghcr.io", WORDS));
    let on_docker_hub = login(DOCKER_HUB_ADDRESS, OTHER_WORDS);
    assert_eq!(podman.finds("octo/ci").await, on_docker_hub);

    let docker = has_both(LoginTool::Docker);
    assert_eq!(docker.finds(IMAGE).await, login("ghcr.io", OTHER_WORDS));
    assert_eq!(docker.finds("quay.io/octo/ci").await, Ok(None));
}

#[tokio::test]
async fn podman_on_linux_keeps_its_logins_for_the_session() {
    let auths = json!({ "auths": { "ghcr.io": entry(WORDS) } });
    let mut machine = Machine::with(LoginTool::Podman).has("runtime/containers/auth.json", auths);
    assert_eq!(machine.finds(IMAGE).await, Ok(None));

    machine.os = Os::Linux;

    assert_eq!(machine.finds(IMAGE).await, login("ghcr.io", WORDS));
}

/// Answers like a real one, with a login for `ghcr.io` and a token for Docker Hub.
const ANSWERS: &str = r#"
[ "$1" = get ] || exit 2
case "$(cat)" in
  ghcr.io) printf '{"ServerURL":"ghcr.io","Username":"mira","Secret":"correct-horse/batteries"}' ;;
  https://index.docker.io/v1/) printf '{"Username":"<token>","Secret":"staple-lighthouse/pebble"}' ;;
  *) echo 'credentials not found in native keychain'; exit 1 ;;
esac
"#;

#[tokio::test]
async fn asks_the_helper_for_all_registries() {
    let machine = Machine::with_helper(ANSWERS);

    assert_eq!(machine.finds(IMAGE).await, login("ghcr.io", WORDS));
    let token = token_login(DOCKER_HUB_ADDRESS, OTHER_WORDS);
    assert_eq!(machine.finds("octo/ci").await, token);
    assert_eq!(machine.finds("quay.io/octo/ci").await, Ok(None));
}

#[tokio::test]
async fn asks_the_helper_of_one_registry_first() {
    let machine = Machine::with(LoginTool::Docker)
        .has_docker_file(json!({
            "auths": { "quay.io": entry(WORDS) },
            "credHelpers": { "ghcr.io": HELPER, "quay.io": "" },
            "credsStore": "not-installed",
        }))
        .has_helper(ANSWERS);

    assert_eq!(machine.finds(IMAGE).await, login("ghcr.io", WORDS));
    // Without a name, the login is in the file.
    let in_file = login("quay.io", WORDS);
    assert_eq!(machine.finds("quay.io/octo/ci").await, in_file);
    let missing = LoginProblem::HelperMissing("docker-credential-not-installed".into());
    assert_eq!(machine.finds("octo/ci").await, Err(missing));
}

fn helper_name() -> String {
    format!("docker-credential-{HELPER}")
}

#[tokio::test]
async fn never_repeats_what_a_helper_or_a_file_says() {
    let says = |script: &str| format!("echo '{WORDS}'\necho '{WORDS}' >&2\n{script}");
    for (script, expected) in [
        ("exit 1", LoginProblem::HelperFailed(helper_name())),
        ("exit 0", LoginProblem::HelperAnswer(helper_name())),
        (
            "while :; do echo xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx; done",
            LoginProblem::HelperAnswer(helper_name()),
        ),
    ] {
        let problem = Machine::with_helper(&says(script)).finds(IMAGE).await;
        assert_eq!(problem, Err(expected), "{script}");
    }

    let not_base64 = json!({ "auths": { "ghcr.io": { "auth": WORDS } } }).to_string();
    let no_text = format!(r#"{{ "auths": {{ "ghcr.io": {{ "auth": {WORDS} }} }} }}"#);
    for contents in [not_base64, no_text] {
        let machine = Machine::with(LoginTool::Docker).has_docker_file(contents);
        let file = machine.path(".docker/config.json");
        assert_eq!(machine.finds(IMAGE).await, Err(LoginProblem::File(file)));
    }
}

#[tokio::test]
async fn starts_nothing_but_a_helper() {
    let machine =
        Machine::with(LoginTool::Docker).has_docker_file(json!({ "credsStore": "../../bin/sh" }));
    let file = machine.path(".docker/config.json");

    let problem = machine.finds(IMAGE).await;

    assert_eq!(problem, Err(LoginProblem::HelperName(file)));
}

#[tokio::test]
async fn a_file_that_cannot_be_read_does_not_hide_the_next_one() {
    let machine = Machine::with(LoginTool::Podman).has(PODMAN_FILE, "{");
    let file = machine.path(PODMAN_FILE);
    assert_eq!(machine.finds(IMAGE).await, Err(LoginProblem::File(file)));

    let machine = machine.has_docker_file(json!({ "auths": { "ghcr.io": entry(WORDS) } }));

    assert_eq!(machine.finds(IMAGE).await, login("ghcr.io", WORDS));
}

/// Would leave a file after a while, if nobody ended it.
const HANGS: &str = "touch \"$folder/started\"\nsleep 1\ntouch \"$folder/survived\"\nsleep 60\n";

async fn assert_did_not_survive(helper_on: &Machine) {
    tokio::time::sleep(Duration::from_millis(1500)).await;
    assert!(!helper_on.path("survived").exists());
}

#[tokio::test]
async fn does_not_wait_for_a_helper_for_ever() {
    let machine = Machine::with_helper(HANGS);
    let mut logins = machine.logins();
    logins.helper_limits.time = Duration::from_millis(500);

    let problem = found(&logins, IMAGE).await;

    let program = helper_name();
    let too_slow = LoginProblem::HelperTooSlow {
        program,
        seconds: 0,
    };
    assert_eq!(problem, Err(too_slow));
    assert_did_not_survive(&machine).await;
}

#[tokio::test]
async fn a_helper_ends_when_nobody_waits_for_it_any_more() {
    let machine = Machine::with_helper(HANGS);
    let started = async {
        while !machine.path("started").exists() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    };

    tokio::select! {
        _ = machine.finds(IMAGE) => panic!("answered"),
        () = started => {}
    }

    assert_did_not_survive(&machine).await;
}

#[tokio::test]
async fn what_it_finds_is_never_logged() {
    let words = "seven-kettles/on-the-moon";
    let auth = STANDARD.encode(format!("{USER}:{words}"));
    let auths = json!({ "auths": { "ghcr.io": { "auth": auth } } });
    let token = "nine-ladders/in-the-attic";
    let helper = format!(r#"echo '{{"Username":"<token>","Secret":"{token}"}}'"#);
    let secrets = format!("{words} {auth} {token}");
    assert_ne!(
        redact::without_secrets(&secrets),
        "[hidden] [hidden] [hidden]"
    );

    let machine = Machine::with(LoginTool::Docker).has_docker_file(auths);
    machine.finds(IMAGE).await.unwrap().unwrap();
    let machine = Machine::with_helper(&helper);
    machine.finds(IMAGE).await.unwrap().unwrap();

    assert_eq!(
        redact::without_secrets(&secrets),
        "[hidden] [hidden] [hidden]"
    );
}

#[test]
fn names_the_command_that_logs_in() {
    assert_eq!(LoginTool::Docker.command("ghcr.io"), "docker login ghcr.io");
    assert_eq!(LoginTool::Podman.command("quay.io"), "podman login quay.io");
}
