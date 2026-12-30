//! The engine that a job runs on, and what the app needs from it.

use crate::cache::{CacheStore, DockerCaches};
use crate::engine::{self, EngineChoice, EngineId};
use crate::executor::{Containers, DockerContainers};
use crate::image_access::ImageAccess;
use crate::image_catalogue::Processor;
use crate::image_pulls::{AppImages, ImagePulls, PulledFor};
use crate::images::{DockerImages, ImageStore};
use crate::job_log::{DockerLogs, LogSource};
use crate::registry_login::{Places, RegistryLogins};
use std::future::Future;

/// Finds the engine in use. It is looked for again each time, because the user can start, stop or
/// choose another one at any moment.
pub trait Engines: Send + Sync + 'static {
    type Images: ImageStore + Clone + 'static;
    type Containers: Containers;
    type Caches: CacheStore;
    type Logs: LogSource + 'static;

    /// The engine that `choice` leads to, or why there is none.
    fn in_use(
        &self,
        choice: &EngineChoice,
    ) -> impl Future<Output = Result<EngineInUse<Self>, String>> + Send;
}

pub struct EngineInUse<E: Engines + ?Sized> {
    pub store: E::Images,
    pub containers: E::Containers,
    pub caches: E::Caches,
    pub logs: E::Logs,
    /// Asked before anything is pulled, since the socket may lead to another engine afterwards.
    /// An engine that can't be told from others still runs jobs.
    pub id: Result<EngineId, String>,
    pub processor: Processor,
    /// The user's own, for the images that they chose.
    pub logins: RegistryLogins,
}

impl<E: Engines> EngineInUse<E> {
    /// The images of this engine, for downloading one. None of them may use a login until
    /// [`AppImages::with_login_for`] says so.
    pub fn images<'a>(
        &self,
        pulls: &'a ImagePulls,
        pulled_for: PulledFor,
    ) -> AppImages<'a, E::Images> {
        AppImages {
            store: self.store.clone(),
            pulls,
            engine: self.id.clone(),
            processor: self.processor,
            pulled_for,
            access: ImageAccess::new(self.logins.clone()),
        }
    }
}

/// The Docker-compatible engines of this machine.
pub struct DockerEngines;

impl Engines for DockerEngines {
    type Images = DockerImages;
    type Containers = DockerContainers;
    type Caches = DockerCaches;
    type Logs = DockerLogs;

    async fn in_use(&self, choice: &EngineChoice) -> Result<EngineInUse<Self>, String> {
        let socket = engine::find_answering(choice).await;
        let socket = socket.map_err(|e| e.to_string())?;
        let docker = engine::connect(&socket).map_err(|e| e.to_string())?;
        let places = Places::current();
        let (id, processor, logins) = tokio::join!(
            engine::identify(&docker, &socket),
            Processor::of_engine(&docker),
            RegistryLogins::of_engine(&docker, &places)
        );
        Ok(EngineInUse {
            store: DockerImages::new(docker.clone()),
            containers: DockerContainers::new(docker.clone()),
            caches: DockerCaches::new(docker.clone()).with_sizes_from(&socket),
            logs: DockerLogs::new(docker),
            id,
            processor,
            logins,
        })
    }
}
