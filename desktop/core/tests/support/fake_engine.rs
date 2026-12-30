//! An engine without containers. A job on it runs until the test lets it end.
#![allow(dead_code)] // Each test file uses its own part.

use backyard_core::cache::{
    CacheContent, CacheError, CacheKind, CacheStore, CacheUsage, CacheVolume, VolumeRemoval,
};
use backyard_core::engine::{EngineChoice, EngineId, Os, Platform};
use backyard_core::executor::{
    CacheAccess, ContainerError, ContainerSpec, Containers, RUNNER_CACHE_VOLUME,
};
use backyard_core::image_catalogue::Processor;
use backyard_core::image_download::OnProgress;
use backyard_core::image_updates::ImageRegistry;
use backyard_core::images::{ImageContainer, ImageError, ImageStore, Removal};
use backyard_core::job_log::{LogOutputStream, LogSource, LogSourceError};
use backyard_core::jobs::{EngineInUse, Engines};
use backyard_core::registry_login::{LoginTool, Places, RegistryLogin, RegistryLogins};
use base64::engine::general_purpose::{STANDARD, URL_SAFE};
use base64::Engine as _;
use futures_util::{stream, StreamExt};
use std::collections::{BTreeMap, BTreeSet};
use std::ffi::OsString;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use tokio::sync::{Notify, Semaphore};

const SOCKET: &str = "/made/up.sock";
pub const PROCESSOR: Processor = Processor::Arm;
pub const IMAGE_SIZE: u64 = 1_000_000_000;
pub const VOLUME_SIZE: u64 = 1_000_000;
/// The digest of the version that the registry has.
const NEWEST: &str = "sha256:new";
/// What the runner writes when the only step of the job begins.
const STEP: &str = "[2026-12-24 09:47:37Z INFO StepsRunner] Processing step: DisplayName='Build'\n";

#[derive(Clone)]
pub struct FakeEngine(Arc<State>);

type OnDownload = Box<dyn FnOnce() + Send>;

struct State {
    is_unreachable: AtomicBool,
    images: Mutex<BTreeSet<String>>,
    /// More names of an image, each with the ID that it stands for.
    aliases: Mutex<BTreeMap<String, String>>,
    image_size: AtomicU64,
    /// Images of which the registry has a newer version.
    outdated: Mutex<BTreeSet<String>>,
    /// Told when the next download begins.
    on_download: Mutex<Option<OnDownload>>,
    downloads: Mutex<Vec<String>>,
    /// Images that nobody gets without a login.
    private_images: Mutex<BTreeSet<String>>,
    /// The images that were downloaded with one.
    logins_sent_for: Mutex<Vec<String>>,
    /// Where the user keeps their logins.
    home: Mutex<PathBuf>,
    repeats_logins: AtomicBool,
    next_download_hangs: AtomicBool,
    next_runner_download_hangs: AtomicBool,
    runner_download_ends: Notify,
    next_job_does_not_start: AtomicBool,
    next_removal_hangs: AtomicBool,
    removal_ends: Notify,
    removals: AtomicUsize,
    containers: Mutex<Vec<ContainerSpec>>,
    volumes: Mutex<Vec<CacheUsage>>,
    volume_creations: AtomicUsize,
    next_volume_removal_hangs: AtomicBool,
    volume_removal_ends: Notify,
    volume_removals: Mutex<Vec<String>>,
    /// Volumes that a container of somebody else uses.
    used_volumes: Mutex<BTreeSet<String>>,
    images_that_fail: Mutex<BTreeSet<String>>,
    /// One for each job that may end.
    ends: Semaphore,
}

impl FakeEngine {
    pub fn new() -> Self {
        Self(Arc::new(State {
            is_unreachable: AtomicBool::default(),
            images: Mutex::default(),
            aliases: Mutex::default(),
            image_size: AtomicU64::new(IMAGE_SIZE),
            outdated: Mutex::default(),
            on_download: Mutex::default(),
            downloads: Mutex::default(),
            private_images: Mutex::default(),
            logins_sent_for: Mutex::default(),
            home: Mutex::new("/nowhere".into()),
            repeats_logins: AtomicBool::default(),
            next_download_hangs: AtomicBool::default(),
            next_runner_download_hangs: AtomicBool::default(),
            runner_download_ends: Notify::new(),
            next_job_does_not_start: AtomicBool::default(),
            next_removal_hangs: AtomicBool::default(),
            removal_ends: Notify::new(),
            removals: AtomicUsize::default(),
            containers: Mutex::default(),
            volumes: Mutex::default(),
            volume_creations: AtomicUsize::default(),
            next_volume_removal_hangs: AtomicBool::default(),
            volume_removal_ends: Notify::new(),
            volume_removals: Mutex::default(),
            used_volumes: Mutex::default(),
            images_that_fail: Mutex::default(),
            ends: Semaphore::new(0),
        }))
    }

    /// The choice in Settings that leads to this engine. Any other leads nowhere.
    pub fn choice() -> EngineChoice {
        EngineChoice::Socket {
            path: SOCKET.into(),
        }
    }

    pub fn id() -> EngineId {
        EngineId("made up".into())
    }

    pub fn is_unreachable(&self) {
        self.0.is_unreachable.store(true, Ordering::Relaxed);
    }

    /// Instead of [`IMAGE_SIZE`].
    pub fn sizes_images(&self, bytes: u64) {
        self.0.image_size.store(bytes, Ordering::Relaxed);
    }

    pub fn images(&self) -> Vec<String> {
        self.0.images.lock().unwrap().iter().cloned().collect()
    }

    pub fn has_image(&self, name: &str) {
        self.0.images.lock().unwrap().insert(name.into());
    }

    /// `name` stands for the same image as `other`.
    pub fn has_alias(&self, name: &str, other: &str) {
        let mut aliases = self.0.aliases.lock().unwrap();
        aliases.insert(name.into(), other.into());
    }

    /// The registry gets a newer version, until that is downloaded.
    pub fn registry_gets_newer(&self, name: &str) {
        self.0.outdated.lock().unwrap().insert(name.into());
    }

    pub fn when_a_download_begins(&self, tell: impl FnOnce() + Send + 'static) {
        *self.0.on_download.lock().unwrap() = Some(Box::new(tell));
    }

    /// The image is there for whoever has a login.
    pub fn has_private_image(&self, name: &str) {
        self.0.private_images.lock().unwrap().insert(name.into());
    }

    pub fn finds_logins_in(&self, home: PathBuf) {
        *self.0.home.lock().unwrap() = home;
    }

    /// From now on, a download with a login fails with [`login_in_all_forms`] in its error.
    pub fn repeats_logins(&self) {
        self.0.repeats_logins.store(true, Ordering::Relaxed);
    }

    fn logins(&self) -> RegistryLogins {
        let platform = Platform {
            os: Os::MacOs,
            home: self.0.home.lock().unwrap().clone(),
            runtime_dir: None,
        };
        let places = Places {
            platform,
            docker_config: None,
            path: OsString::new(),
        };
        RegistryLogins::new(LoginTool::Docker, &places)
    }

    pub fn next_download_hangs(&self) {
        self.0.next_download_hangs.store(true, Ordering::Relaxed);
    }

    /// Holds up a job whose image is there already, until `runner_download_ends`.
    pub fn next_runner_download_hangs(&self) {
        let hangs = &self.0.next_runner_download_hangs;
        hangs.store(true, Ordering::Relaxed);
    }

    pub fn runner_download_ends(&self) {
        self.0.runner_download_ends.notify_one();
    }

    pub fn next_job_does_not_start(&self) {
        let fails = &self.0.next_job_does_not_start;
        fails.store(true, Ordering::Relaxed);
    }

    /// Holds up the engine until `removal_ends`.
    pub fn next_removal_hangs(&self) {
        self.0.next_removal_hangs.store(true, Ordering::Relaxed);
    }

    pub fn removal_ends(&self) {
        self.0.removal_ends.notify_one();
    }

    /// How many images the engine was asked to remove.
    pub fn removals(&self) -> usize {
        self.0.removals.load(Ordering::Relaxed)
    }

    pub fn lets_a_job_end(&self) {
        self.0.ends.add_permits(1);
    }

    /// Every download that was asked for.
    pub fn downloads(&self) -> Vec<String> {
        self.0.downloads.lock().unwrap().clone()
    }

    /// Every download that came with a login.
    pub fn logins_sent_for(&self) -> Vec<String> {
        self.0.logins_sent_for.lock().unwrap().clone()
    }

    pub fn volumes(&self) -> Vec<String> {
        let volumes = self.0.volumes.lock().unwrap();
        volumes.iter().map(|volume| volume.name.clone()).collect()
    }

    /// The caches that a job of `repository` leaves.
    pub fn has_caches_of(&self, repository: &str) {
        for kind in CacheKind::ALL {
            self.has_cache(&CacheVolume::of(repository, kind));
        }
        self.has_volume(RUNNER_CACHE_VOLUME, CacheContent::Runners);
    }

    fn has_cache(&self, volume: &CacheVolume) {
        let content = CacheContent::OfRepository {
            repository: volume.repository.clone(),
            kind: volume.kind,
        };
        self.has_volume(&volume.name, content);
    }

    pub fn cannot_measure(&self, volume: &str) {
        let mut volumes = self.0.volumes.lock().unwrap();
        let same = volumes.iter_mut().find(|listed| listed.name == volume);
        same.unwrap().size = None;
    }

    /// The engine refuses to remove it, and nothing says so before.
    pub fn uses_volume(&self, name: &str) {
        self.0.used_volumes.lock().unwrap().insert(name.into());
    }

    pub fn cannot_remove_image(&self, name: &str) {
        let mut images = self.0.images_that_fail.lock().unwrap();
        images.insert(name.into());
    }

    /// Creates it unless it is there already.
    fn has_volume(&self, name: &str, content: CacheContent) {
        let mut volumes = self.0.volumes.lock().unwrap();
        if volumes.iter().all(|volume| volume.name != name) {
            volumes.push(CacheUsage {
                name: name.into(),
                content,
                size: Some(VOLUME_SIZE),
            });
        }
    }

    /// How often a job asked for a volume, whether it was there or not.
    pub fn volume_creations(&self) -> usize {
        self.0.volume_creations.load(Ordering::Relaxed)
    }

    /// Holds up the engine until `volume_removal_ends`.
    pub fn next_volume_removal_hangs(&self) {
        let hangs = &self.0.next_volume_removal_hangs;
        hangs.store(true, Ordering::Relaxed);
    }

    pub fn volume_removal_ends(&self) {
        self.0.volume_removal_ends.notify_one();
    }

    /// Every volume that the engine was asked to remove.
    pub fn volume_removals(&self) -> Vec<String> {
        self.0.volume_removals.lock().unwrap().clone()
    }

    /// The containers of the jobs themselves, without those that download the runner.
    pub fn job_containers(&self) -> Vec<ContainerSpec> {
        let containers = self.0.containers.lock().unwrap();
        let is_job = |spec: &&ContainerSpec| spec.runner_cache == CacheAccess::ReadOnly;
        containers.iter().filter(is_job).cloned().collect()
    }

    /// How many containers downloaded the runner, or still do.
    pub fn runner_downloads(&self) -> usize {
        let containers = self.0.containers.lock().unwrap().len();
        containers - self.job_containers().len()
    }

    fn is_job(&self, id: &str) -> bool {
        self.job_containers().iter().any(|spec| spec.name == id)
    }
}

/// The password as it is, as the engine gets it, and as a registry does.
pub fn login_in_all_forms(user: &str, password: &str, registry: &str) -> [String; 3] {
    let for_engine = serde_json::json!({
        "username": user, "password": password, "serveraddress": registry,
    });
    [
        password.into(),
        URL_SAFE.encode(for_engine.to_string()),
        STANDARD.encode(format!("{user}:{password}")),
    ]
}

fn error_with(login: &RegistryLogin) -> ImageError {
    let login = login.credentials();
    let [user, password, registry] = [login.username, login.password, login.serveraddress];
    let forms = login_in_all_forms(&user.unwrap(), &password.unwrap(), &registry.unwrap());
    ImageError::new(format!("bad header: {}", forms.join(" ")))
}

impl Engines for FakeEngine {
    type Images = Self;
    type Containers = Self;
    type Caches = Self;
    type Logs = Self;

    async fn in_use(&self, choice: &EngineChoice) -> Result<EngineInUse<Self>, String> {
        if *choice != Self::choice() || self.0.is_unreachable.load(Ordering::Relaxed) {
            return Err("no engine is running".into());
        }
        Ok(EngineInUse {
            store: self.clone(),
            containers: self.clone(),
            caches: self.clone(),
            logs: self.clone(),
            id: Ok(Self::id()),
            processor: PROCESSOR,
            logins: self.logins(),
        })
    }
}

impl ImageStore for FakeEngine {
    async fn id(&self, reference: &str) -> Result<Option<String>, ImageError> {
        let aliases = self.0.aliases.lock().unwrap();
        let name = aliases.get(reference).map_or(reference, String::as_str);
        let images = self.0.images.lock().unwrap();
        Ok(images.get(name).cloned())
    }

    async fn sizes(&self) -> Result<BTreeMap<String, u64>, ImageError> {
        let size = self.0.image_size.load(Ordering::Relaxed);
        let images = self.images().into_iter();
        Ok(images.map(|name| (name, size)).collect())
    }

    async fn pull(
        &self,
        reference: &str,
        login: Option<&RegistryLogin>,
        _: &OnProgress<'_>,
    ) -> Result<(), ImageError> {
        self.0.downloads.lock().unwrap().push(reference.into());
        if let Some(tell) = self.0.on_download.lock().unwrap().take() {
            tell();
        }
        let is_private = self.0.private_images.lock().unwrap().contains(reference);
        if let Some(login) = login {
            let mut sent_for = self.0.logins_sent_for.lock().unwrap();
            sent_for.push(reference.into());
            if self.0.repeats_logins.load(Ordering::Relaxed) {
                return Err(error_with(login));
            }
        } else if is_private {
            return Err(ImageError::new("error from registry: denied"));
        }
        if self.0.next_download_hangs.swap(false, Ordering::Relaxed) {
            std::future::pending::<()>().await;
        }
        self.0.outdated.lock().unwrap().remove(reference);
        self.0.images.lock().unwrap().insert(reference.into());
        Ok(())
    }

    async fn remove(&self, reference: &str) -> Result<Removal, ImageError> {
        self.0.removals.fetch_add(1, Ordering::Relaxed);
        if self.0.next_removal_hangs.swap(false, Ordering::Relaxed) {
            self.0.removal_ends.notified().await;
        }
        if self.0.images_that_fail.lock().unwrap().contains(reference) {
            return Err(ImageError::new(format!("{reference} has to stay")));
        }
        Ok(match self.0.images.lock().unwrap().remove(reference) {
            true => Removal::Removed { space_reclaimed: 1 },
            false => Removal::Missing,
        })
    }

    /// Never tells of one, so only what the app knows itself keeps an image.
    async fn containers_of(&self, _: &str) -> Result<Vec<ImageContainer>, ImageError> {
        Ok(Vec::new())
    }
}

impl ImageRegistry for FakeEngine {
    async fn local_digests(&self, reference: &str) -> Result<Vec<String>, ImageError> {
        let is_outdated = self.0.outdated.lock().unwrap().contains(reference);
        let digest = if is_outdated { "sha256:old" } else { NEWEST };
        Ok(vec![format!("{reference}@{digest}")])
    }

    async fn registry_digest(
        &self,
        reference: &str,
        login: Option<&RegistryLogin>,
    ) -> Result<String, ImageError> {
        let is_private = self.0.private_images.lock().unwrap().contains(reference);
        match login {
            None if is_private => Err(ImageError::new("error from registry: denied")),
            _ => Ok(NEWEST.into()),
        }
    }
}

impl Containers for FakeEngine {
    async fn create(&self, spec: &ContainerSpec) -> Result<String, ContainerError> {
        self.0.containers.lock().unwrap().push(spec.clone());
        // Every container of a job mounts it, and the engine makes it for the first one.
        self.has_volume(RUNNER_CACHE_VOLUME, CacheContent::Runners);
        Ok(spec.name.clone())
    }

    async fn start(&self, id: &str) -> Result<(), ContainerError> {
        let fails = &self.0.next_job_does_not_start;
        if self.is_job(id) && fails.swap(false, Ordering::Relaxed) {
            return Err(ContainerError("no space left on device".into()));
        }
        Ok(())
    }

    async fn wait(&self, id: &str) -> Result<i64, ContainerError> {
        let hangs = &self.0.next_runner_download_hangs;
        if self.is_job(id) {
            self.0.ends.acquire().await.unwrap().forget();
        } else if hangs.swap(false, Ordering::Relaxed) {
            self.0.runner_download_ends.notified().await;
        }
        Ok(0)
    }

    async fn remove(&self, _: &str) -> Result<(), ContainerError> {
        Ok(())
    }
}

impl CacheStore for FakeEngine {
    async fn create(&self, volume: &CacheVolume) -> Result<(), CacheError> {
        self.0.volume_creations.fetch_add(1, Ordering::Relaxed);
        self.has_cache(volume);
        Ok(())
    }

    async fn list(&self) -> Result<Vec<CacheUsage>, CacheError> {
        Ok(self.0.volumes.lock().unwrap().clone())
    }

    /// Like an engine without containers: nothing here says that a job needs the volume.
    async fn remove(&self, name: &str) -> Result<VolumeRemoval, CacheError> {
        self.0.volume_removals.lock().unwrap().push(name.into());
        let hangs = &self.0.next_volume_removal_hangs;
        if hangs.swap(false, Ordering::Relaxed) {
            self.0.volume_removal_ends.notified().await;
        }
        if self.0.used_volumes.lock().unwrap().contains(name) {
            return Ok(VolumeRemoval::InUse);
        }
        let mut volumes = self.0.volumes.lock().unwrap();
        volumes.retain(|volume| volume.name != name);
        Ok(VolumeRemoval::Removed)
    }
}

impl LogSource for FakeEngine {
    async fn open(&self, _: &str) -> Result<LogOutputStream, LogSourceError> {
        let frame = format!("trace Worker_1.log {}\n{STEP}", STEP.len());
        Ok(stream::iter([Ok(frame.into_bytes())]).boxed())
    }
}
