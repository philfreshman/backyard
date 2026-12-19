//! Container images for jobs: which image a run uses, pulling it ahead of the job, and the
//! local image cache the Settings screen shows and prunes.

use bollard::query_parameters::{CreateImageOptions, ListImagesOptions, PruneImagesOptions};
use bollard::Docker;
use futures_util::StreamExt;
use serde::Serialize;
use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::sync::Mutex;

/// What `ubuntu-latest` jobs get unless the repository or the `pick` step says otherwise:
/// an Ubuntu 24.04 image with the tools GitHub's runners have and the runner's dependencies.
pub const DEFAULT_IMAGE: &str = "ghcr.io/catthehacker/ubuntu:act-24.04";

/// Images to suggest for a repository's default.
pub const SUGGESTED_IMAGES: [&str; 2] = [DEFAULT_IMAGE, "ghcr.io/catthehacker/ubuntu:full-24.04"];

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

#[derive(Debug, thiserror::Error)]
#[error("{0}")]
pub struct ImageError(String);

impl From<bollard::errors::Error> for ImageError {
    fn from(error: bollard::errors::Error) -> Self {
        Self(error.to_string())
    }
}

/// The engine operations image handling needs.
pub trait ImageStore: Send + Sync {
    fn exists(&self, reference: &str) -> impl Future<Output = Result<bool, ImageError>> + Send;
    fn pull(&self, reference: &str) -> impl Future<Output = Result<(), ImageError>> + Send;
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Ensured {
    /// Already on disk: the job starts without pulling.
    Cached,
    Pulled,
}

/// Makes sure the image is on disk, pulling it only if it isn't.
pub async fn ensure(store: &impl ImageStore, reference: &str) -> Result<Ensured, ImageError> {
    let reference = with_default_tag(reference);
    if store.exists(&reference).await? {
        return Ok(Ensured::Cached);
    }
    store.pull(&reference).await?;
    Ok(Ensured::Pulled)
}

/// Pulls images for approved runs, at most one pull per image at a time.
#[derive(Default)]
pub struct Prefetcher {
    pulling: Mutex<HashSet<String>>,
}

impl Prefetcher {
    /// Ensures `reference` is on disk; `None` if another prepare is already pulling it.
    pub async fn prepare(
        &self,
        store: &impl ImageStore,
        reference: &str,
    ) -> Result<Option<Ensured>, ImageError> {
        let key = with_default_tag(reference);
        if !self.pulling.lock().unwrap().insert(key.clone()) {
            return Ok(None);
        }
        let result = ensure(store, &key).await;
        self.pulling.lock().unwrap().remove(&key);
        result.map(Some)
    }
}

/// An image in the engine's cache.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CachedImage {
    pub id: String,
    /// `name:tag` references; empty for untagged (dangling) images.
    pub tags: Vec<String>,
    /// Bytes, including layers shared with other images.
    pub size: u64,
    /// Containers using the image, if the engine reports it.
    pub containers: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImageCache {
    pub images: Vec<CachedImage>,
    /// The sum of the image sizes. Layers shared between images are counted for each of them,
    /// so the space on disk is at most this.
    pub total_size: u64,
}

impl ImageCache {
    pub fn new(mut images: Vec<CachedImage>) -> Self {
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

/// Images on a Docker-compatible engine.
pub struct DockerImages {
    docker: Docker,
}

impl DockerImages {
    pub fn new(docker: Docker) -> Self {
        Self { docker }
    }

    pub async fn cache(&self) -> Result<ImageCache, ImageError> {
        let summaries = self
            .docker
            .list_images(Some(ListImagesOptions {
                all: false,
                ..Default::default()
            }))
            .await?;
        Ok(ImageCache::new(
            summaries
                .into_iter()
                .map(|summary| CachedImage {
                    id: summary.id,
                    tags: summary
                        .repo_tags
                        .into_iter()
                        .filter(|tag| tag != "<none>:<none>")
                        .collect(),
                    size: summary.size.max(0) as u64,
                    containers: u64::try_from(summary.containers).ok(),
                })
                .collect(),
        ))
    }

    /// Removes every image no container uses.
    pub async fn prune(&self) -> Result<Pruned, ImageError> {
        let filters = HashMap::from([("dangling".to_string(), vec!["false".to_string()])]);
        let response = self
            .docker
            .prune_images(Some(PruneImagesOptions {
                filters: Some(filters),
            }))
            .await?;
        Ok(Pruned {
            space_reclaimed: response.space_reclaimed.unwrap_or(0).max(0) as u64,
        })
    }
}

impl ImageStore for DockerImages {
    async fn exists(&self, reference: &str) -> Result<bool, ImageError> {
        match self
            .docker
            .inspect_image(
                reference,
                None::<bollard::query_parameters::InspectImageOptions>,
            )
            .await
        {
            Ok(_) => Ok(true),
            Err(bollard::errors::Error::DockerResponseServerError {
                status_code: 404, ..
            }) => Ok(false),
            Err(error) => Err(error.into()),
        }
    }

    async fn pull(&self, reference: &str) -> Result<(), ImageError> {
        let options = CreateImageOptions {
            from_image: Some(reference.to_string()),
            ..Default::default()
        };
        let mut progress = self.docker.create_image(Some(options), None, None);
        while let Some(update) = progress.next().await {
            update?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;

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

    /// An engine that knows `cached` images; pulls are counted and add the image.
    #[derive(Default)]
    struct FakeStore {
        cached: Mutex<HashSet<String>>,
        pulls: AtomicUsize,
        pull_gate: Option<Arc<tokio::sync::Notify>>,
    }

    impl ImageStore for FakeStore {
        async fn exists(&self, reference: &str) -> Result<bool, ImageError> {
            Ok(self.cached.lock().unwrap().contains(reference))
        }

        async fn pull(&self, reference: &str) -> Result<(), ImageError> {
            self.pulls.fetch_add(1, Ordering::SeqCst);
            if let Some(gate) = &self.pull_gate {
                gate.notified().await;
            }
            if reference.starts_with("missing") {
                return Err(ImageError("manifest unknown".into()));
            }
            self.cached.lock().unwrap().insert(reference.to_string());
            Ok(())
        }
    }

    #[tokio::test]
    async fn pulls_once_and_then_uses_the_cache() {
        let store = FakeStore::default();

        assert_eq!(ensure(&store, "node:22").await.unwrap(), Ensured::Pulled);
        assert_eq!(ensure(&store, "node:22").await.unwrap(), Ensured::Cached);
        assert_eq!(store.pulls.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn checks_untagged_images_as_latest() {
        let store = FakeStore::default();
        store.cached.lock().unwrap().insert("node:latest".into());

        assert_eq!(ensure(&store, "node").await.unwrap(), Ensured::Cached);
    }

    #[tokio::test]
    async fn reports_a_failed_pull() {
        let store = FakeStore::default();

        assert!(ensure(&store, "missing:1").await.is_err());
    }

    #[tokio::test]
    async fn pulls_an_image_only_once_while_runs_are_approved_together() {
        let gate = Arc::new(tokio::sync::Notify::new());
        let store = Arc::new(FakeStore {
            pull_gate: Some(gate.clone()),
            ..Default::default()
        });
        let prefetcher = Arc::new(Prefetcher::default());
        let first = tokio::spawn({
            let (prefetcher, store) = (prefetcher.clone(), store.clone());
            async move { prefetcher.prepare(&*store, "node:22").await.unwrap() }
        });
        while store.pulls.load(Ordering::SeqCst) == 0 {
            tokio::task::yield_now().await;
        }

        assert_eq!(prefetcher.prepare(&*store, "node:22").await.unwrap(), None);

        gate.notify_one();
        assert_eq!(first.await.unwrap(), Some(Ensured::Pulled));
        assert_eq!(
            prefetcher.prepare(&*store, "node:22").await.unwrap(),
            Some(Ensured::Cached)
        );
        assert_eq!(store.pulls.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn sorts_the_cache_by_size_and_sums_it() {
        let image = |tag: &str, size| CachedImage {
            id: format!("sha256:{tag}"),
            tags: vec![tag.into()],
            size,
            containers: None,
        };

        let cache = ImageCache::new(vec![image("small:1", 10), image("big:1", 100)]);

        assert_eq!(cache.total_size, 110);
        assert_eq!(cache.images[0].tags, vec!["big:1".to_string()]);
    }

    /// Needs a running engine that can reach Docker Hub:
    /// `BACKYARD_CI_ENGINE_SOCKET=/var/run/docker.sock cargo test -- --ignored real_engine_images`
    #[tokio::test]
    #[ignore = "needs a running container engine"]
    async fn real_engine_images() {
        let socket = std::env::var("BACKYARD_CI_ENGINE_SOCKET").unwrap();
        let images = DockerImages::new(crate::engine::connect(&socket).unwrap());

        let first = ensure(&images, "busybox:1.36").await.unwrap();
        let second = ensure(&images, "busybox:1.36").await.unwrap();
        let cache = images.cache().await.unwrap();

        println!("first: {first:?}, second: {second:?}, cache: {cache:?}");
        assert_eq!(second, Ensured::Cached);
        assert!(cache
            .images
            .iter()
            .any(|image| image.tags.contains(&"busybox:1.36".to_string())));
        let pruned = images.prune().await.unwrap();
        println!("pruned: {pruned:?}");
        assert!(!images.exists("busybox:1.36").await.unwrap());
    }
}
