//! Every image that the app downloads: which downloads are running, how far they are, how to cancel
//! one, and which images on an engine are the app's own because of them.
//!
//! An image becomes the app's own only here, once its download is complete, and a download only
//! starts for an image that isn't there. In doubt an image is the user's: if a download is cancelled
//! or the app closes in the very moment it ends, the image can be there without being the app's.

use crate::app_log;
use crate::engine::EngineId;
use crate::image_catalogue::{self, Processor};
use crate::image_download::{ImageDownload, OnProgress, PullProgress};
use crate::images::{
    ensure, with_default_tag, Ensured, ImageError, ImageStore, PulledImagesFile, Removal,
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

    /// The images that the app downloaded on `engine`.
    pub fn load_own(&self, engine: &EngineId) -> Result<BTreeSet<String>, JsonFileError> {
        self.own.lock().unwrap().load(engine)
    }

    pub fn forget(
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

    fn note_failure(&self, image: ImageOnEngine, error: String) {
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
                    .note_failure(self.image(reference), error.to_string());
            }
        }
    }

    /// The app's own images that are still there. The others are forgotten: if the user downloads
    /// one of them later, it is theirs.
    pub async fn own_images(&self) -> Result<BTreeSet<String>, ImageError> {
        let Ok(engine) = &self.engine else {
            return Ok(BTreeSet::new());
        };
        let as_error = |error: JsonFileError| ImageError::new(error.to_string());
        let mut own = self.pulls.load_own(engine).map_err(as_error)?;
        let mut gone = BTreeSet::new();
        for reference in &own {
            if !self.store.exists(reference).await? {
                gone.insert(reference.clone());
            }
        }
        if !gone.is_empty() {
            self.pulls.forget(engine, &gone).map_err(as_error)?;
            own.retain(|reference| !gone.contains(reference));
        }
        Ok(own)
    }

    fn image(&self, reference: &str) -> ImageOnEngine {
        ImageOnEngine {
            engine: self.engine_id().map(|id| id.0),
            reference: with_default_tag(reference),
        }
    }

    /// If this fails, the image can still be used, and is left to the user.
    fn note_as_own(&self, reference: &str) {
        let noted = self.engine.clone().and_then(|engine| {
            let own = self.pulls.own.lock().unwrap();
            own.record(&engine, &with_default_tag(reference))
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
    async fn exists(&self, reference: &str) -> Result<bool, ImageError> {
        self.store.exists(reference).await
    }

    async fn pull(&self, reference: &str, on_progress: &OnProgress<'_>) -> Result<(), ImageError> {
        let size =
            image_catalogue::find(reference).map_or(0, |image| image.download_size(self.processor));
        let running = self
            .pulls
            .begin(self.image(reference), self.pulled_for, size);
        let show = |progress| {
            running.show(progress);
            on_progress(progress);
        };
        tokio::select! {
            // A download that is complete isn't cancelled any more.
            biased;
            pulled = self.store.pull(reference, &show) => pulled?,
            // Dropping the request makes the engine stop.
            () = running.cancelled.notified() => return Err(ImageError::Cancelled),
        }
        // An engine that stops halfway can end the download without an error.
        if !self.store.exists(reference).await? {
            return Err(ImageError::new(
                "the download ended before the image was complete",
            ));
        }
        self.note_as_own(reference);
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
    use crate::images::{prune, DockerImages, DEFAULT_IMAGE};
    use std::sync::atomic::{AtomicUsize, Ordering};

    const PYTHON: &str = "python:3";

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
        images: Mutex<BTreeSet<String>>,
        outcome: Mutex<Outcome>,
        may_end: Notify,
        pulls: AtomicUsize,
        /// Downloads that were given up before they ended.
        dropped: AtomicUsize,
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
        async fn exists(&self, reference: &str) -> Result<bool, ImageError> {
            Ok(self.images.lock().unwrap().contains(reference))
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
                    self.images.lock().unwrap().insert(reference.into());
                }
            }
            Ok(())
        }

        async fn remove(&self, reference: &str) -> Result<Removal, ImageError> {
            Ok(match self.images.lock().unwrap().remove(reference) {
                true => Removal::Removed { space_reclaimed: 1 },
                false => Removal::Missing,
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

        fn restart(self) -> Self {
            Self::start_in(self.folder, self.engine)
        }

        fn has_images(self, references: &[&str]) -> Self {
            let mut images = self.engine.images.lock().unwrap();
            images.extend(references.iter().map(|name| name.to_string()));
            drop(images);
            self
        }

        fn downloads_end_with(&self, outcome: Outcome) {
            *self.engine.outcome.lock().unwrap() = outcome;
        }

        fn images(&self, pulled_for: PulledFor) -> AppImages<'_, Arc<FakeEngine>> {
            images_on(&self.pulls, &self.engine, pulled_for)
        }

        /// Starts a download and comes back once it is running.
        async fn begins(
            &self,
            reference: &'static str,
            pulled_for: PulledFor,
        ) -> tokio::task::JoinHandle<Result<Option<Ensured>, ImageError>> {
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
            let own = self.pulls.load_own(&engine_id()).unwrap();
            let (_, forgotten) = prune(&self.engine, &own).await;
            self.pulls.forget(&engine_id(), &forgotten).unwrap();
            let images = self.engine.images.lock().unwrap();
            images.iter().cloned().collect()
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
    async fn a_cancelled_download_can_be_started_again() {
        let app = App::start().has_images(&["my-own:dev"]);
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

        app.downloads_end_with(Outcome::Complete);
        app.images(PulledFor::User).download(PYTHON).await;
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
        let app = App::start();
        app.downloads_end_with(Outcome::Waits);
        let download = app.begins(PYTHON, PulledFor::User).await;
        // The user runs `docker pull` in a terminal.
        app.engine.images.lock().unwrap().insert(PYTHON.into());

        app.pulls.cancel(app.running()[0].0);
        download.await.unwrap().unwrap();

        assert_eq!(app.presence(PYTHON).await, Presence::Foreign);
        assert_eq!(app.prune().await, [PYTHON]);
    }

    #[tokio::test]
    async fn a_job_gets_its_image_although_the_user_cancels_the_same_one() {
        let app = App::start();
        app.downloads_end_with(Outcome::Waits);
        let download = app.begins(PYTHON, PulledFor::User).await;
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
    async fn an_incomplete_download_does_not_claim_the_image() {
        let app = App::start();
        app.downloads_end_with(Outcome::EngineStops);
        app.images(PulledFor::User).download(PYTHON).await;

        // The user gets it in another way.
        let app = app.has_images(&[PYTHON]);

        assert_eq!(app.presence(PYTHON).await, Presence::Foreign);
        assert_eq!(app.prune().await, [PYTHON]);
    }

    #[tokio::test]
    async fn closing_the_app_ends_a_download_and_claims_nothing() {
        let app = App::start();
        app.downloads_end_with(Outcome::Waits);
        let download = app.begins(PYTHON, PulledFor::User).await;
        download.abort();
        assert!(download.await.unwrap_err().is_cancelled());

        let app = app.restart();

        assert_eq!(app.engine.dropped.load(Ordering::SeqCst), 1);
        assert_eq!(app.presence(PYTHON).await, Presence::Missing);
        app.downloads_end_with(Outcome::Complete);
        app.images(PulledFor::User).download(PYTHON).await;
        assert_eq!(app.presence(PYTHON).await, Presence::Own);
    }

    #[tokio::test]
    async fn an_image_that_the_user_replaced_is_not_the_apps_any_more() {
        let app = App::start();
        app.images(PulledFor::User).download(PYTHON).await;

        // The user removes it in a terminal, looks at Settings, and downloads it again by hand.
        app.engine.images.lock().unwrap().clear();
        assert_eq!(app.presence(PYTHON).await, Presence::Missing);
        let app = app.has_images(&[PYTHON]);

        assert_eq!(app.presence(PYTHON).await, Presence::Foreign);
        assert_eq!(app.prune().await, [PYTHON]);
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
        assert_eq!(app.presence(PYTHON).await, Presence::Foreign);
        assert_eq!(app.prune().await, [PYTHON]);
    }

    #[tokio::test]
    async fn shows_how_far_a_download_is() {
        let app = App::start();
        app.downloads_end_with(Outcome::Waits);
        let download = app.begins(PYTHON, PulledFor::User).await;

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
                        "total": 408_600_000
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
                total: 200_000_000
            }
        );
        app.engine.may_end.notify_one();
        job.await.unwrap().unwrap();
        let own = app.images(PulledFor::User).own_images().await.unwrap();
        assert!(own.contains("ghcr.io/octo/ci:1"));
    }

    /// The engine needs a moment to give up a download after the request is gone.
    const TIME_TO_STOP: std::time::Duration = std::time::Duration::from_secs(5);

    /// Waits until bytes of a download arrive, and returns its id.
    async fn arriving(pulls: &ImagePulls, pulled_for: PulledFor) -> u64 {
        loop {
            let view = pulls.view();
            let is_wanted = |pull: &&RunningPull| {
                pull.pulled_for == pulled_for
                    && pull.progress != ImageDownload::of(PullProgress::START, 0)
            };
            if let Some(pull) = view.running.iter().find(is_wanted) {
                return pull.id;
            }
            tokio::time::sleep(std::time::Duration::from_millis(5)).await;
        }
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
        let cancel_once_it_arrives = || async {
            pulls.cancel(arriving(&pulls, PulledFor::User).await);
        };

        tokio::join!(user.download(IMAGE), cancel_once_it_arrives());
        tokio::time::sleep(TIME_TO_STOP).await;
        assert!(!store.exists(IMAGE).await.unwrap(), "the engine went on");
        assert!(user.own_images().await.unwrap().is_empty());

        // A job needs the same image, and the user cancels again.
        let (_, for_job, ()) = tokio::join!(
            user.download(IMAGE),
            crate::real_engine::image(&job, IMAGE),
            cancel_once_it_arrives()
        );
        assert_eq!(for_job, Ensured::Pulled);
        assert_eq!(pulls.view().failures, []);
        let own = user.own_images().await.unwrap();
        assert_eq!(own, BTreeSet::from([IMAGE.to_string()]));

        let (pruned, _) = prune(&store, &own).await;
        println!("pruned: {pruned:?}");
        assert!(!store.exists(IMAGE).await.unwrap());
    }
}
