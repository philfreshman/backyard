//! Container images for jobs: which image a run uses, pulling it ahead of the job, and the
//! images the Settings screen shows and prunes.
//!
//! The engine is usually shared with the user's own work, so the app only lists and prunes the
//! images it pulled itself ([`PulledImagesFile`]); everything else on the engine is left alone.
//! That is noted per engine: the user may have pulled the same image on another one.

use crate::engine::EngineId;
use crate::executor::JOB_ID_LABEL;
use crate::image_catalogue::{find, CATALOGUE};
use crate::image_download::{Layers, OnProgress, PullProgress};
use crate::image_refusal::RefusedImage;
use crate::image_updates::ImageRegistry;
use crate::json_file::{self, JsonFileError};
use crate::registry_login::RegistryLogin;
use bollard::auth::DockerCredentials;
use bollard::models::{ContainerSummary, ContainerSummaryStateEnum};
use bollard::query_parameters::{
    CreateImageOptions, ListContainersOptions, ListImagesOptions, RemoveImageOptions,
};
use bollard::Docker;
use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};
use std::future::Future;
use std::path::PathBuf;

/// What `ubuntu-latest` jobs get unless the repository or the `pick` step says otherwise:
/// an Ubuntu 24.04 image with the tools GitHub's runners have and the runner's dependencies.
pub const DEFAULT_IMAGE: &str = "ghcr.io/catthehacker/ubuntu:act-24.04";

/// The same with far more tools. Too large for the catalogue, but worth a suggestion.
const FULL_IMAGE: &str = "ghcr.io/catthehacker/ubuntu:full-24.04";

/// Images to suggest for a repository's default. `added` are those that the user added to the list.
pub fn suggested_images(added: &[String]) -> Vec<String> {
    let offered = CATALOGUE.iter().map(|image| image.reference);
    let is_new = |name: &&str| find(name).is_none() && *name != FULL_IMAGE;
    let added = added.iter().map(String::as_str).filter(is_new);
    offered
        .chain(added)
        .chain([FULL_IMAGE])
        .map(String::from)
        .collect()
}

/// A plain image reference, as the worker accepts it from `pick` (docs/pick.md).
pub fn is_valid_reference(reference: &str) -> bool {
    let mut chars = reference.chars();
    reference.len() <= 255
        && chars.next().is_some_and(|c| c.is_ascii_alphanumeric())
        && chars.all(|c| c.is_ascii_alphanumeric() || "._-/:@".contains(c))
}

/// The image for a run: the `pick` step's `image` input, else the repository's default, else
/// [`DEFAULT_IMAGE`]. Invalid references are ignored.
pub fn choose_image(requested: Option<&str>, repository_default: Option<&str>) -> String {
    [requested, repository_default]
        .into_iter()
        .flatten()
        .map(str::trim)
        .find(|reference| is_valid_reference(reference))
        .unwrap_or(DEFAULT_IMAGE)
        .to_string()
}

/// Adds `:latest` to a reference without tag or digest. The Docker API pulls *every* tag of a
/// repository when it is given none.
pub fn with_default_tag(reference: &str) -> String {
    let name = reference.rsplit('/').next().unwrap_or(reference);
    if reference.contains('@') || name.contains(':') {
        reference.to_string()
    } else {
        format!("{reference}:latest")
    }
}

/// Whether it names one version by its digest, and not whatever a tag stands for.
pub(crate) fn is_one_version(reference: &str) -> bool {
    reference.contains('@')
}

/// Docker Hub, which is meant when a name doesn't begin with a registry.
pub(crate) const DOCKER_HUB: &str = "docker.io";
/// An older name for it.
pub(crate) const DOCKER_HUB_INDEX: &str = "index.docker.io";
/// Where Docker Hub keeps the images that have no owner in their name.
const OFFICIAL_IMAGES: &str = "library/";

/// The one name for all spellings of an image, for comparing: `python:3` is also
/// `docker.io/library/python:3`. It is the name under which Docker lists the image and the catalogue
/// has it.
pub fn short_name(reference: &str) -> String {
    let reference = with_default_tag(reference);
    let on_docker_hub = match split_registry(&reference) {
        (DOCKER_HUB, path) => path,
        _ => &reference,
    };
    let short = match on_docker_hub.strip_prefix(OFFICIAL_IMAGES) {
        Some(official) if !official.contains('/') => official,
        _ => on_docker_hub,
    };
    // Without `docker.io/`, this would be the name of an image on another registry.
    if begins_with_registry(short) {
        return reference;
    }
    short.to_string()
}

/// How Docker tells a registry from the owner of an image, which has no capital letters.
fn begins_with_registry(reference: &str) -> bool {
    let is_registry = |first: &str| {
        let has_capitals = first.contains(|c: char| c.is_ascii_uppercase());
        first.contains(['.', ':']) || first == "localhost" || has_capitals
    };
    reference
        .split_once('/')
        .is_some_and(|(first, _)| is_registry(first))
}

/// The registry that an image comes from, and its name there.
fn split_registry(reference: &str) -> (&str, &str) {
    match reference.split_once('/') {
        Some((DOCKER_HUB_INDEX, name)) => (DOCKER_HUB, name),
        Some((registry, name)) if begins_with_registry(reference) => (registry, name),
        _ => (DOCKER_HUB, reference),
    }
}

/// The registry that an image comes from.
pub(crate) fn registry(reference: &str) -> &str {
    split_registry(reference).0
}

/// The name with everything that may be left out in front, so that every engine asks the same
/// registry for it: Podman can be set up to look on others for a name without one.
pub(crate) fn full_name(reference: &str) -> String {
    let (registry, name) = split_registry(reference);
    if registry == DOCKER_HUB && !name.contains('/') {
        return format!("{registry}/{OFFICIAL_IMAGES}{name}");
    }
    format!("{registry}/{name}")
}

pub(crate) fn short_names(references: &BTreeSet<String>) -> BTreeSet<String> {
    references.iter().map(|name| short_name(name)).collect()
}

#[derive(Debug, thiserror::Error)]
pub enum ImageError {
    #[error("the download was cancelled")]
    Cancelled,
    #[error("{0}")]
    Failed(String),
    /// The registry didn't give it out.
    #[error(transparent)]
    Refused(#[from] RefusedImage),
    /// The app's own notes about its images, and not the engine.
    #[error(transparent)]
    Notes(#[from] JsonFileError),
}

impl ImageError {
    pub fn new(message: impl Into<String>) -> Self {
        Self::Failed(message.into())
    }
}

impl From<bollard::errors::Error> for ImageError {
    fn from(error: bollard::errors::Error) -> Self {
        Self::new(error.to_string())
    }
}

/// The engine operations image handling needs.
pub trait ImageStore: Send + Sync {
    /// The ID of the image behind `reference`, which changes with every version. `None` if there is none.
    fn id(
        &self,
        reference: &str,
    ) -> impl Future<Output = Result<Option<String>, ImageError>> + Send;
    fn exists(&self, reference: &str) -> impl Future<Output = Result<bool, ImageError>> + Send {
        async { Ok(self.id(reference).await?.is_some()) }
    }
    /// The bytes of every image by its ID, also of those without a name. Layers that images share count
    /// for each of them.
    fn sizes(&self) -> impl Future<Output = Result<BTreeMap<String, u64>, ImageError>> + Send;
    fn ids(&self) -> impl Future<Output = Result<BTreeSet<String>, ImageError>> + Send {
        async { Ok(self.sizes().await?.into_keys().collect()) }
    }
    /// Without a `login`, the image has to be one that everybody can get.
    fn pull(
        &self,
        reference: &str,
        login: Option<&RegistryLogin>,
        on_progress: &OnProgress<'_>,
    ) -> impl Future<Output = Result<(), ImageError>> + Send;
    /// Removes the image unless a container (running or stopped) uses it.
    fn remove(&self, reference: &str) -> impl Future<Output = Result<Removal, ImageError>> + Send;
    /// The containers of the image with this ID, whatever name they know it by, also stopped ones.
    fn containers_of(
        &self,
        id: &str,
    ) -> impl Future<Output = Result<Vec<ImageContainer>, ImageError>> + Send;
}

/// A container on the engine, of the app or not.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ImageContainer {
    pub name: String,
    pub is_running: bool,
    /// The job that the app started it for.
    pub job_id: Option<u64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Removal {
    /// `space_reclaimed` is 0 when only a tag was removed and the image stays under another one.
    Removed { space_reclaimed: u64 },
    /// A container uses the image.
    InUse,
    /// Only asked for by its digest or its ID: the image has a tag, which would go with it.
    HasTag,
    /// Not on the engine (any more).
    Missing,
}

/// What became of one image that the user wanted to delete.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(
    tag = "name",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum Deletion<Job = u64> {
    Deleted {
        /// Bytes, including layers that stay because other images share them.
        space_reclaimed: u64,
    },
    /// The app gave up its own names, if it could. The engine keeps the image under another name, or
    /// because another image is built on it.
    Kept,
    UsedByJobs {
        jobs: Vec<Job>,
    },
    /// By its name on the engine.
    UsedByContainer {
        container: String,
    },
    /// It isn't one of the app's images (any more).
    Missing,
}

impl<Job> Deletion<Job> {
    pub fn map_jobs<Named>(self, name: impl FnMut(Job) -> Named) -> Deletion<Named> {
        match self {
            Self::Deleted { space_reclaimed } => Deletion::Deleted { space_reclaimed },
            Self::Kept => Deletion::Kept,
            Self::UsedByJobs { jobs } => Deletion::UsedByJobs {
                jobs: jobs.into_iter().map(name).collect(),
            },
            Self::UsedByContainer { container } => Deletion::UsedByContainer { container },
            Self::Missing => Deletion::Missing,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Ensured {
    /// Already on disk: the job starts without pulling.
    Cached,
    Pulled,
}

/// Makes sure the image is on disk, pulling it only if it isn't.
pub async fn ensure(
    store: &impl ImageStore,
    reference: &str,
    on_progress: &OnProgress<'_>,
) -> Result<Ensured, ImageError> {
    let reference = with_default_tag(reference);
    if store.exists(&reference).await? {
        return Ok(Ensured::Cached);
    }
    on_progress(PullProgress::START);
    store.pull(&reference, None, on_progress).await?;
    Ok(Ensured::Pulled)
}

/// An image in the engine's cache.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CachedImage {
    pub id: String,
    /// `name:tag` references; empty for untagged (dangling) images.
    pub tags: Vec<String>,
    /// `name@sha256:…` references.
    #[serde(skip)]
    pub digests: Vec<String>,
    /// Bytes, including layers shared with other images.
    pub size: u64,
    /// Containers using the image, if the engine reports it.
    pub containers: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ImageCache {
    pub images: Vec<CachedImage>,
    /// The sum of the image sizes. Layers shared between images are counted for each of them,
    /// so the space on disk is at most this.
    pub total_size: u64,
}

impl ImageCache {
    /// The images among `images` that the app pulled (`pulled` holds their references).
    pub fn of(images: Vec<CachedImage>, pulled: &BTreeSet<String>) -> Self {
        let pulled = short_names(pulled);
        let mut images: Vec<CachedImage> = images
            .into_iter()
            .filter(|image| {
                image
                    .tags
                    .iter()
                    .chain(&image.digests)
                    .any(|reference| pulled.contains(&short_name(reference)))
            })
            .collect();
        images.sort_by(|a, b| b.size.cmp(&a.size).then_with(|| a.tags.cmp(&b.tags)));
        let total_size = images.iter().map(|image| image.size).sum();
        Self { images, total_size }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Pruned {
    /// Bytes freed.
    pub space_reclaimed: u64,
}

/// The references of the images the app pulled on each engine, kept in `images.json` in the app's
/// data folder.
pub struct PulledImagesFile {
    path: PathBuf,
}

/// Earlier versions kept one list, `pulled`, without saying on which engine. It is ignored: losing
/// track of an image is better than removing one that the user pulled.
#[derive(Default, Serialize, Deserialize)]
struct PulledImages {
    #[serde(default)]
    engines: BTreeMap<EngineId, BTreeSet<String>>,
    /// Which image each reference stood for. Kept apart, since earlier versions noted only the
    /// references.
    #[serde(default)]
    ids: BTreeMap<EngineId, BTreeMap<String, String>>,
    #[serde(default, rename = "lastUsed")]
    last_used: BTreeMap<EngineId, LastUses>,
    /// Only of images that no job had used by then.
    #[serde(default, rename = "firstSeen")]
    first_seen: BTreeMap<EngineId, FirstSeen>,
    #[serde(default)]
    replaced: BTreeMap<EngineId, ReplacedIds>,
    #[serde(default, rename = "lastNightlyUpdate")]
    last_nightly_update: Option<u64>,
}

/// The references of the app's images, and the ID of each. `None` if an earlier version of the app
/// noted the image.
pub type PulledIds = BTreeMap<String, Option<String>>;

/// When a job last started in each of the app's images, in ms since 1970. One without an entry is
/// new, or was last used before the app noted this.
pub type LastUses = BTreeMap<String, u64>;

/// When the app first saw each of its images, in ms since 1970: after its download, or once the app began
/// to note this.
type FirstSeen = BTreeMap<String, u64>;

/// The ID of each version that an update replaced, and the reference that it had. The engine keeps
/// such a version without a name, so only this note says that it is the app's.
pub type ReplacedIds = BTreeMap<String, String>;

impl PulledImagesFile {
    pub fn new(path: impl Into<PathBuf>) -> Self {
        Self { path: path.into() }
    }

    /// The images the app pulled on `engine`.
    pub fn load(&self, engine: &EngineId) -> Result<PulledIds, JsonFileError> {
        let mut images = self.read()?;
        let mut ids = images.ids.remove(engine).unwrap_or_default();
        let references = images.engines.remove(engine).unwrap_or_default();
        let with_id = references.into_iter().map(|reference| {
            let id = ids.remove(&reference);
            (reference, id)
        });
        Ok(with_id.collect())
    }

    pub fn record(
        &self,
        engine: &EngineId,
        reference: &str,
        id: &str,
    ) -> Result<(), JsonFileError> {
        let mut images = self.read()?;
        let pulled = images.engines.entry(engine.clone()).or_default();
        let is_new = pulled.insert(reference.to_string());
        let ids = images.ids.entry(engine.clone()).or_default();
        let old_id = ids.insert(reference.to_string(), id.to_string());
        let replaced = images.replaced.get_mut(engine);
        let is_back = replaced.is_some_and(|replaced| replaced.remove(id).is_some());
        if is_new || is_back || old_id.as_deref() != Some(id) {
            json_file::write(&self.path, &images)?;
        }
        Ok(())
    }

    /// The versions on `engine` that an update replaced, and that may still be there.
    pub fn replaced(&self, engine: &EngineId) -> Result<ReplacedIds, JsonFileError> {
        let mut images = self.read()?;
        Ok(images.replaced.remove(engine).unwrap_or_default())
    }

    /// Notes that an update of `reference` is about to replace the image with this ID. `false` if that
    /// was noted before.
    pub fn note_replaced(
        &self,
        engine: &EngineId,
        id: &str,
        reference: &str,
    ) -> Result<bool, JsonFileError> {
        let mut images = self.read()?;
        let replaced = images.replaced.entry(engine.clone()).or_default();
        let before = replaced.insert(id.to_string(), reference.to_string());
        json_file::write(&self.path, &images)?;
        Ok(before.is_none())
    }

    pub fn forget_replaced(&self, engine: &EngineId, id: &str) -> Result<(), JsonFileError> {
        let mut images = self.read()?;
        let replaced = images.replaced.get_mut(engine);
        if replaced.is_some_and(|replaced| replaced.remove(id).is_some()) {
            json_file::write(&self.path, &images)?;
        }
        Ok(())
    }

    /// When all of the app's images were last updated by themselves, in ms since 1970.
    pub fn last_nightly_update(&self) -> Result<Option<u64>, JsonFileError> {
        Ok(self.read()?.last_nightly_update)
    }

    pub fn note_nightly_update(&self, now: u64) -> Result<(), JsonFileError> {
        let mut images = self.read()?;
        images.last_nightly_update = Some(now);
        json_file::write(&self.path, &images)
    }

    /// Adds the ID of an image that an earlier version of the app noted without one.
    pub fn add_id(
        &self,
        engine: &EngineId,
        reference: &str,
        id: &str,
    ) -> Result<(), JsonFileError> {
        // It may have been forgotten or noted again since the caller looked.
        match self.load(engine)?.get(reference) {
            Some(None) => self.record(engine, reference, id),
            _ => Ok(()),
        }
    }

    pub fn last_used(&self, engine: &EngineId) -> Result<LastUses, JsonFileError> {
        let mut images = self.read()?;
        Ok(images.last_used.remove(engine).unwrap_or_default())
    }

    /// Notes that a job started in `reference` at `now`, if that is one of the app's images. Without
    /// the ID of the image, or without a noted one, only the name can tell.
    pub fn note_use(
        &self,
        engine: &EngineId,
        reference: &str,
        id: Option<&str>,
        now: u64,
    ) -> Result<(), JsonFileError> {
        let mut images = self.read()?;
        let used = short_name(reference);
        let ids = images.ids.get(engine);
        let is_used = |noted: &&String| match (id, ids.and_then(|ids| ids.get(*noted))) {
            (Some(id), Some(noted_id)) => is_same_image(id, noted_id),
            _ => short_name(noted) == used,
        };
        let pulled = images.engines.get(engine).into_iter().flatten();
        let noted: Vec<_> = pulled.filter(is_used).cloned().collect();
        if noted.is_empty() {
            return Ok(());
        }
        let last_used = images.last_used.entry(engine.clone()).or_default();
        for reference in noted {
            let at = last_used.entry(reference).or_default();
            // The note of a job that started before can come later.
            *at = now.max(*at);
        }
        json_file::write(&self.path, &images)
    }

    /// Since when each of the app's images wasn't used: the later of when the app first saw it and of the
    /// last start of a job in it. One without either date is first seen `now`. An update changes nothing.
    pub fn unused_since(
        &self,
        engine: &EngineId,
        now: u64,
    ) -> Result<BTreeMap<String, u64>, JsonFileError> {
        let mut images = self.read()?;
        let last_used = images.last_used.remove(engine).unwrap_or_default();
        let first_seen = images.first_seen.entry(engine.clone()).or_default();
        let (mut dates, mut is_new) = (BTreeMap::new(), false);
        for reference in images.engines.get(engine).into_iter().flatten() {
            let dated = last_used.get(reference).max(first_seen.get(reference));
            let date = dated.copied().unwrap_or(now);
            if dated.is_none() {
                first_seen.insert(reference.clone(), now);
                is_new = true;
            }
            dates.insert(reference.clone(), date);
        }
        if is_new {
            images.last_used.insert(engine.clone(), last_used);
            json_file::write(&self.path, &images)?;
        }
        Ok(dates)
    }

    /// Forgets them under every spelling, since a note that stays could cover an image of the user.
    pub fn forget(
        &self,
        engine: &EngineId,
        references: &BTreeSet<String>,
    ) -> Result<(), JsonFileError> {
        let forgotten = short_names(references);
        self.forget_where(engine, |reference, _| {
            forgotten.contains(&short_name(reference))
        })
    }

    /// Forgets the notes that are still as they were `read`. An update can have changed one since.
    pub fn forget_unchanged(
        &self,
        engine: &EngineId,
        read: &PulledIds,
    ) -> Result<(), JsonFileError> {
        self.forget_where(engine, |reference, id| {
            read.get(reference)
                .is_some_and(|read| read.as_deref() == id)
        })
    }

    fn forget_where(
        &self,
        engine: &EngineId,
        is_forgotten: impl Fn(&str, Option<&str>) -> bool,
    ) -> Result<(), JsonFileError> {
        let mut images = self.read()?;
        let Some(pulled) = images.engines.get_mut(engine) else {
            return Ok(());
        };
        let mut ids = images.ids.get_mut(engine);
        let mut last_used = images.last_used.get_mut(engine);
        let mut first_seen = images.first_seen.get_mut(engine);
        let count = pulled.len();
        pulled.retain(|reference| {
            let id = ids.as_ref().and_then(|ids| ids.get(reference));
            if !is_forgotten(reference, id.map(String::as_str)) {
                return true;
            }
            ids.as_mut().map(|ids| ids.remove(reference));
            last_used.as_mut().map(|uses| uses.remove(reference));
            first_seen.as_mut().map(|dates| dates.remove(reference));
            false
        });
        if pulled.len() == count {
            return Ok(());
        }
        json_file::write(&self.path, &images)
    }

    fn read(&self) -> Result<PulledImages, JsonFileError> {
        Ok(json_file::read(&self.path)?.unwrap_or_default())
    }
}

/// Images on a Docker-compatible engine.
#[derive(Clone)]
pub struct DockerImages {
    docker: Docker,
}

impl DockerImages {
    pub fn new(docker: Docker) -> Self {
        Self { docker }
    }

    /// The images among `pulled` that are on the engine.
    pub async fn cache(&self, pulled: &BTreeSet<String>) -> Result<ImageCache, ImageError> {
        let summaries = self
            .docker
            .list_images(Some(ListImagesOptions {
                all: false,
                ..Default::default()
            }))
            .await?;
        Ok(ImageCache::of(
            summaries
                .into_iter()
                .map(|summary| CachedImage {
                    id: summary.id,
                    tags: summary
                        .repo_tags
                        .into_iter()
                        .filter(|tag| tag != "<none>:<none>")
                        .collect(),
                    digests: summary.repo_digests,
                    size: summary.size.max(0) as u64,
                    containers: u64::try_from(summary.containers).ok(),
                })
                .collect(),
            pulled,
        ))
    }
}

impl ImageStore for DockerImages {
    async fn id(&self, reference: &str) -> Result<Option<String>, ImageError> {
        match self
            .docker
            .inspect_image(
                reference,
                None::<bollard::query_parameters::InspectImageOptions>,
            )
            .await
        {
            Ok(image) => image
                .id
                .map(Some)
                .ok_or_else(|| ImageError::new("the engine doesn't say which image it has")),
            Err(bollard::errors::Error::DockerResponseServerError {
                status_code: 404, ..
            }) => Ok(None),
            Err(error) => Err(error.into()),
        }
    }

    async fn sizes(&self) -> Result<BTreeMap<String, u64>, ImageError> {
        let summaries = self.docker.list_images(None::<ListImagesOptions>).await?;
        let sizes = summaries
            .into_iter()
            .map(|image| (image.id, image.size.max(0) as u64));
        Ok(sizes.collect())
    }

    async fn pull(
        &self,
        reference: &str,
        login: Option<&RegistryLogin>,
        on_progress: &OnProgress<'_>,
    ) -> Result<(), ImageError> {
        let options = CreateImageOptions {
            from_image: Some(reference.to_string()),
            ..Default::default()
        };
        let mut lines = self
            .docker
            .create_image(Some(options), None, Some(credentials_of(login)));
        let mut layers = Layers::default();
        while let Some(line) = lines.next().await {
            on_progress(layers.update(&line?));
        }
        Ok(())
    }

    async fn remove(&self, reference: &str) -> Result<Removal, ImageError> {
        let options = RemoveImageOptions {
            force: false,
            noprune: false,
            ..Default::default()
        };
        let image = match self
            .docker
            .inspect_image(
                reference,
                None::<bollard::query_parameters::InspectImageOptions>,
            )
            .await
        {
            Ok(image) => image,
            Err(bollard::errors::Error::DockerResponseServerError {
                status_code: 404, ..
            }) => return Ok(Removal::Missing),
            Err(error) => return Err(error.into()),
        };
        // Asked to remove a digest or an ID, Docker can also remove the tags that the user gave the
        // image. The app's own tags are pruned before, as they are sorted in front of the digests.
        let has_tags = image.repo_tags.is_some_and(|tags| !tags.is_empty());
        if (reference.contains('@') || is_id(reference)) && has_tags {
            return Ok(Removal::HasTag);
        }
        let size = image.size.unwrap_or(0).max(0) as u64;
        match self
            .docker
            .remove_image(reference, Some(options), None)
            .await
        {
            // Only untagged when the image has another tag: no space is freed then.
            Ok(items) => Ok(Removal::Removed {
                space_reclaimed: if items.iter().any(|item| item.deleted.is_some()) {
                    size
                } else {
                    0
                },
            }),
            Err(bollard::errors::Error::DockerResponseServerError {
                status_code: 409, ..
            }) => Ok(Removal::InUse),
            Err(bollard::errors::Error::DockerResponseServerError {
                status_code: 404, ..
            }) => Ok(Removal::Missing),
            Err(error) => Err(error.into()),
        }
    }

    async fn containers_of(&self, id: &str) -> Result<Vec<ImageContainer>, ImageError> {
        // Not with the filter `ancestor`, which also finds containers of images built on this one.
        let options = ListContainersOptions {
            all: true,
            ..Default::default()
        };
        let containers = self.docker.list_containers(Some(options)).await?;
        let has_image = |container: &ContainerSummary| {
            let image = container.image_id.as_deref();
            image.is_some_and(|image| is_same_image(image, id))
        };
        Ok(containers
            .into_iter()
            .filter(has_image)
            .map(ImageContainer::from)
            .collect())
    }
}

impl ImageRegistry for DockerImages {
    async fn local_digests(&self, reference: &str) -> Result<Vec<String>, ImageError> {
        let options = None::<bollard::query_parameters::InspectImageOptions>;
        let image = self.docker.inspect_image(reference, options).await?;
        Ok(image.repo_digests.unwrap_or_default())
    }

    async fn registry_digest(
        &self,
        reference: &str,
        login: Option<&RegistryLogin>,
    ) -> Result<String, ImageError> {
        let credentials = Some(credentials_of(login));
        let about = self
            .docker
            .inspect_registry_image(reference, credentials)
            .await
            .map_err(lookup_error)?;
        let digest = about.descriptor.digest;
        digest.ok_or_else(|| ImageError::new("the registry doesn't say which version it has"))
    }
}

/// Never none at all: Podman would then use its own logins, also for an image that may not have one.
/// Empty ones keep it from that, and mean no login to Docker.
fn credentials_of(login: Option<&RegistryLogin>) -> DockerCredentials {
    login.map_or_else(Default::default, RegistryLogin::credentials)
}

/// Podman before version 6.2 has no such lookup. How it says so must not be taken for a registry
/// without the image, for which a login could help.
fn lookup_error(error: bollard::errors::Error) -> ImageError {
    const NO_SUCH_REQUEST: [&str; 2] = ["not found", "404 page not found"];
    match &error {
        bollard::errors::Error::DockerResponseServerError {
            status_code: 404,
            message,
        } if NO_SUCH_REQUEST.contains(&message.trim().to_lowercase().as_str()) => {
            ImageError::new("this engine can't look into a registry")
        }
        _ => error.into(),
    }
}

/// Whether it is the ID of an image. No engine takes such a name for one.
fn is_id(reference: &str) -> bool {
    const HASH_LENGTH: usize = 64;
    let hash = reference.strip_prefix("sha256:").unwrap_or(reference);
    hash.len() == HASH_LENGTH && hash.chars().all(|c| c.is_ascii_hexdigit())
}

/// Engines write an ID with or without the kind of hash in front.
pub(crate) fn is_same_image(id: &str, other: &str) -> bool {
    let hash = |id: &str| id.strip_prefix("sha256:").unwrap_or(id).to_string();
    hash(id) == hash(other)
}

impl From<ContainerSummary> for ImageContainer {
    fn from(container: ContainerSummary) -> Self {
        let job_id = container.labels.unwrap_or_default().remove(JOB_ID_LABEL);
        let name = container.names.unwrap_or_default().into_iter().next();
        let name = name.map(|name| name.trim_start_matches('/').to_string());
        Self {
            name: name.or(container.id).unwrap_or_default(),
            is_running: container.state == Some(ContainerSummaryStateEnum::RUNNING),
            job_id: job_id.and_then(|id| id.parse().ok()),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(unix)]
    use crate::image_refusal::Refusal;
    use std::collections::HashSet;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Mutex;

    #[test]
    fn suggests_each_image_once() {
        let own = ["fedora:latest", DEFAULT_IMAGE, FULL_IMAGE].map(String::from);

        let suggested = suggested_images(&own);

        assert_eq!(suggested.len(), CATALOGUE.len() + 2);
        assert_eq!(suggested[0], DEFAULT_IMAGE);
        assert_eq!(
            suggested[CATALOGUE.len()..],
            ["fedora:latest", FULL_IMAGE].map(String::from)
        );
    }

    #[test]
    fn accepts_plain_image_references_only() {
        for good in [
            "ubuntu",
            "ghcr.io/catthehacker/ubuntu:act-24.04",
            "localhost:5000/team/app@sha256:abc123",
        ] {
            assert!(is_valid_reference(good), "{good}");
        }
        for bad in ["", "-flag", "ubuntu latest", "a;rm -rf", &"a".repeat(256)] {
            assert!(!is_valid_reference(bad), "{bad}");
        }
    }

    #[test]
    fn prefers_the_pick_input_then_the_repository_default() {
        assert_eq!(
            choose_image(Some("node:22"), Some("ubuntu:24.04")),
            "node:22"
        );
        assert_eq!(choose_image(None, Some("ubuntu:24.04")), "ubuntu:24.04");
        assert_eq!(choose_image(None, None), DEFAULT_IMAGE);
        assert_eq!(choose_image(Some(""), None), DEFAULT_IMAGE);
        assert_eq!(
            choose_image(Some("bad image"), Some("ubuntu:24.04")),
            "ubuntu:24.04"
        );
    }

    #[test]
    fn tags_untagged_references_as_latest() {
        assert_eq!(with_default_tag("ubuntu"), "ubuntu:latest");
        assert_eq!(
            with_default_tag("localhost:5000/app"),
            "localhost:5000/app:latest"
        );
        assert_eq!(with_default_tag("ubuntu:24.04"), "ubuntu:24.04");
        assert_eq!(with_default_tag("app@sha256:abc"), "app@sha256:abc");
    }

    #[test]
    fn has_one_short_name_for_all_spellings_of_an_image() {
        for (short, spellings) in [
            (
                "python:3",
                vec![
                    "python:3",
                    "library/python:3",
                    "docker.io/python:3",
                    "docker.io/library/python:3",
                    "index.docker.io/python:3",
                    "index.docker.io/library/python:3",
                ],
            ),
            (
                "python:latest",
                vec![
                    "python",
                    "docker.io/library/python",
                    "library/python:latest",
                ],
            ),
            (
                "octo/ci:1",
                vec![
                    "octo/ci:1",
                    "docker.io/octo/ci:1",
                    "index.docker.io/octo/ci:1",
                ],
            ),
            (
                "python@sha256:abc",
                vec!["python@sha256:abc", "docker.io/library/python@sha256:abc"],
            ),
        ] {
            for spelling in spellings {
                assert_eq!(short_name(spelling), short, "{spelling}");
            }
        }
    }

    #[test]
    fn keeps_the_name_of_an_image_that_is_another_one() {
        for other in [
            "ghcr.io/library/python:3",
            "quay.io/python:3",
            "localhost/python:3",
            "localhost:5000/library/python:3",
            "docker.io.example.com/library/python:3",
            "octo/library/python:3",
            "library/octo/python:3",
            "docker.io/localhost/python:3",
            "docker.io/Octo/python:3",
        ] {
            assert_eq!(short_name(other), other);
        }
    }

    #[test]
    fn knows_the_registry_like_docker_does() {
        for (reference, of_registry, full) in [
            ("python:3", "docker.io", "docker.io/library/python:3"),
            ("octo/ci:1", "docker.io", "docker.io/octo/ci:1"),
            ("docker.io/octo/ci", "docker.io", "docker.io/octo/ci"),
            ("index.docker.io/ci", "docker.io", "docker.io/library/ci"),
            ("ghcr.io/octo/ci:1", "ghcr.io", "ghcr.io/octo/ci:1"),
            ("localhost/ci", "localhost", "localhost/ci"),
            ("localhost:5000/ci", "localhost:5000", "localhost:5000/ci"),
            // Without this, the login for Docker Hub could go to a machine called `Octo`.
            ("Octo/ci:1", "Octo", "Octo/ci:1"),
        ] {
            assert_eq!(registry(reference), of_registry, "{reference}");
            assert_eq!(full_name(reference), full, "{reference}");
        }
    }

    /// An engine that knows `cached` images; pulls are counted and add the image.
    #[derive(Default)]
    struct FakeStore {
        cached: Mutex<HashSet<String>>,
        pulls: AtomicUsize,
        /// So many pulls fail before one works.
        failing_pulls: usize,
    }

    impl ImageStore for FakeStore {
        async fn id(&self, reference: &str) -> Result<Option<String>, ImageError> {
            let cached = self.cached.lock().unwrap();
            Ok(cached.get(reference).map(|name| format!("sha256:{name}")))
        }

        async fn sizes(&self) -> Result<BTreeMap<String, u64>, ImageError> {
            unreachable!("only a download that is noted asks for them")
        }

        async fn pull(
            &self,
            reference: &str,
            _: Option<&RegistryLogin>,
            _: &OnProgress<'_>,
        ) -> Result<(), ImageError> {
            let earlier_pulls = self.pulls.fetch_add(1, Ordering::SeqCst);
            if reference.starts_with("missing") {
                return Err(ImageError::new("manifest unknown"));
            }
            if earlier_pulls < self.failing_pulls {
                return Err(ImageError::new("registry unavailable"));
            }
            self.cached.lock().unwrap().insert(reference.to_string());
            Ok(())
        }

        async fn remove(&self, _: &str) -> Result<Removal, ImageError> {
            unreachable!("nothing here removes an image")
        }

        async fn containers_of(&self, _: &str) -> Result<Vec<ImageContainer>, ImageError> {
            unreachable!("only a removal asks for them")
        }
    }

    fn references(references: &[&str]) -> BTreeSet<String> {
        references.iter().map(|r| r.to_string()).collect()
    }

    fn with_ids(images: &[(&str, &str)]) -> PulledIds {
        let images = images.iter();
        images
            .map(|(reference, id)| (reference.to_string(), Some(id.to_string())))
            .collect()
    }

    #[test]
    fn lists_only_the_images_it_pulled() {
        let image = |tags: &[&str], digests: &[&str]| CachedImage {
            id: format!("sha256:{}", tags.len() + digests.len()),
            tags: tags.iter().map(|t| t.to_string()).collect(),
            digests: digests.iter().map(|d| d.to_string()).collect(),
            size: 1,
            containers: None,
        };
        let pulled = references(&["node:22", "app@sha256:abc"]);

        let cache = ImageCache::of(
            vec![
                image(&["node:22", "node:lts"], &[]),
                image(&[], &["app@sha256:abc"]),
                image(&["my-own:dev"], &[]),
            ],
            &pulled,
        );

        assert_eq!(cache.images.len(), 2);
        assert_eq!(cache.total_size, 2);
    }

    #[test]
    fn lists_an_image_whichever_name_the_engine_and_the_app_have_for_it() {
        const DOCKER_LISTS: &str = "node:22";
        const PODMAN_LISTS: &str = "docker.io/library/node:22";
        for listed in [DOCKER_LISTS, PODMAN_LISTS] {
            for noted in [DOCKER_LISTS, PODMAN_LISTS] {
                let image = CachedImage {
                    id: "sha256:a".into(),
                    tags: vec![listed.into()],
                    digests: vec![],
                    size: 1,
                    containers: None,
                };
                let cache = ImageCache::of(vec![image], &references(&[noted]));
                assert_eq!(cache.images.len(), 1, "{noted} is listed as {listed}");
            }
        }
    }

    #[test]
    fn remembers_the_images_it_pulled() {
        let dir = tempfile::tempdir().unwrap();
        let file = PulledImagesFile::new(dir.path().join("images.json"));
        let engine = EngineId("orbstack".into());
        assert!(file.load(&engine).unwrap().is_empty());

        file.record(&engine, "node:22", "sha256:a").unwrap();
        file.record(&engine, "ruby:3", "sha256:b").unwrap();
        file.record(&engine, "ruby:3", "sha256:c").unwrap();
        file.forget(&engine, &references(&["node:22"])).unwrap();

        let expected = with_ids(&[("ruby:3", "sha256:c")]);
        assert_eq!(file.load(&engine).unwrap(), expected);
    }

    /// The file as the first versions wrote it.
    fn earlier_version_noted_node(dir: &tempfile::TempDir) -> PathBuf {
        let path = dir.path().join("images.json");
        std::fs::write(&path, r#"{"engines":{"orbstack":["node:22"]}}"#).unwrap();
        path
    }

    #[test]
    fn still_knows_the_images_that_an_earlier_version_noted() {
        let dir = tempfile::tempdir().unwrap();
        let file = PulledImagesFile::new(earlier_version_noted_node(&dir));
        let engine = EngineId("orbstack".into());

        file.record(&engine, "ruby:3", "sha256:b").unwrap();

        let mut expected = with_ids(&[("ruby:3", "sha256:b")]);
        expected.insert("node:22".into(), None);
        assert_eq!(file.load(&engine).unwrap(), expected);

        file.add_id(&engine, "node:22", "sha256:a").unwrap();
        // One that is known, and one that the app didn't note.
        file.add_id(&engine, "ruby:3", "sha256:other").unwrap();
        file.add_id(&engine, "my-own:dev", "sha256:c").unwrap();

        let expected = with_ids(&[("node:22", "sha256:a"), ("ruby:3", "sha256:b")]);
        assert_eq!(file.load(&engine).unwrap(), expected);
    }

    fn last_used(images: &[(&str, u64)]) -> LastUses {
        let images = images.iter();
        images
            .map(|(reference, at)| (reference.to_string(), *at))
            .collect()
    }

    #[test]
    fn remembers_when_a_job_last_started_in_an_image_of_its_own() {
        let dir = tempfile::tempdir().unwrap();
        let path = earlier_version_noted_node(&dir);
        let file = PulledImagesFile::new(&path);
        let (engine, other) = (EngineId("orbstack".into()), EngineId("docker".into()));
        file.record(&engine, "ruby:3", "sha256:b").unwrap();
        file.record(&other, "ruby:3", "sha256:b").unwrap();
        // A download is no use.
        assert_eq!(file.last_used(&engine).unwrap(), last_used(&[]));

        let note = |reference, id, now| file.note_use(&engine, reference, id, now).unwrap();
        // Noted without an ID.
        note("docker.io/library/node:22", Some("sha256:a"), 5);
        // The engine didn't say which image it is.
        note("ruby:3", None, 7);
        note("ruby:3", None, 6);
        // One that the user pulled.
        note("my-own:dev", Some("sha256:c"), 8);

        let file = PulledImagesFile::new(&path);
        let expected = last_used(&[("node:22", 5), ("ruby:3", 7)]);
        assert_eq!(file.last_used(&engine).unwrap(), expected);
        assert_eq!(file.last_used(&other).unwrap(), last_used(&[]));
        assert!(!std::fs::read_to_string(&path).unwrap().contains("my-own"));

        file.forget(&engine, &references(&["docker.io/library/ruby:3"]))
            .unwrap();
        file.record(&engine, "ruby:3", "sha256:b").unwrap();
        assert_eq!(
            file.last_used(&engine).unwrap(),
            last_used(&[("node:22", 5)])
        );
    }

    /// The folder is gone once the first value is dropped.
    fn file_with_ruby() -> (tempfile::TempDir, PulledImagesFile, EngineId) {
        let dir = tempfile::tempdir().unwrap();
        let file = PulledImagesFile::new(dir.path().join("images.json"));
        let engine = EngineId("orbstack".into());
        file.record(&engine, "ruby:3", "sha256:b").unwrap();
        (dir, file, engine)
    }

    fn dates(file: &PulledImagesFile, engine: &str, now: u64) -> LastUses {
        file.unused_since(&EngineId(engine.into()), now).unwrap()
    }

    #[test]
    fn an_image_without_a_date_counts_from_when_the_app_first_sees_it() {
        let dir = tempfile::tempdir().unwrap();
        let path = earlier_version_noted_node(&dir);
        let file = PulledImagesFile::new(&path);
        let engine = EngineId("orbstack".into());
        file.record(&engine, "ruby:3", "sha256:b").unwrap();
        file.note_use(&engine, "ruby:3", None, 3).unwrap();

        let expected = last_used(&[("node:22", 5), ("ruby:3", 3)]);
        assert_eq!(dates(&file, "orbstack", 5), expected);
        let file = PulledImagesFile::new(&path);
        assert_eq!(dates(&file, "orbstack", 9), expected);
        assert!(dates(&file, "docker", 9).is_empty());

        // The date that the window shows is only about jobs.
        let shown = file.last_used(&engine).unwrap();
        assert_eq!(shown, last_used(&[("ruby:3", 3)]));
    }

    #[test]
    fn the_later_date_of_an_image_counts() {
        let (_dir, file, engine) = file_with_ruby();
        dates(&file, "orbstack", 5);

        for (used, counts) in [(4, 5), (7, 7)] {
            file.note_use(&engine, "ruby:3", None, used).unwrap();
            assert_eq!(
                dates(&file, "orbstack", 9),
                last_used(&[("ruby:3", counts)])
            );
        }

        // An update.
        file.record(&engine, "ruby:3", "sha256:newer").unwrap();
        assert_eq!(dates(&file, "orbstack", 9), last_used(&[("ruby:3", 7)]));
    }

    #[test]
    fn an_image_that_is_downloaded_again_has_a_new_date() {
        let (_dir, file, engine) = file_with_ruby();
        dates(&file, "orbstack", 5);

        file.forget(&engine, &references(&["ruby:3"])).unwrap();
        file.record(&engine, "ruby:3", "sha256:b").unwrap();

        assert_eq!(dates(&file, "orbstack", 9), last_used(&[("ruby:3", 9)]));
    }

    #[test]
    fn remembers_the_last_nightly_update_beside_the_images() {
        let (_dir, file, engine) = file_with_ruby();
        assert_eq!(file.last_nightly_update().unwrap(), None);

        file.note_nightly_update(5).unwrap();
        file.record(&engine, "node:22", "sha256:c").unwrap();

        assert_eq!(file.last_nightly_update().unwrap(), Some(5));
        assert_eq!(file.load(&engine).unwrap().len(), 2);
    }

    #[test]
    fn remembers_a_version_that_an_update_replaced_until_it_is_the_apps_again() {
        let dir = tempfile::tempdir().unwrap();
        let path = earlier_version_noted_node(&dir);
        let (engine, other) = (EngineId("orbstack".into()), EngineId("docker".into()));
        let file = PulledImagesFile::new(&path);
        assert!(file.replaced(&engine).unwrap().is_empty());

        for (id, is_new) in [("sha256:a", true), ("sha256:a", false), ("sha256:b", true)] {
            let noted = file.note_replaced(&engine, id, "node:22").unwrap();
            assert_eq!(noted, is_new, "{id}");
        }

        let file = PulledImagesFile::new(&path);
        assert_eq!(file.replaced(&engine).unwrap().len(), 2);
        assert!(file.replaced(&other).unwrap().is_empty());

        file.forget_replaced(&engine, "sha256:b").unwrap();
        let expected = ReplacedIds::from([("sha256:a".into(), "node:22".into())]);
        assert_eq!(file.replaced(&engine).unwrap(), expected);

        // The registry went back to it.
        file.record(&engine, "node:22", "sha256:a").unwrap();
        assert!(file.replaced(&engine).unwrap().is_empty());
    }

    #[test]
    fn forgets_no_note_that_changed_since_it_was_read() {
        let dir = tempfile::tempdir().unwrap();
        let file = PulledImagesFile::new(dir.path().join("images.json"));
        let engine = EngineId("orbstack".into());
        for reference in ["node:22", "ruby:3"] {
            file.record(&engine, reference, "sha256:old").unwrap();
            file.note_use(&engine, reference, None, 5).unwrap();
        }
        let read = file.load(&engine).unwrap();
        file.record(&engine, "node:22", "sha256:new").unwrap();

        file.forget_unchanged(&engine, &read).unwrap();

        let expected = with_ids(&[("node:22", "sha256:new")]);
        assert_eq!(file.load(&engine).unwrap(), expected);
        assert_eq!(
            file.last_used(&engine).unwrap(),
            last_used(&[("node:22", 5)])
        );
    }

    #[test]
    fn keeps_the_images_of_each_engine_apart() {
        let dir = tempfile::tempdir().unwrap();
        let file = PulledImagesFile::new(dir.path().join("images.json"));
        let (first, second) = (EngineId("orbstack".into()), EngineId("docker".into()));
        file.record(&first, "node:22", "sha256:a").unwrap();
        file.record(&second, "ruby:3", "sha256:b").unwrap();

        file.forget(&second, &references(&["node:22", "ruby:3"]))
            .unwrap();

        let expected = with_ids(&[("node:22", "sha256:a")]);
        assert_eq!(file.load(&first).unwrap(), expected);
        assert!(file.load(&second).unwrap().is_empty());
    }

    #[test]
    fn does_not_claim_images_recorded_without_an_engine() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("images.json");
        std::fs::write(&path, r#"{"pulled":["node:22"]}"#).unwrap();
        let file = PulledImagesFile::new(path);
        let engine = EngineId("orbstack".into());

        assert!(file.load(&engine).unwrap().is_empty());
        file.record(&engine, "ruby:3", "sha256:b").unwrap();

        let expected = with_ids(&[("ruby:3", "sha256:b")]);
        assert_eq!(file.load(&engine).unwrap(), expected);
    }

    #[tokio::test]
    async fn pulls_once_and_then_uses_the_cache() {
        let store = FakeStore::default();

        assert_eq!(
            ensure(&store, "node:22", &|_| {}).await.unwrap(),
            Ensured::Pulled
        );
        assert_eq!(
            ensure(&store, "node:22", &|_| {}).await.unwrap(),
            Ensured::Cached
        );
        assert_eq!(store.pulls.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn checks_untagged_images_as_latest() {
        let store = FakeStore::default();
        store.cached.lock().unwrap().insert("node:latest".into());

        assert_eq!(
            ensure(&store, "node", &|_| {}).await.unwrap(),
            Ensured::Cached
        );
    }

    #[tokio::test]
    async fn reports_a_failed_pull() {
        let store = FakeStore::default();

        assert!(ensure(&store, "missing:1", &|_| {}).await.is_err());
    }

    #[test]
    fn sorts_the_cache_by_size_and_sums_it() {
        let image = |tag: &str, size| CachedImage {
            id: format!("sha256:{tag}"),
            tags: vec![tag.into()],
            digests: vec![],
            size,
            containers: None,
        };

        let cache = ImageCache::of(
            vec![image("small:1", 10), image("big:1", 100)],
            &references(&["small:1", "big:1"]),
        );

        assert_eq!(cache.total_size, 110);
        assert_eq!(cache.images[0].tags, vec!["big:1".to_string()]);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn an_image_with_a_tag_is_not_removed_by_its_id() {
        let id = "a".repeat(64);
        for reference in [format!("sha256:{id}"), id] {
            let body = r#"{"RepoTags":["my-own:dev"]}"#;
            // Any other request would find nobody.
            let (_dir, images) = engine_that_answers("200 OK", body.into());

            let removal = images.remove(&reference).await;

            assert_eq!(removal.unwrap(), Removal::HasTag, "{reference}");
        }
    }

    /// It answers one request, and lives as long as the folder.
    #[cfg(unix)]
    fn engine_that_answers(
        status: &'static str,
        body: String,
    ) -> (tempfile::TempDir, DockerImages) {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let dir = tempfile::tempdir().unwrap();
        let socket = dir.path().join("docker.sock");
        let listener = tokio::net::UnixListener::bind(&socket).unwrap();
        tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            let _ = stream.read(&mut [0u8; 4096]).await;
            let head =
                format!("HTTP/1.1 {status}\r\ncontent-type: application/json\r\nconnection: close");
            let _ = stream
                .write_all(format!("{head}\r\n\r\n{body}").as_bytes())
                .await;
        });
        let docker = crate::engine::connect(socket.to_str().unwrap()).unwrap();
        (dir, DockerImages::new(docker))
    }

    /// An engine on a unix socket that answers one request with these lines of JSON.
    #[cfg(unix)]
    async fn pull_from_fake_engine(lines: &[&str]) -> (Result<(), ImageError>, Vec<PullProgress>) {
        let body = lines.join("\r\n") + "\r\n";
        let (_dir, images) = engine_that_answers("200 OK", body);
        let seen = Mutex::new(vec![]);
        let result = images
            .pull("node:22", None, &|progress| {
                seen.lock().unwrap().push(progress)
            })
            .await;
        (result, seen.into_inner().unwrap())
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn reads_the_progress_of_a_pull_from_the_engine() {
        let (result, seen) = pull_from_fake_engine(&[
            r#"{"status":"Pulling from library/node","id":"22"}"#,
            r#"{"status":"Pulling fs layer","progressDetail":{},"id":"a1"}"#,
            r#"{"status":"Downloading","progressDetail":{"current":5,"total":10},"progress":"[=>  ]","id":"a1"}"#,
            r#"{"status":"Pull complete","progressDetail":{},"id":"a1"}"#,
            r#"{"status":"Status: Downloaded newer image for node:22"}"#,
        ])
        .await;

        assert!(result.is_ok(), "{result:?}");
        assert!(seen.contains(&PullProgress::Downloading {
            received: 5,
            total: 10,
            all_layers: true
        }));
        assert_eq!(seen.last(), Some(&PullProgress::Unpacking));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn reports_an_error_the_engine_sends_during_a_pull() {
        let (result, _) = pull_from_fake_engine(&[
            r#"{"status":"Pulling fs layer","progressDetail":{},"id":"a1"}"#,
            r#"{"errorDetail":{"message":"no space left on device"},"error":"no space left on device"}"#,
        ])
        .await;

        assert!(result.unwrap_err().to_string().contains("no space left"));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn reads_which_version_the_registry_has() {
        let body = r#"{"Descriptor":{"digest":"sha256:new","size":5},"Platforms":[]}"#;
        let (_dir, images) = engine_that_answers("200 OK", body.into());

        let digest = images.registry_digest("node:22", None).await;

        assert_eq!(digest.unwrap(), "sha256:new");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn an_engine_without_the_lookup_is_no_registry_without_the_image() {
        for (body, is_refusal) in [
            ("Not Found\n", false),
            ("404 page not found\n", false),
            (r#"{"message":"manifest unknown: node:22"}"#, true),
        ] {
            let (_dir, images) = engine_that_answers("404 Not Found", body.into());

            let error = images.registry_digest("node:22", None).await.unwrap_err();

            // A refusal is what makes the app read a login.
            assert_eq!(Refusal::of(&error).is_some(), is_refusal, "{error}");
        }
    }

    #[tokio::test(start_paused = true)]
    async fn tests_with_a_real_engine_get_over_a_short_outage_of_a_registry() {
        let store = FakeStore {
            failing_pulls: 2,
            ..Default::default()
        };

        let ensured = crate::real_engine::image(&store, "node:22").await;

        assert_eq!(ensured, Ensured::Pulled);
    }

    #[tokio::test(start_paused = true)]
    #[should_panic(expected = "could not get missing:1: manifest unknown")]
    async fn tests_with_a_real_engine_fail_without_their_image() {
        crate::real_engine::image(&FakeStore::default(), "missing:1").await;
    }

    /// Needs a running engine that can reach Docker Hub. It removes the image again, so it is one
    /// that no other test uses, and that it doesn't touch if it was there before.
    #[tokio::test]
    #[ignore = "needs a running container engine"]
    async fn real_engine_images() {
        const IMAGE: &str = "busybox:1.36.1-musl";
        let socket = crate::real_engine::socket().await;
        let images = DockerImages::new(crate::engine::connect(&socket).unwrap());

        let first = crate::real_engine::image(&images, IMAGE).await;
        assert_eq!(
            first,
            Ensured::Pulled,
            "{IMAGE} was already there. If you don't need it, remove it and run this again"
        );
        let second = ensure(&images, IMAGE, &|_| {}).await.unwrap();
        let cache = images.cache(&references(&[IMAGE])).await.unwrap();

        println!("cache: {cache:?}");
        assert_eq!(second, Ensured::Cached);
        assert!(cache
            .images
            .iter()
            .any(|image| image.tags.contains(&IMAGE.to_string())));
        // The engine takes the same names for one image as the app.
        let id = images.id(IMAGE).await.unwrap();
        for registry in ["", "docker.io/", "index.docker.io/"] {
            for folder in ["", OFFICIAL_IMAGES] {
                let name = format!("{registry}{folder}{IMAGE}");
                assert_eq!(images.id(&name).await.unwrap(), id, "{name}");
                assert_eq!(short_name(&name), IMAGE);
            }
        }
        let removal = images.remove(IMAGE).await.unwrap();
        assert!(
            matches!(removal, Removal::Removed { space_reclaimed } if space_reclaimed > 0),
            "{removal:?}"
        );
        assert!(!images.exists(IMAGE).await.unwrap());
    }
}
