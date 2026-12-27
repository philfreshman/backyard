//! Every image that the app downloads: which downloads are running, how far they are, how to cancel
//! one, and which images on an engine are the app's own because of them.
//!
//! An image becomes the app's own only here, once its download is complete, and a download only
//! starts for an image that isn't there. If the engine had the very same image under another name or
//! without one, it stays the user's. An image stays the app's only as long as the name stands for the
//! very image that was downloaded. If a download is cancelled or the app closes in the very moment it
//! ends, the image can be there without being the app's.
//!
//! The engine doesn't tell who else downloads the same image at the same time. If the user does, it
//! still counts as the app's.

use crate::app_log;
use crate::engine::{EngineId, HEALTH_TIMEOUT};
use crate::image_catalogue::{self, Processor};
use crate::image_download::{ImageDownload, OnProgress, PullProgress};
use crate::images::{
    self, ensure, short_name, with_default_tag, Ensured, ImageError, ImageStore, LastUses, Pruned,
    PulledIds, PulledImagesFile, Removal,
};
use crate::json_file::JsonFileError;
use serde::Serialize;
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::sync::{Arc, Mutex};
use tokio::sync::Notify;

/// Who needs the image. Only a download that the user started can be cancelled.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum PulledFor {
    User,
    Job,
    Guide,
}

/// What the window has to ask for again.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Change {
    /// Only how far the downloads are.
    Progress,
    /// A download is over, so the images on the engine may be others.
    Ended,
}

/// The downloads for the window.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct PullsView {
    pub running: Vec<RunningPull>,
    /// Why the last download that the user started didn't work.
    pub failures: Vec<FailedPull>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RunningPull {
    /// For cancelling this very download, and not a later one of the same image.
    pub id: u64,
    #[serde(flatten)]
    pub image: ImageOnEngine,
    pub pulled_for: PulledFor,
    pub progress: ImageDownload,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct FailedPull {
    #[serde(flatten)]
    pub image: ImageOnEngine,
    pub error: String,
}

/// Every engine has its own images.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize)]
pub struct ImageOnEngine {
    /// `None` if the engine doesn't say who it is.
    engine: Option<String>,
    /// The [`short_name`], as in the catalogue.
    reference: String,
}

struct Pull {
    image: ImageOnEngine,
    pulled_for: PulledFor,
    progress: ImageDownload,
    cancelled: Arc<Notify>,
}

#[derive(Default)]
struct Pulls {
    last_id: u64,
    running: BTreeMap<u64, Pull>,
    /// Images that somebody is already making ready.
    claimed: HashSet<ImageOnEngine>,
    failures: HashMap<ImageOnEngine, String>,
}

type OnChange = dyn Fn(Change) + Send + Sync;

pub struct ImagePulls {
    pulls: Mutex<Pulls>,
    own: Mutex<PulledImagesFile>,
    changed: Box<OnChange>,
}

impl ImagePulls {
    /// `own` keeps which images are the app's. `changed` hears of everything the window shows.
    pub fn new(own: PulledImagesFile, changed: impl Fn(Change) + Send + Sync + 'static) -> Self {
        Self {
            pulls: Mutex::default(),
            own: Mutex::new(own),
            changed: Box::new(changed),
        }
    }

    pub fn view(&self) -> PullsView {
        let pulls = self.pulls.lock().unwrap();
        let running = pulls.running.iter().map(|(id, pull)| RunningPull {
            id: *id,
            image: pull.image.clone(),
            pulled_for: pull.pulled_for,
            progress: pull.progress.clone(),
        });
        let failures = pulls.failures.iter().map(|(image, error)| FailedPull {
            image: image.clone(),
            error: error.clone(),
        });
        PullsView {
            running: running.collect(),
            failures: failures.collect(),
        }
    }

    /// Stops a download that the user started. Others go on, also of the same image.
    pub fn cancel(&self, id: u64) {
        let pulls = self.pulls.lock().unwrap();
        if let Some(pull) = pulls.running.get(&id) {
            if pull.pulled_for == PulledFor::User {
                pull.cancelled.notify_one();
            }
        }
    }

    /// What the app noted about `engine`. See [`AppImages::own_images`] for what still holds.
    fn load_own(&self, engine: &EngineId) -> Result<PulledIds, JsonFileError> {
        self.own.lock().unwrap().load(engine)
    }

    /// When a job last started in each of the app's images on `engine`.
    pub fn last_used(&self, engine: &EngineId) -> Result<LastUses, JsonFileError> {
        self.own.lock().unwrap().last_used(engine)
    }

    /// Notes that a job started in `reference` at `now`. If this fails, the last use stays older than
    /// it is, which must not trouble the job.
    pub fn note_use(&self, engine: &EngineId, reference: &str, now: u64) {
        if let Err(error) = self.own.lock().unwrap().note_use(engine, reference, now) {
            app_log::error(format_args!(
                "could not note that a job uses {reference}: {error}"
            ));
        }
    }

    fn forget(
        &self,
        engine: &EngineId,
        references: &BTreeSet<String>,
    ) -> Result<(), JsonFileError> {
        self.own.lock().unwrap().forget(engine, references)
    }

    /// `None` if the image is already being made ready.
    fn claim(&self, image: &ImageOnEngine) -> Option<Claim<'_>> {
        let mut pulls = self.pulls.lock().unwrap();
        let is_pulled = pulls.running.values().any(|pull| pull.image == *image);
        if is_pulled || !pulls.claimed.insert(image.clone()) {
            return None;
        }
        pulls.failures.remove(image);
        Some(Claim {
            pulls: self,
            image: image.clone(),
        })
    }

    fn begin(&self, image: ImageOnEngine, pulled_for: PulledFor, size: u64) -> Running<'_> {
        let cancelled = Arc::new(Notify::new());
        let id = {
            let mut pulls = self.pulls.lock().unwrap();
            pulls.last_id += 1;
            let id = pulls.last_id;
            let pull = Pull {
                image,
                pulled_for,
                progress: ImageDownload::of(PullProgress::START, size),
                cancelled: cancelled.clone(),
            };
            pulls.running.insert(id, pull);
            id
        };
        (self.changed)(Change::Progress);
        Running {
            pulls: self,
            id,
            size,
            cancelled,
        }
    }

    /// The image is there now, whoever asked for it.
    fn clear_failure(&self, image: &ImageOnEngine) {
        self.pulls.lock().unwrap().failures.remove(image);
    }

    fn note_failure(&self, image: ImageOnEngine, error: &str) {
        let error = app_log::shortened(error);
        self.pulls.lock().unwrap().failures.insert(image, error);
        (self.changed)(Change::Ended);
    }
}

struct Claim<'a> {
    pulls: &'a ImagePulls,
    image: ImageOnEngine,
}

impl Drop for Claim<'_> {
    fn drop(&mut self) {
        let mut pulls = self.pulls.pulls.lock().unwrap();
        pulls.claimed.remove(&self.image);
    }
}

/// A download counts as running for as long as this lives, however it ends.
struct Running<'a> {
    pulls: &'a ImagePulls,
    id: u64,
    size: u64,
    cancelled: Arc<Notify>,
}

impl Running<'_> {
    fn show(&self, progress: PullProgress) {
        let next = ImageDownload::of(progress, self.size);
        {
            let mut pulls = self.pulls.pulls.lock().unwrap();
            match pulls.running.get_mut(&self.id) {
                Some(pull) if !pull.progress.looks_like(&next) => pull.progress = next,
                _ => return,
            }
        }
        (self.pulls.changed)(Change::Progress);
    }
}

impl Drop for Running<'_> {
    fn drop(&mut self) {
        self.pulls.pulls.lock().unwrap().running.remove(&self.id);
        (self.pulls.changed)(Change::Ended);
    }
}

/// The images of one engine. Whatever is downloaded through this shows up in [`ImagePulls`] and
/// becomes the app's own.
pub struct AppImages<'a, S> {
    pub store: S,
    pub pulls: &'a ImagePulls,
    /// Asked before anything is pulled, since the socket may lead to another engine afterwards. An
    /// image on an engine that can't be told from others is left to the user.
    pub engine: Result<EngineId, String>,
    pub processor: Processor,
    pub pulled_for: PulledFor,
}

impl<S: ImageStore> AppImages<'_, S> {
    pub fn engine_id(&self) -> Option<EngineId> {
        self.engine.clone().ok()
    }

    /// Makes sure the image is there; `None` if that is already going on.
    pub async fn prepare(
        &self,
        reference: &str,
        on_progress: &OnProgress<'_>,
    ) -> Result<Option<Ensured>, ImageError> {
        let Some(_claim) = self.pulls.claim(&self.image(reference)) else {
            return Ok(None);
        };
        ensure(self, reference, on_progress).await.map(Some)
    }

    /// Downloads an image for the user. How that goes is in [`ImagePulls::view`].
    pub async fn download(&self, reference: &str) {
        match self.prepare(reference, &|_| {}).await {
            Ok(_) | Err(ImageError::Cancelled) => {}
            Err(error) => {
                app_log::error(format_args!("could not download {reference}: {error}"));
                self.pulls
                    .note_failure(self.image(reference), &error.to_string());
            }
        }
    }

    /// The app's own images that are still there. The others are forgotten: one that is gone, and
    /// one whose name stands for another image now, because the user built or downloaded it.
    pub async fn own_images(&self) -> Result<BTreeSet<String>, ImageError> {
        Ok(self.own_ids().await?.into_keys().collect())
    }

    /// The [`Self::own_images`] with the ID that each has now.
    async fn own_ids(&self) -> Result<BTreeMap<String, String>, ImageError> {
        let Ok(engine) = &self.engine else {
            return Ok(BTreeMap::new());
        };
        let noted = self.pulls.load_own(engine);
        let noted = noted.map_err(|error| ImageError::new(error.to_string()))?;
        let (mut own, mut gone) = (BTreeMap::new(), BTreeSet::new());
        for (reference, noted_id) in noted {
            match self.store.id(&reference).await? {
                Some(id) if noted_id.as_ref().is_none_or(|noted| *noted == id) => {
                    // An earlier version of the app noted only the name. From now on, another image
                    // under it is the user's.
                    if noted_id.is_none() {
                        self.add_id(engine, &reference, &id);
                    }
                    own.insert(reference, id);
                }
                _ => {
                    gone.insert(reference);
                }
            }
        }
        self.forget(&gone);
        Ok(own)
    }

    /// The images on the engine that aren't the app's, also those without a name. An engine that
    /// removes the last tag of an image takes away the digests by which the user downloaded it too.
    /// `None` if that can't be told, which must not keep a job from its image.
    async fn ids_of_user(&self) -> Option<BTreeSet<String>> {
        let ids = async {
            let mut ids = self.store.ids().await?;
            for id in self.own_ids().await?.values() {
                ids.remove(id);
            }
            Ok::<_, ImageError>(ids)
        };
        let ids = tokio::time::timeout(HEALTH_TIMEOUT, ids).await;
        let ids = ids.unwrap_or_else(|_| Err(ImageError::new("the engine took too long")));
        ids.inspect_err(|error| {
            app_log::error(format_args!(
                "could not tell which images are the user's: {error}"
            ));
        })
        .ok()
    }

    /// Removes the app's own images that no container uses.
    pub async fn prune(&self) -> Result<Pruned, ImageError> {
        let engine = self.engine.clone().map_err(ImageError::new)?;
        let mut space_reclaimed = 0;
        for (reference, id) in self.own_ids().await? {
            // Removing the ones before it takes time, in which the user can put another image under
            // this name.
            if !matches!(self.store.id(&reference).await, Ok(Some(now)) if now == id) {
                continue;
            }
            let one = BTreeSet::from([reference]);
            let (pruned, forgotten) = images::prune(&self.store, &one).await;
            space_reclaimed += pruned.space_reclaimed;
            // Not after the last one: if the app is closed before that, the note would cover what the
            // user gets under this name.
            let saved = self.pulls.forget(&engine, &forgotten);
            saved.map_err(|error| ImageError::new(error.to_string()))?;
        }
        Ok(Pruned { space_reclaimed })
    }

    /// If this fails, the image is known by its name only, as before.
    fn add_id(&self, engine: &EngineId, reference: &str, id: &str) {
        let own = self.pulls.own.lock().unwrap();
        if let Err(error) = own.add_id(engine, reference, id) {
            app_log::error(format_args!(
                "could not note the ID of {reference}: {error}"
            ));
        }
    }

    /// If this fails, the images are found to be gone again the next time.
    fn forget(&self, references: &BTreeSet<String>) {
        let Ok(engine) = &self.engine else { return };
        if references.is_empty() {
            return;
        }
        if let Err(error) = self.pulls.forget(engine, references) {
            app_log::error(format_args!("could not forget images: {error}"));
        }
    }

    fn image(&self, reference: &str) -> ImageOnEngine {
        ImageOnEngine {
            engine: self.engine_id().map(|id| id.0),
            reference: short_name(reference),
        }
    }

    /// If this fails, the image can still be used, and is left to the user.
    fn note_as_own(&self, reference: &str, id: &str) {
        let noted = self.engine.clone().and_then(|engine| {
            let own = self.pulls.own.lock().unwrap();
            own.record(&engine, &with_default_tag(reference), id)
                .map_err(|error| error.to_string())
        });
        if let Err(error) = noted {
            app_log::error(format_args!(
                "could not record the pulled image {reference}: {error}"
            ));
        }
    }
}

impl<S: ImageStore> ImageStore for AppImages<'_, S> {
    async fn id(&self, reference: &str) -> Result<Option<String>, ImageError> {
        self.store.id(reference).await
    }

    async fn ids(&self) -> Result<BTreeSet<String>, ImageError> {
        self.store.ids().await
    }

    async fn pull(&self, reference: &str, on_progress: &OnProgress<'_>) -> Result<(), ImageError> {
        // It is only pulled if it isn't there. An old note must not outlive a pull that fails, or it
        // would cover the image that the user gets instead.
        self.forget(&BTreeSet::from([with_default_tag(reference)]));
        let size =
            image_catalogue::find(reference).map_or(0, |image| image.download_size(self.processor));
        let running = self
            .pulls
            .begin(self.image(reference), self.pulled_for, size);
        let show = |progress| {
            running.show(progress);
            on_progress(progress);
        };
        let download = async {
            let ids_of_user = self.ids_of_user().await;
            self.store.pull(reference, &show).await?;
            Ok::<_, ImageError>(ids_of_user)
        };
        let ids_of_user = tokio::select! {
            // A download that is complete isn't cancelled any more.
            biased;
            downloaded = download => downloaded?,
            // Dropping the request makes the engine stop.
            () = running.cancelled.notified() => return Err(ImageError::Cancelled),
        };
        // An engine that stops halfway can end the download without an error.
        let Some(id) = self.store.id(reference).await? else {
            return Err(ImageError::new(
                "the download ended before the image was complete",
            ));
        };
        if ids_of_user.is_some_and(|ids| !ids.contains(&id)) {
            self.note_as_own(reference, &id);
        }
        self.pulls.clear_failure(&self.image(reference));
        Ok(())
    }

    async fn remove(&self, reference: &str) -> Result<Removal, ImageError> {
        self.store.remove(reference).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::image_catalogue::{view, Presence};
    use crate::images::{DockerImages, DEFAULT_IMAGE};
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

    const PYTHON: &str = "python:3";
    const PYTHON_BY_DIGEST: &str = "python@sha256:abc";
    /// Docker takes all of these for `python:3`, and lists the image under that name.
    const LONG_NAMES_OF_PYTHON: [&str; 5] = [
        "library/python:3",
        "docker.io/python:3",
        "docker.io/library/python:3",
        "index.docker.io/python:3",
        "index.docker.io/library/python:3",
    ];

    fn as_docker_lists_it(reference: &str) -> &str {
        if LONG_NAMES_OF_PYTHON.contains(&reference) {
            return PYTHON;
        }
        reference
    }

    /// The ID of an image that was downloaded, and of one that the user built.
    const OF_REGISTRY: &str = "sha256:registry";
    const OF_USER: &str = "sha256:user";

    /// How a download on the [`FakeEngine`] ends.
    #[derive(Clone, Copy, Default, PartialEq)]
    enum Outcome {
        #[default]
        Complete,
        /// It goes on until the test lets it end.
        Waits,
        NetworkFails,
        /// The connection ends without an error, but the image isn't there.
        EngineStops,
    }

    #[derive(Default)]
    struct FakeEngine {
        /// The ID of each image.
        images: Mutex<BTreeMap<String, String>>,
        outcome: Mutex<Outcome>,
        may_end: Notify,
        pulls: AtomicUsize,
        /// Downloads that were given up before they ended.
        dropped: AtomicUsize,
        /// What the user puts under a name while the first image is being removed.
        put_during_removal: Mutex<Option<(String, String)>>,
        /// Removes one image and then never answers again.
        hangs_after_removal: bool,
        removals: AtomicUsize,
        lists_no_images: AtomicBool,
    }

    struct CountsIfDropped<'a>(&'a AtomicUsize, bool);
    impl Drop for CountsIfDropped<'_> {
        fn drop(&mut self) {
            if !self.1 {
                self.0.fetch_add(1, Ordering::SeqCst);
            }
        }
    }

    impl ImageStore for Arc<FakeEngine> {
        async fn id(&self, reference: &str) -> Result<Option<String>, ImageError> {
            let images = self.images.lock().unwrap();
            Ok(images.get(as_docker_lists_it(reference)).cloned())
        }

        async fn ids(&self) -> Result<BTreeSet<String>, ImageError> {
            if self.lists_no_images.load(Ordering::SeqCst) {
                return Err(ImageError::new("server error"));
            }
            Ok(self.images.lock().unwrap().values().cloned().collect())
        }

        async fn pull(
            &self,
            reference: &str,
            on_progress: &OnProgress<'_>,
        ) -> Result<(), ImageError> {
            let mut open = CountsIfDropped(&self.dropped, false);
            self.pulls.fetch_add(1, Ordering::SeqCst);
            on_progress(PullProgress::Downloading {
                received: 100_000_000,
                total: 200_000_000,
                all_layers: false,
            });
            let outcome = *self.outcome.lock().unwrap();
            if outcome == Outcome::Waits {
                self.may_end.notified().await;
            }
            open.1 = true;
            match outcome {
                Outcome::NetworkFails => return Err(ImageError::new("no route to host")),
                Outcome::EngineStops => {}
                Outcome::Complete | Outcome::Waits => {
                    let mut images = self.images.lock().unwrap();
                    images.insert(as_docker_lists_it(reference).into(), OF_REGISTRY.into());
                }
            }
            Ok(())
        }

        async fn remove(&self, reference: &str) -> Result<Removal, ImageError> {
            if self.hangs_after_removal && self.removals.load(Ordering::SeqCst) > 0 {
                std::future::pending::<()>().await;
            }
            self.removals.fetch_add(1, Ordering::SeqCst);
            let reference = as_docker_lists_it(reference);
            let mut images = self.images.lock().unwrap();
            let removed = images.remove(reference);
            // With the last tag, Docker also removes what the user downloaded by digest.
            let repository = reference.split(':').next().unwrap();
            let is_tag = |name: &str| name.starts_with(&format!("{repository}:"));
            if !images.keys().any(|name| is_tag(name)) {
                images.retain(|name, _| !name.starts_with(&format!("{repository}@")));
            }
            images.extend(self.put_during_removal.lock().unwrap().take());
            Ok(match removed {
                Some(_) => Removal::Removed { space_reclaimed: 1 },
                None => Removal::Missing,
            })
        }
    }

    /// The app with its data folder, and an engine that outlives it.
    struct App {
        engine: Arc<FakeEngine>,
        pulls: Arc<ImagePulls>,
        changes: Arc<Mutex<Vec<Change>>>,
        folder: Arc<tempfile::TempDir>,
    }

    type Download = tokio::task::JoinHandle<Result<Option<Ensured>, ImageError>>;

    impl App {
        fn start() -> Self {
            Self::start_in(Arc::new(tempfile::tempdir().unwrap()), Arc::default())
        }

        fn start_in(folder: Arc<tempfile::TempDir>, engine: Arc<FakeEngine>) -> Self {
            let changes = Arc::<Mutex<Vec<Change>>>::default();
            let own = PulledImagesFile::new(folder.path().join("images.json"));
            let heard = changes.clone();
            let pulls = ImagePulls::new(own, move |change| heard.lock().unwrap().push(change));
            Self {
                engine,
                pulls: Arc::new(pulls),
                changes,
                folder,
            }
        }

        /// The user downloads Python, which goes on until something ends it.
        async fn downloading() -> (Self, Download) {
            let app = Self::start();
            app.downloads_end_with(Outcome::Waits);
            let download = app.begins(PYTHON, PulledFor::User).await;
            (app, download)
        }

        fn restart(self) -> Self {
            Self::start_in(self.folder, self.engine)
        }

        fn has_images(self, references: &[&str]) -> Self {
            for reference in references {
                self.gets_by_hand(reference, OF_REGISTRY);
            }
            self
        }

        /// The user downloads or builds an image in a terminal.
        fn gets_by_hand(&self, reference: &str, id: &str) {
            let mut images = self.engine.images.lock().unwrap();
            images.insert(reference.into(), id.into());
        }

        fn downloads_end_with(&self, outcome: Outcome) {
            *self.engine.outcome.lock().unwrap() = outcome;
        }

        fn images(&self, pulled_for: PulledFor) -> AppImages<'_, Arc<FakeEngine>> {
            images_on(&self.pulls, &self.engine, pulled_for)
        }

        /// Starts a download and comes back once it is running.
        async fn begins(&self, reference: &'static str, pulled_for: PulledFor) -> Download {
            let before = self.engine.pulls.load(Ordering::SeqCst);
            let (pulls, engine) = (self.pulls.clone(), self.engine.clone());
            let task = tokio::spawn(async move {
                let images = images_on(&pulls, &engine, pulled_for);
                match pulled_for {
                    // A job makes its image ready whatever else is going on.
                    PulledFor::Job => ensure(&images, reference, &|_| {}).await.map(Some),
                    _ => {
                        images.download(reference).await;
                        Ok(None)
                    }
                }
            });
            while self.engine.pulls.load(Ordering::SeqCst) == before {
                tokio::task::yield_now().await;
            }
            task
        }

        fn running(&self) -> Vec<(u64, PulledFor)> {
            let running = self.pulls.view().running;
            running.iter().map(|p| (p.id, p.pulled_for)).collect()
        }

        fn failures(&self) -> Vec<String> {
            let failures = self.pulls.view().failures;
            failures.into_iter().map(|failed| failed.error).collect()
        }

        /// The image isn't the app's own, so a prune leaves it alone.
        async fn knows_as_foreign(&self, reference: &str) {
            assert_eq!(self.presence(reference).await, Presence::Foreign);
            assert_eq!(self.prune().await, [reference]);
        }

        /// Like `knows_as_foreign`, but nobody looked at the image before the prune.
        async fn finds_out_when_pruning(&self, reference: &str) {
            assert_eq!(self.prune().await, [reference]);
            assert_eq!(self.presence(reference).await, Presence::Foreign);
        }

        async fn can_download(&self, reference: &'static str) {
            self.downloads_end_with(Outcome::Complete);
            self.images(PulledFor::User).download(reference).await;
            assert_eq!(self.presence(reference).await, Presence::Own);
        }

        async fn presence(&self, reference: &str) -> Presence {
            let images = self.images(PulledFor::User);
            let view = view(&images, Processor::Arm).await.unwrap();
            let mut rows = view.images.into_iter();
            rows.find(|row| row.reference == reference)
                .unwrap()
                .presence
        }

        /// What "Prune unused" does. Returns what is left on the engine.
        async fn prune(&self) -> Vec<String> {
            self.images(PulledFor::User).prune().await.unwrap();
            self.on_engine()
        }

        fn on_engine(&self) -> Vec<String> {
            let images = self.engine.images.lock().unwrap();
            images.keys().cloned().collect()
        }
    }

    fn engine_id() -> EngineId {
        EngineId("orbstack".into())
    }

    fn images_on<'a>(
        pulls: &'a ImagePulls,
        engine: &Arc<FakeEngine>,
        pulled_for: PulledFor,
    ) -> AppImages<'a, Arc<FakeEngine>> {
        AppImages {
            store: engine.clone(),
            pulls,
            engine: Ok(engine_id()),
            processor: Processor::Arm,
            pulled_for,
        }
    }

    #[tokio::test]
    async fn a_downloaded_image_is_the_apps_own() {
        let app = App::start();
        assert_eq!(app.presence(PYTHON).await, Presence::Missing);

        app.images(PulledFor::User).download(PYTHON).await;

        assert_eq!(app.presence(PYTHON).await, Presence::Own);
        let app = app.restart();
        assert_eq!(app.presence(PYTHON).await, Presence::Own);
        assert!(app.prune().await.is_empty());
        assert_eq!(app.presence(PYTHON).await, Presence::Missing);
    }

    #[tokio::test]
    async fn an_image_that_was_there_is_never_removed() {
        let app = App::start().has_images(&[PYTHON, DEFAULT_IMAGE]);

        // Everything that could make it the app's: the user, the guide and a job ask for it.
        for pulled_for in [PulledFor::User, PulledFor::Guide, PulledFor::Job] {
            let images = app.images(pulled_for);
            images.download(PYTHON).await;
            assert_eq!(
                images.prepare(PYTHON, &|_| {}).await.unwrap(),
                Some(Ensured::Cached)
            );
            ensure(&images, PYTHON, &|_| {}).await.unwrap();
        }

        assert_eq!(app.engine.pulls.load(Ordering::SeqCst), 0);
        assert_eq!(app.presence(PYTHON).await, Presence::Foreign);
        assert_eq!(app.prune().await, [DEFAULT_IMAGE, PYTHON]);
        let app = app.restart();
        assert_eq!(app.presence(PYTHON).await, Presence::Foreign);
        assert_eq!(app.prune().await, [DEFAULT_IMAGE, PYTHON]);
    }

    #[tokio::test]
    async fn an_image_that_was_there_under_another_name_is_never_removed() {
        for other_name in [PYTHON_BY_DIGEST, "python:3.14", "my-own:dev"] {
            let app = App::start().has_images(&[other_name]);

            app.images(PulledFor::Job).download(PYTHON).await;

            assert_eq!(app.presence(PYTHON).await, Presence::Foreign);
            assert!(app.prune().await.contains(&other_name.to_string()));
        }
    }

    #[tokio::test]
    async fn an_image_is_the_apps_own_however_long_the_name_was() {
        for long_name in LONG_NAMES_OF_PYTHON {
            let app = App::start();

            app.images(PulledFor::Job).download(long_name).await;

            assert_eq!(app.presence(PYTHON).await, Presence::Own, "{long_name}");
            let app = app.restart();
            assert_eq!(app.presence(PYTHON).await, Presence::Own, "{long_name}");
            assert!(app.prune().await.is_empty());
        }
    }

    #[tokio::test]
    async fn an_image_that_was_there_is_never_removed_however_long_the_name_is() {
        for long_name in LONG_NAMES_OF_PYTHON {
            let app = App::start().has_images(&[PYTHON]);

            app.images(PulledFor::Job).download(long_name).await;

            assert_eq!(app.presence(PYTHON).await, Presence::Foreign);
            assert_eq!(app.prune().await, [PYTHON]);
        }
    }

    #[tokio::test]
    async fn an_image_of_another_registry_is_another_image() {
        for other in ["ghcr.io/library/python:3", "localhost/python:3"] {
            let app = App::start();
            app.images(PulledFor::Job).download(other).await;
            assert_eq!(app.presence(PYTHON).await, Presence::Missing);

            // The user has another version than that registry.
            app.gets_by_hand(PYTHON, OF_USER);

            assert_eq!(app.presence(PYTHON).await, Presence::Foreign, "{other}");
            assert_eq!(app.prune().await, [PYTHON]);
        }
    }

    #[tokio::test]
    async fn an_image_that_was_noted_under_a_long_name_is_still_the_apps() {
        for notes in [
            r#"{"engines":{"orbstack":["docker.io/library/python:3"]}}"#,
            r#"{"engines":{"orbstack":["docker.io/library/python:3"]},
                "ids":{"orbstack":{"docker.io/library/python:3":"sha256:registry"}}}"#,
        ] {
            let app = App::start().has_images(&[PYTHON]);
            std::fs::write(app.folder.path().join("images.json"), notes).unwrap();

            assert_eq!(app.presence(PYTHON).await, Presence::Own);
            assert!(app.prune().await.is_empty());

            // The note went with the image.
            app.gets_by_hand(PYTHON, OF_REGISTRY);
            assert_eq!(app.presence(PYTHON).await, Presence::Foreign);
        }
    }

    #[tokio::test]
    async fn shows_a_download_under_a_long_name_at_the_image_that_it_is() {
        let app = App::start();
        app.downloads_end_with(Outcome::Waits);
        let job = app
            .begins("docker.io/library/python:3", PulledFor::Job)
            .await;

        let running = &app.pulls.view().running[0];
        assert_eq!(running.image.reference, PYTHON);
        assert!(
            matches!(running.progress, ImageDownload::Downloading { total, .. } if total == 408_600_000)
        );
        let images = app.images(PulledFor::User);
        assert_eq!(images.prepare(PYTHON, &|_| {}).await.unwrap(), None);

        app.engine.may_end.notify_one();
        job.await.unwrap().unwrap();
    }

    #[tokio::test]
    async fn a_job_gets_its_image_although_the_engine_does_not_list_the_others() {
        let engine = FakeEngine {
            lists_no_images: true.into(),
            ..Default::default()
        };
        let app = App::start_in(Arc::new(tempfile::tempdir().unwrap()), Arc::new(engine));

        let ensured = ensure(&app.images(PulledFor::Job), PYTHON, &|_| {}).await;

        assert_eq!(ensured.unwrap(), Ensured::Pulled);
        assert_eq!(app.presence(PYTHON).await, Presence::Foreign);
    }

    #[tokio::test]
    async fn an_image_that_the_app_has_under_another_name_is_its_own() {
        let app = App::start();
        app.images(PulledFor::Job).download("python:3.14").await;

        app.images(PulledFor::User).download(PYTHON).await;

        assert_eq!(app.presence(PYTHON).await, Presence::Own);
        assert!(app.prune().await.is_empty());
    }

    #[tokio::test]
    async fn a_cancelled_download_can_be_started_again() {
        let app = App::start();
        app.gets_by_hand("my-own:dev", OF_USER);
        app.downloads_end_with(Outcome::Waits);
        let download = app.begins(PYTHON, PulledFor::User).await;
        let [(id, PulledFor::User)] = app.running()[..] else {
            panic!("{:?}", app.running());
        };

        app.pulls.cancel(id);
        download.await.unwrap().unwrap();

        assert_eq!(app.engine.dropped.load(Ordering::SeqCst), 1);
        assert!(app.running().is_empty());
        assert!(
            app.failures().is_empty(),
            "the user knows why it isn't there"
        );
        assert_eq!(app.changes.lock().unwrap().last(), Some(&Change::Ended));
        assert_eq!(app.presence(PYTHON).await, Presence::Missing);
        assert_eq!(app.prune().await, ["my-own:dev"]);

        app.can_download(PYTHON).await;
    }

    #[tokio::test]
    async fn a_download_that_ends_as_the_user_cancels_it_is_complete() {
        let (app, download) = App::downloading().await;

        app.pulls.cancel(app.running()[0].0);
        app.engine.may_end.notify_one();
        download.await.unwrap().unwrap();

        assert_eq!(app.presence(PYTHON).await, Presence::Own);
    }

    #[tokio::test]
    async fn cancelling_does_not_reach_a_later_download_of_the_same_image() {
        let app = App::start();
        app.downloads_end_with(Outcome::Waits);
        let first = app.begins(PYTHON, PulledFor::User).await;
        let (first_id, _) = app.running()[0];
        app.pulls.cancel(first_id);
        first.await.unwrap().unwrap();

        let second = app.begins(PYTHON, PulledFor::User).await;
        app.pulls.cancel(first_id);
        app.engine.may_end.notify_one();
        second.await.unwrap().unwrap();

        assert_eq!(app.presence(PYTHON).await, Presence::Own);
    }

    #[tokio::test]
    async fn an_image_that_the_user_got_meanwhile_stays_theirs_after_cancelling() {
        let (app, download) = App::downloading().await;
        app.gets_by_hand(PYTHON, OF_REGISTRY);

        app.pulls.cancel(app.running()[0].0);
        download.await.unwrap().unwrap();

        app.knows_as_foreign(PYTHON).await;
    }

    #[tokio::test]
    async fn a_job_gets_its_image_although_the_user_cancels_the_same_one() {
        let (app, download) = App::downloading().await;
        let job = app.begins(PYTHON, PulledFor::Job).await;
        let running = app.running();
        assert_eq!(running.len(), 2);

        for (id, _) in &running {
            app.pulls.cancel(*id);
        }
        download.await.unwrap().unwrap();

        // The job's own download can't be cancelled.
        assert_eq!(app.running(), [(running[1].0, PulledFor::Job)]);
        app.engine.may_end.notify_one();
        assert_eq!(job.await.unwrap().unwrap(), Some(Ensured::Pulled));
        assert_eq!(app.presence(PYTHON).await, Presence::Own);
    }

    #[tokio::test]
    async fn starts_no_second_download_of_an_image() {
        let app = App::start();
        app.downloads_end_with(Outcome::Waits);
        let job = app.begins(PYTHON, PulledFor::Job).await;

        // An approved run, and a click at the same moment.
        let images = app.images(PulledFor::User);
        assert_eq!(images.prepare(PYTHON, &|_| {}).await.unwrap(), None);
        images.download(PYTHON).await;

        assert_eq!(app.engine.pulls.load(Ordering::SeqCst), 1);
        app.engine.may_end.notify_one();
        job.await.unwrap().unwrap();
        assert_eq!(
            images.prepare(PYTHON, &|_| {}).await.unwrap(),
            Some(Ensured::Cached)
        );
    }

    #[tokio::test]
    async fn says_why_a_download_failed_until_the_next_try() {
        let app = App::start();
        app.downloads_end_with(Outcome::NetworkFails);
        app.images(PulledFor::User).download(PYTHON).await;
        assert_eq!(app.failures(), ["no route to host"]);
        assert_eq!(app.presence(PYTHON).await, Presence::Missing);

        app.downloads_end_with(Outcome::EngineStops);
        app.images(PulledFor::User).download(PYTHON).await;
        assert_eq!(
            app.failures(),
            ["the download ended before the image was complete"]
        );

        app.downloads_end_with(Outcome::Complete);
        app.images(PulledFor::User).download(PYTHON).await;
        assert!(app.failures().is_empty());
        assert_eq!(app.presence(PYTHON).await, Presence::Own);
    }

    #[tokio::test]
    async fn keeps_only_the_start_of_a_very_long_error() {
        let app = App::start();
        let web_page = "<p>Bad gateway</p>".repeat(100_000);

        let image = app.images(PulledFor::User).image(PYTHON);
        app.pulls.note_failure(image, &web_page);

        let failure = &app.failures()[0];
        assert!(failure.starts_with("<p>Bad gateway</p>"));
        assert!(failure.len() < 10_000, "{}", failure.len());
    }

    #[tokio::test]
    async fn an_incomplete_download_does_not_claim_the_image() {
        let app = App::start();
        app.downloads_end_with(Outcome::EngineStops);
        app.images(PulledFor::User).download(PYTHON).await;

        // The user gets it in another way.
        let app = app.has_images(&[PYTHON]);

        app.knows_as_foreign(PYTHON).await;
    }

    #[tokio::test]
    async fn closing_the_app_ends_a_download_and_claims_nothing() {
        let (app, download) = App::downloading().await;
        download.abort();
        assert!(download.await.unwrap_err().is_cancelled());

        let app = app.restart();

        assert_eq!(app.engine.dropped.load(Ordering::SeqCst), 1);
        assert_eq!(app.presence(PYTHON).await, Presence::Missing);
        app.can_download(PYTHON).await;
    }

    #[tokio::test]
    async fn an_image_that_the_user_replaced_is_not_the_apps_any_more() {
        let app = App::start();
        app.images(PulledFor::User).download(PYTHON).await;

        // The user removes it in a terminal, looks at Settings, and downloads it again by hand.
        app.engine.images.lock().unwrap().clear();
        assert_eq!(app.presence(PYTHON).await, Presence::Missing);
        let app = app.has_images(&[PYTHON]);

        app.knows_as_foreign(PYTHON).await;
    }

    #[tokio::test]
    async fn an_image_that_the_user_put_under_the_same_name_is_theirs() {
        let app = App::start();
        app.images(PulledFor::Job).download(PYTHON).await;

        // Nobody looks at Settings in between.
        app.gets_by_hand(PYTHON, OF_USER);

        app.finds_out_when_pruning(PYTHON).await;
    }

    #[tokio::test]
    async fn an_image_that_the_user_replaces_during_a_prune_is_theirs() {
        let app = App::start();
        for reference in [PYTHON, "ruby:4"] {
            app.images(PulledFor::User).download(reference).await;
        }

        // `python:3` is removed first, which can take a while.
        let of_user = ("ruby:4".to_string(), OF_USER.to_string());
        *app.engine.put_during_removal.lock().unwrap() = Some(of_user);

        assert_eq!(app.prune().await, ["ruby:4"]);
        assert_eq!(app.presence("ruby:4").await, Presence::Foreign);
    }

    #[tokio::test]
    async fn quitting_during_a_prune_leaves_no_note_of_a_removed_image() {
        let engine = FakeEngine {
            hangs_after_removal: true,
            ..Default::default()
        };
        let app = App::start_in(Arc::new(tempfile::tempdir().unwrap()), Arc::new(engine));
        for reference in [PYTHON, "ruby:4"] {
            app.images(PulledFor::User).download(reference).await;
        }
        let images = app.images(PulledFor::User);
        tokio::select! {
            biased;
            _ = images.prune() => panic!("the engine answered"),
            () = tokio::task::yield_now() => {}
        }
        assert_eq!(app.on_engine(), ["ruby:4"]);

        let app = app.restart();
        app.gets_by_hand(PYTHON, OF_REGISTRY);

        assert_eq!(app.presence(PYTHON).await, Presence::Foreign);
    }

    #[tokio::test]
    async fn a_download_that_fails_leaves_no_old_note() {
        for name_before in [PYTHON, "docker.io/library/python:3"] {
            let app = App::start();
            app.images(PulledFor::Job).download(name_before).await;
            app.engine.images.lock().unwrap().clear();
            app.engine.lists_no_images.store(true, Ordering::SeqCst);
            app.downloads_end_with(Outcome::NetworkFails);
            app.images(PulledFor::Job).download(PYTHON).await;

            app.gets_by_hand(PYTHON, OF_REGISTRY);

            assert_eq!(app.presence(PYTHON).await, Presence::Foreign);
            assert_eq!(app.prune().await, [PYTHON], "{name_before}");
        }
    }

    #[tokio::test]
    async fn an_image_that_an_earlier_version_noted_is_still_the_apps() {
        let app = App::start().has_images(&[PYTHON]);
        let file = app.folder.path().join("images.json");
        std::fs::write(file, r#"{"engines":{"orbstack":["python:3"]}}"#).unwrap();

        assert_eq!(app.presence(PYTHON).await, Presence::Own);

        // Nothing told the app before that it is another image now.
        app.gets_by_hand(PYTHON, OF_USER);
        app.finds_out_when_pruning(PYTHON).await;
    }

    #[tokio::test]
    async fn lists_the_images_although_nobody_knows_whose_they_are() {
        let app = App::start().has_images(&[PYTHON]);
        std::fs::write(app.folder.path().join("images.json"), "not JSON").unwrap();

        assert_eq!(app.presence(PYTHON).await, Presence::Foreign);
        assert_eq!(app.presence("ruby:4").await, Presence::Missing);
    }

    #[tokio::test(start_paused = true)]
    async fn does_not_wait_for_ever_for_an_engine_that_is_silent() {
        struct Silent;
        impl ImageStore for Silent {
            async fn id(&self, _: &str) -> Result<Option<String>, ImageError> {
                std::future::pending().await
            }
            async fn ids(&self) -> Result<BTreeSet<String>, ImageError> {
                unreachable!()
            }
            async fn pull(&self, _: &str, _: &OnProgress<'_>) -> Result<(), ImageError> {
                unreachable!()
            }
            async fn remove(&self, _: &str) -> Result<Removal, ImageError> {
                unreachable!()
            }
        }
        let app = App::start();
        let images = AppImages {
            store: Silent,
            pulls: &app.pulls,
            engine: Ok(engine_id()),
            processor: Processor::Arm,
            pulled_for: PulledFor::User,
        };

        let error = view(&images, Processor::Arm).await.unwrap_err();

        assert_eq!(error.to_string(), "no answer within 30 s");
    }

    #[tokio::test]
    async fn an_old_failure_is_over_once_a_job_got_the_image() {
        let app = App::start();
        app.downloads_end_with(Outcome::NetworkFails);
        app.images(PulledFor::User).download(PYTHON).await;

        app.downloads_end_with(Outcome::Complete);
        let job = app.images(PulledFor::Job);
        ensure(&job, PYTHON, &|_| {}).await.unwrap();

        assert!(app.failures().is_empty());
    }

    #[tokio::test]
    async fn leaves_an_image_to_the_user_if_the_engine_does_not_say_who_it_is() {
        let app = App::start();
        let images = AppImages {
            engine: Err("no answer".into()),
            ..app.images(PulledFor::User)
        };

        images.download(PYTHON).await;

        assert!(images.own_images().await.unwrap().is_empty());
        app.knows_as_foreign(PYTHON).await;
    }

    #[tokio::test]
    async fn shows_how_far_a_download_is() {
        let (app, download) = App::downloading().await;

        // Not all layers are known yet, so the size in the catalogue is the better total.
        assert_eq!(
            serde_json::to_value(app.pulls.view()).unwrap(),
            serde_json::json!({
                "running": [{
                    "id": 1,
                    "engine": "orbstack",
                    "reference": PYTHON,
                    "pulledFor": "user",
                    "progress": {
                        "name": "downloading",
                        "received": 100_000_000,
                        "total": 408_600_000,
                        "isEstimate": true
                    }
                }],
                "failures": []
            })
        );
        app.engine.may_end.notify_one();
        download.await.unwrap().unwrap();
        let changes = app.changes.lock().unwrap();
        assert_eq!(
            *changes,
            [Change::Progress, Change::Progress, Change::Ended]
        );
    }

    #[tokio::test]
    async fn an_image_outside_the_catalogue_has_only_the_size_that_the_engine_says() {
        let app = App::start();
        app.downloads_end_with(Outcome::Waits);
        let job = app.begins("ghcr.io/octo/ci:1", PulledFor::Job).await;

        assert_eq!(
            app.pulls.view().running[0].progress,
            ImageDownload::Downloading {
                received: 100_000_000,
                total: 200_000_000,
                is_estimate: true
            }
        );
        app.engine.may_end.notify_one();
        job.await.unwrap().unwrap();
        let own = app.images(PulledFor::User).own_images().await.unwrap();
        assert!(own.contains("ghcr.io/octo/ci:1"));
    }

    /// The engine needs a moment to give up a download after the request is gone.
    const TIME_TO_STOP: std::time::Duration = std::time::Duration::from_secs(5);

    /// Long enough for the engine to work on both downloads of an image.
    const TIME_TO_MEET: std::time::Duration = std::time::Duration::from_millis(300);
    const TIME_BETWEEN_LOOKS: std::time::Duration = std::time::Duration::from_millis(5);

    /// Waits until the running downloads are as wanted.
    async fn until(pulls: &ImagePulls, is_wanted: impl Fn(&[RunningPull]) -> bool) {
        while !is_wanted(&pulls.view().running) {
            tokio::time::sleep(TIME_BETWEEN_LOOKS).await;
        }
    }

    /// Cancels the user's `download` at the given moment. `false` if the download was faster.
    async fn cancel_at(
        moment: impl std::future::Future<Output = ()>,
        pulls: &ImagePulls,
        download: impl std::future::Future<Output = ()>,
    ) -> bool {
        let is_cancelled = AtomicBool::new(false);
        let cancel = async {
            moment.await;
            let running = pulls.view().running;
            let mut of_user = running.iter().filter(|p| p.pulled_for == PulledFor::User);
            pulls.cancel(of_user.next().unwrap().id);
            is_cancelled.store(true, Ordering::SeqCst);
            std::future::pending::<()>().await
        };
        tokio::select! {
            () = download => {}
            () = cancel => {}
        }
        is_cancelled.into_inner()
    }

    /// Cancels real downloads. Needs an engine and the internet, and an image of its own that no
    /// other test uses, and that it doesn't touch if it was there before.
    #[tokio::test]
    #[ignore = "needs a running container engine"]
    async fn real_engine_cancels_a_download() {
        const IMAGE: &str = "python:3.13-slim";
        let socket = crate::real_engine::socket().await;
        let docker = crate::engine::connect(&socket).unwrap();
        let store = DockerImages::new(docker.clone());
        assert!(
            !store.exists(IMAGE).await.unwrap(),
            "{IMAGE} was already there. If you don't need it, remove it and run this again"
        );
        let folder = tempfile::tempdir().unwrap();
        let own = PulledImagesFile::new(folder.path().join("images.json"));
        let pulls = ImagePulls::new(own, |_| {});
        let images = |pulled_for| AppImages {
            store: DockerImages::new(docker.clone()),
            pulls: &pulls,
            engine: Ok(engine_id()),
            processor: Processor::of_this_machine(),
            pulled_for,
        };
        let (user, job) = (images(PulledFor::User), images(PulledFor::Job));
        let bytes_arrive = until(&pulls, |running| {
            let mut progress = running.iter().map(|pull| &pull.progress);
            progress
                .any(|p| matches!(p, ImageDownload::Downloading { received, .. } if *received > 0))
        });
        if !cancel_at(bytes_arrive, &pulls, user.download(IMAGE)).await {
            user.prune().await.unwrap();
            panic!("the engine still had the layers of {IMAGE}, so nothing could be cancelled");
        }
        tokio::time::sleep(TIME_TO_STOP).await;
        assert!(!store.exists(IMAGE).await.unwrap(), "the engine went on");
        assert!(user.own_images().await.unwrap().is_empty());

        // A job needs the same image, and the user cancels again.
        let both_run = async {
            until(&pulls, |running| running.len() == 2).await;
            tokio::time::sleep(TIME_TO_MEET).await;
        };
        let (_, for_job) = tokio::join!(
            cancel_at(both_run, &pulls, user.download(IMAGE)),
            crate::real_engine::image(&job, IMAGE),
        );
        assert_eq!(for_job, Ensured::Pulled);
        assert_eq!(pulls.view().failures, []);
        let own = user.own_images().await.unwrap();
        assert_eq!(own, BTreeSet::from([IMAGE.to_string()]));

        let pruned = user.prune().await.unwrap();
        println!("pruned: {pruned:?}");
        assert!(!store.exists(IMAGE).await.unwrap());
    }

    /// What Docker does to the other names of an image when one is removed. Needs an engine and the
    /// internet, and an image of its own, as above.
    #[tokio::test]
    #[ignore = "needs a running container engine"]
    async fn real_engine_leaves_the_user_the_same_image_under_another_name() {
        const TAG: &str = "busybox:1.36.1-uclibc";
        let socket = crate::real_engine::socket().await;
        let docker = crate::engine::connect(&socket).unwrap();
        let about = docker.inspect_registry_image(TAG, None).await.unwrap();
        let digest = format!("busybox@{}", about.descriptor.digest.unwrap());
        let of_user = DockerImages::new(docker.clone());
        for name in [TAG, &digest] {
            assert!(
                !of_user.exists(name).await.unwrap(),
                "{name} was already there. If you don't need it, remove it and run this again"
            );
        }
        let folder = tempfile::tempdir().unwrap();
        let own = PulledImagesFile::new(folder.path().join("images.json"));
        let pulls = ImagePulls::new(own, |_| {});
        let of_app = AppImages {
            store: DockerImages::new(docker),
            pulls: &pulls,
            engine: Ok(engine_id()),
            processor: Processor::of_this_machine(),
            pulled_for: PulledFor::Job,
        };

        // The user has it by its digest, and the app downloads the tag.
        crate::real_engine::image(&of_user, &digest).await;
        crate::real_engine::image(&of_app, TAG).await;
        of_app.prune().await.unwrap();
        assert!(of_user.exists(&digest).await.unwrap());
        for name in [TAG, &digest] {
            of_user.remove(name).await.unwrap();
        }
        assert!(!of_user.exists(&digest).await.unwrap());

        // The app has it by its digest, and the user downloads the tag later.
        crate::real_engine::image(&of_app, &digest).await;
        of_user.pull(TAG, &|_| {}).await.unwrap();
        of_app.prune().await.unwrap();
        assert!(of_user.exists(TAG).await.unwrap());
        for name in [TAG, &digest] {
            of_user.remove(name).await.unwrap();
        }
    }
}
