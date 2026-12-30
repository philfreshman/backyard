//! Cache volumes that make repeated jobs faster: the tool cache (`actions/setup-*`), package
//! manager caches and the runner's work folder, where `actions/checkout` finds the repository
//! of the previous job and only fetches what changed.
//!
//! Every repository gets its own volumes, so a job can never change what a job of another
//! repository runs. The work folder holds one checkout, so only one job of a repository uses it
//! at a time ([`WorkspaceLeases`]); a second job running at the same time starts with an empty
//! work folder instead.

use crate::cache_dates::CacheDates;
use crate::cache_holds::CacheHolds;
use crate::engine::get_json;
use crate::executor::RUNNER_CACHE_VOLUME;
use bollard::models::{Volume, VolumeCreateRequest};
use bollard::query_parameters::{ListVolumesOptions, RemoveVolumeOptions};
use bollard::Docker;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::sync::Mutex;

/// Volume label naming the [`CacheKind`]; only volumes carrying it are listed and cleared.
pub const KIND_LABEL: &str = "dev.backyard-ci.cache";
/// Volume label naming the repository a cache belongs to.
pub const REPOSITORY_LABEL: &str = "dev.backyard-ci.repository";

/// Where package managers keep their caches inside job containers.
pub const PACKAGES_PATH: &str = "/opt/backyard-ci/cache";
/// The runner's work folder (`_work`) inside job containers.
pub const WORKSPACE_PATH: &str = "/opt/backyard-ci/work";
/// Where `actions/setup-*` install tool versions, as on GitHub-hosted runners.
pub const TOOL_CACHE_PATH: &str = "/opt/hostedtoolcache";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum CacheKind {
    /// `/opt/hostedtoolcache`: Node.js, Python, Go… versions the setup actions download.
    Tools,
    /// npm, pnpm, Yarn, pip, Go, Cargo and Gradle downloads.
    Packages,
    /// The runner's work folder: earlier checkouts and downloaded actions.
    Workspace,
}

impl CacheKind {
    pub const ALL: [CacheKind; 3] = [CacheKind::Tools, CacheKind::Packages, CacheKind::Workspace];

    fn label(self) -> &'static str {
        match self {
            CacheKind::Tools => "tools",
            CacheKind::Packages => "packages",
            CacheKind::Workspace => "workspace",
        }
    }

    fn from_label(label: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|kind| kind.label() == label)
    }

    pub fn path(self) -> &'static str {
        match self {
            CacheKind::Tools => TOOL_CACHE_PATH,
            CacheKind::Packages => PACKAGES_PATH,
            CacheKind::Workspace => WORKSPACE_PATH,
        }
    }

    pub fn group(self) -> CacheGroup {
        match self {
            CacheKind::Tools => CacheGroup::Tools,
            CacheKind::Packages | CacheKind::Workspace => CacheGroup::GitAndPackages,
        }
    }
}

/// How the Settings screen shows and clears caches.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum CacheGroup {
    Tools,
    GitAndPackages,
}

/// A repository's cache volume.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CacheVolume {
    pub name: String,
    pub kind: CacheKind,
    /// `owner/name`, lowercase.
    pub repository: String,
}

impl CacheVolume {
    /// The volume of `repository` (`owner/name`, already checked to hold only the characters
    /// GitHub allows). GitHub names are case-insensitive, so the name is lowercase. The name is
    /// for people; it can collide (`a--b/c` and `a/b--c`), so the labels say whose a volume is
    /// and [`check_owner`] refuses anyone else's.
    pub fn of(repository: &str, kind: CacheKind) -> Self {
        let repository = repository.to_lowercase();
        Self {
            name: format!(
                "backyard-ci-cache-{}-{}",
                repository.replacen('/', "--", 1),
                kind.label()
            ),
            kind,
            repository,
        }
    }

    pub fn labels(&self) -> HashMap<String, String> {
        HashMap::from([
            (KIND_LABEL.into(), self.kind.label().into()),
            (REPOSITORY_LABEL.into(), self.repository.clone()),
        ])
    }
}

/// The names of every volume that a job of `repository` can mount.
pub fn volumes_of_job(repository: &str) -> Vec<String> {
    let own = CacheKind::ALL.map(|kind| CacheVolume::of(repository, kind).name);
    own.into_iter()
        .chain([RUNNER_CACHE_VOLUME.into()])
        .collect()
}

/// Refuses a volume (as the engine returned it, with `labels`) that isn't labelled as
/// `volume`'s repository and kind: it could hold what another repository's job left there.
pub fn check_owner(
    volume: &CacheVolume,
    labels: &HashMap<String, String>,
) -> Result<(), CacheError> {
    if *labels == volume.labels() {
        return Ok(());
    }
    Err(CacheError(format!(
        "volume {} is not the {} cache of {} (it is labelled for {})",
        volume.name,
        volume.kind.label(),
        volume.repository,
        labels
            .get(REPOSITORY_LABEL)
            .map_or("no repository", String::as_str)
    )))
}

/// The cache volumes a job of `repository` mounts: the work folder only with a lease.
pub fn job_caches(repository: &str, workspace: Option<&WorkspaceLease<'_>>) -> Vec<CacheVolume> {
    let mut kinds = vec![CacheKind::Tools, CacheKind::Packages];
    if workspace.is_some() {
        kinds.push(CacheKind::Workspace);
    }
    kinds
        .into_iter()
        .map(|kind| CacheVolume::of(repository, kind))
        .collect()
}

/// Environment that points tools and package managers at the cache volumes.
pub fn cache_env() -> Vec<String> {
    let packages = |dir: &str| format!("{PACKAGES_PATH}/{dir}");
    [
        ("RUNNER_TOOL_CACHE", TOOL_CACHE_PATH.to_string()),
        ("AGENT_TOOLSDIRECTORY", TOOL_CACHE_PATH.to_string()),
        ("npm_config_cache", packages("npm")),
        ("npm_config_store_dir", packages("pnpm-store")),
        ("YARN_CACHE_FOLDER", packages("yarn")),
        ("PIP_CACHE_DIR", packages("pip")),
        ("GOMODCACHE", packages("go/mod")),
        ("GOCACHE", packages("go/build")),
        ("GRADLE_USER_HOME", packages("gradle")),
    ]
    .into_iter()
    .map(|(name, value)| format!("{name}={value}"))
    .collect()
}

/// Shell lines for the job container's entry script, run in the runner's folder: use the work
/// folder volume when the job has it, and keep Cargo's registry and git checkouts in the
/// package cache (Cargo has no setting for those alone). A failure here only costs speed.
pub fn setup_script() -> String {
    format!(
        r#"if [ -d {WORKSPACE_PATH} ]; then
  ln -s {WORKSPACE_PATH} _work
fi
(
  set -e
  cargo_home="${{CARGO_HOME:-${{HOME:-/root}}/.cargo}}"
  for dir in registry git; do
    mkdir -p "$cargo_home" "{PACKAGES_PATH}/cargo/$dir"
    rm -rf "${{cargo_home:?}}/$dir"
    ln -s "{PACKAGES_PATH}/cargo/$dir" "$cargo_home/$dir"
  done
) || echo "backyard-ci: could not share the Cargo cache; this job downloads crates again" >&2
"#
    )
}

/// Which repositories' work folders are in use by a job on this device.
#[derive(Debug, Default)]
pub struct WorkspaceLeases {
    in_use: Mutex<HashSet<String>>,
}

impl WorkspaceLeases {
    /// The work folder of `repository`, unless another job is using it.
    pub fn try_lease(&self, repository: &str) -> Option<WorkspaceLease<'_>> {
        let repository = repository.to_lowercase();
        let free = self.in_use.lock().unwrap().insert(repository.clone());
        // Only build a lease when it's ours: dropping one gives the work folder back.
        free.then(|| WorkspaceLease {
            leases: self,
            repository,
        })
    }
}

/// Gives the work folder back when dropped.
#[derive(Debug)]
pub struct WorkspaceLease<'a> {
    leases: &'a WorkspaceLeases,
    repository: String,
}

impl Drop for WorkspaceLease<'_> {
    fn drop(&mut self) {
        self.leases.in_use.lock().unwrap().remove(&self.repository);
    }
}

#[derive(Debug, thiserror::Error)]
#[error("{0}")]
pub struct CacheError(pub String);

impl From<bollard::errors::Error> for CacheError {
    fn from(error: bollard::errors::Error) -> Self {
        Self(error.to_string())
    }
}

/// What the app itself knows about the cache volumes.
pub struct AppCaches {
    pub holds: CacheHolds,
    pub dates: CacheDates,
}

impl AppCaches {
    pub fn new(dates: CacheDates) -> Self {
        Self {
            holds: CacheHolds::default(),
            dates,
        }
    }
}

/// A cache volume on the engine.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CacheUsage {
    pub name: String,
    pub content: CacheContent,
    /// `None` when the engine doesn't report volume sizes.
    pub size: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CacheContent {
    OfRepository {
        /// `owner/name`, lowercase.
        repository: String,
        kind: CacheKind,
    },
    /// The versions of the runner. The jobs of all repositories share them, and Settings doesn't show
    /// them among the caches.
    Runners,
}

impl CacheContent {
    /// `None` for a volume that isn't one of our caches.
    fn from_labels(labels: &HashMap<String, String>) -> Option<Self> {
        Some(Self::OfRepository {
            kind: CacheKind::from_label(labels.get(KIND_LABEL)?)?,
            repository: labels.get(REPOSITORY_LABEL).cloned().unwrap_or_default(),
        })
    }

    fn group(&self) -> Option<CacheGroup> {
        match self {
            Self::OfRepository { kind, .. } => Some(kind.group()),
            Self::Runners => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum VolumeRemoval {
    Removed,
    /// A running job mounts it.
    InUse,
}

/// The engine operations the cache needs.
pub trait CacheStore: Send + Sync {
    /// Creates the volume with its labels; an existing volume is used only if [`check_owner`]
    /// accepts it.
    fn create(&self, volume: &CacheVolume) -> impl Future<Output = Result<(), CacheError>> + Send;
    /// The volumes carrying [`KIND_LABEL`], and the one with the runner.
    fn list(&self) -> impl Future<Output = Result<Vec<CacheUsage>, CacheError>> + Send;
    /// The same, for whoever doesn't need the sizes. An engine can take long to measure them.
    fn list_unmeasured(&self) -> impl Future<Output = Result<Vec<CacheUsage>, CacheError>> + Send {
        self.list()
    }
    fn remove(&self, name: &str) -> impl Future<Output = Result<VolumeRemoval, CacheError>> + Send;
}

/// Disk use per [`CacheGroup`], for Settings.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GroupSize {
    pub volumes: usize,
    /// Bytes; `None` when the engine doesn't report volume sizes.
    pub size: Option<u64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CacheSizes {
    pub tools: GroupSize,
    pub git_and_packages: GroupSize,
}

pub async fn sizes(store: &impl CacheStore) -> Result<CacheSizes, CacheError> {
    let mut sizes = CacheSizes {
        tools: GroupSize {
            volumes: 0,
            size: Some(0),
        },
        git_and_packages: GroupSize {
            volumes: 0,
            size: Some(0),
        },
    };
    for usage in store.list().await? {
        let group = match usage.content.group() {
            Some(CacheGroup::Tools) => &mut sizes.tools,
            Some(CacheGroup::GitAndPackages) => &mut sizes.git_and_packages,
            None => continue,
        };
        group.volumes += 1;
        group.size = group.size.zip(usage.size).map(|(sum, size)| sum + size);
    }
    Ok(sizes)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Cleared {
    pub removed: usize,
    /// Volumes a job needs; they stay.
    pub in_use: usize,
}

/// Removes the group's volumes that no job is using or about to use.
pub async fn clear(
    store: &impl CacheStore,
    holds: &CacheHolds,
    group: CacheGroup,
) -> Result<Cleared, CacheError> {
    let mut cleared = Cleared::default();
    for usage in store.list().await? {
        if usage.content.group() != Some(group) {
            continue;
        }
        let removal = match holds.begin_removal(&usage.name).await {
            Some(_removing) => store.remove(&usage.name).await?,
            None => VolumeRemoval::InUse,
        };
        match removal {
            VolumeRemoval::Removed => cleared.removed += 1,
            VolumeRemoval::InUse => cleared.in_use += 1,
        }
    }
    Ok(cleared)
}

/// Cache volumes on a Docker-compatible engine.
pub struct DockerCaches {
    docker: Docker,
    /// For volume sizes; see [`DockerCaches::with_sizes_from`].
    socket: Option<String>,
    runner_volume: String,
}

impl DockerCaches {
    pub fn new(docker: Docker) -> Self {
        Self {
            docker,
            socket: None,
            runner_volume: RUNNER_CACHE_VOLUME.into(),
        }
    }

    /// See [`crate::executor::DockerContainers::with_runner_volume`].
    #[cfg(test)]
    fn with_runner_volume(self, name: &str) -> Self {
        Self {
            runner_volume: name.into(),
            ..self
        }
    }

    /// Reads volume sizes from the engine on `socket`. Without it they stay unknown, which saves time
    /// where nobody looks at them: the engine measures every volume for the answer.
    pub fn with_sizes_from(self, socket: &str) -> Self {
        Self {
            socket: Some(socket.into()),
            ..self
        }
    }

    /// Sizes by volume name, without those that the engine doesn't tell.
    async fn volume_sizes(&self) -> HashMap<String, u64> {
        let Some(socket) = &self.socket else {
            return HashMap::new();
        };
        let usage = get_json::<DiskUsage>(socket, "/system/df").await;
        usage.map(DiskUsage::volume_sizes).unwrap_or_default()
    }

    /// `None` for a volume that isn't Backyard's. The engine makes the one with the runner by itself for
    /// the first container, so it has no label.
    fn content(&self, volume: &Volume) -> Option<CacheContent> {
        if volume.name == self.runner_volume {
            return Some(CacheContent::Runners);
        }
        CacheContent::from_labels(&volume.labels)
    }
}

/// The part of the engine's disk usage about volumes. Bollard only reads the place where Docker has it since
/// version 29.
#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct DiskUsage {
    volumes: Option<Vec<MeasuredVolume>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct MeasuredVolume {
    name: String,
    usage_data: Option<VolumeUsageData>,
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct VolumeUsageData {
    /// -1 if the engine couldn't measure it.
    size: Option<i64>,
}

impl DiskUsage {
    fn volume_sizes(self) -> HashMap<String, u64> {
        let volumes = self.volumes.into_iter().flatten();
        volumes
            .filter_map(|volume| {
                let size = volume.usage_data?.size?;
                Some((volume.name, u64::try_from(size).ok()?))
            })
            .collect()
    }
}

impl CacheStore for DockerCaches {
    async fn create(&self, volume: &CacheVolume) -> Result<(), CacheError> {
        let created = self
            .docker
            .create_volume(VolumeCreateRequest {
                name: Some(volume.name.clone()),
                labels: Some(volume.labels()),
                ..Default::default()
            })
            .await?;
        // An existing volume comes back as it is, with its own labels.
        check_owner(volume, &created.labels)
    }

    async fn list(&self) -> Result<Vec<CacheUsage>, CacheError> {
        let mut volumes = self.list_unmeasured().await?;
        let sizes = self.volume_sizes().await;
        for volume in &mut volumes {
            volume.size = sizes.get(&volume.name).copied();
        }
        Ok(volumes)
    }

    async fn list_unmeasured(&self) -> Result<Vec<CacheUsage>, CacheError> {
        let listed = self.docker.list_volumes(None::<ListVolumesOptions>).await?;
        Ok(listed
            .volumes
            .unwrap_or_default()
            .into_iter()
            .filter_map(|volume| {
                Some(CacheUsage {
                    content: self.content(&volume)?,
                    size: None,
                    name: volume.name,
                })
            })
            .collect())
    }

    async fn remove(&self, name: &str) -> Result<VolumeRemoval, CacheError> {
        match self
            .docker
            .remove_volume(name, None::<RemoveVolumeOptions>)
            .await
        {
            Ok(())
            | Err(bollard::errors::Error::DockerResponseServerError {
                status_code: 404, ..
            }) => Ok(VolumeRemoval::Removed),
            Err(bollard::errors::Error::DockerResponseServerError {
                status_code: 409, ..
            }) => Ok(VolumeRemoval::InUse),
            Err(error) => Err(error.into()),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::Command;

    /// The engine hands back an existing volume of the same name as it is. Names can collide
    /// (`a--b/c` and `a/b--c`), and anything else on the engine can create a volume with that
    /// name, so a job only gets a volume labelled for its own repository and kind.
    #[test]
    fn only_uses_an_existing_volume_labelled_for_the_same_repository() {
        let volume = CacheVolume::of("a/b--c", CacheKind::Packages);

        assert!(check_owner(&volume, &volume.labels()).is_ok());
        let other = CacheVolume::of("a--b/c", CacheKind::Packages);
        assert_eq!(other.name, volume.name);
        let error = check_owner(&volume, &other.labels()).unwrap_err();
        assert!(error.0.contains("a--b/c"), "{error}");
        assert!(check_owner(&volume, &HashMap::new()).is_err());
        let tools = CacheVolume::of("a/b--c", CacheKind::Tools);
        assert!(check_owner(&volume, &tools.labels()).is_err());
    }

    #[test]
    fn names_volumes_per_repository_and_kind() {
        let volume = CacheVolume::of("Octo-Org/My.Repo", CacheKind::Tools);

        assert_eq!(volume.name, "backyard-ci-cache-octo-org--my.repo-tools");
        assert_eq!(volume.repository, "octo-org/my.repo");
        assert_eq!(volume.labels()[KIND_LABEL], "tools");
        assert_eq!(volume.labels()[REPOSITORY_LABEL], "octo-org/my.repo");
    }

    #[test]
    fn no_two_repositories_share_a_volume() {
        let name = |repository| CacheVolume::of(repository, CacheKind::Packages).name;

        assert_ne!(name("a-b/c"), name("a/b-c"));
        assert_ne!(name("a/b--c"), name("a-b/c"));
        assert_eq!(name("Octo/Repo"), name("octo/repo"));
    }

    #[test]
    fn volume_names_are_valid_for_docker() {
        let name = CacheVolume::of("octo/.github", CacheKind::Workspace).name;

        assert!(name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"_.-".contains(&b)));
    }

    #[test]
    fn a_job_mounts_the_work_folder_only_with_a_lease() {
        let leases = WorkspaceLeases::default();
        let lease = leases.try_lease("octo/repo");

        let kinds = |caches: Vec<CacheVolume>| caches.iter().map(|c| c.kind).collect::<Vec<_>>();

        assert_eq!(
            kinds(job_caches("octo/repo", lease.as_ref())),
            [CacheKind::Tools, CacheKind::Packages, CacheKind::Workspace]
        );
        assert_eq!(
            kinds(job_caches("octo/repo", None)),
            [CacheKind::Tools, CacheKind::Packages]
        );
    }

    #[test]
    fn one_job_per_repository_uses_the_work_folder() {
        let leases = WorkspaceLeases::default();

        let first = leases.try_lease("octo/repo");
        assert!(first.is_some());
        assert!(leases.try_lease("Octo/Repo").is_none());
        assert!(leases.try_lease("octo/other").is_some());

        drop(first);
        assert!(leases.try_lease("octo/repo").is_some());
    }

    #[test]
    fn points_tools_and_package_managers_at_the_caches() {
        let env = cache_env();

        for expected in [
            "RUNNER_TOOL_CACHE=/opt/hostedtoolcache",
            "AGENT_TOOLSDIRECTORY=/opt/hostedtoolcache",
            "npm_config_cache=/opt/backyard-ci/cache/npm",
            "npm_config_store_dir=/opt/backyard-ci/cache/pnpm-store",
            "PIP_CACHE_DIR=/opt/backyard-ci/cache/pip",
            "GOMODCACHE=/opt/backyard-ci/cache/go/mod",
        ] {
            assert!(env.contains(&expected.to_string()), "{expected}");
        }
    }

    /// Runs the setup script in a scratch folder standing in for the runner's folder, with the
    /// cache paths replaced by folders under it.
    fn run_setup(workspace: bool, cargo_home: &std::path::Path) -> (std::path::PathBuf, String) {
        let root = tempfile::tempdir().unwrap().keep();
        let runner = root.join("runner");
        std::fs::create_dir_all(&runner).unwrap();
        let script = setup_script()
            .replace(WORKSPACE_PATH, &root.join("work").to_string_lossy())
            .replace(PACKAGES_PATH, &root.join("cache").to_string_lossy());
        if workspace {
            std::fs::create_dir(root.join("work")).unwrap();
        }
        let output = Command::new("sh")
            .args(["-eu", "-c", &script])
            .current_dir(&runner)
            .env("CARGO_HOME", cargo_home)
            .output()
            .unwrap();
        assert!(output.status.success());
        (root, String::from_utf8(output.stderr).unwrap())
    }

    // Unix only: the script runs in a Linux container, and links work differently on Windows.
    #[cfg(unix)]
    #[test]
    fn setup_links_the_work_folder_when_the_job_has_it() {
        let cargo = tempfile::tempdir().unwrap();

        let (with, _) = run_setup(true, cargo.path());
        let (without, _) = run_setup(false, cargo.path());

        assert_eq!(
            std::fs::read_link(with.join("runner/_work")).unwrap(),
            with.join("work")
        );
        assert!(!without.join("runner/_work").exists());
    }

    #[cfg(unix)]
    #[test]
    fn setup_keeps_the_cargo_registry_in_the_package_cache() {
        let cargo = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(cargo.path().join("registry/index")).unwrap();

        let (root, stderr) = run_setup(false, cargo.path());

        assert_eq!(stderr, "");
        for dir in ["registry", "git"] {
            assert_eq!(
                std::fs::read_link(cargo.path().join(dir)).unwrap(),
                root.join("cache/cargo").join(dir)
            );
        }
    }

    #[test]
    fn setup_goes_on_when_the_cargo_cache_cannot_be_shared() {
        let (_, stderr) = run_setup(false, std::path::Path::new("/proc/no-cargo-here"));

        assert!(
            stderr.contains("could not share the Cargo cache"),
            "{stderr}"
        );
    }

    #[derive(Default)]
    struct FakeStore {
        volumes: Mutex<Vec<CacheUsage>>,
        in_use: Vec<String>,
    }

    fn usage(name: &str, kind: CacheKind, size: Option<u64>) -> CacheUsage {
        CacheUsage {
            name: name.to_string(),
            content: CacheContent::OfRepository {
                repository: "octo/repo".into(),
                kind,
            },
            size,
        }
    }

    impl FakeStore {
        /// Beside the `volumes`, the engine always has the one with the runner.
        fn with(volumes: &[(&str, CacheKind, Option<u64>)]) -> Self {
            let volumes = volumes.iter();
            let caches = volumes.map(|(name, kind, size)| usage(name, *kind, *size));
            let runners = CacheUsage {
                name: "runners".into(),
                content: CacheContent::Runners,
                size: None,
            };
            Self {
                volumes: Mutex::new(caches.chain([runners]).collect()),
                in_use: Vec::new(),
            }
        }
        fn names(&self) -> Vec<String> {
            let volumes = self.volumes.lock().unwrap();
            volumes.iter().map(|v| v.name.clone()).collect()
        }
    }

    impl CacheStore for FakeStore {
        async fn create(&self, _volume: &CacheVolume) -> Result<(), CacheError> {
            unreachable!()
        }
        async fn list(&self) -> Result<Vec<CacheUsage>, CacheError> {
            Ok(self.volumes.lock().unwrap().clone())
        }
        async fn remove(&self, name: &str) -> Result<VolumeRemoval, CacheError> {
            if self.in_use.iter().any(|n| n == name) {
                return Ok(VolumeRemoval::InUse);
            }
            self.volumes.lock().unwrap().retain(|v| v.name != name);
            Ok(VolumeRemoval::Removed)
        }
    }

    #[tokio::test]
    async fn sums_sizes_per_group() {
        let store = FakeStore::with(&[
            ("a-tools", CacheKind::Tools, Some(100)),
            ("b-tools", CacheKind::Tools, Some(50)),
            ("a-packages", CacheKind::Packages, Some(7)),
            ("a-workspace", CacheKind::Workspace, Some(3)),
        ]);

        let sizes = sizes(&store).await.unwrap();

        assert_eq!(
            sizes.tools,
            GroupSize {
                volumes: 2,
                size: Some(150)
            }
        );
        assert_eq!(
            sizes.git_and_packages,
            GroupSize {
                volumes: 2,
                size: Some(10)
            }
        );
    }

    #[tokio::test]
    async fn a_size_the_engine_doesnt_report_makes_the_group_size_unknown() {
        let store = FakeStore::with(&[
            ("a-tools", CacheKind::Tools, Some(100)),
            ("b-tools", CacheKind::Tools, None),
        ]);

        let sizes = sizes(&store).await.unwrap();

        assert_eq!(sizes.tools.size, None);
        assert_eq!(sizes.git_and_packages.size, Some(0));
    }

    #[tokio::test]
    async fn clears_one_group_and_keeps_volumes_in_use() {
        let mut store = FakeStore::with(&[
            ("a-tools", CacheKind::Tools, Some(1)),
            ("a-packages", CacheKind::Packages, Some(1)),
            ("a-workspace", CacheKind::Workspace, Some(1)),
            ("b-workspace", CacheKind::Workspace, Some(1)),
        ]);
        store.in_use = vec!["b-workspace".into()];
        let holds = CacheHolds::default();

        let cleared = clear(&store, &holds, CacheGroup::GitAndPackages);
        let cleared = cleared.await.unwrap();

        assert_eq!(
            cleared,
            Cleared {
                removed: 2,
                in_use: 1
            }
        );
        assert_eq!(store.names(), ["a-tools", "b-workspace", "runners"]);
    }

    #[tokio::test]
    async fn clear_leaves_the_runner_volume() {
        let store = FakeStore::with(&[]);
        let holds = CacheHolds::default();

        for group in [CacheGroup::Tools, CacheGroup::GitAndPackages] {
            clear(&store, &holds, group).await.unwrap();
        }

        assert_eq!(store.names(), ["runners"]);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_volume_without_our_label_is_not_listed() {
        let answer = r#"{"Volumes": [
            {"Name": "backyard-ci-cache-octo--repo-tools", "Driver": "local", "Mountpoint": "/v",
             "Scope": "local", "Options": {}, "Labels": {
                "dev.backyard-ci.cache": "tools", "dev.backyard-ci.repository": "octo/repo"}},
            {"Name": "backyard-ci-cache-octo--repo-packages", "Driver": "local", "Mountpoint": "/v",
             "Scope": "local", "Options": {}, "Labels": null},
            {"Name": "backyard-ci-runners", "Driver": "local", "Mountpoint": "/v",
             "Scope": "local", "Options": {}, "Labels": null},
            {"Name": "my-backyard-ci-runners", "Driver": "local", "Mountpoint": "/v",
             "Scope": "local", "Options": {}, "Labels": {"mine": "tools"}}
        ]}"#;
        let folder = tempfile::tempdir().unwrap();
        let socket = folder.path().join("docker.sock");
        crate::engine::tests::health::fake_engine(&socket, answer);
        let docker = crate::engine::connect(socket.to_str().unwrap()).unwrap();

        let listed = DockerCaches::new(docker).list().await.unwrap();

        let tools = usage("backyard-ci-cache-octo--repo-tools", CacheKind::Tools, None);
        let runners = CacheUsage {
            name: RUNNER_CACHE_VOLUME.into(),
            content: CacheContent::Runners,
            size: None,
        };
        assert_eq!(listed, [tools, runners]);
    }

    /// Needs a running engine that can pull from Docker Hub.
    #[tokio::test]
    #[ignore = "needs a running container engine"]
    async fn real_engine_caches() {
        use crate::images::DockerImages;
        use bollard::query_parameters::{RemoveContainerOptions, WaitContainerOptions};
        use futures_util::StreamExt;
        let socket = crate::real_engine::socket().await;
        let docker = crate::engine::connect(&socket).unwrap();
        crate::real_engine::image(&DockerImages::new(docker.clone()), "busybox:1.36").await;
        let runners = "backyard-ci-test-real-runners";
        let caches = DockerCaches::new(docker.clone())
            .with_sizes_from(&socket)
            .with_runner_volume(runners);
        let tools = CacheVolume::of("backyard-ci-test/Real", CacheKind::Tools);
        let workspace = CacheVolume::of("backyard-ci-test/Real", CacheKind::Workspace);
        for volume in [&tools, &workspace] {
            caches.create(volume).await.unwrap();
            // Again, as every later job of the repository does.
            caches.create(volume).await.unwrap();
        }
        // A volume of that name that isn't this repository's is refused.
        let foreign = CacheVolume::of("backyard-ci-test/Real", CacheKind::Packages);
        docker
            .create_volume(bollard::models::VolumeCreateRequest {
                name: Some(foreign.name.clone()),
                ..Default::default()
            })
            .await
            .unwrap();
        assert!(caches.create(&foreign).await.is_err());
        docker
            .remove_volume(&foreign.name, None::<RemoveVolumeOptions>)
            .await
            .unwrap();

        // Write 100 kB into the tool cache, keep a container on the work folder.
        let run = |volume: &str, command: &str| {
            let body = bollard::models::ContainerCreateBody {
                image: Some("busybox:1.36".into()),
                cmd: Some(vec!["sh".into(), "-c".into(), command.into()]),
                host_config: Some(bollard::models::HostConfig {
                    binds: Some(vec![format!("{volume}:/v")]),
                    ..Default::default()
                }),
                ..Default::default()
            };
            let docker = docker.clone();
            async move {
                let id = docker
                    .create_container(
                        None::<bollard::query_parameters::CreateContainerOptions>,
                        body,
                    )
                    .await
                    .unwrap()
                    .id;
                docker
                    .start_container(
                        &id,
                        None::<bollard::query_parameters::StartContainerOptions>,
                    )
                    .await
                    .unwrap();
                id
            }
        };
        let writer = run(&tools.name, "head -c 100000 /dev/zero > /v/node").await;
        let _ = docker
            .wait_container(&writer, None::<WaitContainerOptions>)
            .next()
            .await;
        let busy = run(&workspace.name, "sleep 30").await;
        // The engine makes this one for the container, as it does for the first download of a runner.
        let runner = run(runners, "sleep 30").await;

        let listed = caches.list().await.unwrap();
        let tools_usage = listed.iter().find(|u| u.name == tools.name).unwrap();
        println!("{listed:?}");
        let expected = CacheContent::OfRepository {
            repository: tools.repository.clone(),
            kind: CacheKind::Tools,
        };
        assert_eq!(tools_usage.content, expected);
        let content_of_runners = |usage: &CacheUsage| {
            assert_eq!(
                usage.name == runners,
                usage.content == CacheContent::Runners
            );
            usage.name == runners
        };
        assert!(listed.iter().any(content_of_runners));
        assert!(listed.iter().any(|u| u.name == workspace.name));
        assert_eq!(
            caches.remove(&workspace.name).await.unwrap(),
            VolumeRemoval::InUse
        );

        for id in [writer, busy, runner] {
            docker
                .remove_container(
                    &id,
                    Some(RemoveContainerOptions {
                        force: true,
                        ..Default::default()
                    }),
                )
                .await
                .unwrap();
        }
        for name in [&tools.name, &workspace.name, runners] {
            assert_eq!(caches.remove(name).await.unwrap(), VolumeRemoval::Removed);
        }
        assert!(tools_usage.size.unwrap() >= 100_000, "{tools_usage:?}");
    }

    #[cfg(unix)]
    async fn sizes_from_answer(answer: &'static str) -> HashMap<String, u64> {
        let folder = tempfile::tempdir().unwrap();
        let socket = folder.path().join("docker.sock");
        crate::engine::tests::health::fake_engine(&socket, answer);
        let socket = socket.to_str().unwrap();
        let docker = crate::engine::connect(socket).unwrap();
        let caches = DockerCaches::new(docker).with_sizes_from(socket);
        caches.volume_sizes().await
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn reads_volume_sizes_from_the_disk_usage_answer() {
        let sizes = sizes_from_answer(
            r#"{"LayersSize": 5, "Images": null, "Volumes": [
                {"Name": "a", "Driver": "local", "UsageData": {"RefCount": 0, "Size": 100000}},
                {"Name": "not-measured", "UsageData": {"RefCount": 0, "Size": -1}},
                {"Name": "without-size", "UsageData": {}},
                {"Name": "without-usage"}
            ]}"#,
        );

        assert_eq!(sizes.await, HashMap::from([("a".to_string(), 100000)]));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn sizes_are_unknown_if_the_engine_does_not_tell_them() {
        for answer in [r#"{"Volumes": null}"#, r#"{"message": "no"}"#, "not JSON"] {
            assert_eq!(sizes_from_answer(answer).await, HashMap::new(), "{answer}");
        }

        let folder = tempfile::tempdir().unwrap();
        let left_behind = folder.path().join("docker.sock");
        drop(std::os::unix::net::UnixListener::bind(&left_behind).unwrap());
        let socket = left_behind.to_str().unwrap();
        let docker = crate::engine::connect(socket).unwrap();
        let caches = DockerCaches::new(docker).with_sizes_from(socket);
        assert_eq!(caches.volume_sizes().await, HashMap::new());
    }
}
