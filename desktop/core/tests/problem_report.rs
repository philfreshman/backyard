//! The promise of docs/security.md: a problem report never has the device key, a runner's
//! credential, a token of GitHub or a login to a registry. The secrets here look like real ones and take the ways on
//! which they could get into a report: through the app's own state, and through error texts of the
//! engine, a server and the system.
// fallow-ignore-file code-duplication -- `TalkativeEngine` is a fake for the same trait as `FakeContainers` in `follow.rs`, which never fails

mod support;

use backyard_core::app_log;
use backyard_core::cache::WorkspaceLeases;
use backyard_core::cache::{CacheError, CacheStore, CacheUsage, CacheVolume, VolumeRemoval};
use backyard_core::cache_dates::CacheDates;
use backyard_core::connection::{ConnectionStatus, WorkerEvent, WorkerMessage};
use backyard_core::device_key::{self, DeviceKey, SecretStore};
use backyard_core::engine::{EngineChoice, EngineHealth, EngineId, EngineStatus};
use backyard_core::executor::{execute, ContainerError, ContainerSpec, Containers, Engine};
use backyard_core::github_log::JobLogSource;
use backyard_core::image_download::OnProgress;
use backyard_core::images::{ImageContainer, ImageError, ImageStore, Removal};
use backyard_core::log_events;
use backyard_core::problem_report::{Facts, PartId, ProblemReports, ReportChoice};
use backyard_core::registry_login::{LoginTool, Places, RegistryLogin, RegistryLogins};
use backyard_core::settings::Settings;
use base64::engine::general_purpose::{STANDARD, URL_SAFE, URL_SAFE_NO_PAD};
use base64::Engine as _;
use serde_json::json;
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};
use std::ffi::OsString;
use std::path::Path;
use support::{Github, MemoryStore, DEVICE_GRANT, NOW};

const HOME: &str = "/Users/mira";
const REPOSITORY: &str = "octo/tidepool";
const IMAGE: &str = "ghcr.io/octo/tidepool-ci:1";
/// No piece of a secret of this length may be in a report.
const PIECE: usize = 12;

/// Bytes without a pattern, but the same in every run.
fn noise(name: &str, length: usize) -> Vec<u8> {
    (0u32..)
        .flat_map(|block| Sha256::digest(format!("{name} {block}")))
        .take(length)
        .collect()
}

/// What the worker passes on from GitHub: files of the runner in base64, in JSON, in base64.
struct RunnerCredential {
    jit_config: String,
    rsa_key: String,
    /// The secret numbers in `rsa_key`.
    rsa_numbers: [String; 2],
}

fn runner_credential() -> RunnerCredential {
    let rsa_numbers = ["d", "p"].map(|name| STANDARD.encode(noise(name, 256)));
    let rsa_key = json!({ "d": rsa_numbers[0], "p": rsa_numbers[1] }).to_string();
    let files = json!({
        ".runner": STANDARD.encode(r#"{"agentId":7,"agentName":"backyard-1-2"}"#),
        ".credentials_rsaparams": STANDARD.encode(&rsa_key),
    });
    RunnerCredential {
        jit_config: STANDARD.encode(files.to_string()),
        rsa_key,
        rsa_numbers,
    }
}

/// An engine that repeats in its errors what it was asked to do, as real ones do at times.
struct TalkativeEngine {
    rsa_key: String,
}

impl TalkativeEngine {
    fn error(&self, spec: &ContainerSpec) -> ContainerError {
        // The first one has the credential. All of them would make the message too long to be
        // logged as a whole.
        let env = &spec.env[..1];
        let (_, jit_config) = env[0].split_once('=').unwrap();
        ContainerError(format!(
            "Docker responded with status code 400: bad request in {HOME}/.orbstack: \
             {{\"Env\":{}}} {env:?} {} {:.60} {jit_config:.40} {} {} {} {} (end)",
            json!(env),
            env[0],
            env[0],
            &jit_config[jit_config.len() - 28..],
            in_short_lines(jit_config),
            in_an_address(jit_config),
            self.rsa_key,
        ))
    }
}

fn in_short_lines(secret: &str) -> String {
    let lines = secret.as_bytes().chunks(20);
    let lines: Vec<_> = lines.map(String::from_utf8_lossy).collect();
    lines.join("\n")
}

fn in_an_address(secret: &str) -> String {
    let escaped = secret.replace('+', "%2B").replace('/', "%2F");
    escaped.replace('=', "%3D")
}

impl Containers for TalkativeEngine {
    async fn create(&self, spec: &ContainerSpec) -> Result<String, ContainerError> {
        // The container that downloads the runner gets no credential.
        if spec.env.is_empty() {
            return Ok("download".into());
        }
        Err(self.error(spec))
    }
    async fn start(&self, _id: &str) -> Result<(), ContainerError> {
        Ok(())
    }
    async fn wait(&self, _id: &str) -> Result<i64, ContainerError> {
        Ok(0)
    }
    async fn remove(&self, id: &str) -> Result<(), ContainerError> {
        Err(ContainerError(format!("no such container: {id}")))
    }
}

struct EveryImage;

impl ImageStore for EveryImage {
    async fn id(&self, _reference: &str) -> Result<Option<String>, ImageError> {
        Ok(Some("sha256:any".into()))
    }
    async fn ids(&self) -> Result<BTreeSet<String>, ImageError> {
        Ok(BTreeSet::from(["sha256:any".into()]))
    }
    async fn pull(
        &self,
        _: &str,
        _: Option<&RegistryLogin>,
        _: &OnProgress<'_>,
    ) -> Result<(), ImageError> {
        Ok(())
    }
    async fn remove(&self, _reference: &str) -> Result<Removal, ImageError> {
        Ok(Removal::Missing)
    }
    async fn containers_of(&self, _: &str) -> Result<Vec<ImageContainer>, ImageError> {
        Ok(vec![])
    }
}

struct EveryVolume;

impl CacheStore for EveryVolume {
    async fn create(&self, _volume: &CacheVolume) -> Result<(), CacheError> {
        Ok(())
    }
    async fn list(&self) -> Result<Vec<CacheUsage>, CacheError> {
        Ok(vec![])
    }
    async fn remove(&self, _name: &str) -> Result<VolumeRemoval, CacheError> {
        Ok(VolumeRemoval::Removed)
    }
}

/// A job arrives and fails, and the engine's error has its credential.
async fn run_a_job(credential: &RunnerCredential) {
    let frame = json!({
        "type": "job", "runId": 1, "jobId": 2, "repository": REPOSITORY,
        "triggeringActor": "octo", "labels": ["backyard-1"], "jitConfig": credential.jit_config,
    });
    let WorkerMessage::Job(job) = serde_json::from_value(frame).unwrap() else {
        panic!("not a job")
    };
    log_events::worker_event(&WorkerEvent::Job(job.clone()));
    let engine = Engine {
        images: &EveryImage,
        containers: &TalkativeEngine {
            rsa_key: credential.rsa_key.clone(),
        },
        caches: &EveryVolume,
    };
    let version = Ok("2.330.0".into());
    let workspaces = WorkspaceLeases::default();
    let (report, _) = execute(&job, IMAGE, version, &workspaces, engine).await;
    assert!(
        report.detail.contains(&credential.jit_config),
        "the error should have had the credential: {}",
        report.detail
    );
    log_events::job_ended(job.run_id, job.job_id, report.outcome, &report.detail);
}

/// Somebody signs in to open pull requests. Returns the secrets of that.
async fn sign_in() -> Vec<String> {
    let secret = |prefix: &str| {
        let code: String = URL_SAFE_NO_PAD
            .encode(noise(prefix, 60))
            .replace(['-', '_'], "x");
        format!("{prefix}{}", &code[..36])
    };
    let (access, refresh) = (secret("ghu_"), secret("ghr_"));
    let github = Github::start().await;
    github.hands_out_codes(900).await;
    let tokens = json!({
        "access_token": access, "expires_in": 28800, "refresh_token": refresh
    });
    github.token_answers(DEVICE_GRANT, 1, tokens).await;
    github.knows_the_user().await;
    let sign_in = github.sign_in();
    let code = sign_in.start().await.unwrap();
    sign_in.finish(|| NOW).await.unwrap();
    // Each without what GitHub's tokens begin with, by which they could be found as well.
    let bare = [&access[4..], &refresh[4..]].join(" and ");
    log_events::command_failed(
        "open_pull_request",
        &format!("GitHub refused {access}, {refresh}, {bare} and the code {code}"),
    );
    vec![access, refresh, code]
}

/// The worker says where a log on GitHub is, and an error repeats it. Returns what proves the right
/// to read the log.
fn find_a_log() -> String {
    let signature = STANDARD.encode(noise("log address", 32));
    let address = format!(
        "https://logs.blob.core.windows.net/job-logs.txt?se=2026-12-25&sig={}",
        in_an_address(&signature)
    );
    let source = json!({ "address": address, "job": { "jobId": 7 }, "steps": [] });
    let source: JobLogSource = serde_json::from_value(source).unwrap();
    log_events::command_failed(
        "open_github_log",
        &format!("bad address {address}, {signature} and {source:?} (end of the address)"),
    );
    signature
}

/// The app reads the login for an image, and the engine repeats it in an error. Returns the password,
/// and the login as registries get it.
async fn use_a_login() -> [String; 2] {
    // Not a long code, which would be hidden because it looks like a secret.
    let password = "correct-horse/batteries".to_string();
    let auth = STANDARD.encode(format!("mira:{password}"));
    let docker_config = tempfile::tempdir().unwrap();
    let logins = json!({ "auths": { "ghcr.io": { "auth": auth } } });
    std::fs::write(docker_config.path().join("config.json"), logins.to_string()).unwrap();
    let places = Places {
        docker_config: Some(docker_config.path().into()),
        path: OsString::new(),
        ..Places::current()
    };
    let logins = RegistryLogins::new(LoginTool::Docker, &places);
    let login = logins.find(IMAGE).await.unwrap().unwrap();
    let for_engine = URL_SAFE.encode(json!(login.credentials()).to_string());
    log_events::command_failed(
        "download_image",
        &format!("bad login {password}, {auth} and {for_engine} (end of the login)"),
    );
    [password, auth]
}

fn key_spellings(key: &DeviceKey) -> Vec<String> {
    let secret = key.secret();
    let hex: String = secret.iter().map(|byte| format!("{byte:02x}")).collect();
    vec![
        URL_SAFE_NO_PAD.encode(secret),
        STANDARD.encode(secret),
        hex.to_uppercase(),
        hex,
        format!("{secret:?}"),
        json!(secret).to_string(),
    ]
}

/// The app read the device key, and then the key store complains with the key in its answer.
fn load_the_device_key() -> DeviceKey {
    let store = MemoryStore::default();
    store.save(&noise("device key", 32)).unwrap();
    let key = device_key::load_or_create(&store).unwrap();
    for spelling in key_spellings(&key) {
        app_log::error(format_args!("could not access the key store: {spelling}"));
        log_events::command_failed("dashboard", &format!("bad entry {spelling}"));
    }
    key
}

fn pieces(secret: &str) -> impl Iterator<Item = &str> {
    (PIECE..=secret.len()).map(move |end| &secret[end - PIECE..end])
}

/// A job of it ran here before the app kept a history, and its cache is still there.
#[test]
fn hides_a_repository_that_only_has_a_cache() {
    let folder = tempfile::tempdir().unwrap();
    let dates = CacheDates::new(folder.path().join("caches.json"));
    let engine = EngineId("made up".into());
    dates.note_use(&engine, REPOSITORY, NOW).unwrap();
    let reports = ProblemReports::default();
    let report = reports.prepare(Facts {
        app_version: "0.2.0".into(),
        system: "macOS 27.3 (aarch64)".into(),
        status: ConnectionStatus::Online,
        engine: EngineStatus {
            choice: EngineChoice::Auto,
            engines: vec![],
            socket: None,
            health: EngineHealth::Unreachable {
                error: "nothing answers".into(),
            },
        },
        settings: Ok(Settings::default()),
        log: "could not remove the cache of octo/tidepool".into(),
        repositories: dates.repositories().unwrap().into_iter().collect(),
        home: HOME.into(),
    });

    let choice = ReportChoice {
        id: report.id,
        parts: vec![PartId::Log],
        hide_repositories: true,
    };
    let file = reports.file(&choice).unwrap();

    assert!(
        file.contains("could not remove the cache of repository-1"),
        "{file}"
    );
}

#[tokio::test]
async fn never_has_the_device_key_a_runner_credential_a_token_or_a_login() {
    let folder = tempfile::tempdir().unwrap();
    app_log::start(folder.path(), Path::new(HOME));

    let credential = runner_credential();
    let key = load_the_device_key();
    let tokens = sign_in().await;
    let log_signature = find_a_log();
    let login = use_a_login().await;
    run_a_job(&credential).await;
    let crash = format!("{:?}", key.secret());
    let _ = std::thread::spawn(move || panic!("bad key {crash}")).join();

    let reports = ProblemReports::default();
    let report = reports.prepare(Facts {
        app_version: "0.2.0".into(),
        system: "macOS 27.3 (aarch64)".into(),
        status: ConnectionStatus::Online,
        engine: EngineStatus {
            choice: EngineChoice::Auto,
            engines: vec![],
            socket: Some(format!("{HOME}/.orbstack/run/docker.sock")),
            health: EngineHealth::Unreachable {
                error: format!("bad answer {} {}", credential.jit_config, tokens[0]),
            },
        },
        settings: Ok(Settings {
            engine: EngineChoice::Socket {
                path: format!("{HOME}/{}.sock", key_spellings(&key)[0]),
            },
            repository_images: BTreeMap::from([(
                REPOSITORY.into(),
                format!("mira:{}@ghcr.io/octo/tidepool-ci:1", tokens[0]),
            )]),
            ..Settings::default()
        }),
        log: app_log::read(),
        repositories: vec![REPOSITORY.into()],
        home: HOME.into(),
    });

    let log_file = std::fs::read_to_string(folder.path().join(app_log::FILE)).unwrap();
    let file = |hide_repositories| {
        let choice = ReportChoice {
            id: report.id,
            parts: vec![
                PartId::Versions,
                PartId::Engine,
                PartId::Settings,
                PartId::Log,
            ],
            hide_repositories,
        };
        reports.file(&choice).unwrap()
    };
    let (shown, hidden) = (file(false), file(true));

    // The secrets really took all of these ways.
    for way in [
        "error could not access the key store: [hidden]",
        "dashboard failed: bad entry [hidden]",
        "open_pull_request failed: GitHub refused [hidden]",
        "job 2 of run 1: not started, could not create the container: Docker responded",
        "open_github_log failed: bad address https://logs.blob.core.windows.net/job-logs.txt?[hidden]",
        "(end of the address)",
        "download_image failed: bad login [hidden], [hidden] and [hidden]",
        "(end of the login)",
        // The end of the engine's error, so nothing in it was only cut off.
        "[hidden]\"} (end)",
        "crash: panicked at",
        "Not reachable: bad answer [hidden]",
        r#""path": "~/[hidden]"#,
    ] {
        assert!(shown.contains(way), "no {way:?} in\n{shown}");
    }
    let mut secrets = key_spellings(&key);
    secrets.extend(tokens);
    secrets.push(in_an_address(&log_signature));
    secrets.push(log_signature);
    secrets.extend(login);
    secrets.push(credential.jit_config);
    secrets.extend(credential.rsa_numbers);
    for text in [&log_file, &shown, &hidden] {
        for secret in &secrets {
            if secret.len() < PIECE {
                assert!(!text.contains(secret.as_str()), "{secret} in\n{text}");
            }
            for piece in pieces(secret) {
                assert!(!text.contains(piece), "{piece} in\n{text}");
            }
        }
        assert!(!text.contains(HOME), "the home folder is in\n{text}");
    }
    for text in [&shown, &hidden] {
        assert!(!text.contains("mira"), "the user's name is in\n{text}");
    }
    for name in ["octo", "tidepool"] {
        assert!(shown.contains(name));
        assert!(!hidden.contains(name), "{name} in\n{hidden}");
    }
}
