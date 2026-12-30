//! Every image that the app downloads: which downloads are running, how far they are, how to cancel
//! one, and which images on an engine are the app's own because of them.
//!
//! An image becomes the app's own only here, once its download is complete, and a download only
//! starts for an image that isn't there. If the engine had the very same image under another name or
//! without one, it stays the user's. An image stays the app's only as long as the name stands for the
//! very image that was downloaded. If a download is cancelled or the app closes in the very moment it
//! ends, the image can be there without being the app's.
//!
//! An update downloads a newer version of such an image. The engine keeps the old one without a name,
//! so its ID is noted before.
//!
//! The engine doesn't tell who else downloads the same image at the same time. If the user does, it
//! still counts as the app's.

use crate::app_log;
use crate::engine::{EngineId, HEALTH_TIMEOUT};
use crate::image_access::ImageAccess;
use crate::image_catalogue::{self, Processor};
use crate::image_download::{ImageDownload, OnProgress, PullProgress};
use crate::image_holds::{ImageHold, ImageHolds, ImageRemoval, Removing};
use crate::image_updates::Lookups;
use crate::images::{
    ensure, is_same_image, short_name, with_default_tag, Deletion, Ensured, ImageContainer,
    ImageError, ImageStore, LastUses, Pruned, PulledIds, PulledImagesFile, Removal, ReplacedIds,
};
use crate::json_file::JsonFileError;
use crate::marks::Marks;
use crate::registry_login::RegistryLogin;
use serde::Serialize;
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::future::Future;
use std::sync::{Arc, Mutex};
use tokio::sync::Notify;

/// Who needs the image. Only a download that the user started can be cancelled here.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum PulledFor {
    User,
    Job,
    Guide,
    /// The user wants to add it to the list. Cancelled with [`crate::image_check::ImageChecks`].
    Check,
    /// The app updates it by itself. See [`crate::nightly`].
    Night,
}

/// What the window has to ask for again.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Change {
    /// Only how far the downloads are.
    Progress,
    /// A download is over, so the images on the engine may be others.
    Ended,
    /// Nobody makes the image ready any more, so it may go again.
    Released,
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
    holds: ImageHolds,
    pub marks: Marks,
    pub(crate) lookups: Lookups,
    changed: Box<OnChange>,
}

impl ImagePulls {
    /// `own` keeps which images are the app's. `changed` hears of everything the window shows.
    pub fn new(own: PulledImagesFile, changed: impl Fn(Change) + Send + Sync + 'static) -> Self {
        Self {
            pulls: Mutex::default(),
            own: Mutex::new(own),
            holds: ImageHolds::default(),
            marks: Marks::default(),
            lookups: Lookups::default(),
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
    pub(crate) fn load_own(&self, engine: &EngineId) -> Result<PulledIds, JsonFileError> {
        self.own.lock().unwrap().load(engine)
    }

    /// When all images were last updated by themselves, in ms since 1970.
    pub(crate) fn last_nightly_update(&self) -> Result<Option<u64>, JsonFileError> {
        self.own.lock().unwrap().last_nightly_update()
    }

    pub(crate) fn note_nightly_update(&self, now: u64) -> Result<(), JsonFileError> {
        self.own.lock().unwrap().note_nightly_update(now)
    }

    /// When a job last started in each of the app's images on `engine`.
    pub fn last_used(&self, engine: &EngineId) -> Result<LastUses, JsonFileError> {
        self.own.lock().unwrap().last_used(engine)
    }

    /// Notes that a job started in `reference` at `now`. The engine is asked which image that is,
    /// because the app may have noted it under another name. If this fails, the last use stays older
    /// than it is.
    pub async fn note_use(
        &self,
        store: &impl ImageStore,
        engine: &EngineId,
        reference: &str,
        now: u64,
    ) {
        let id = store.id(&with_default_tag(reference)).await;
        let id = id.ok().flatten();
        let own = self.own.lock().unwrap();
        if let Err(error) = own.note_use(engine, reference, id.as_deref(), now) {
            app_log::error(format_args!(
                "could not note that a job uses {reference}: {error}"
            ));
        }
    }

    /// See [`PulledImagesFile::unused_since`].
    pub(crate) fn unused_since(
        &self,
        engine: &EngineId,
        now: u64,
    ) -> Result<BTreeMap<String, u64>, JsonFileError> {
        self.own.lock().unwrap().unused_since(engine, now)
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

    pub(crate) fn is_claimed(&self, image: &ImageOnEngine) -> bool {
        self.pulls.lock().unwrap().claimed.contains(image)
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
        self.pulls.pulls.lock().unwrap().claimed.remove(&self.image);
        (self.pulls.changed)(Change::Released);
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
    async fn unless_cancelled<T>(
        &self,
        download: impl Future<Output = Result<T, ImageError>>,
    ) -> Result<T, ImageError> {
        tokio::select! {
            // A download that is complete isn't cancelled any more.
            biased;
            downloaded = download => downloaded,
            // Dropping the request makes the engine stop.
            () = self.cancelled.notified() => Err(ImageError::Cancelled),
        }
    }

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
        let is_claimed = {
            let mut pulls = self.pulls.pulls.lock().unwrap();
            let ended = pulls.running.remove(&self.id);
            ended.is_some_and(|pull| pulls.claimed.contains(&pull.image))
        };
        (self.pulls.changed)(Change::Ended);
        // A job claims nothing for its own download.
        if !is_claimed {
            (self.pulls.changed)(Change::Released);
        }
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
    pub access: ImageAccess,
}

impl<S: ImageStore> AppImages<'_, S> {
    /// Lets these images use the user's login to their registry.
    pub fn with_login_for(mut self, images: &BTreeSet<String>) -> Self {
        self.access.choose(images);
        self
    }

    /// Uses no login, for an update that nobody started. An error says what to do for a `chosen` image.
    pub(crate) fn without_login_at_night(mut self, chosen: &BTreeSet<String>) -> Self {
        self.access.choose(chosen);
        self.access.use_no_login_at_night();
        self
    }

    pub fn engine_id(&self) -> Option<EngineId> {
        self.engine.clone().ok()
    }

    /// Makes sure the image is there; `None` if that is already going on. If it is just being removed,
    /// that ends first.
    pub async fn prepare(
        &self,
        reference: &str,
        on_progress: &OnProgress<'_>,
    ) -> Result<Option<Ensured>, ImageError> {
        let Some(_claim) = self.pulls.claim(&self.image(reference)) else {
            return Ok(None);
        };
        self.wait_for_removal(&with_default_tag(reference)).await;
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

    /// Downloads the version of the app's own image that the registry has now. The old one stays as it
    /// is until that is complete, and running containers keep it. `false` if there was nothing to
    /// do: the image isn't the app's any more, or is already being made ready.
    pub async fn update(&self, reference: &str) -> Result<bool, ImageError> {
        let engine = self.engine.clone().map_err(ImageError::new)?;
        let Some(_claim) = self.pulls.claim(&self.image(reference)) else {
            return Ok(false);
        };
        self.wait_for_removal(reference).await;
        let Some(old_id) = self.own_ids().await?.remove(reference) else {
            return Ok(false);
        };
        let Some(ids_of_user) = self.ids_of_user().await else {
            return Err(ImageError::new("could not tell which images are yours"));
        };
        // Before the download, since the app can be closed as soon as the old version has no name.
        let is_new_note = self.note_replaced(&engine, &old_id, reference)?;
        // Dropped last: the window asks for the images once this ends, and has to find the new note.
        let running = self.begin(reference);
        match self.replace(reference, &running).await {
            Ok(id) if ids_of_user.contains(&id) => self.forget(reference),
            Ok(id) => self.note_as_own(reference, &id),
            Err(error) => {
                if is_new_note {
                    self.forget_if_not_replaced(&engine, &old_id, reference)
                        .await;
                }
                return Err(error);
            }
        }
        self.note_success(reference);
        self.remove_replaced().await;
        Ok(true)
    }

    /// Downloads `reference` although it is there, and returns the ID that it has afterwards.
    async fn replace(&self, reference: &str, running: &Running<'_>) -> Result<String, ImageError> {
        let download = self.fetch(reference, running, &|_| {});
        running.unless_cancelled(download).await?;
        self.downloaded_id(reference).await
    }

    fn begin(&self, reference: &str) -> Running<'_> {
        let size =
            image_catalogue::find(reference).map_or(0, |image| image.download_size(self.processor));
        self.pulls
            .begin(self.image(reference), self.pulled_for, size)
    }

    async fn fetch(
        &self,
        reference: &str,
        running: &Running<'_>,
        on_progress: &OnProgress<'_>,
    ) -> Result<(), ImageError> {
        let show = |progress| {
            running.show(progress);
            on_progress(progress);
        };
        self.access.pull(&self.store, reference, &show).await
    }

    /// An engine that stops halfway can end the download without an error.
    async fn downloaded_id(&self, reference: &str) -> Result<String, ImageError> {
        let id = self.store.id(reference).await?;
        id.ok_or_else(|| ImageError::new("the download ended before the image was complete"))
    }

    fn note_success(&self, reference: &str) {
        let image = self.image(reference);
        self.pulls.clear_failure(&image);
        self.pulls.lookups.forget(&image);
    }

    /// The versions that an update replaced, and that may still be there.
    fn replaced(&self) -> Result<ReplacedIds, JsonFileError> {
        let Ok(engine) = &self.engine else {
            return Ok(ReplacedIds::new());
        };
        self.pulls.own.lock().unwrap().replaced(engine)
    }

    fn note_replaced(
        &self,
        engine: &EngineId,
        id: &str,
        reference: &str,
    ) -> Result<bool, JsonFileError> {
        let own = self.pulls.own.lock().unwrap();
        own.note_replaced(engine, id, reference)
    }

    /// After an update that failed. If the engine doesn't answer, the note stays: the old version can
    /// have lost its name.
    async fn forget_if_not_replaced(&self, engine: &EngineId, id: &str, reference: &str) {
        let now = self.store.id(reference).await;
        if now.is_ok_and(|now| now.is_some_and(|now| now == id)) {
            self.forget_replaced(engine, id);
        }
    }

    /// If this fails, the version is found to be gone, or to be the app's, the next time.
    fn forget_replaced(&self, engine: &EngineId, id: &str) {
        let own = self.pulls.own.lock().unwrap();
        if let Err(error) = own.forget_replaced(engine, id) {
            app_log::error(format_args!(
                "could not forget the replaced version {id}: {error}"
            ));
        }
    }

    /// The app's own images that are still there. The others are forgotten: one that is gone, and
    /// one whose name stands for another image now, because the user built or downloaded it.
    pub async fn own_images(&self) -> Result<BTreeSet<String>, ImageError> {
        Ok(self.own_ids().await?.into_keys().collect())
    }

    /// The [`Self::own_images`] with the ID that each has now.
    pub(crate) async fn own_ids(&self) -> Result<BTreeMap<String, String>, ImageError> {
        let Ok(engine) = &self.engine else {
            return Ok(BTreeMap::new());
        };
        let noted = self.pulls.load_own(engine)?;
        let (mut own, mut gone) = (BTreeMap::new(), PulledIds::new());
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
                // An update puts the newer version there before it can note it.
                _ if self.pulls.is_claimed(&self.image(&reference)) => {}
                _ => {
                    gone.insert(reference, noted_id);
                }
            }
        }
        self.forget_gone(engine, &gone);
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
            for id in self.replaced()?.keys() {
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

    /// Keeps `reference` on the engine for the job until the returned value is dropped. If just this
    /// image is being removed, that ends first, so that the job doesn't count on an image that is
    /// about to go.
    pub async fn hold(&self, reference: &str, job_id: u64) -> ImageHold<'_> {
        let reference = with_default_tag(reference);
        let holds = &self.pulls.holds;
        let hold = holds.hold(self.engine_id(), reference.clone(), job_id);
        self.wait_for_removal(&reference).await;
        hold
    }

    /// Waits until `reference` isn't being removed. A removal that begins later sees who needs it.
    pub(crate) async fn wait_for_removal(&self, reference: &str) {
        let engine = self.engine.as_ref().ok();
        if let Some(removal) = self.pulls.holds.removal_on(engine) {
            if self.may_remove(&removal, reference).await {
                removal.ended().await;
            }
        }
    }

    /// Whether `reference` stands for the image that is being removed, or can't be told.
    async fn may_remove(&self, removal: &ImageRemoval, reference: &str) -> bool {
        if removal.takes(reference) {
            return true;
        }
        match self.store.id(reference).await {
            Ok(id) => id.is_some_and(|id| is_same_image(&id, &removal.id)),
            Err(_) => true,
        }
    }

    /// Deletes the app's image with this ID, unless a job or another container uses it.
    pub async fn delete(&self, id: &str) -> Result<Deletion, ImageError> {
        let engine = self.engine.clone().map_err(ImageError::new)?;
        let own = by_id(self.own_ids().await?);
        match own.iter().find(|(own_id, _)| is_same_image(own_id, id)) {
            Some((id, names)) => self.remove_unused(&engine, id, names).await,
            None => Ok(Deletion::Missing),
        }
    }

    /// Removes the app's own images that no job and no other container uses.
    pub async fn prune(&self) -> Result<Pruned, ImageError> {
        let engine = self.engine.clone().map_err(ImageError::new)?;
        let mut pruned = Pruned { space_reclaimed: 0 };
        for (id, names) in by_id(self.own_ids().await?) {
            match self.remove_unused(&engine, &id, &names).await {
                Ok(Deletion::Deleted { space_reclaimed }) => {
                    pruned.space_reclaimed += space_reclaimed;
                }
                Err(error @ ImageError::Notes(_)) => return Err(error),
                // One image that has to stay doesn't keep the others.
                Ok(_) | Err(_) => {}
            }
        }
        pruned.space_reclaimed += self.remove_replaced().await;
        Ok(pruned)
    }

    /// Removes the versions that an update replaced, once no job and no other container uses them.
    /// Returns how many bytes that freed. Without such a version, the engine isn't even asked.
    pub async fn remove_replaced(&self) -> u64 {
        let Ok(engine) = &self.engine else { return 0 };
        let removable = self.replaced_and_not_own().await.unwrap_or_else(|error| {
            app_log::error(format_args!(
                "could not tell which old versions of images can go: {error}"
            ));
            ReplacedIds::new()
        });
        let mut space = 0;
        for (id, name) in removable {
            match self.remove_replaced_version(engine, &id, &name).await {
                Ok(reclaimed) => space += reclaimed.unwrap_or(0),
                Err(error) => app_log::error(format_args!(
                    "could not remove an old version of {name}: {error}"
                )),
            }
        }
        space
    }

    /// Removes one version and returns how many bytes that freed, or `None` if something needs it.
    pub(crate) async fn remove_replaced_version(
        &self,
        engine: &EngineId,
        id: &str,
        name: &str,
    ) -> Result<Option<u64>, ImageError> {
        let space = match self.remove_version(engine, id, name).await? {
            Removal::InUse => return Ok(None),
            Removal::Removed { space_reclaimed } => space_reclaimed,
            // Whoever gave it a name wants to keep it.
            Removal::HasTag | Removal::Missing => 0,
        };
        self.forget_replaced(engine, id);
        Ok(Some(space))
    }

    /// One that is still the app's own is about to be replaced, or has another name of the app.
    pub(crate) async fn replaced_and_not_own(&self) -> Result<ReplacedIds, ImageError> {
        let mut replaced = self.replaced()?;
        if !replaced.is_empty() {
            for id in self.own_ids().await?.values() {
                replaced.remove(id);
            }
        }
        Ok(replaced)
    }

    /// Removes a version that had this `name` before an update.
    async fn remove_version(
        &self,
        engine: &EngineId,
        id: &str,
        name: &str,
    ) -> Result<Removal, ImageError> {
        // It takes away no name, so no job has to wait for it that needs the newer version.
        let no_names = BTreeSet::new();
        let _removing = self.begin_removal(engine, id, &no_names).await;
        if self.use_of_version(engine, id, name).await?.is_some() {
            return Ok(Removal::InUse);
        }
        self.store.remove(id).await
    }

    /// Who needs a version that had this `name` before an update.
    pub(crate) async fn use_of_version(
        &self,
        engine: &EngineId,
        id: &str,
        name: &str,
    ) -> Result<Option<Deletion>, ImageError> {
        let name = short_name(name);
        // The engine can be about to start a container for such a job, from either version.
        let held = self.pulls.holds.on(engine).into_iter();
        let may_start = held.filter(|(_, held)| short_name(held) == name);
        let jobs: Vec<_> = may_start.map(|(job_id, _)| job_id).collect();
        match jobs.is_empty() {
            true => self.use_of(engine, id).await,
            false => Ok(Some(Deletion::UsedByJobs { jobs })),
        }
    }

    /// The image counts as being removed until the returned value is dropped. Only then does it make
    /// sense to look at who needs it.
    pub(crate) async fn begin_removal(
        &self,
        engine: &EngineId,
        id: &str,
        names: &BTreeSet<String>,
    ) -> Removing<'_> {
        self.pulls.holds.begin_removal(engine, id, names).await
    }

    /// Removes the image under all names that the app has for it. A job that needs it waits
    /// meanwhile.
    async fn remove_unused(
        &self,
        engine: &EngineId,
        id: &str,
        names: &BTreeSet<String>,
    ) -> Result<Deletion, ImageError> {
        let _removing = self.begin_removal(engine, id, names).await;
        // Docker takes away one of several names also while a container runs, so it has to be asked.
        if let Some(in_use) = self.use_of(engine, id).await? {
            return Ok(in_use);
        }
        self.remove_names(engine, id, names).await
    }

    /// Takes these `names` away from the image, which has to be known as being removed.
    pub(crate) async fn remove_names(
        &self,
        engine: &EngineId,
        id: &str,
        names: &BTreeSet<String>,
    ) -> Result<Deletion, ImageError> {
        let mut result = Deletion::Missing;
        for name in tags_first(names) {
            match self.remove_name(name, id).await? {
                Removal::Removed { space_reclaimed: 0 } => result = Deletion::Kept,
                Removal::Removed { space_reclaimed } => {
                    result = Deletion::Deleted { space_reclaimed };
                }
                Removal::Missing => {}
                Removal::HasTag => return Ok(Deletion::Kept),
                Removal::InUse => {
                    let in_use = self.use_of(engine, id).await?;
                    return Ok(in_use.unwrap_or(Deletion::Kept));
                }
            }
            // Not after the last one: if the app is closed before that, the note would cover what the
            // user gets under this name.
            let forgotten = BTreeSet::from([name.clone()]);
            self.pulls.forget(engine, &forgotten)?;
        }
        Ok(result)
    }

    async fn remove_name(&self, name: &str, id: &str) -> Result<Removal, ImageError> {
        // Whatever came before takes time, in which the user can put another image under this name.
        if self.store.id(name).await?.is_none_or(|now| now != id) {
            return Ok(Removal::Missing);
        }
        self.store.remove(name).await
    }

    /// Who needs the image. A job counts before it has a container.
    pub(crate) async fn use_of(
        &self,
        engine: &EngineId,
        id: &str,
    ) -> Result<Option<Deletion>, ImageError> {
        let mut jobs = BTreeSet::new();
        for (job_id, reference) in self.pulls.holds.on(engine) {
            let held = self.store.id(&reference).await?;
            if held.is_some_and(|held| is_same_image(&held, id)) {
                jobs.insert(job_id);
            }
        }
        let containers = self.store.containers_of(id).await?;
        // After a crash of the app, a job can go on that nobody here holds an image for.
        let running = containers.iter().filter(|container| container.is_running);
        jobs.extend(running.filter_map(|container| container.job_id));
        if !jobs.is_empty() {
            let jobs = jobs.into_iter().collect();
            return Ok(Some(Deletion::UsedByJobs { jobs }));
        }
        let container = containers.into_iter().next();
        Ok(container.map(|container| Deletion::UsedByContainer {
            container: container.name,
        }))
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

    /// Leaves out a note that changed since it was read. If this fails, the images are found to be
    /// gone again the next time.
    fn forget_gone(&self, engine: &EngineId, gone: &PulledIds) {
        if gone.is_empty() {
            return;
        }
        let own = self.pulls.own.lock().unwrap();
        if let Err(error) = own.forget_unchanged(engine, gone) {
            app_log::error(format_args!("could not forget images: {error}"));
        }
    }

    fn forget(&self, reference: &str) {
        let Ok(engine) = &self.engine else { return };
        let forgotten = BTreeSet::from([with_default_tag(reference)]);
        if let Err(error) = self.pulls.forget(engine, &forgotten) {
            app_log::error(format_args!("could not forget {reference}: {error}"));
        }
    }

    pub(crate) fn image(&self, reference: &str) -> ImageOnEngine {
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

/// The names of each image, by its ID.
pub(crate) fn by_id(own: BTreeMap<String, String>) -> BTreeMap<String, BTreeSet<String>> {
    let mut images = BTreeMap::<_, BTreeSet<_>>::new();
    for (name, id) in own {
        images.entry(id).or_default().insert(name);
    }
    images
}

/// An image isn't removed by its digest while it has a tag, so the app's own tags have to go before.
pub(crate) fn tags_first(names: &BTreeSet<String>) -> impl Iterator<Item = &String> {
    let (digests, tags): (Vec<_>, Vec<_>) = names.iter().partition(|name| name.contains('@'));
    tags.into_iter().chain(digests)
}

impl<S: ImageStore> ImageStore for AppImages<'_, S> {
    async fn id(&self, reference: &str) -> Result<Option<String>, ImageError> {
        self.store.id(reference).await
    }

    async fn sizes(&self) -> Result<BTreeMap<String, u64>, ImageError> {
        self.store.sizes().await
    }

    /// Looks for the login itself.
    async fn pull(
        &self,
        reference: &str,
        _: Option<&RegistryLogin>,
        on_progress: &OnProgress<'_>,
    ) -> Result<(), ImageError> {
        // It is only pulled if it isn't there. An old note must not outlive a pull that fails, or it
        // would cover the image that the user gets instead.
        self.forget(reference);
        let running = self.begin(reference);
        let download = async {
            let ids_of_user = self.ids_of_user().await;
            self.fetch(reference, &running, on_progress).await?;
            Ok(ids_of_user)
        };
        let ids_of_user = running.unless_cancelled(download).await?;
        let id = self.downloaded_id(reference).await?;
        if ids_of_user.is_some_and(|ids| !ids.contains(&id)) {
            self.note_as_own(reference, &id);
        }
        self.note_success(reference);
        Ok(())
    }

    async fn remove(&self, reference: &str) -> Result<Removal, ImageError> {
        self.store.remove(reference).await
    }

    async fn containers_of(&self, id: &str) -> Result<Vec<ImageContainer>, ImageError> {
        self.store.containers_of(id).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::executor::JOB_ID_LABEL;
    use crate::image_catalogue::{view, Presence};
    use crate::image_updates::UpdateState;
    use crate::images::{DockerImages, DEFAULT_IMAGE};
    use crate::registry_login::fakes::no_logins;
    use bollard::models::ContainerCreateBody;
    use bollard::query_parameters::{
        CreateContainerOptions, RemoveContainerOptions, StartContainerOptions,
        StopContainerOptions, TagImageOptions,
    };
    use futures_util::future::BoxFuture;
    use futures_util::FutureExt;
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
    const RUBY: &str = "ruby:4";
    const ADDED: &str = "octo/ci:1";
    const RUBY_OF_REGISTRY: &str = "sha256:ruby-of-registry";

    fn id_on_registry(reference: &str) -> &'static str {
        if reference == RUBY {
            return RUBY_OF_REGISTRY;
        }
        OF_REGISTRY
    }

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
        /// The IDs of the images that lost their name to a newer version.
        nameless: Mutex<BTreeSet<String>>,
        /// The ID that every registry has now, if it isn't the one of [`id_on_registry`].
        newest: Mutex<Option<&'static str>>,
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
        /// Fails to remove the image under this name.
        cannot_remove: Option<&'static str>,
        /// Says nothing about the image under this name.
        silent_about: Mutex<Option<&'static str>>,
        /// The containers of each image, by its ID.
        containers: Mutex<BTreeMap<String, ImageContainer>>,
        /// A container of the image with this ID starts just before the image is removed.
        starts_before_removal: Mutex<Option<(String, ImageContainer)>>,
    }

    impl FakeEngine {
        fn puts_name_on(&self, reference: &str, id: &str) {
            let mut images = self.images.lock().unwrap();
            let old = images.insert(reference.into(), id.into());
            let mut nameless = self.nameless.lock().unwrap();
            nameless.extend(old.filter(|old| !images.values().any(|id| id == old)));
            nameless.remove(id);
        }

        fn removes_version(&self, id: &str) -> Removal {
            if self.images.lock().unwrap().values().any(|has| has == id) {
                return Removal::HasTag;
            }
            if self.containers.lock().unwrap().contains_key(id) {
                return Removal::InUse;
            }
            match self.nameless.lock().unwrap().remove(id) {
                true => Removal::Removed { space_reclaimed: 1 },
                false => Removal::Missing,
            }
        }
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
            if *self.silent_about.lock().unwrap() == Some(reference) {
                return Err(ImageError::new("server error"));
            }
            let images = self.images.lock().unwrap();
            Ok(images.get(as_docker_lists_it(reference)).cloned())
        }

        async fn sizes(&self) -> Result<BTreeMap<String, u64>, ImageError> {
            if self.lists_no_images.load(Ordering::SeqCst) {
                return Err(ImageError::new("server error"));
            }
            let mut ids = self.nameless.lock().unwrap().clone();
            ids.extend(self.images.lock().unwrap().values().cloned());
            Ok(ids.into_iter().map(|id| (id, 1)).collect())
        }

        async fn pull(
            &self,
            reference: &str,
            _: Option<&RegistryLogin>,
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
                    let newest = *self.newest.lock().unwrap();
                    let id = newest.unwrap_or_else(|| id_on_registry(reference));
                    self.puts_name_on(as_docker_lists_it(reference), id);
                }
            }
            Ok(())
        }

        async fn remove(&self, reference: &str) -> Result<Removal, ImageError> {
            if self.hangs_after_removal && self.removals.load(Ordering::SeqCst) > 0 {
                std::future::pending::<()>().await;
            }
            self.removals.fetch_add(1, Ordering::SeqCst);
            if self.cannot_remove == Some(reference) {
                return Err(ImageError::new("server error"));
            }
            if reference.starts_with("sha256:") {
                return Ok(self.removes_version(reference));
            }
            let reference = as_docker_lists_it(reference);
            let starts = self.starts_before_removal.lock().unwrap().take();
            self.containers.lock().unwrap().extend(starts);
            let mut images = self.images.lock().unwrap();
            let Some(id) = images.get(reference).cloned() else {
                return Ok(Removal::Missing);
            };
            let mut left = images.clone();
            left.remove(reference);
            // With the last tag, Docker also removes what the user downloaded by digest.
            let repository = reference.split(':').next().unwrap();
            let is_tag = |name: &str| name.starts_with(&format!("{repository}:"));
            if !left.keys().any(|name| is_tag(name)) {
                left.retain(|name, _| !name.starts_with(&format!("{repository}@")));
            }
            let stays = left.values().any(|other| *other == id);
            if reference.contains('@') && stays {
                return Ok(Removal::HasTag);
            }
            // Docker only takes a name away if there is another.
            if !stays && self.containers.lock().unwrap().contains_key(&id) {
                return Ok(Removal::InUse);
            }
            left.extend(self.put_during_removal.lock().unwrap().take());
            *images = left;
            Ok(Removal::Removed {
                space_reclaimed: u64::from(!stays),
            })
        }

        async fn containers_of(&self, id: &str) -> Result<Vec<ImageContainer>, ImageError> {
            let containers = self.containers.lock().unwrap();
            Ok(containers.get(id).cloned().into_iter().collect())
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

        fn on_engine_that_hangs_after_a_removal() -> Self {
            let engine = FakeEngine {
                hangs_after_removal: true,
                ..Default::default()
            };
            Self::start_in(Arc::new(tempfile::tempdir().unwrap()), Arc::new(engine))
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
            self.engine.puts_name_on(reference, id);
        }

        /// The images without a name.
        fn old_versions(&self) -> Vec<String> {
            self.engine
                .nameless
                .lock()
                .unwrap()
                .iter()
                .cloned()
                .collect()
        }

        /// From now on, a download gets this version.
        fn registry_gets(&self, id: &'static str) {
            *self.engine.newest.lock().unwrap() = Some(id);
        }

        async fn update(&self, reference: &str) -> Result<bool, String> {
            let images = self.images(PulledFor::User);
            let updated = images.update(reference).await;
            updated.map_err(|error| error.to_string())
        }

        /// What the app noted about its images, and what an update replaced.
        fn notes(&self) -> (PulledIds, LastUses, ReplacedIds) {
            let own = self.pulls.own.lock().unwrap();
            let engine = engine_id();
            (
                own.load(&engine).unwrap(),
                own.last_used(&engine).unwrap(),
                own.replaced(&engine).unwrap(),
            )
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

        /// As it is in the list, to which the user added [`ADDED`].
        async fn presence(&self, reference: &str) -> Presence {
            let images = self.images(PulledFor::User);
            let added = [ADDED.to_string()];
            let view = view(&images, Processor::Arm, &added).await.unwrap();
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

        /// Python and Ruby, downloaded by the app.
        async fn with_two_images() -> Self {
            let app = Self::start();
            for reference in [PYTHON, RUBY] {
                app.can_download(reference).await;
            }
            app
        }

        /// What "Delete" does.
        async fn delete(&self, id: &str) -> Deletion {
            self.images(PulledFor::User).delete(id).await.unwrap()
        }

        fn runs_container(&self, id: &str, container: ImageContainer) {
            let mut containers = self.engine.containers.lock().unwrap();
            containers.insert(id.into(), container);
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
            access: ImageAccess::new(no_logins()),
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
    async fn an_added_image_stays_in_the_list_after_it_was_deleted() {
        let app = App::start();
        app.can_download(ADDED).await;

        let deletion = app.delete(OF_REGISTRY).await;

        assert_eq!(deletion, Deletion::Deleted { space_reclaimed: 1 });
        assert_eq!(app.presence(ADDED).await, Presence::Missing);
        app.can_download(ADDED).await;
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
        let changes = app.changes.lock().unwrap().clone();
        assert!(changes.ends_with(&[Change::Ended, Change::Released]));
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
        let app = App::on_engine_that_hangs_after_a_removal();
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

    const NEWER: &str = "sha256:newer";

    /// The app downloaded Python in an older version than the registry has, and a job used it.
    async fn with_outdated_python() -> App {
        let app = App::start();
        app.can_download(PYTHON).await;
        let (pulls, engine) = (&app.pulls, engine_id());
        pulls.note_use(&app.engine, &engine, PYTHON, 5).await;
        app.registry_gets(NEWER);
        app
    }

    /// It goes on until the test lets it end.
    fn begin_update<'a>(
        app: &App,
        images: &'a AppImages<'a, Arc<FakeEngine>>,
    ) -> BoxFuture<'a, Result<bool, ImageError>> {
        app.downloads_end_with(Outcome::Waits);
        let mut update: BoxFuture<_> = Box::pin(images.update(PYTHON));
        assert!((&mut update).now_or_never().is_none());
        update
    }

    #[tokio::test]
    async fn an_update_puts_the_newer_version_in_the_place_of_the_old_one() {
        let app = with_outdated_python().await;

        app.update(PYTHON).await.unwrap();

        assert_eq!(app.engine.images.lock().unwrap()[PYTHON], NEWER);
        assert_eq!(app.presence(PYTHON).await, Presence::Own);
        let (own, last_used, replaced) = app.notes();
        assert_eq!(own, PulledIds::from([(PYTHON.into(), Some(NEWER.into()))]));
        assert_eq!(last_used, LastUses::from([(PYTHON.into(), 5)]));
        // Nothing used the old one.
        assert!(replaced.is_empty());
        assert!(app.engine.nameless.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn a_replaced_version_stays_while_a_container_uses_it() {
        let app = with_outdated_python().await;
        app.runs_container(OF_REGISTRY, container(Some(7), true));

        app.update(PYTHON).await.unwrap();

        let old = ReplacedIds::from([(OF_REGISTRY.into(), PYTHON.into())]);
        assert_eq!(app.notes().2, old);
        assert_eq!(app.old_versions(), [OF_REGISTRY]);

        // The app was closed meanwhile, and the user prunes.
        let app = app.restart();
        app.engine.containers.lock().unwrap().clear();
        let pruned = app.images(PulledFor::User).prune().await.unwrap();
        assert_eq!(pruned.space_reclaimed, 2, "the newer version went too");
        assert!(app.old_versions().is_empty());
        assert!(app.notes().2.is_empty());
    }

    #[tokio::test]
    async fn a_replaced_version_stays_while_a_job_could_start_in_it() {
        let app = with_outdated_python().await;
        let job = app.images(PulledFor::Job);
        let hold = job.hold("docker.io/library/python:3", 7).await;
        app.update(PYTHON).await.unwrap();
        assert_eq!(app.old_versions(), [OF_REGISTRY]);

        drop(hold);

        assert_eq!(job.remove_replaced().await, 1);
        assert!(app.old_versions().is_empty());
    }

    #[tokio::test]
    async fn a_replaced_version_stays_while_the_app_has_it_under_another_name() {
        let app = with_outdated_python().await;
        app.registry_gets(OF_REGISTRY);
        app.images(PulledFor::Job).download("python:3.14").await;
        app.registry_gets(NEWER);

        app.update(PYTHON).await.unwrap();
        assert_eq!(
            app.engine.images.lock().unwrap()["python:3.14"],
            OF_REGISTRY
        );

        app.update("python:3.14").await.unwrap();
        assert!(app.old_versions().is_empty());
        assert!(app.notes().2.is_empty());
    }

    #[tokio::test]
    async fn a_job_that_ends_during_an_update_does_not_make_the_app_forget_the_old_version() {
        let app = with_outdated_python().await;
        let images = app.images(PulledFor::User);
        let update = begin_update(&app, &images);

        // What a job does when it ends.
        assert_eq!(app.images(PulledFor::Job).remove_replaced().await, 0);

        assert!(app.notes().2.contains_key(OF_REGISTRY));
        app.engine.may_end.notify_one();
        update.await.unwrap();
        assert!(app.old_versions().is_empty());
        assert!(app.notes().2.is_empty());
    }

    #[tokio::test]
    async fn a_replaced_version_that_the_user_named_is_theirs() {
        let app = with_outdated_python().await;
        app.gets_by_hand("my-own:python", OF_REGISTRY);

        app.update(PYTHON).await.unwrap();

        assert_eq!(app.on_engine(), ["my-own:python", PYTHON]);
        assert!(app.notes().2.is_empty());
    }

    #[tokio::test]
    async fn asks_the_engine_nothing_without_a_replaced_version() {
        let app = with_outdated_python().await;
        *app.engine.silent_about.lock().unwrap() = Some(PYTHON);

        assert!(app
            .images(PulledFor::Job)
            .replaced_and_not_own()
            .await
            .is_ok());

        assert_eq!(app.engine.removals.load(Ordering::SeqCst), 0);
    }

    #[tokio::test]
    async fn an_update_that_fails_leaves_everything_as_it_was() {
        for outcome in [Outcome::NetworkFails, Outcome::EngineStops] {
            let app = with_outdated_python().await;
            let before = app.notes();
            app.downloads_end_with(outcome);

            let _ = app.update(PYTHON).await;

            assert_eq!(app.engine.images.lock().unwrap()[PYTHON], OF_REGISTRY);
            assert_eq!(app.notes(), before);
            assert_eq!(app.presence(PYTHON).await, Presence::Own);
        }
    }

    #[tokio::test]
    async fn an_update_that_the_user_cancels_leaves_everything_as_it_was() {
        let app = with_outdated_python().await;
        let before = app.notes();
        let images = app.images(PulledFor::User);
        let update = begin_update(&app, &images);

        app.pulls.cancel(app.running()[0].0);

        assert!(matches!(update.await, Err(ImageError::Cancelled)));
        assert_eq!(app.notes(), before);
        assert_eq!(app.presence(PYTHON).await, Presence::Own);
    }

    #[tokio::test]
    async fn closing_the_app_during_an_update_loses_neither_version() {
        let app = with_outdated_python().await;
        drop(begin_update(&app, &app.images(PulledFor::User)));

        let app = app.restart();

        assert_eq!(app.presence(PYTHON).await, Presence::Own);
        // The engine can have ended the download, so the app has to know the old version.
        assert!(app.notes().2.contains_key(OF_REGISTRY));
    }

    #[tokio::test]
    async fn an_image_keeps_its_note_while_its_update_ends() {
        let app = with_outdated_python().await;
        let images = app.images(PulledFor::User);
        let update = begin_update(&app, &images);

        // The engine has the newer version already, and Settings looks at the images.
        app.gets_by_hand(PYTHON, NEWER);
        images.own_images().await.unwrap();
        app.engine.may_end.notify_one();
        update.await.unwrap();

        let last_used = app.notes().1;
        assert_eq!(last_used, LastUses::from([(PYTHON.into(), 5)]));
    }

    #[tokio::test]
    async fn an_update_is_noted_before_the_window_hears_of_its_end() {
        let app = with_outdated_python().await;
        let path = app.folder.path().join("images.json");
        let (own, seen) = (PulledImagesFile::new(&path), PulledImagesFile::new(&path));
        let noted = Arc::<Mutex<Vec<PulledIds>>>::default();
        let heard = noted.clone();
        let pulls = ImagePulls::new(own, move |change| {
            if change == Change::Ended {
                heard.lock().unwrap().push(seen.load(&engine_id()).unwrap());
            }
        });

        let images = images_on(&pulls, &app.engine, PulledFor::User);
        images.update(PYTHON).await.unwrap();

        let newer = PulledIds::from([(PYTHON.into(), Some(NEWER.into()))]);
        assert_eq!(*noted.lock().unwrap(), [newer]);
    }

    #[tokio::test]
    async fn an_update_to_a_version_that_the_user_has_is_theirs() {
        let app = with_outdated_python().await;
        app.gets_by_hand("my-own:python", NEWER);

        app.update(PYTHON).await.unwrap();

        assert_eq!(app.presence(PYTHON).await, Presence::Foreign);
        assert!(app.old_versions().is_empty());
    }

    #[tokio::test]
    async fn a_version_that_an_update_replaced_is_not_the_users() {
        let app = with_outdated_python().await;
        app.runs_container(OF_REGISTRY, container(Some(7), true));
        app.update(PYTHON).await.unwrap();
        assert_eq!(app.old_versions(), [OF_REGISTRY]);

        // The registry goes back to it.
        app.registry_gets(OF_REGISTRY);
        app.update(PYTHON).await.unwrap();

        assert_eq!(app.presence(PYTHON).await, Presence::Own);
        assert!(app.old_versions().is_empty());
        assert!(app.notes().2.is_empty());
    }

    #[tokio::test]
    async fn updates_no_image_of_the_user() {
        let app = App::start().has_images(&[PYTHON]);
        app.registry_gets(NEWER);
        assert!(!app.update(PYTHON).await.unwrap());
        assert_eq!(app.engine.images.lock().unwrap()[PYTHON], OF_REGISTRY);

        // The user put another one under the name since.
        let app = with_outdated_python().await;
        app.gets_by_hand(PYTHON, OF_USER);
        assert!(!app.update(PYTHON).await.unwrap());
        assert_eq!(app.engine.images.lock().unwrap()[PYTHON], OF_USER);
    }

    #[tokio::test]
    async fn starts_no_update_if_nobody_knows_which_images_are_the_users() {
        let app = with_outdated_python().await;
        app.engine.lists_no_images.store(true, Ordering::SeqCst);

        let error = app.update(PYTHON).await.unwrap_err();

        assert_eq!(error, "could not tell which images are yours");
        assert_eq!(app.engine.pulls.load(Ordering::SeqCst), 1);
        assert!(app.notes().2.is_empty());
    }

    #[tokio::test]
    async fn starts_no_second_update_of_an_image() {
        let app = with_outdated_python().await;
        let images = app.images(PulledFor::User);
        let update = begin_update(&app, &images);

        app.update(PYTHON).await.unwrap();

        assert_eq!(app.running().len(), 1);
        app.engine.may_end.notify_one();
        update.await.unwrap();
    }

    const DELETED: Deletion = Deletion::Deleted { space_reclaimed: 1 };

    fn used_by_job(job_id: u64) -> Deletion {
        Deletion::UsedByJobs { jobs: vec![job_id] }
    }

    fn container(job_id: Option<u64>, is_running: bool) -> ImageContainer {
        ImageContainer {
            name: "quiet_otter".into(),
            is_running,
            job_id,
        }
    }

    #[tokio::test]
    async fn deletes_one_image_and_leaves_the_others() {
        for id in [OF_REGISTRY, "registry"] {
            let app = App::with_two_images().await;

            assert_eq!(app.delete(id).await, DELETED);

            assert_eq!(app.on_engine(), [RUBY]);
            assert_eq!(app.presence(RUBY).await, Presence::Own);
            // The note went with it.
            app.gets_by_hand(PYTHON, OF_REGISTRY);
            assert_eq!(app.presence(PYTHON).await, Presence::Foreign);
        }
    }

    #[tokio::test]
    async fn deletes_an_image_under_every_name_that_the_app_has_for_it() {
        let app = App::start();
        for reference in [PYTHON_BY_DIGEST, PYTHON, "python:3.14"] {
            app.images(PulledFor::Job).download(reference).await;
        }

        assert_eq!(app.delete(OF_REGISTRY).await, DELETED);

        assert!(app.on_engine().is_empty());
        let own = app.images(PulledFor::User).own_images().await.unwrap();
        assert!(own.is_empty());
    }

    #[tokio::test]
    async fn deletes_no_image_that_is_not_its_own() {
        let app = App::start().has_images(&[PYTHON]);

        assert_eq!(app.delete(OF_REGISTRY).await, Deletion::Missing);
        assert_eq!(app.delete("sha256:gone").await, Deletion::Missing);

        assert_eq!(app.on_engine(), [PYTHON]);
    }

    #[tokio::test]
    async fn notes_the_use_of_an_image_whatever_name_the_job_has_for_it() {
        let app = App::with_two_images().await;
        app.gets_by_hand(PYTHON_BY_DIGEST, OF_REGISTRY);
        app.gets_by_hand("my-own:python", OF_REGISTRY);
        app.gets_by_hand("my-own:dev", OF_USER);
        let last_used = || app.pulls.last_used(&engine_id()).unwrap();
        let note_use = async |name, at| {
            let pulls = &app.pulls;
            pulls.note_use(&app.engine, &engine_id(), name, at).await;
        };

        for (at, name) in [(5, PYTHON_BY_DIGEST), (6, "my-own:python"), (7, PYTHON)] {
            note_use(name, at).await;
            assert_eq!(last_used(), LastUses::from([(PYTHON.into(), at)]), "{name}");
        }

        note_use("my-own:dev", 8).await;
        // The user built this one, and nobody has looked at it since.
        app.gets_by_hand(PYTHON, OF_USER);
        note_use(PYTHON, 9).await;
        assert_eq!(last_used(), LastUses::from([(PYTHON.into(), 7)]));
    }

    #[tokio::test]
    async fn an_image_that_a_job_holds_stays() {
        let app = App::with_two_images().await;
        // The same image under the app's name, under another spelling and under another name.
        app.gets_by_hand("my-own:python", OF_REGISTRY);
        for held in [PYTHON, "docker.io/library/python:3", "my-own:python"] {
            let job = app.images(PulledFor::Job);
            let hold = job.hold(held, 7).await;

            assert_eq!(app.delete(OF_REGISTRY).await, used_by_job(7), "{held}");
            app.images(PulledFor::User).prune().await.unwrap();
            assert_eq!(app.presence(PYTHON).await, Presence::Own, "{held}");
            // Ruby isn't held.
            assert_eq!(app.presence(RUBY).await, Presence::Missing);
            drop(hold);
            app.can_download(RUBY).await;
        }

        assert_eq!(app.delete(OF_REGISTRY).await, Deletion::Kept);
    }

    #[tokio::test]
    async fn a_job_holds_an_image_only_where_it_runs() {
        let app = App::with_two_images().await;
        let on = |engine: Result<EngineId, String>| AppImages {
            engine,
            ..app.images(PulledFor::Job)
        };
        let nobody_knows_where = on(Err("no answer".into()));
        let hold = nobody_knows_where.hold(PYTHON, 7).await;
        assert_eq!(app.delete(OF_REGISTRY).await, used_by_job(7));
        drop(hold);

        let elsewhere = on(Ok(EngineId("docker".into())));
        let _hold = elsewhere.hold(PYTHON, 8).await;
        assert_eq!(app.delete(OF_REGISTRY).await, DELETED);
    }

    #[tokio::test]
    async fn an_image_that_the_engine_cannot_remove_does_not_keep_the_others() {
        let engine = FakeEngine {
            cannot_remove: Some(PYTHON),
            ..Default::default()
        };
        let app = App::start_in(Arc::new(tempfile::tempdir().unwrap()), Arc::new(engine));
        // Python comes first.
        for reference in [PYTHON, RUBY] {
            app.can_download(reference).await;
        }

        let pruned = app.images(PulledFor::User).prune().await.unwrap();

        assert_eq!(pruned.space_reclaimed, 1);
        assert_eq!(app.on_engine(), [PYTHON]);
        assert_eq!(app.presence(PYTHON).await, Presence::Own);
    }

    #[tokio::test]
    async fn a_prune_reports_that_it_cannot_note_what_is_gone() {
        let app = App::with_two_images().await;
        // In the way of the file that is written first.
        std::fs::create_dir(app.folder.path().join("images.json.tmp")).unwrap();

        let pruned = app.images(PulledFor::User).prune().await;

        assert!(matches!(pruned, Err(ImageError::Notes(_))));
        // The note of the second one would outlive it too.
        assert_eq!(app.on_engine(), [RUBY]);
    }

    #[tokio::test]
    async fn a_job_waits_only_for_the_removal_of_its_own_image() {
        // The removal hangs after the first of the two names.
        let app = App::on_engine_that_hangs_after_a_removal();
        for reference in [PYTHON, "python:3.14", RUBY] {
            app.images(PulledFor::Job).download(reference).await;
        }
        app.gets_by_hand(PYTHON_BY_DIGEST, OF_REGISTRY);
        *app.engine.silent_about.lock().unwrap() = Some("quiet:1");
        let of_user = app.images(PulledFor::User);
        let mut removal = Box::pin(of_user.delete(OF_REGISTRY));
        assert!(futures_util::poll!(&mut removal).is_pending());
        assert!(!app.on_engine().contains(&PYTHON.to_string()));

        let job = app.images(PulledFor::Job);
        let needed = [PYTHON, "docker.io/library/python:3.14", PYTHON_BY_DIGEST];
        let mut waiting = Vec::new();
        for reference in needed.into_iter().chain(["quiet:1"]) {
            let mut hold = Box::pin(job.hold(reference, 7));
            assert!(futures_util::poll!(&mut hold).is_pending(), "{reference}");
            waiting.push(hold);
        }
        // Another image, and one that isn't there.
        for reference in [RUBY, "golang:1"] {
            assert!(job.hold(reference, 8).now_or_never().is_some());
        }
        let elsewhere = AppImages {
            engine: Ok(EngineId("docker".into())),
            ..app.images(PulledFor::Job)
        };
        assert!(elsewhere.hold(PYTHON, 9).now_or_never().is_some());

        drop(removal);
        for hold in waiting {
            assert!(hold.now_or_never().is_some());
        }
    }

    #[tokio::test]
    async fn an_image_with_a_container_stays_under_all_its_names() {
        let of_container = Deletion::UsedByContainer {
            container: "quiet_otter".into(),
        };
        for (container, expected) in [
            (container(Some(7), true), used_by_job(7)),
            // It is left over from a crash.
            (container(Some(7), false), of_container.clone()),
            (container(None, true), of_container.clone()),
            (container(None, false), of_container),
        ] {
            let app = App::with_two_images().await;
            app.images(PulledFor::Job).download("python:3.14").await;
            app.runs_container(OF_REGISTRY, container);

            assert_eq!(app.delete(OF_REGISTRY).await, expected);
            assert_eq!(app.on_engine(), [PYTHON, "python:3.14", RUBY]);

            assert_eq!(app.prune().await, [PYTHON, "python:3.14"]);
            assert_eq!(app.presence(PYTHON).await, Presence::Own);
        }
    }

    #[tokio::test]
    async fn names_a_container_that_starts_as_the_image_is_removed() {
        let app = App::with_two_images().await;
        let starts = (OF_REGISTRY.to_string(), container(None, true));
        *app.engine.starts_before_removal.lock().unwrap() = Some(starts);

        let of_container = Deletion::UsedByContainer {
            container: "quiet_otter".into(),
        };
        assert_eq!(app.delete(OF_REGISTRY).await, of_container);
        assert_eq!(app.presence(PYTHON).await, Presence::Own);
    }

    #[tokio::test]
    async fn an_image_stays_under_a_name_that_the_user_gave_it() {
        let app = App::with_two_images().await;
        app.gets_by_hand("my-own:python", OF_REGISTRY);

        assert_eq!(app.delete(OF_REGISTRY).await, Deletion::Kept);

        assert_eq!(app.on_engine(), ["my-own:python", RUBY]);
        assert_eq!(app.delete(OF_REGISTRY).await, Deletion::Missing);

        // By its digest, the engine would take the user's name away too.
        let app = App::start();
        app.images(PulledFor::Job).download(PYTHON_BY_DIGEST).await;
        app.gets_by_hand(PYTHON, OF_REGISTRY);
        assert_eq!(app.delete(OF_REGISTRY).await, Deletion::Kept);
        assert_eq!(app.on_engine(), [PYTHON, PYTHON_BY_DIGEST]);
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
            async fn containers_of(&self, _: &str) -> Result<Vec<ImageContainer>, ImageError> {
                unreachable!()
            }
            async fn sizes(&self) -> Result<BTreeMap<String, u64>, ImageError> {
                unreachable!()
            }
            async fn pull(
                &self,
                _: &str,
                _: Option<&RegistryLogin>,
                _: &OnProgress<'_>,
            ) -> Result<(), ImageError> {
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
            access: ImageAccess::new(no_logins()),
        };

        let error = view(&images, Processor::Arm, &[]).await.unwrap_err();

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
        let expected = [
            Change::Progress,
            Change::Progress,
            Change::Ended,
            Change::Released,
        ];
        assert_eq!(*changes, expected);
    }

    #[tokio::test]
    async fn the_download_of_a_job_releases_its_image_once() {
        let app = App::start();

        let images = app.images(PulledFor::Job);
        ensure(&images, PYTHON, &|_| {}).await.unwrap();

        let changes = app.changes.lock().unwrap();
        assert!(changes.ends_with(&[Change::Ended, Change::Released]));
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

    async fn real_engine_without(image: &str) -> bollard::Docker {
        let socket = crate::real_engine::socket().await;
        let docker = crate::engine::connect(&socket).unwrap();
        let store = DockerImages::new(docker.clone());
        assert!(
            !store.exists(image).await.unwrap(),
            "{image} was already there. If you don't need it, remove it and run this again"
        );
        docker
    }

    fn without_own_images() -> (tempfile::TempDir, ImagePulls) {
        let folder = tempfile::tempdir().unwrap();
        let own = PulledImagesFile::new(folder.path().join("images.json"));
        (folder, ImagePulls::new(own, |_| {}))
    }

    fn on_real_engine<'a>(
        docker: &bollard::Docker,
        pulls: &'a ImagePulls,
        pulled_for: PulledFor,
    ) -> AppImages<'a, DockerImages> {
        AppImages {
            store: DockerImages::new(docker.clone()),
            pulls,
            engine: Ok(engine_id()),
            processor: Processor::of_this_machine(),
            pulled_for,
            access: ImageAccess::new(no_logins()),
        }
    }

    /// Starts a container of `job` that does nothing, and returns its ID.
    async fn start_container(docker: &bollard::Docker, image: &str, job: u64) -> String {
        let body = ContainerCreateBody {
            image: Some(image.into()),
            cmd: Some(vec!["sleep".into(), "300".into()]),
            labels: Some([(JOB_ID_LABEL.to_string(), job.to_string())].into()),
            ..Default::default()
        };
        let options = None::<CreateContainerOptions>;
        let container = docker.create_container(options, body).await.unwrap().id;
        let options = None::<StartContainerOptions>;
        docker.start_container(&container, options).await.unwrap();
        container
    }

    /// Cancels real downloads. Needs an engine and the internet, and an image of its own that no
    /// other test uses, and that it doesn't touch if it was there before.
    #[tokio::test]
    #[ignore = "needs a running container engine"]
    async fn real_engine_cancels_a_download() {
        const IMAGE: &str = "python:3.13-slim";
        let docker = real_engine_without(IMAGE).await;
        let store = DockerImages::new(docker.clone());
        let (_folder, pulls) = without_own_images();
        let images = |pulled_for| on_real_engine(&docker, &pulls, pulled_for);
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
        let (_folder, pulls) = without_own_images();
        let of_app = on_real_engine(&docker, &pulls, PulledFor::Job);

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
        of_user.pull(TAG, None, &|_| {}).await.unwrap();
        of_app.prune().await.unwrap();
        assert!(of_user.exists(TAG).await.unwrap());
        for name in [TAG, &digest] {
            of_user.remove(name).await.unwrap();
        }
    }

    /// Deletes one image on a real engine. Needs the internet, and an image of its own, as above.
    #[tokio::test]
    #[ignore = "needs a running container engine"]
    async fn real_engine_deletes_an_image_that_nothing_uses() {
        const IMAGE: &str = "busybox:1.36.1-glibc";
        const NAME_OF_USER: &str = "backyard-ci-test-of-user:1";
        const JOB: u64 = 7;
        let docker = real_engine_without(IMAGE).await;
        let store = DockerImages::new(docker.clone());
        let (_folder, pulls) = without_own_images();
        let images = on_real_engine(&docker, &pulls, PulledFor::Job);
        crate::real_engine::image(&images, IMAGE).await;
        let id = store.id(IMAGE).await.unwrap().unwrap();
        let tag = TagImageOptions {
            repo: Some("backyard-ci-test-of-user".into()),
            tag: Some("1".into()),
        };
        docker.tag_image(IMAGE, Some(tag)).await.unwrap();
        let container = start_container(&docker, NAME_OF_USER, JOB).await;

        let while_running = images.delete(&id).await;
        let kill = StopContainerOptions {
            t: Some(0),
            ..Default::default()
        };
        docker.stop_container(&container, Some(kill)).await.unwrap();
        let while_stopped = images.delete(&id).await;
        let kept_by_container = store.exists(IMAGE).await.unwrap();
        let options = None::<RemoveContainerOptions>;
        docker.remove_container(&container, options).await.unwrap();
        let with_name_of_user = images.delete(&id).await;
        let names_left = [IMAGE, NAME_OF_USER].map(|name| store.exists(name));
        let names_left = futures_util::future::join_all(names_left).await;
        store.remove(NAME_OF_USER).await.unwrap();
        crate::real_engine::image(&images, IMAGE).await;
        let alone = images.delete(&id).await;

        assert_eq!(while_running.unwrap(), used_by_job(JOB));
        assert!(
            matches!(while_stopped.unwrap(), Deletion::UsedByContainer { container } if !container.is_empty())
        );
        assert!(kept_by_container);
        assert_eq!(with_name_of_user.unwrap(), Deletion::Kept);
        let names_left: Vec<_> = names_left.into_iter().map(Result::unwrap).collect();
        assert_eq!(names_left, [false, true]);
        assert!(
            matches!(alone.unwrap(), Deletion::Deleted { space_reclaimed } if space_reclaimed > 0)
        );
        assert!(!store.exists(IMAGE).await.unwrap());
    }

    /// Updates an image on a real engine while a container runs in it. The outdated image is an older
    /// one under the name of a newer one. Needs the internet, and images of its own, as above.
    #[tokio::test]
    #[ignore = "needs a running container engine"]
    async fn real_engine_updates_an_image_while_a_container_uses_the_old_version() {
        const IMAGE: &str = "busybox:1.35.0-uclibc";
        const OLDER: &str = "busybox:1.34.1-uclibc";
        /// Any time, as the answers of the registry are only compared with each other.
        const NOW: u64 = 1;
        real_engine_without(OLDER).await;
        let docker = real_engine_without(IMAGE).await;
        let store = DockerImages::new(docker.clone());
        crate::real_engine::image(&store, OLDER).await;
        let (repository, tag) = IMAGE.split_once(':').unwrap();
        let name = TagImageOptions {
            repo: Some(repository.into()),
            tag: Some(tag.into()),
        };
        docker.tag_image(OLDER, Some(name)).await.unwrap();
        store.remove(OLDER).await.unwrap();
        let old = store.id(IMAGE).await.unwrap().unwrap();
        let (_folder, pulls) = without_own_images();
        let images = on_real_engine(&docker, &pulls, PulledFor::User);
        images.note_as_own(IMAGE, &old);
        let container = start_container(&docker, IMAGE, 7).await;

        let before = images.updates(NOW).await;
        let after_lookup = store.id(IMAGE).await;
        let updated = images.update(IMAGE).await;
        let after = images.updates(NOW).await;
        let new = store.id(IMAGE).await;
        let users_of_old = store.containers_of(&old).await;
        let old_while_used = store.exists(&old).await;
        let options = RemoveContainerOptions {
            force: true,
            ..Default::default()
        };
        docker
            .remove_container(&container, Some(options))
            .await
            .unwrap();
        let space = images.remove_replaced().await;
        let old_afterwards = store.exists(&old).await;
        images.prune().await.unwrap();

        updated.unwrap();
        assert_eq!(before.unwrap()[0].state, UpdateState::Available);
        assert_eq!(
            after_lookup.unwrap().unwrap(),
            old,
            "a lookup downloads nothing"
        );
        assert_eq!(after.unwrap()[0].state, UpdateState::Current);
        assert_ne!(new.unwrap().unwrap(), old);
        assert!(users_of_old.unwrap()[0].is_running);
        assert!(old_while_used.unwrap());
        assert!(space > 0);
        assert!(!old_afterwards.unwrap());
        assert!(!store.exists(IMAGE).await.unwrap());
    }
}
