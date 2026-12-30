//! The progress of an image download, and the setup guide's download of the default image.

use crate::app_log;
use crate::image_pulls::AppImages;
use crate::images::{Ensured, ImageStore, DEFAULT_IMAGE};
use bollard::models::CreateImageInfo;
use serde::Serialize;
use std::collections::HashMap;
use std::sync::Mutex;

/// What [`DEFAULT_IMAGE`] weighs as a download, taken from its manifests on ghcr.io (590 MB for
/// Intel, 568 MB for Arm). Only for showing progress until the engine knows the real size.
pub const DEFAULT_IMAGE_SIZE: u64 = 590_000_000;

/// How far a pull is, as the engine reports it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PullProgress {
    Downloading {
        received: u64,
        /// The size of the layers whose size is known.
        total: u64,
        /// Whether `total` covers every layer that has to be downloaded.
        all_layers: bool,
    },
    /// Everything is downloaded.
    Unpacking,
}

impl PullProgress {
    pub const START: Self = Self::Downloading {
        received: 0,
        total: 0,
        all_layers: false,
    };
}

pub type OnProgress<'a> = dyn Fn(PullProgress) + Send + Sync + 'a;

#[derive(Default)]
struct Layer {
    received: u64,
    size: Option<u64>,
    is_here: bool,
}

/// Adds up the layers of one pull. Docker reports on each of them separately.
#[derive(Default)]
pub struct Layers(HashMap<String, Layer>);

impl Layers {
    /// Takes in one line of the pull and returns how far the whole image is.
    pub fn update(&mut self, line: &CreateImageInfo) -> PullProgress {
        if let (Some(id), Some(status)) = (&line.id, &line.status) {
            self.update_layer(id, status, line);
        }
        self.progress()
    }

    fn update_layer(&mut self, id: &str, status: &str, line: &CreateImageInfo) {
        match status {
            "Pulling fs layer" | "Waiting" => {
                self.0.entry(id.to_string()).or_default();
            }
            "Downloading" => {
                let layer = self.0.entry(id.to_string()).or_default();
                let bytes = |value: Option<i64>| value.and_then(|v| u64::try_from(v).ok());
                if let Some(detail) = &line.progress_detail {
                    layer.received = bytes(detail.current).unwrap_or(layer.received);
                    layer.size = bytes(detail.total).filter(|size| *size > 0).or(layer.size);
                }
            }
            "Download complete" | "Extracting" | "Pull complete" | "Already exists" => {
                let layer = self.0.entry(id.to_string()).or_default();
                layer.is_here = true;
                layer.received = layer.size.unwrap_or(layer.received);
            }
            // Anything else isn't about a layer, or says nothing about its bytes.
            _ => {}
        }
    }

    fn progress(&self) -> PullProgress {
        let layers = || self.0.values();
        if !self.0.is_empty() && layers().all(|layer| layer.is_here) {
            return PullProgress::Unpacking;
        }
        PullProgress::Downloading {
            received: layers().map(|layer| layer.received).sum(),
            total: layers().filter_map(|layer| layer.size).sum(),
            all_layers: !self.0.is_empty()
                && layers().all(|layer| layer.is_here || layer.size.is_some()),
        }
    }
}

/// Where the download of an image is.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(tag = "name", rename_all = "camelCase")]
pub enum ImageDownload {
    #[default]
    NotStarted,
    #[serde(rename_all = "camelCase")]
    Downloading {
        received: u64,
        total: u64,
        /// The engine hasn't said the size of every layer yet. The total can still change a lot, since
        /// it doesn't download layers that it has from another image.
        is_estimate: bool,
    },
    Unpacking,
    Ready,
    Failed {
        error: String,
    },
}

impl ImageDownload {
    /// `expected_size` is what the image weighs as a download, for as long as the engine hasn't said
    /// it. 0 if nobody knows.
    pub fn of(progress: PullProgress, expected_size: u64) -> Self {
        match progress {
            PullProgress::Unpacking => Self::Unpacking,
            PullProgress::Downloading {
                received,
                total,
                all_layers,
            } => {
                let total = if all_layers {
                    total
                } else {
                    total.max(expected_size)
                };
                Self::Downloading {
                    received: received.min(total),
                    total,
                    is_estimate: !all_layers,
                }
            }
        }
    }

    /// Whether the two would look the same: the engine reports many times per percent.
    pub fn looks_like(&self, other: &Self) -> bool {
        match (self.percent(), other.percent()) {
            (Some(one), Some(two)) => one == two,
            _ => self == other,
        }
    }

    /// With whether it is an estimate.
    fn percent(&self) -> Option<(u64, bool)> {
        match self {
            Self::Downloading {
                received,
                total,
                is_estimate,
            } => Some((received * 100 / total.max(&1), *is_estimate)),
            _ => None,
        }
    }
}

/// Downloads [`DEFAULT_IMAGE`] while the user goes through the guide, so that the first job
/// doesn't have to wait for it.
#[derive(Default)]
pub struct DefaultImage {
    state: Mutex<ImageDownload>,
}

impl DefaultImage {
    pub fn state(&self) -> ImageDownload {
        self.state.lock().unwrap().clone()
    }

    /// Makes sure the image is on the engine and calls `changed` whenever [`Self::state`] does.
    /// Returns `None` if it isn't there, or if someone else is downloading it: ask again later.
    pub async fn fetch(
        &self,
        images: &AppImages<'_, impl ImageStore>,
        changed: &(dyn Fn() + Send + Sync),
    ) -> Option<Ensured> {
        let show = |state: ImageDownload| {
            if self.replace(state) {
                changed();
            }
        };
        let result = images
            .prepare(DEFAULT_IMAGE, &|progress| {
                show(ImageDownload::of(progress, DEFAULT_IMAGE_SIZE));
            })
            .await;
        match result {
            Ok(None) => None,
            Ok(ensured) => {
                show(ImageDownload::Ready);
                ensured
            }
            Err(error) => {
                app_log::error(format_args!("could not download {DEFAULT_IMAGE}: {error}"));
                show(ImageDownload::Failed {
                    error: error.to_string(),
                });
                None
            }
        }
    }

    /// Returns whether the user would see a difference.
    fn replace(&self, next: ImageDownload) -> bool {
        let mut state = self.state.lock().unwrap();
        if state.looks_like(&next) {
            return false;
        }
        *state = next;
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::engine::EngineId;
    use crate::image_access::ImageAccess;
    use crate::image_catalogue::Processor;
    use crate::image_pulls::{ImagePulls, PulledFor};
    use crate::images::{ImageContainer, ImageError, PulledImagesFile, Removal};
    use crate::registry_login::fakes::no_logins;
    use crate::registry_login::RegistryLogin;
    use std::collections::BTreeMap;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;

    /// What Docker sends for one line of `docker pull`.
    fn line(id: &str, status: &str, progress: Option<(i64, i64)>) -> CreateImageInfo {
        serde_json::from_value(serde_json::json!({
            "id": id,
            "status": status,
            "progressDetail": progress.map(|(current, total)| {
                serde_json::json!({ "current": current, "total": total })
            }).unwrap_or(serde_json::json!({})),
        }))
        .unwrap()
    }

    fn after(lines: &[CreateImageInfo]) -> PullProgress {
        let mut layers = Layers::default();
        let mut progress = layers.progress();
        for line in lines {
            progress = layers.update(line);
        }
        progress
    }

    fn downloading(received: u64, total: u64, all_layers: bool) -> PullProgress {
        PullProgress::Downloading {
            received,
            total,
            all_layers,
        }
    }

    #[test]
    fn adds_up_the_layers() {
        let start = [
            line("act-24.04", "Pulling from catthehacker/ubuntu", None),
            line("a", "Pulling fs layer", None),
            line("b", "Pulling fs layer", None),
        ];
        assert_eq!(after(&start), downloading(0, 0, false));

        let halfway = [
            &start[..],
            &[
                line("a", "Downloading", Some((10, 100))),
                line("b", "Waiting", None),
                line("a", "Downloading", Some((60, 100))),
            ],
        ]
        .concat();
        assert_eq!(after(&halfway), downloading(60, 100, false));

        let known = [
            &halfway[..],
            &[
                line("b", "Downloading", Some((5, 50))),
                line("a", "Verifying Checksum", None),
                line("a", "Download complete", None),
            ],
        ]
        .concat();
        assert_eq!(after(&known), downloading(105, 150, true));
    }

    #[test]
    fn unpacks_once_every_layer_is_here() {
        let lines = [
            line("a", "Already exists", None),
            line("b", "Pulling fs layer", None),
            line("b", "Downloading", Some((50, 50))),
            line("b", "Download complete", None),
        ];
        assert_eq!(after(&lines[..3]), downloading(50, 50, true));
        assert_eq!(after(&lines), PullProgress::Unpacking);

        let extracting = [&lines[..], &[line("b", "Extracting", Some((1, 50)))]].concat();
        assert_eq!(after(&extracting), PullProgress::Unpacking);
    }

    #[test]
    fn counts_only_the_layers_that_the_engine_does_not_have() {
        const WHOLE_IMAGE: u64 = 400;
        let lines = [
            line("a", "Already exists", None),
            line("b", "Pulling fs layer", None),
            line("c", "Pulling fs layer", None),
            line("b", "Downloading", Some((10, 50))),
            line("c", "Downloading", Some((5, 25))),
        ];
        let shown = |lines| ImageDownload::of(after(lines), WHOLE_IMAGE);

        let early = ImageDownload::Downloading {
            received: 10,
            total: WHOLE_IMAGE,
            is_estimate: true,
        };
        assert_eq!(shown(&lines[..4]), early);
        let later = ImageDownload::Downloading {
            received: 15,
            total: 75,
            is_estimate: false,
        };
        assert_eq!(shown(&lines), later);
    }

    #[test]
    fn knows_no_progress_from_an_engine_that_words_it_differently() {
        assert_eq!(
            after(&[line("", "Copying blob sha256:abc", None)]),
            downloading(0, 0, false)
        );
    }

    /// An engine that reports `progress` during a pull and then ends it with `outcome`.
    struct FakeStore {
        cached: Mutex<bool>,
        progress: Vec<PullProgress>,
        outcome: Outcome,
        pulls: Arc<AtomicUsize>,
    }

    #[derive(Clone, Copy, PartialEq)]
    enum Outcome {
        Pulled,
        Fails,
        /// The connection ends without an error, but the image isn't there.
        EndsEarly,
    }

    impl FakeStore {
        fn new(progress: Vec<PullProgress>, outcome: Outcome) -> Self {
            Self {
                cached: Mutex::new(false),
                progress,
                outcome,
                pulls: Arc::default(),
            }
        }
    }

    impl ImageStore for FakeStore {
        async fn id(&self, _reference: &str) -> Result<Option<String>, ImageError> {
            Ok(self.cached.lock().unwrap().then(|| "sha256:default".into()))
        }

        async fn sizes(&self) -> Result<BTreeMap<String, u64>, ImageError> {
            Ok(BTreeMap::new())
        }

        async fn pull(
            &self,
            reference: &str,
            _: Option<&RegistryLogin>,
            on_progress: &OnProgress<'_>,
        ) -> Result<(), ImageError> {
            assert_eq!(reference, DEFAULT_IMAGE);
            self.pulls.fetch_add(1, Ordering::SeqCst);
            for progress in &self.progress {
                on_progress(*progress);
            }
            match self.outcome {
                Outcome::Pulled => *self.cached.lock().unwrap() = true,
                Outcome::Fails => return Err(ImageError::new("no space left on device")),
                Outcome::EndsEarly => {}
            }
            Ok(())
        }

        async fn remove(&self, _reference: &str) -> Result<Removal, ImageError> {
            unreachable!("the guide never removes images")
        }

        async fn containers_of(&self, _: &str) -> Result<Vec<ImageContainer>, ImageError> {
            unreachable!("only a removal asks for them")
        }
    }

    fn images<S>(store: S, pulls: &ImagePulls) -> AppImages<'_, S> {
        AppImages {
            store,
            pulls,
            engine: Ok(EngineId("orbstack".into())),
            processor: Processor::Arm,
            pulled_for: PulledFor::Guide,
            access: ImageAccess::new(no_logins()),
        }
    }

    fn pulls_in(dir: &tempfile::TempDir) -> ImagePulls {
        ImagePulls::new(
            PulledImagesFile::new(dir.path().join("images.json")),
            |_| {},
        )
    }

    /// Downloads the image and returns the answer with every state that was announced.
    async fn fetch(
        image: &DefaultImage,
        store: FakeStore,
    ) -> (Option<Ensured>, Vec<ImageDownload>) {
        let dir = tempfile::tempdir().unwrap();
        let seen = Mutex::new(vec![]);
        let ensured = image
            .fetch(&images(store, &pulls_in(&dir)), &|| {
                seen.lock().unwrap().push(image.state());
            })
            .await;
        (ensured, seen.into_inner().unwrap())
    }

    #[tokio::test]
    async fn downloads_the_default_image_and_shows_how_far_it_is() {
        let half = DEFAULT_IMAGE_SIZE / 2;
        let store = FakeStore::new(
            vec![
                downloading(half, half, false),
                downloading(DEFAULT_IMAGE_SIZE, DEFAULT_IMAGE_SIZE, true),
                PullProgress::Unpacking,
            ],
            Outcome::Pulled,
        );
        let image = DefaultImage::default();
        assert_eq!(image.state(), ImageDownload::NotStarted);

        let (ensured, seen) = fetch(&image, store).await;

        assert_eq!(ensured, Some(Ensured::Pulled));
        assert_eq!(
            seen,
            [
                ImageDownload::Downloading {
                    received: 0,
                    total: DEFAULT_IMAGE_SIZE,
                    is_estimate: true
                },
                // Not all layers are known yet, so the whole size is the better total.
                ImageDownload::Downloading {
                    received: half,
                    total: DEFAULT_IMAGE_SIZE,
                    is_estimate: true
                },
                ImageDownload::Downloading {
                    received: DEFAULT_IMAGE_SIZE,
                    total: DEFAULT_IMAGE_SIZE,
                    is_estimate: false
                },
                ImageDownload::Unpacking,
                ImageDownload::Ready,
            ]
        );
    }

    #[tokio::test]
    async fn announces_whole_percents_only() {
        // Docker reports several times a second for each layer.
        let steps = (0..10_000)
            .map(|step| downloading(step * DEFAULT_IMAGE_SIZE / 10_000, 0, false))
            .collect();
        let store = FakeStore::new(steps, Outcome::Pulled);

        let (_, seen) = fetch(&DefaultImage::default(), store).await;

        assert!((100..=103).contains(&seen.len()), "{}", seen.len());
    }

    #[tokio::test]
    async fn has_nothing_to_do_when_the_image_is_there() {
        let store = FakeStore::new(vec![], Outcome::Pulled);
        *store.cached.lock().unwrap() = true;
        let pulls = store.pulls.clone();
        let image = DefaultImage::default();

        let (ensured, _) = fetch(&image, store).await;

        assert_eq!(ensured, Some(Ensured::Cached));
        assert_eq!(image.state(), ImageDownload::Ready);
        assert_eq!(pulls.load(Ordering::SeqCst), 0);
    }

    #[tokio::test]
    async fn says_why_a_download_failed_and_starts_again_when_asked() {
        let image = DefaultImage::default();

        fetch(&image, FakeStore::new(vec![], Outcome::Fails)).await;
        assert_eq!(
            image.state(),
            ImageDownload::Failed {
                error: "no space left on device".into()
            }
        );

        fetch(&image, FakeStore::new(vec![], Outcome::Pulled)).await;
        assert_eq!(image.state(), ImageDownload::Ready);
    }

    #[tokio::test]
    async fn notices_a_download_that_ended_early() {
        let image = DefaultImage::default();

        let (ensured, _) = fetch(&image, FakeStore::new(vec![], Outcome::EndsEarly)).await;

        assert_eq!(ensured, None);
        assert!(matches!(image.state(), ImageDownload::Failed { .. }));
    }

    #[tokio::test]
    async fn waits_when_a_run_is_already_pulling_the_image() {
        let gate = std::sync::Arc::new(tokio::sync::Notify::new());
        struct Slow(std::sync::Arc<tokio::sync::Notify>);
        impl ImageStore for Slow {
            async fn id(&self, _: &str) -> Result<Option<String>, ImageError> {
                Ok(None)
            }
            async fn sizes(&self) -> Result<BTreeMap<String, u64>, ImageError> {
                Ok(BTreeMap::new())
            }
            async fn pull(
                &self,
                _: &str,
                _: Option<&RegistryLogin>,
                _: &OnProgress<'_>,
            ) -> Result<(), ImageError> {
                self.0.notified().await;
                Ok(())
            }
            async fn remove(&self, _: &str) -> Result<Removal, ImageError> {
                unreachable!()
            }
            async fn containers_of(&self, _: &str) -> Result<Vec<ImageContainer>, ImageError> {
                unreachable!()
            }
        }
        let dir = tempfile::tempdir().unwrap();
        let pulls = std::sync::Arc::new(pulls_in(&dir));
        let run = tokio::spawn({
            let (pulls, gate) = (pulls.clone(), gate.clone());
            async move {
                images(Slow(gate), &pulls)
                    .prepare(DEFAULT_IMAGE, &|_| {})
                    .await
            }
        });
        tokio::task::yield_now().await;
        let image = DefaultImage::default();

        let same_image = images(Slow(gate.clone()), &pulls);
        let ensured = image.fetch(&same_image, &|| {}).await;

        // Asking again later finds the image or pulls it.
        assert_eq!(ensured, None);
        assert_eq!(image.state(), ImageDownload::NotStarted);
        gate.notify_one();
        let _ = run.await.unwrap();
    }

    #[test]
    fn serializes_for_the_guide() {
        assert_eq!(
            serde_json::to_value(ImageDownload::Downloading {
                received: 1,
                total: 2,
                is_estimate: true
            })
            .unwrap(),
            serde_json::json!({ "name": "downloading", "received": 1, "total": 2, "isEstimate": true })
        );
    }
}
