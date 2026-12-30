//! Runs each job in its own short-lived container: the chosen image runs `actions/runner` with
//! the job's just-in-time config, a job-started hook refuses any job other than the approved one,
//! and the container is removed when the runner exits. The repository's cache volumes
//! ([`crate::cache`]) are mounted so later jobs start faster.

use crate::app_log;
use crate::cache::{self, CacheStore, CacheVolume, WorkspaceLease, WorkspaceLeases};
use crate::connection::{JobAssignment, JobOutcome};
use crate::images::{ensure, Ensured, ImageStore};
use bollard::models::{ContainerCreateBody, HostConfig, Mount, MountType};
use bollard::query_parameters::{
    CreateContainerOptions, RemoveContainerOptions, StartContainerOptions, WaitContainerOptions,
};
use bollard::Docker;
use futures_util::StreamExt;
use std::collections::HashMap;
use std::future::Future;

/// Docker volume that caches downloaded runner releases between jobs.
pub const RUNNER_CACHE_VOLUME: &str = "backyard-ci-runners";
pub(crate) const RUNNER_CACHE_PATH: &str = "/opt/backyard-ci/runners";
/// Path of the job-started hook inside the container.
pub const HOOK_PATH: &str = "/tmp/backyard-ci/job-started.sh";
/// Says which job a container belongs to.
pub(crate) const JOB_ID_LABEL: &str = "dev.backyard-ci.job-id";
/// Carries the JIT config into the container; the entry script unsets it before the runner starts.
const JIT_CONFIG_ENV: &str = "BACKYARD_CI_JIT_CONFIG";

/// What the job-started hook compares the job against.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Expected {
    pub run_id: u64,
    pub repository: String,
    pub triggering_actor: String,
}

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum RefusedJob {
    #[error("the job has no runner config")]
    NoJitConfig,
    #[error("the job doesn't say who may trigger it")]
    NoTriggeringActor,
    #[error("unexpected repository name {0:?}")]
    BadRepository(String),
    #[error("unexpected GitHub login {0:?}")]
    BadLogin(String),
    #[error("unexpected runner version {0:?}")]
    BadRunnerVersion(String),
}

impl Expected {
    /// The values the worker approved. Every one is checked, so they are safe in a shell script.
    pub fn of(job: &JobAssignment) -> Result<Self, RefusedJob> {
        let triggering_actor = job
            .triggering_actor
            .clone()
            .ok_or(RefusedJob::NoTriggeringActor)?;
        if !is_repository(&job.repository) {
            return Err(RefusedJob::BadRepository(job.repository.clone()));
        }
        if !is_login(&triggering_actor) {
            return Err(RefusedJob::BadLogin(triggering_actor));
        }
        Ok(Self {
            run_id: job.run_id,
            repository: job.repository.clone(),
            triggering_actor,
        })
    }
}

fn is_repository(name: &str) -> bool {
    let mut parts = name.split('/');
    let valid = |part: Option<&str>| {
        part.is_some_and(|p| {
            !p.is_empty()
                && p != "."
                && p != ".."
                && p.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
        })
    };
    valid(parts.next()) && valid(parts.next()) && parts.next().is_none()
}

/// A GitHub login, or an app's bot login such as `dependabot[bot]`.
fn is_login(login: &str) -> bool {
    let name = login.strip_suffix("[bot]").unwrap_or(login);
    !name.is_empty()
        && name.len() <= 39
        && !name.starts_with('-')
        && name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
}

/// The `ACTIONS_RUNNER_HOOK_JOB_STARTED` script: exits 1, so the job fails before its first
/// step, unless the job is the approved run of the approved repository, triggered by the
/// approved user.
pub fn job_started_hook(expected: &Expected) -> String {
    format!(
        r#"#!/bin/sh
# backyard-ci: only run the job the worker approved for this device.
lower() {{ printf '%s' "$1" | tr '[:upper:]' '[:lower:]'; }}
refuse() {{
  echo "backyard-ci: $1. This runner only runs the approved job; stopping before any step." >&2
  exit 1
}}
[ "${{GITHUB_RUN_ID:-}}" = '{run_id}' ] ||
  refuse "run ID ${{GITHUB_RUN_ID:-(none)}} is not the approved run {run_id}"
[ "$(lower "${{GITHUB_REPOSITORY:-}}")" = '{repository}' ] ||
  refuse "repository ${{GITHUB_REPOSITORY:-(none)}} is not {repository}"
[ "$(lower "${{GITHUB_TRIGGERING_ACTOR:-}}")" = '{actor}' ] ||
  refuse "run was triggered by ${{GITHUB_TRIGGERING_ACTOR:-(nobody)}}, not {actor}"
exit 0
"#,
        run_id = expected.run_id,
        repository = expected.repository.to_lowercase(),
        actor = expected.triggering_actor.to_lowercase(),
    )
}

fn check_runner_version(runner_version: &str) -> Result<(), RefusedJob> {
    let valid_version = runner_version.split('.').count() == 3
        && runner_version
            .split('.')
            .all(|p| !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit()));
    if valid_version {
        Ok(())
    } else {
        Err(RefusedJob::BadRunnerVersion(runner_version.to_string()))
    }
}

/// Shell lines that set `arch`, `version` and `release` (the release's folder in the cache).
pub(crate) fn release_location(runner_version: &str) -> String {
    format!(
        r#"case "$(uname -m)" in
  x86_64 | amd64) arch=x64 ;;
  aarch64 | arm64) arch=arm64 ;;
  *) echo "backyard-ci: unsupported architecture $(uname -m)" >&2; exit 1 ;;
esac
version={runner_version}
release="{RUNNER_CACHE_PATH}/$version-$arch""#
    )
}

/// The runner download container's script: fetch the release into the cache volume unless an
/// earlier job already did.
pub fn download_script(runner_version: &str) -> Result<String, RefusedJob> {
    check_runner_version(runner_version)?;
    let release_location = release_location(runner_version);
    Ok(format!(
        r#"set -eu
{release_location}
if [ ! -x "$release/run.sh" ]; then
  echo "backyard-ci: downloading actions/runner $version ($arch)"
  download=$(mktemp -d "{RUNNER_CACHE_PATH}/.download.XXXXXX")
  curl -fsSL "https://github.com/actions/runner/releases/download/v$version/actions-runner-linux-$arch-$version.tar.gz" |
    tar -xz -C "$download"
  # Another job may have finished the same download first.
  mv "$download" "$release" 2>/dev/null || rm -rf "$download"
fi
"#
    ))
}

/// Shell lines that copy the downloaded release to a scratch folder and go there.
pub(crate) const COPY_RUNNER: &str = r#"work=$(mktemp -d /tmp/backyard-ci-runner.XXXXXX)
cp -a "$release/." "$work"
cd "$work""#;

/// Shell lines with what the runner needs to start in any image.
pub(crate) const RUNNER_ENVIRONMENT: &str = "if ! ldconfig -p 2>/dev/null | grep -q libicu; then
  export DOTNET_SYSTEM_GLOBALIZATION_INVARIANT=1
fi
export RUNNER_ALLOW_RUNASROOT=1";

/// The job container's entry script: install the hook, copy the cached runner release to a
/// scratch folder and start it with the JIT config.
pub fn entry_script(expected: &Expected, runner_version: &str) -> Result<String, RefusedJob> {
    check_runner_version(runner_version)?;
    let install_hook = install_hook(expected);
    let release_location = release_location(runner_version);
    let cache_setup = cache::setup_script();
    Ok(format!(
        r#"set -eu
{install_hook}
{release_location}
{COPY_RUNNER}
{cache_setup}{RUNNER_ENVIRONMENT}
export ACTIONS_RUNNER_HOOK_JOB_STARTED={HOOK_PATH}
# Makes the runner name each step and its newest lines in its own trace, for the live log.
export GITHUB_ACTIONS_RUNNER_TRACE=1
jit="${JIT_CONFIG_ENV}"
unset {JIT_CONFIG_ENV}
exec ./run.sh --jitconfig "$jit"
"#
    ))
}

/// Shell commands that write the job-started hook to [`HOOK_PATH`].
pub fn install_hook(expected: &Expected) -> String {
    let hook = job_started_hook(expected);
    format!(
        r#"mkdir -p "$(dirname {HOOK_PATH})"
cat > {HOOK_PATH} <<'BACKYARD_CI_HOOK'
{hook}BACKYARD_CI_HOOK
chmod 555 {HOOK_PATH}
"#
    )
}

/// How a container mounts the runner cache volume.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CacheAccess {
    /// Only for the download container, which runs nothing but our script.
    ReadWrite,
    /// For job containers: a job runs as root and must not be able to replace the runner that
    /// later jobs start.
    ReadOnly,
    /// For the check of an image that the user wants to add. Nobody knows yet what is in it.
    Unmounted,
}

/// Everything needed to create a job's container.
#[derive(Clone, PartialEq, Eq)]
pub struct ContainerSpec {
    pub name: String,
    pub image: String,
    pub command: Vec<String>,
    pub env: Vec<String>,
    pub labels: HashMap<String, String>,
    pub runner_cache: CacheAccess,
    /// Mounted read-write; they belong to the job's repository.
    pub caches: Vec<CacheVolume>,
}

impl std::fmt::Debug for ContainerSpec {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        // `env` holds the JIT config.
        f.debug_struct("ContainerSpec")
            .field("name", &self.name)
            .field("image", &self.image)
            .field("labels", &self.labels)
            .field("runner_cache", &self.runner_cache)
            .field("caches", &self.caches)
            .finish_non_exhaustive()
    }
}

/// The container that puts the runner release into the cache volume before the job's container
/// starts. It gets neither the JIT config nor the hook.
pub fn download_spec(
    job: &JobAssignment,
    image: &str,
    runner_version: &str,
) -> Result<ContainerSpec, RefusedJob> {
    let script = download_script(runner_version)?;
    Ok(ContainerSpec {
        name: format!("backyard-ci-{}-{}-runner", job.run_id, job.job_id),
        image: image.to_string(),
        command: vec!["/bin/sh".into(), "-c".into(), script],
        env: Vec::new(),
        labels: labels(job),
        runner_cache: CacheAccess::ReadWrite,
        caches: Vec::new(),
    })
}

fn labels(job: &JobAssignment) -> HashMap<String, String> {
    HashMap::from([
        ("dev.backyard-ci.run-id".into(), job.run_id.to_string()),
        (JOB_ID_LABEL.into(), job.job_id.to_string()),
        ("dev.backyard-ci.repository".into(), job.repository.clone()),
    ])
}

/// The container for a job. Only the runner cache volume (read-only) and the repository's own
/// cache volumes are mounted: no Docker socket, no home folder. The work folder volume only
/// with `workspace`.
pub fn container_spec(
    job: &JobAssignment,
    image: &str,
    runner_version: &str,
    workspace: Option<&WorkspaceLease<'_>>,
) -> Result<ContainerSpec, RefusedJob> {
    let jit_config = job.jit_config.as_deref().ok_or(RefusedJob::NoJitConfig)?;
    let expected = Expected::of(job)?;
    let script = entry_script(&expected, runner_version)?;
    Ok(ContainerSpec {
        name: format!("backyard-ci-{}-{}", job.run_id, job.job_id),
        image: image.to_string(),
        command: vec!["/bin/sh".into(), "-c".into(), script],
        env: [format!("{JIT_CONFIG_ENV}={jit_config}")]
            .into_iter()
            .chain(cache::cache_env())
            .collect(),
        labels: labels(job),
        runner_cache: CacheAccess::ReadOnly,
        caches: cache::job_caches(&expected.repository, workspace),
    })
}

#[derive(Debug, thiserror::Error)]
#[error("{0}")]
pub struct ContainerError(pub String);

impl From<bollard::errors::Error> for ContainerError {
    fn from(error: bollard::errors::Error) -> Self {
        Self(error.to_string())
    }
}

/// The engine operations running a job needs.
pub trait Containers: Send + Sync {
    /// Creates the container (removing a leftover one with the same name) and returns its ID.
    fn create(
        &self,
        spec: &ContainerSpec,
    ) -> impl Future<Output = Result<String, ContainerError>> + Send;
    fn start(&self, id: &str) -> impl Future<Output = Result<(), ContainerError>> + Send;
    /// Waits for the container to exit and returns its exit code.
    fn wait(&self, id: &str) -> impl Future<Output = Result<i64, ContainerError>> + Send;
    fn remove(&self, id: &str) -> impl Future<Output = Result<(), ContainerError>> + Send;
}

/// How a job ended, for the worker.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct JobReport {
    pub outcome: JobOutcome,
    pub detail: String,
}

impl JobReport {
    fn not_started(detail: impl std::fmt::Display) -> Self {
        Self {
            outcome: JobOutcome::NotStarted,
            detail: detail.to_string(),
        }
    }
}

/// The engine side of running jobs.
pub struct Engine<'a, I, C, S> {
    pub images: &'a I,
    pub containers: &'a C,
    pub caches: &'a S,
}

/// Runs a job start to finish: makes sure the image is on disk, puts the runner release into
/// the cache, creates the repository's cache volumes, then runs the job's container. Anything
/// that stops the runner from starting is reported as `NotStarted`.
pub async fn execute(
    job: &JobAssignment,
    image: &str,
    runner_version: Result<String, String>,
    workspaces: &WorkspaceLeases,
    engine: Engine<'_, impl ImageStore, impl Containers, impl CacheStore>,
) -> (JobReport, Option<Ensured>) {
    let runner_version = match runner_version {
        Ok(version) => version,
        Err(error) => return (JobReport::not_started(error), None),
    };
    // Held until the job's container is gone.
    let workspace = workspaces.try_lease(&job.repository);
    let specs = download_spec(job, image, &runner_version).and_then(|download| {
        let spec = container_spec(job, image, &runner_version, workspace.as_ref())?;
        Ok((download, spec))
    });
    let (download, spec) = match specs {
        Ok(specs) => specs,
        Err(refused) => {
            return (
                JobReport::not_started(format!("refused the job: {refused}")),
                None,
            )
        }
    };
    let ensured = match ensure(engine.images, image, &|_| {}).await {
        Ok(ensured) => ensured,
        Err(error) => {
            return (
                JobReport::not_started(format!("could not pull {image}: {error}")),
                None,
            )
        }
    };
    let downloaded = run_job(engine.containers, &download).await;
    if downloaded.outcome != JobOutcome::Succeeded {
        return (
            JobReport::not_started(format!(
                "could not download actions/runner {runner_version}: {}",
                downloaded.detail
            )),
            Some(ensured),
        );
    }
    for volume in &spec.caches {
        if let Err(error) = engine.caches.create(volume).await {
            return (
                JobReport::not_started(format!("could not create {}: {error}", volume.name)),
                Some(ensured),
            );
        }
    }
    (run_job(engine.containers, &spec).await, Some(ensured))
}

/// Runs the job's container to the end and removes it. The image must already be on disk.
pub async fn run_job(containers: &impl Containers, spec: &ContainerSpec) -> JobReport {
    let id = match containers.create(spec).await {
        Ok(id) => id,
        Err(error) => {
            return JobReport::not_started(format!("could not create the container: {error}"))
        }
    };
    let report = match containers.start(&id).await {
        Err(error) => JobReport::not_started(format!("could not start the container: {error}")),
        Ok(()) => match containers.wait(&id).await {
            Ok(0) => JobReport {
                outcome: JobOutcome::Succeeded,
                detail: "runner exited with 0".into(),
            },
            Ok(code) => JobReport {
                outcome: JobOutcome::Failed,
                detail: format!("runner exited with {code}"),
            },
            Err(error) => JobReport {
                outcome: JobOutcome::Failed,
                detail: format!("lost the container: {error}"),
            },
        },
    };
    remove_container(containers, &id, spec).await;
    report
}

/// If this fails, the container stays until the next one with its name.
pub(crate) async fn remove_container(containers: &impl Containers, id: &str, spec: &ContainerSpec) {
    if let Err(error) = containers.remove(id).await {
        app_log::error(format_args!(
            "could not remove container {}: {error}",
            spec.name
        ));
    }
}

/// Job containers on a Docker-compatible engine.
pub struct DockerContainers {
    docker: Docker,
    runner_volume: String,
}

impl DockerContainers {
    pub fn new(docker: Docker) -> Self {
        Self {
            docker,
            runner_volume: RUNNER_CACHE_VOLUME.into(),
        }
    }

    /// Takes another volume for the runner than [`RUNNER_CACHE_VOLUME`]. Tests with a real engine do,
    /// because that one belongs to the app that may be installed on the same machine.
    pub fn with_runner_volume(self, name: &str) -> Self {
        Self {
            runner_volume: name.into(),
            ..self
        }
    }

    async fn remove_by_name(&self, name: &str) -> Result<(), ContainerError> {
        match self
            .docker
            .remove_container(
                name,
                Some(RemoveContainerOptions {
                    force: true,
                    // The volumes without a name, which an image can ask for. Nobody else would
                    // remove them.
                    v: true,
                    ..Default::default()
                }),
            )
            .await
        {
            Ok(())
            | Err(bollard::errors::Error::DockerResponseServerError {
                status_code: 404, ..
            }) => Ok(()),
            Err(error) => Err(error.into()),
        }
    }
}

fn mounts(spec: &ContainerSpec, runner_volume: &str) -> Vec<Mount> {
    let volume = |source: &str, target: &str, read_only: bool| Mount {
        typ: Some(MountType::VOLUME),
        source: Some(source.into()),
        target: Some(target.into()),
        read_only: Some(read_only),
        ..Default::default()
    };
    let runner = |read_only| volume(runner_volume, RUNNER_CACHE_PATH, read_only);
    let runner = match spec.runner_cache {
        CacheAccess::ReadWrite => Some(runner(false)),
        CacheAccess::ReadOnly => Some(runner(true)),
        CacheAccess::Unmounted => None,
    };
    let caches = spec.caches.iter();
    let caches = caches.map(|cache| volume(&cache.name, cache.kind.path(), false));
    runner.into_iter().chain(caches).collect()
}

impl Containers for DockerContainers {
    async fn create(&self, spec: &ContainerSpec) -> Result<String, ContainerError> {
        // A crash may have left the container of an earlier attempt of this job behind.
        self.remove_by_name(&spec.name).await?;
        let body = ContainerCreateBody {
            image: Some(spec.image.clone()),
            cmd: Some(spec.command.clone()),
            entrypoint: Some(Vec::new()),
            env: Some(spec.env.clone()),
            labels: Some(spec.labels.clone()),
            host_config: Some(HostConfig {
                mounts: Some(mounts(spec, &self.runner_volume)),
                init: Some(true),
                ..Default::default()
            }),
            ..Default::default()
        };
        let created = self
            .docker
            .create_container(
                Some(CreateContainerOptions {
                    name: Some(spec.name.clone()),
                    ..Default::default()
                }),
                body,
            )
            .await?;
        Ok(created.id)
    }

    async fn start(&self, id: &str) -> Result<(), ContainerError> {
        self.docker
            .start_container(id, None::<StartContainerOptions>)
            .await?;
        Ok(())
    }

    async fn wait(&self, id: &str) -> Result<i64, ContainerError> {
        let mut waits = self.docker.wait_container(id, None::<WaitContainerOptions>);
        match waits.next().await {
            Some(Ok(response)) => Ok(response.status_code),
            // bollard reports a non-zero exit as an error carrying the code.
            Some(Err(bollard::errors::Error::DockerContainerWaitError { code, .. })) => Ok(code),
            Some(Err(error)) => Err(error.into()),
            None => Err(ContainerError("the engine stopped reporting".into())),
        }
    }

    async fn remove(&self, id: &str) -> Result<(), ContainerError> {
        self.remove_by_name(id).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::connection::JobDetails;
    use crate::registry_login::RegistryLogin;
    use std::collections::BTreeMap;
    use std::process::Command;
    use std::sync::Mutex;

    fn job() -> JobAssignment {
        JobAssignment {
            run_id: 42,
            job_id: 9001,
            repository: "octo/repo".into(),
            triggering_actor: Some("OctoCat".into()),
            labels: vec!["backyard-42".into()],
            image: None,
            jit_config: Some("jit-secret".into()),
            details: JobDetails::default(),
        }
    }

    fn expected() -> Expected {
        Expected::of(&job()).unwrap()
    }

    /// Runs the hook with `sh` and the given job environment; returns (exit code, stderr).
    fn run_hook(env: &[(&str, &str)]) -> (i32, String) {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("hook.sh");
        std::fs::write(&path, job_started_hook(&expected())).unwrap();
        let output = Command::new("sh")
            .arg(&path)
            .env_clear()
            .env("PATH", std::env::var("PATH").unwrap())
            .envs(env.iter().copied())
            .output()
            .unwrap();
        (
            output.status.code().unwrap(),
            String::from_utf8(output.stderr).unwrap(),
        )
    }

    const APPROVED: [(&str, &str); 3] = [
        ("GITHUB_RUN_ID", "42"),
        ("GITHUB_REPOSITORY", "octo/repo"),
        ("GITHUB_TRIGGERING_ACTOR", "octocat"),
    ];

    fn with(name: &str, value: &str) -> Vec<(&'static str, String)> {
        APPROVED
            .iter()
            .map(|(k, v)| {
                (
                    *k,
                    if *k == name {
                        value.to_string()
                    } else {
                        v.to_string()
                    },
                )
            })
            .collect()
    }

    fn run_hook_with(name: &str, value: &str) -> (i32, String) {
        let env = with(name, value);
        let env: Vec<(&str, &str)> = env.iter().map(|(k, v)| (*k, v.as_str())).collect();
        run_hook(&env)
    }

    #[test]
    fn hook_lets_the_approved_job_run() {
        assert_eq!(run_hook(&APPROVED).0, 0);
    }

    #[test]
    fn hook_compares_repository_and_login_case_insensitively() {
        assert_eq!(run_hook_with("GITHUB_REPOSITORY", "Octo/Repo").0, 0);
        assert_eq!(run_hook_with("GITHUB_TRIGGERING_ACTOR", "OCTOCAT").0, 0);
    }

    #[test]
    fn hook_fails_a_job_of_another_run() {
        let (code, stderr) = run_hook_with("GITHUB_RUN_ID", "43");

        assert_eq!(code, 1);
        assert!(
            stderr.contains("run ID 43 is not the approved run 42"),
            "{stderr}"
        );
    }

    #[test]
    fn hook_fails_a_job_of_another_repository() {
        let (code, stderr) = run_hook_with("GITHUB_REPOSITORY", "octo/other");

        assert_eq!(code, 1);
        assert!(
            stderr.contains("repository octo/other is not octo/repo"),
            "{stderr}"
        );
    }

    #[test]
    fn hook_fails_a_run_someone_else_triggered() {
        let (code, stderr) = run_hook_with("GITHUB_TRIGGERING_ACTOR", "mallory");

        assert_eq!(code, 1);
        assert!(
            stderr.contains("triggered by mallory, not octocat"),
            "{stderr}"
        );
    }

    #[test]
    fn hook_fails_when_the_job_environment_is_missing() {
        assert_eq!(run_hook(&[]).0, 1);
    }

    #[test]
    fn refuses_jobs_it_cannot_check() {
        let refused = |change: fn(&mut JobAssignment)| {
            let mut job = job();
            change(&mut job);
            container_spec(&job, "img", "2.330.0", None).unwrap_err()
        };

        assert_eq!(
            refused(|j| j.triggering_actor = None),
            RefusedJob::NoTriggeringActor
        );
        assert_eq!(refused(|j| j.jit_config = None), RefusedJob::NoJitConfig);
        assert!(matches!(
            refused(|j| j.repository = "octo/repo';rm -rf /'".into()),
            RefusedJob::BadRepository(_)
        ));
        assert!(matches!(
            refused(|j| j.triggering_actor = Some("x' || true '".into())),
            RefusedJob::BadLogin(_)
        ));
        assert_eq!(
            container_spec(&job(), "img", "2.330.0; rm", None).unwrap_err(),
            RefusedJob::BadRunnerVersion("2.330.0; rm".into())
        );
    }

    #[test]
    fn accepts_bot_logins() {
        let mut job = job();
        job.triggering_actor = Some("dependabot[bot]".into());

        assert!(Expected::of(&job).is_ok());
    }

    #[test]
    fn builds_a_container_that_runs_the_runner_with_the_hook() {
        let spec = container_spec(
            &job(),
            "ghcr.io/catthehacker/ubuntu:act-24.04",
            "2.330.0",
            None,
        )
        .unwrap();

        assert_eq!(spec.name, "backyard-ci-42-9001");
        assert_eq!(spec.image, "ghcr.io/catthehacker/ubuntu:act-24.04");
        assert_eq!(spec.command[..2], ["/bin/sh".to_string(), "-c".to_string()]);
        let script = &spec.command[2];
        assert!(script
            .contains("export ACTIONS_RUNNER_HOOK_JOB_STARTED=/tmp/backyard-ci/job-started.sh"));
        assert!(script.contains("export GITHUB_ACTIONS_RUNNER_TRACE=1"));
        assert!(script.contains("version=2.330.0"));
        assert!(script.contains("exec ./run.sh --jitconfig \"$jit\""));
        assert!(script.contains(&job_started_hook(&expected())));
        assert_eq!(spec.env[0], "BACKYARD_CI_JIT_CONFIG=jit-secret");
        assert_eq!(spec.labels["dev.backyard-ci.run-id"], "42");
    }

    #[test]
    fn job_containers_use_the_caches_of_their_repository() {
        let leases = WorkspaceLeases::default();
        let lease = leases.try_lease("octo/repo");

        let spec = container_spec(&job(), "img", "2.330.0", lease.as_ref()).unwrap();

        assert_eq!(spec.caches, cache::job_caches("octo/repo", lease.as_ref()));
        assert_eq!(spec.caches.len(), 3);
        for variable in cache::cache_env() {
            assert!(spec.env.contains(&variable), "{variable}");
        }
        let script = &spec.command[2];
        let setup = script.find(&cache::setup_script()).unwrap();
        assert!(setup > script.find("cd \"$work\"").unwrap());
        assert!(setup < script.find("exec ./run.sh").unwrap());
    }

    #[test]
    fn the_runner_download_gets_no_caches() {
        assert!(download_spec(&job(), "img", "2.330.0")
            .unwrap()
            .caches
            .is_empty());
    }

    #[test]
    fn mounts_the_runner_cache_read_only_and_the_repository_caches_read_write() {
        let leases = WorkspaceLeases::default();
        let lease = leases.try_lease("octo/repo");
        let spec = container_spec(&job(), "img", "2.330.0", lease.as_ref()).unwrap();

        let mounts: Vec<_> = mounts(&spec, RUNNER_CACHE_VOLUME)
            .into_iter()
            .map(|m| (m.source.unwrap(), m.target.unwrap(), m.read_only.unwrap()))
            .collect();

        assert_eq!(
            mounts,
            [
                (RUNNER_CACHE_VOLUME.into(), RUNNER_CACHE_PATH.into(), true),
                (
                    "backyard-ci-cache-octo--repo-tools".into(),
                    "/opt/hostedtoolcache".into(),
                    false
                ),
                (
                    "backyard-ci-cache-octo--repo-packages".into(),
                    "/opt/backyard-ci/cache".into(),
                    false
                ),
                (
                    "backyard-ci-cache-octo--repo-workspace".into(),
                    "/opt/backyard-ci/work".into(),
                    false
                ),
            ]
        );
    }

    #[test]
    fn mounts_nothing_for_an_image_that_nobody_knows() {
        let mut spec = download_spec(&job(), "img", "2.330.0").unwrap();
        spec.runner_cache = CacheAccess::Unmounted;

        assert_eq!(mounts(&spec, RUNNER_CACHE_VOLUME), []);
    }

    #[test]
    fn downloads_the_runner_in_a_container_of_its_own() {
        let download = download_spec(&job(), "img", "2.330.0").unwrap();

        assert_eq!(download.name, "backyard-ci-42-9001-runner");
        assert_eq!(download.runner_cache, CacheAccess::ReadWrite);
        assert!(download.env.is_empty());
        let script = &download.command[2];
        assert!(script.contains("actions-runner-linux-$arch-$version.tar.gz"));
        assert!(script.contains("version=2.330.0"));
        assert!(!script.contains("jitconfig"));
        assert!(Command::new("sh")
            .args(["-n", "-c", script])
            .status()
            .unwrap()
            .success());
        assert_eq!(
            download_spec(&job(), "img", "2.330.0; rm").unwrap_err(),
            RefusedJob::BadRunnerVersion("2.330.0; rm".into())
        );
    }

    /// A job runs as root in its container; with write access to the shared runner cache it
    /// could replace the runner every later job (of any repository) starts.
    #[test]
    fn job_containers_cannot_write_the_runner_cache() {
        let spec = spec();

        assert_eq!(spec.runner_cache, CacheAccess::ReadOnly);
        assert!(!spec.command[2].contains("curl"));
    }

    #[test]
    fn keeps_the_jit_config_out_of_the_script_and_logs() {
        let spec = container_spec(&job(), "img", "2.330.0", None).unwrap();

        assert!(!spec.command[2].contains("jit-secret"));
        assert!(spec.command[2].contains("unset BACKYARD_CI_JIT_CONFIG"));
        assert!(!format!("{spec:?}").contains("jit-secret"));
    }

    #[test]
    fn entry_script_is_valid_shell() {
        let spec = container_spec(&job(), "img", "2.330.0", None).unwrap();

        let status = Command::new("sh")
            .args(["-n", "-c", &spec.command[2]])
            .status()
            .unwrap();

        assert!(status.success());
    }

    /// Records calls; `wait` returns `exit_code`.
    #[derive(Default)]
    struct FakeContainers {
        calls: Mutex<Vec<String>>,
        exit_code: i64,
        fail_create: bool,
        fail_start: bool,
    }

    impl FakeContainers {
        fn record(&self, call: String) {
            self.calls.lock().unwrap().push(call);
        }
        fn calls(&self) -> Vec<String> {
            self.calls.lock().unwrap().clone()
        }
    }

    impl Containers for FakeContainers {
        async fn create(&self, spec: &ContainerSpec) -> Result<String, ContainerError> {
            self.record(format!("create {}", spec.name));
            if self.fail_create {
                return Err(ContainerError("no such image".into()));
            }
            Ok("c1".into())
        }
        async fn start(&self, id: &str) -> Result<(), ContainerError> {
            self.record(format!("start {id}"));
            if self.fail_start {
                return Err(ContainerError("port in use".into()));
            }
            Ok(())
        }
        async fn wait(&self, id: &str) -> Result<i64, ContainerError> {
            self.record(format!("wait {id}"));
            Ok(self.exit_code)
        }
        async fn remove(&self, id: &str) -> Result<(), ContainerError> {
            self.record(format!("remove {id}"));
            Ok(())
        }
    }

    /// Accepts every volume.
    struct NoopCaches;

    impl CacheStore for NoopCaches {
        async fn create(&self, _volume: &CacheVolume) -> Result<(), cache::CacheError> {
            Ok(())
        }
        async fn list(&self) -> Result<Vec<cache::CacheUsage>, cache::CacheError> {
            Ok(Vec::new())
        }
        async fn remove(&self, _name: &str) -> Result<cache::VolumeRemoval, cache::CacheError> {
            Ok(cache::VolumeRemoval::Removed)
        }
    }

    /// Records the volumes it creates, or fails.
    #[derive(Default)]
    struct FakeCaches {
        created: Mutex<Vec<String>>,
        fail: bool,
    }

    impl CacheStore for FakeCaches {
        async fn create(&self, volume: &CacheVolume) -> Result<(), cache::CacheError> {
            if self.fail {
                return Err(cache::CacheError("disk full".into()));
            }
            self.created.lock().unwrap().push(volume.name.clone());
            Ok(())
        }
        async fn list(&self) -> Result<Vec<cache::CacheUsage>, cache::CacheError> {
            unreachable!()
        }
        async fn remove(&self, _name: &str) -> Result<cache::VolumeRemoval, cache::CacheError> {
            unreachable!()
        }
    }

    fn engine<'a>(
        images: &'a FakeImages,
        containers: &'a FakeContainers,
    ) -> Engine<'a, FakeImages, FakeContainers, NoopCaches> {
        Engine {
            images,
            containers,
            caches: &NoopCaches,
        }
    }

    fn spec() -> ContainerSpec {
        container_spec(&job(), "img", "2.330.0", None).unwrap()
    }

    #[tokio::test]
    async fn runs_the_container_to_the_end_and_removes_it() {
        let containers = FakeContainers::default();

        let report = run_job(&containers, &spec()).await;

        assert_eq!(report.outcome, JobOutcome::Succeeded);
        assert_eq!(
            containers.calls(),
            [
                "create backyard-ci-42-9001",
                "start c1",
                "wait c1",
                "remove c1"
            ]
        );
    }

    #[tokio::test]
    async fn reports_a_failed_runner() {
        let containers = FakeContainers {
            exit_code: 1,
            ..Default::default()
        };

        let report = run_job(&containers, &spec()).await;

        assert_eq!(report.outcome, JobOutcome::Failed);
        assert_eq!(report.detail, "runner exited with 1");
        assert_eq!(containers.calls().last().unwrap(), "remove c1");
    }

    #[tokio::test]
    async fn reports_a_container_that_never_started() {
        let create_fails = FakeContainers {
            fail_create: true,
            ..Default::default()
        };
        let start_fails = FakeContainers {
            fail_start: true,
            ..Default::default()
        };

        assert_eq!(
            run_job(&create_fails, &spec()).await.outcome,
            JobOutcome::NotStarted
        );
        let report = run_job(&start_fails, &spec()).await;
        assert_eq!(report.outcome, JobOutcome::NotStarted);
        assert_eq!(start_fails.calls().last().unwrap(), "remove c1");
    }

    /// Knows no images; pulls succeed unless the image starts with "missing".
    #[derive(Default)]
    struct FakeImages {
        pulled: Mutex<Vec<String>>,
    }

    impl ImageStore for FakeImages {
        async fn id(&self, _reference: &str) -> Result<Option<String>, crate::images::ImageError> {
            Ok(None)
        }
        async fn sizes(&self) -> Result<BTreeMap<String, u64>, crate::images::ImageError> {
            Ok(BTreeMap::new())
        }
        async fn pull(
            &self,
            reference: &str,
            _: Option<&RegistryLogin>,
            _: &crate::image_download::OnProgress<'_>,
        ) -> Result<(), crate::images::ImageError> {
            if reference.starts_with("missing") {
                return Err(crate::images::ImageError::from(
                    bollard::errors::Error::DockerResponseServerError {
                        status_code: 404,
                        message: "manifest unknown".into(),
                    },
                ));
            }
            self.pulled.lock().unwrap().push(reference.into());
            Ok(())
        }
        async fn remove(
            &self,
            _reference: &str,
        ) -> Result<crate::images::Removal, crate::images::ImageError> {
            unreachable!("jobs never remove images")
        }
        async fn containers_of(
            &self,
            _id: &str,
        ) -> Result<Vec<crate::images::ImageContainer>, crate::images::ImageError> {
            unreachable!("only a removal asks for them")
        }
    }

    #[tokio::test]
    async fn executes_a_job_with_its_image() {
        let (images, containers) = (FakeImages::default(), FakeContainers::default());

        let (report, ensured) = execute(
            &job(),
            "node:22",
            Ok("2.330.0".into()),
            &WorkspaceLeases::default(),
            engine(&images, &containers),
        )
        .await;

        assert_eq!(report.outcome, JobOutcome::Succeeded);
        assert_eq!(ensured, Some(Ensured::Pulled));
        assert_eq!(*images.pulled.lock().unwrap(), ["node:22"]);
        assert_eq!(
            containers.calls(),
            [
                "create backyard-ci-42-9001-runner",
                "start c1",
                "wait c1",
                "remove c1",
                "create backyard-ci-42-9001",
                "start c1",
                "wait c1",
                "remove c1"
            ]
        );
    }

    #[tokio::test]
    async fn creates_the_cache_volumes_and_frees_the_work_folder_afterwards() {
        let (images, containers, caches) = (
            FakeImages::default(),
            FakeContainers::default(),
            FakeCaches::default(),
        );
        let leases = WorkspaceLeases::default();

        let (report, _) = execute(
            &job(),
            "node:22",
            Ok("2.330.0".into()),
            &leases,
            Engine {
                images: &images,
                containers: &containers,
                caches: &caches,
            },
        )
        .await;

        assert_eq!(report.outcome, JobOutcome::Succeeded);
        assert_eq!(
            *caches.created.lock().unwrap(),
            [
                "backyard-ci-cache-octo--repo-tools",
                "backyard-ci-cache-octo--repo-packages",
                "backyard-ci-cache-octo--repo-workspace"
            ]
        );
        assert!(leases.try_lease("octo/repo").is_some());
    }

    #[tokio::test]
    async fn a_second_job_of_the_repository_runs_without_the_work_folder() {
        let (images, containers, caches) = (
            FakeImages::default(),
            FakeContainers::default(),
            FakeCaches::default(),
        );
        let leases = WorkspaceLeases::default();
        let _running = leases.try_lease("octo/repo");

        execute(
            &job(),
            "node:22",
            Ok("2.330.0".into()),
            &leases,
            Engine {
                images: &images,
                containers: &containers,
                caches: &caches,
            },
        )
        .await;

        assert!(!caches
            .created
            .lock()
            .unwrap()
            .iter()
            .any(|name| name.ends_with("-workspace")));
    }

    #[tokio::test]
    async fn a_cache_volume_that_cannot_be_created_stops_the_job() {
        let (images, containers) = (FakeImages::default(), FakeContainers::default());
        let caches = FakeCaches {
            fail: true,
            ..Default::default()
        };

        let (report, _) = execute(
            &job(),
            "node:22",
            Ok("2.330.0".into()),
            &WorkspaceLeases::default(),
            Engine {
                images: &images,
                containers: &containers,
                caches: &caches,
            },
        )
        .await;

        assert_eq!(report.outcome, JobOutcome::NotStarted);
        assert_eq!(
            report.detail,
            "could not create backyard-ci-cache-octo--repo-tools: disk full"
        );
        assert!(!containers
            .calls()
            .contains(&"create backyard-ci-42-9001".to_string()));
    }

    #[tokio::test]
    async fn reports_a_failed_runner_download_as_not_started() {
        let containers = FakeContainers {
            exit_code: 6,
            ..Default::default()
        };

        let (report, _) = execute(
            &job(),
            "node:22",
            Ok("2.330.0".into()),
            &WorkspaceLeases::default(),
            engine(&FakeImages::default(), &containers),
        )
        .await;

        assert_eq!(report.outcome, JobOutcome::NotStarted);
        assert_eq!(
            report.detail,
            "could not download actions/runner 2.330.0: runner exited with 6"
        );
        assert!(!containers
            .calls()
            .contains(&"create backyard-ci-42-9001".to_string()));
    }

    #[tokio::test]
    async fn reports_jobs_that_cannot_start() {
        let containers = FakeContainers::default();
        let images = FakeImages::default();

        let pull_failed = execute(
            &job(),
            "missing:1",
            Ok("2.330.0".into()),
            &WorkspaceLeases::default(),
            engine(&images, &containers),
        )
        .await;
        let no_runner = execute(
            &job(),
            "node:22",
            Err("GitHub unreachable".into()),
            &WorkspaceLeases::default(),
            engine(&images, &containers),
        )
        .await;
        let mut unchecked = job();
        unchecked.triggering_actor = None;
        let refused = execute(
            &unchecked,
            "node:22",
            Ok("2.330.0".into()),
            &WorkspaceLeases::default(),
            engine(&images, &containers),
        )
        .await;

        for (report, _) in [&pull_failed, &no_runner, &refused] {
            assert_eq!(report.outcome, JobOutcome::NotStarted);
        }
        assert!(pull_failed.0.detail.starts_with("could not pull missing:1"));
        assert_eq!(no_runner.0.detail, "GitHub unreachable");
        assert!(refused.0.detail.contains("doesn't say who may trigger it"));
        assert!(containers.calls().is_empty());
    }

    /// Makes an image that asks for a volume, as those of databases do. Needs a running engine that
    /// can pull from Docker Hub.
    #[tokio::test]
    #[ignore = "needs a running container engine"]
    async fn real_engine_removes_the_volume_that_an_image_asks_for() {
        use crate::images::DockerImages;
        use bollard::models::ContainerConfig;
        use bollard::query_parameters::{
            CommitContainerOptionsBuilder, InspectContainerOptions, RemoveVolumeOptions,
        };
        // Names that no installed app uses on this engine.
        const NAME: &str = "backyard-ci-test-volume";
        const RUNNER_VOLUME: &str = "backyard-ci-test-volume-runners";
        let socket = crate::real_engine::socket().await;
        let docker = crate::engine::connect(&socket).unwrap();
        let images = DockerImages::new(docker.clone());
        crate::real_engine::image(&images, "busybox:1.36").await;
        let containers = DockerContainers::new(docker.clone()).with_runner_volume(RUNNER_VOLUME);
        let mut spec = download_spec(&job(), "busybox:1.36", "2.330.0").unwrap();
        spec.name = NAME.into();
        let base = containers.create(&spec).await.unwrap();
        let with_volume = CommitContainerOptionsBuilder::default()
            .container(&base)
            .repo(NAME)
            .tag("1")
            .changes("VOLUME /data")
            .build();
        let commit = docker.commit_container(with_volume, ContainerConfig::default());
        commit.await.unwrap();

        // Also takes the place of the container above, as after a crash.
        spec.image = format!("{NAME}:1");
        let id = containers.create(&spec).await.unwrap();
        let inspected = docker.inspect_container(&id, None::<InspectContainerOptions>);
        let mounts = inspected.await.unwrap().mounts.unwrap();
        let volume_at = |target: &str| {
            let mount = mounts.iter();
            let mut mount = mount.filter(|mount| mount.destination.as_deref() == Some(target));
            mount.next().unwrap().name.clone().unwrap()
        };
        let (of_image, of_app) = (volume_at("/data"), volume_at(RUNNER_CACHE_PATH));
        containers.remove(&id).await.unwrap();
        let is_left = [&of_image, &of_app].map(|name| docker.inspect_volume(name));
        let is_left = futures_util::future::join_all(is_left).await;
        let is_left: Vec<_> = is_left.iter().map(Result::is_ok).collect();

        images.remove(&spec.image).await.unwrap();
        for volume in [&of_image, &of_app] {
            let _ = docker
                .remove_volume(volume, None::<RemoveVolumeOptions>)
                .await;
        }
        assert_eq!(of_app, RUNNER_VOLUME);
        assert_eq!(is_left, [false, true]);
    }

    /// Needs a running engine that can pull from Docker Hub.
    #[tokio::test]
    #[ignore = "needs a running container engine"]
    async fn real_engine_job() {
        use crate::images::DockerImages;
        // Names that no installed app uses on this engine.
        const REPOSITORY: &str = "backyard-ci-test/job";
        const RUNNER_VOLUME: &str = "backyard-ci-test-job-runners";
        let socket = crate::real_engine::socket().await;
        let docker = crate::engine::connect(&socket).unwrap();
        crate::real_engine::image(&DockerImages::new(docker.clone()), "busybox:1.36").await;
        let containers = DockerContainers::new(docker.clone()).with_runner_volume(RUNNER_VOLUME);

        // The real entry script up to the runner, then the hook as the runner would call it
        // for a job of another run.
        let job = JobAssignment {
            repository: REPOSITORY.into(),
            ..job()
        };
        let mut spec = container_spec(&job, "busybox:1.36", "2.330.0", None).unwrap();
        spec.name = "backyard-ci-test-job".into();
        spec.command[2] = format!(
            "set -eu\n{}\nGITHUB_RUN_ID=43 GITHUB_REPOSITORY=octo/repo GITHUB_TRIGGERING_ACTOR=octocat {HOOK_PATH}",
            install_hook(&expected())
        );

        // Only the runner cache volume and the repository's caches are mounted.
        let caches = cache::DockerCaches::new(docker.clone());
        for volume in &spec.caches {
            caches.create(volume).await.unwrap();
        }
        let id = containers.create(&spec).await.unwrap();
        let inspected = docker
            .inspect_container(
                &id,
                None::<bollard::query_parameters::InspectContainerOptions>,
            )
            .await
            .unwrap();
        let host = inspected.host_config.unwrap();
        assert_eq!(host.binds.unwrap_or_default(), Vec::<String>::new());
        let mounts = host.mounts.unwrap();
        // The engine reports `read_only: false` as no value.
        let mounted = |mounts: Vec<Mount>| {
            mounts
                .into_iter()
                .map(|m| (m.source, m.target, m.read_only == Some(true)))
                .collect::<Vec<_>>()
        };
        assert_eq!(
            mounted(mounts.clone()),
            mounted(super::mounts(&spec, RUNNER_VOLUME))
        );
        assert_eq!(mounts.len(), 3);
        assert_eq!(mounts[0].source.as_deref(), Some(RUNNER_VOLUME));
        assert_eq!(mounts[0].read_only, Some(true));
        containers.remove(&id).await.unwrap();

        // A job can't change the runner later jobs start.
        let mut poison = spec.clone();
        poison.command[2] = format!("touch {RUNNER_CACHE_PATH}/poison");
        assert_eq!(
            run_job(&containers, &poison).await.outcome,
            JobOutcome::Failed
        );

        let report = run_job(&containers, &spec).await;

        println!("{report:?}");
        assert_eq!(report.outcome, JobOutcome::Failed);
        assert_eq!(report.detail, "runner exited with 1");
        assert!(docker
            .inspect_container(
                &spec.name,
                None::<bollard::query_parameters::InspectContainerOptions>
            )
            .await
            .is_err());

        spec.command[2] = format!(
            "set -eu\n{}\nGITHUB_RUN_ID=42 GITHUB_REPOSITORY=octo/repo GITHUB_TRIGGERING_ACTOR=octocat {HOOK_PATH}",
            install_hook(&expected())
        );
        assert_eq!(
            run_job(&containers, &spec).await.outcome,
            JobOutcome::Succeeded
        );
        for volume in &spec.caches {
            caches.remove(&volume.name).await.unwrap();
        }
        caches.remove(RUNNER_VOLUME).await.unwrap();
    }
}
