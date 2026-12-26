//! An engine without containers. A job on it runs until the test lets it end.

use backyard_core::cache::{CacheError, CacheStore, CacheUsage, CacheVolume, VolumeRemoval};
use backyard_core::engine::{EngineChoice, EngineId};
use backyard_core::executor::{CacheAccess, ContainerError, ContainerSpec, Containers};
use backyard_core::image_catalogue::Processor;
use backyard_core::image_download::OnProgress;
use backyard_core::images::{ImageError, ImageStore, Removal};
use backyard_core::job_log::{LogOutputStream, LogSource, LogSourceError};
use backyard_core::jobs::{EngineInUse, Engines};
use futures_util::{stream, StreamExt};
use std::collections::BTreeSet;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use tokio::sync::Semaphore;

const SOCKET: &str = "/made/up.sock";
pub const PROCESSOR: Processor = Processor::Arm;
/// What the runner writes when the only step of the job begins.
const STEP: &str = "[2026-12-24 09:47:37Z INFO StepsRunner] Processing step: DisplayName='Build'\n";

#[derive(Clone)]
pub struct FakeEngine(Arc<State>);

struct State {
    images: Mutex<BTreeSet<String>>,
    downloads: Mutex<Vec<String>>,
    next_download_hangs: AtomicBool,
    containers: Mutex<Vec<ContainerSpec>>,
    volumes: Mutex<Vec<String>>,
    /// One for each job that may end.
    ends: Semaphore,
}

impl FakeEngine {
    pub fn new() -> Self {
        Self(Arc::new(State {
            images: Mutex::default(),
            downloads: Mutex::default(),
            next_download_hangs: AtomicBool::default(),
            containers: Mutex::default(),
            volumes: Mutex::default(),
            ends: Semaphore::new(0),
        }))
    }

    /// The choice in Settings that leads to this engine. Any other leads nowhere.
    pub fn choice() -> EngineChoice {
        EngineChoice::Socket {
            path: SOCKET.into(),
        }
    }

    pub fn next_download_hangs(&self) {
        self.0.next_download_hangs.store(true, Ordering::Relaxed);
    }

    pub fn lets_a_job_end(&self) {
        self.0.ends.add_permits(1);
    }

    /// Every download that was asked for.
    pub fn downloads(&self) -> Vec<String> {
        self.0.downloads.lock().unwrap().clone()
    }

    pub fn volumes(&self) -> Vec<String> {
        self.0.volumes.lock().unwrap().clone()
    }

    /// The containers of the jobs themselves, without those that download the runner.
    pub fn job_containers(&self) -> Vec<ContainerSpec> {
        let containers = self.0.containers.lock().unwrap();
        let is_job = |spec: &&ContainerSpec| spec.runner_cache == CacheAccess::ReadOnly;
        containers.iter().filter(is_job).cloned().collect()
    }
}

impl Engines for FakeEngine {
    type Images = Self;
    type Containers = Self;
    type Caches = Self;
    type Logs = Self;

    async fn in_use(&self, choice: &EngineChoice) -> Result<EngineInUse<Self>, String> {
        if *choice != Self::choice() {
            return Err("no engine is running".into());
        }
        Ok(EngineInUse {
            store: self.clone(),
            containers: self.clone(),
            caches: self.clone(),
            logs: self.clone(),
            id: Ok(EngineId("made up".into())),
            processor: PROCESSOR,
        })
    }
}

impl ImageStore for FakeEngine {
    async fn id(&self, reference: &str) -> Result<Option<String>, ImageError> {
        let images = self.0.images.lock().unwrap();
        Ok(images.get(reference).cloned())
    }

    async fn ids(&self) -> Result<BTreeSet<String>, ImageError> {
        Ok(self.0.images.lock().unwrap().clone())
    }

    async fn pull(&self, reference: &str, _: &OnProgress<'_>) -> Result<(), ImageError> {
        self.0.downloads.lock().unwrap().push(reference.into());
        if self.0.next_download_hangs.swap(false, Ordering::Relaxed) {
            std::future::pending::<()>().await;
        }
        self.0.images.lock().unwrap().insert(reference.into());
        Ok(())
    }

    async fn remove(&self, _: &str) -> Result<Removal, ImageError> {
        Ok(Removal::Missing)
    }
}

impl Containers for FakeEngine {
    async fn create(&self, spec: &ContainerSpec) -> Result<String, ContainerError> {
        self.0.containers.lock().unwrap().push(spec.clone());
        Ok(spec.name.clone())
    }

    async fn start(&self, _: &str) -> Result<(), ContainerError> {
        Ok(())
    }

    async fn wait(&self, id: &str) -> Result<i64, ContainerError> {
        if self.job_containers().iter().any(|spec| spec.name == id) {
            self.0.ends.acquire().await.unwrap().forget();
        }
        Ok(0)
    }

    async fn remove(&self, _: &str) -> Result<(), ContainerError> {
        Ok(())
    }
}

impl CacheStore for FakeEngine {
    async fn create(&self, volume: &CacheVolume) -> Result<(), CacheError> {
        self.0.volumes.lock().unwrap().push(volume.name.clone());
        Ok(())
    }

    async fn list(&self) -> Result<Vec<CacheUsage>, CacheError> {
        Ok(Vec::new())
    }

    async fn remove(&self, _: &str) -> Result<VolumeRemoval, CacheError> {
        Ok(VolumeRemoval::Removed)
    }
}

impl LogSource for FakeEngine {
    async fn open(&self, _: &str) -> Result<LogOutputStream, LogSourceError> {
        let frame = format!("trace Worker_1.log {}\n{STEP}", STEP.len());
        Ok(stream::iter([Ok(frame.into_bytes())]).boxed())
    }
}
