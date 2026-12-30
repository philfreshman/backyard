//! Keeps the images and caches of the engine in use below the maximum that the user set. What goes, and
//! in which order, says [`crate::space`].
//!
//! A pass takes a while, in which jobs, downloads and the user go on. So everything that speaks for an
//! item is looked at again right before each request that removes something.

use crate::app_log;
use crate::cache::{AppCaches, CacheContent, CacheError, CacheStore, CacheUsage, VolumeRemoval};
use crate::engine::EngineId;
use crate::image_catalogue;
use crate::image_pulls::{by_id, tags_first, AppImages, ImagePulls, PulledFor};
use crate::images::{
    is_same_image, short_names, with_default_tag, Deletion, ImageError, ImageStore,
};
use crate::jobs::{EngineInUse, Engines};
use crate::json_file::JsonFileError;
use crate::marks::RUN_MARK_LASTS;
use crate::settings::{Settings, SettingsFile, MAX_SPACE_CHOICES};
use crate::space::{choose, Content, Item, ItemKey, Stays, Usage};
use serde::Serialize;
use std::collections::{BTreeMap, BTreeSet};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::Notify;
use tokio::time::Instant;

/// An image takes up about so many times its download once it is unpacked. Nobody knows better before.
const UNPACKED_ESTIMATE: u64 = 4;

/// The user waits for this before a download begins, and an engine can take long to measure volumes.
const WARNING_TIMEOUT: Duration = Duration::from_secs(10);

type LoadSettings = dyn Fn() -> Result<Settings, String> + Send + Sync;

/// What the limit shares with the rest of the app.
pub struct Setup<E> {
    pub engines: E,
    /// Asked again before each removal, because the user can change the settings meanwhile.
    pub settings: Box<LoadSettings>,
    pub image_pulls: Arc<ImagePulls>,
    pub caches: Arc<AppCaches>,
    pub wakes: SpaceWakes,
    /// Nothing goes for so long after the start of the app. See [`QUIET_AFTER_START`].
    pub quiet_for: Duration,
    /// The time in ms since 1970.
    pub now: fn() -> u64,
}

/// A run that was approved before a restart has lost its mark. By then, its job is there or the mark
/// would have ended.
pub const QUIET_AFTER_START: Duration = RUN_MARK_LASTS;

pub struct SpaceLimit<E> {
    app: Setup<E>,
    quiet_until: Instant,
    last_pass: Mutex<LastPass>,
    changed: Box<OnChange>,
}

type OnChange = dyn Fn() + Send + Sync;

/// What only the attempt to remove something shows.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
struct LastPass {
    refused: BTreeMap<ItemKey, Stays>,
    problem: Option<String>,
}

/// Tells the limit that it is time for something. Nobody waits for it, and it catches up with several
/// calls at once. Clones wake the same limit.
#[derive(Clone, Default)]
pub struct SpaceWakes(Arc<Wakes>);

#[derive(Default)]
struct Wakes {
    /// The first time that nobody has looked for yet.
    looks_as_of: Mutex<Option<u64>>,
    looks: Notify,
    applies: Notify,
}

impl SpaceWakes {
    /// A run or a job came at `now`. Whatever has no date by then was there before, so it has to count
    /// as older than what the job is about to use.
    pub fn look(&self, now: u64) {
        self.0.looks_as_of.lock().unwrap().get_or_insert(now);
        self.0.looks.notify_one();
    }

    /// There may be too much now.
    pub fn apply(&self) {
        self.0.applies.notify_one();
    }
}

/// What Backyard may remove on an engine.
struct Space<E: Engines> {
    engine: EngineInUse<E>,
    engine_id: EngineId,
    items: Vec<Item>,
    /// So many caches can't be weighed against the maximum.
    unknown_sizes: usize,
}

/// What Settings shows.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SpaceView {
    /// Bytes. `None` if there is no limit.
    pub maximum: Option<u64>,
    pub choices: [u64; 5],
    /// Nothing goes yet, because the app has just started.
    pub is_starting: bool,
    /// `None` if nobody knows. Then `problem` says why.
    pub usage: Option<Usage>,
    /// If the usage is known: what went wrong the last time that the maximum was checked.
    pub problem: Option<String>,
}

/// A download after which images and caches may take up more than the maximum.
#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TightDownload {
    pub used: u64,
    /// What the image takes up once it is unpacked.
    pub estimate: u64,
    pub maximum: u64,
}

/// How the removal of one item went.
enum Attempt {
    /// Also if the user was faster, or if the engine keeps it only as an image of the user.
    Gone,
    Stays(Stays),
    /// Nothing but the attempt could tell.
    Refused(Stays),
    /// A job started with it in between, so it isn't its turn any more.
    UsedAt(u64),
    /// The user chose another maximum or engine.
    Outdated,
}

#[derive(Debug, thiserror::Error)]
enum RemovalError {
    #[error(transparent)]
    Image(#[from] ImageError),
    #[error(transparent)]
    Cache(#[from] CacheError),
    #[error(transparent)]
    Notes(#[from] JsonFileError),
}

impl RemovalError {
    /// The app's own notes say whose an image is, and what was used when.
    fn is_about_notes(&self) -> bool {
        matches!(self, Self::Notes(_) | Self::Image(ImageError::Notes(_)))
    }
}

impl<E: Engines> SpaceLimit<E> {
    /// `changed` hears of everything that a pass removed or found out.
    pub fn new(app: Setup<E>, changed: impl Fn() + Send + Sync + 'static) -> Self {
        Self {
            quiet_until: Instant::now() + app.quiet_for,
            app,
            last_pass: Mutex::default(),
            changed: Box::new(changed),
        }
    }

    /// There may be too much now.
    pub fn wake(&self) {
        self.app.wakes.apply();
    }

    /// What takes up space, and what goes next.
    pub async fn view(&self) -> Result<SpaceView, String> {
        let settings = (self.app.settings)()?;
        let last_pass = self.last_pass.lock().unwrap().clone();
        let (usage, problem) = match self.measure(&settings).await {
            Ok(mut space) => {
                for item in space.items.iter_mut().filter(|item| item.stays.is_none()) {
                    item.stays = last_pass.refused.get(&item.key).cloned();
                }
                let maximum = settings.max_space.unwrap_or(u64::MAX);
                (Some(space.usage(maximum)), last_pass.problem)
            }
            Err(problem) => (None, Some(problem)),
        };
        Ok(SpaceView {
            maximum: settings.max_space,
            choices: MAX_SPACE_CHOICES,
            is_starting: Instant::now() < self.quiet_until,
            usage,
            problem,
        })
    }

    /// What would go now if this were the maximum.
    pub async fn preview(&self, maximum: u64) -> Result<Usage, String> {
        let settings = (self.app.settings)()?;
        Ok(self.measure(&settings).await?.usage(maximum))
    }

    /// Saves the maximum, or `None` for no limit. If something would go that isn't among what the user
    /// was `shown`, nothing is saved, and the answer is what would go now.
    pub async fn save(
        &self,
        file: &SettingsFile,
        maximum: Option<u64>,
        shown: &[ItemKey],
    ) -> Result<Option<Usage>, String> {
        if let Some(maximum) = maximum {
            let usage = self.preview(maximum).await?;
            if usage.goes.iter().any(|item| !shown.contains(&item.key)) {
                return Ok(Some(usage));
            }
        }
        file.change(|settings| Ok(settings.set_max_space(maximum)?))
            .map_err(|e| e.to_string())?;
        self.wake();
        Ok(None)
    }

    /// Whether the user should know something before the image with these names is downloaded. `None`
    /// also if nobody can tell, because a download never fails over this.
    pub async fn tight_download(&self, names: &[String]) -> Option<TightDownload> {
        let settings = (self.app.settings)().ok()?;
        let maximum = settings.max_space?;
        let image = names.iter().find_map(|name| image_catalogue::find(name))?;
        let space = tokio::time::timeout(WARNING_TIMEOUT, self.measure(&settings)).await;
        let space = space.ok()?.ok()?;
        let used = space.usage(maximum).used;
        let estimate = UNPACKED_ESTIMATE * image.download_size(space.engine.processor);
        (used + estimate > maximum).then_some(TightDownload {
            used,
            estimate,
            maximum,
        })
    }

    /// Does what the wakes ask for, one after the other, for as long as the app runs.
    pub async fn run(&self) {
        let wakes = &self.app.wakes.0;
        self.app.wakes.look((self.app.now)());
        loop {
            let applies = async {
                tokio::time::sleep_until(self.quiet_until).await;
                wakes.applies.notified().await;
            };
            tokio::select! {
                // Before the pass gives a later date to the same things.
                biased;
                () = wakes.looks.notified() => {
                    let as_of = wakes.looks_as_of.lock().unwrap().take();
                    self.look(as_of.unwrap_or_else(self.app.now)).await;
                }
                () = applies => self.apply().await,
            }
        }
    }

    /// Gives a date to everything that has none. An engine that doesn't run now is looked at the next
    /// time.
    async fn look(&self, now: u64) {
        let Ok(settings) = (self.app.settings)() else {
            return;
        };
        let Ok(engine) = self.app.engines.in_use(&settings.engine).await else {
            return;
        };
        let Ok(id) = &engine.id else { return };
        if let Err(error) = self.date(&engine, id, now).await {
            app_log::error(format_args!(
                "could not note since when images and caches are there: {error}"
            ));
        }
    }

    async fn date(
        &self,
        engine: &EngineInUse<E>,
        id: &EngineId,
        now: u64,
    ) -> Result<(), RemovalError> {
        self.app.image_pulls.unused_since(id, now)?;
        let volumes = engine.caches.list_unmeasured().await?;
        self.app.caches.dates.unused_since(id, &volumes, now)?;
        Ok(())
    }

    /// Removes what was unused the longest, until the rest is below the maximum.
    pub async fn apply(&self) {
        let mut pass = LastPass::default();
        let mut removed = 0;
        if let Err(problem) = self.make_space(&mut pass, &mut removed).await {
            app_log::error(format_args!("could not make space: {problem}"));
            pass.problem = Some(problem);
        }
        pass.problem = pass.problem.map(|problem| app_log::shortened(&problem));
        let is_news = {
            let mut last_pass = self.last_pass.lock().unwrap();
            let is_news = *last_pass != pass;
            *last_pass = pass;
            is_news
        };
        if is_news || removed > 0 {
            (self.changed)();
        }
    }

    /// An error says why nothing more could go.
    async fn make_space(&self, pass: &mut LastPass, removed: &mut usize) -> Result<(), String> {
        let settings = (self.app.settings)()?;
        let Some(maximum) = settings.max_space else {
            return Ok(());
        };
        let mut space = self.measure(&settings).await?;
        loop {
            let next = choose(&space.items, maximum).goes.first().copied().cloned();
            let Some(next) = next else { return Ok(()) };
            let attempt = self.remove(&space, &settings, &next).await;
            let attempt = match attempt {
                Ok(attempt) => attempt,
                Err(error) if error.is_about_notes() => return Err(error.to_string()),
                Err(error) => {
                    app_log::error(format_args!("could not make space: {error}"));
                    self.app.engines.in_use(&settings.engine).await?;
                    pass.problem = Some(error.to_string());
                    Attempt::Refused(Stays::Failed)
                }
            };
            match attempt {
                Attempt::Gone => {
                    *removed += 1;
                    space.items.retain(|item| item.key != next.key);
                }
                Attempt::Stays(why) => space.item(&next.key).stays = Some(why),
                Attempt::Refused(why) => {
                    pass.refused.insert(next.key.clone(), why.clone());
                    space.item(&next.key).stays = Some(why);
                }
                Attempt::UsedAt(date) => space.item(&next.key).unused_since = Some(date),
                Attempt::Outdated => return Ok(()),
            }
        }
    }

    async fn measure(&self, settings: &Settings) -> Result<Space<E>, String> {
        let engine = self.app.engines.in_use(&settings.engine).await?;
        let engine_id = engine.id.clone()?;
        let mut space = Space {
            engine,
            engine_id,
            items: Vec::new(),
            unknown_sizes: 0,
        };
        let volumes = space.engine.caches.list().await;
        let volumes = volumes.map_err(|e| e.to_string())?;
        space.unknown_sizes = volumes.iter().filter(|one| one.size.is_none()).count();
        let caches = self.caches(&space, volumes).map_err(|e| e.to_string())?;
        let images = self.images(&space, settings).await;
        space.items = images.map_err(|e| e.to_string())?;
        space.items.extend(caches);
        Ok(space)
    }

    /// Those whose size the engine tells.
    fn caches(
        &self,
        space: &Space<E>,
        volumes: Vec<CacheUsage>,
    ) -> Result<Vec<Item>, JsonFileError> {
        let dates = &self.app.caches.dates;
        let dates = dates.unused_since(&space.engine_id, &volumes, (self.app.now)())?;
        let marked = self.app.image_pulls.marks.volumes();
        let item = |volume: CacheUsage| {
            let stays = match () {
                () if self.app.caches.holds.is_held(&volume.name) => Some(Stays::UsedByJob),
                () if marked.contains(&volume.name) => Some(Stays::NeededSoon),
                () => None,
            };
            Some(Item {
                size: volume.size?,
                unused_since: dates.get(&volume.name).copied(),
                content: content_of(volume.content),
                key: ItemKey::Cache(volume.name),
                stays,
            })
        };
        Ok(volumes.into_iter().filter_map(item).collect())
    }

    /// The app's own images, and the versions that an update replaced and that are still there.
    async fn images(
        &self,
        space: &Space<E>,
        settings: &Settings,
    ) -> Result<Vec<Item>, RemovalError> {
        let images = space.images(&self.app.image_pulls);
        let engine = &space.engine_id;
        let own = by_id(images.own_ids().await?);
        let replaced = images.replaced_and_not_own().await?;
        let now = (self.app.now)();
        let dates = self.app.image_pulls.unused_since(engine, now)?;
        let sizes = images.store.sizes().await?;
        let mut items = Vec::new();
        for (id, names) in own {
            let Some(size) = size_of(&sizes, &id) else {
                continue;
            };
            items.push(Item {
                size,
                unused_since: Some(latest(&dates, &names).unwrap_or(now)),
                stays: images.need_of(engine, &id, &names, settings).await?,
                content: Content::Image {
                    names: short_names(&names).into_iter().collect(),
                },
                key: ItemKey::Image(id),
            });
        }
        for (id, name) in replaced {
            let Some(size) = size_of(&sizes, &id) else {
                continue;
            };
            let in_use = images.use_of_version(engine, &id, &name).await?;
            items.push(Item {
                size,
                unused_since: None,
                stays: in_use.and_then(reason),
                content: Content::OldImage { name },
                key: ItemKey::Image(id),
            });
        }
        Ok(items)
    }

    async fn remove(
        &self,
        space: &Space<E>,
        settings: &Settings,
        item: &Item,
    ) -> Result<Attempt, RemovalError> {
        match (&item.key, &item.content) {
            (ItemKey::Image(id), Content::OldImage { name }) => {
                self.remove_old_image(space, settings, id, name).await
            }
            (ItemKey::Image(id), _) => {
                let removal = self.remove_image(space, settings, id, item.unused_since);
                removal.await
            }
            (ItemKey::Cache(name), _) => {
                let removal = self.remove_cache(space, settings, name, item.unused_since);
                removal.await
            }
        }
    }

    async fn remove_old_image(
        &self,
        space: &Space<E>,
        settings: &Settings,
        id: &str,
        name: &str,
    ) -> Result<Attempt, RemovalError> {
        if self.current_settings(settings).is_none() {
            return Ok(Attempt::Outdated);
        }
        let images = space.images(&self.app.image_pulls);
        let engine = &space.engine_id;
        if images
            .remove_replaced_version(engine, id, name)
            .await?
            .is_some()
        {
            return Ok(Attempt::Gone);
        }
        let in_use = images.use_of_version(engine, id, name).await?;
        Ok(match in_use.and_then(reason) {
            Some(why) => Attempt::Stays(why),
            None => Attempt::Refused(Stays::KeptByEngine),
        })
    }

    async fn remove_image(
        &self,
        space: &Space<E>,
        settings: &Settings,
        id: &str,
        unused_since: Option<u64>,
    ) -> Result<Attempt, RemovalError> {
        let images = space.images(&self.app.image_pulls);
        let engine = &space.engine_id;
        let Some(names) = by_id(images.own_ids().await?).remove(id) else {
            return Ok(Attempt::Gone);
        };
        // From here on, whoever needs the image waits, or is noticed below.
        let _removing = images.begin_removal(engine, id, &names).await;
        for name in tags_first(&names) {
            let Some(settings) = self.current_settings(settings) else {
                return Ok(Attempt::Outdated);
            };
            let dates = self
                .app
                .image_pulls
                .unused_since(engine, (self.app.now)())?;
            if let Some(date) = latest(&dates, &names).filter(|date| Some(*date) > unused_since) {
                return Ok(Attempt::UsedAt(date));
            }
            if let Some(why) = images.need_of(engine, id, &names, &settings).await? {
                return Ok(Attempt::Stays(why));
            }
            let one_name = BTreeSet::from([name.clone()]);
            let deletion = images.remove_names(engine, id, &one_name).await?;
            if let Some(why) = reason(deletion) {
                return Ok(Attempt::Stays(why));
            }
        }
        // The engine can keep it for an image that is built on it, or under a name of the user.
        let noted = self.app.image_pulls.load_own(engine)?;
        Ok(match names.iter().any(|name| noted.contains_key(name)) {
            true => Attempt::Refused(Stays::KeptByEngine),
            false => Attempt::Gone,
        })
    }

    async fn remove_cache(
        &self,
        space: &Space<E>,
        settings: &Settings,
        name: &str,
        unused_since: Option<u64>,
    ) -> Result<Attempt, RemovalError> {
        // From here on, a job that needs the volume waits, and a run is noticed below.
        let Some(_removing) = self.app.caches.holds.begin_removal(name).await else {
            return Ok(Attempt::Stays(Stays::UsedByJob));
        };
        if self.current_settings(settings).is_none() {
            return Ok(Attempt::Outdated);
        }
        let date = self.app.caches.dates.date(&space.engine_id, name)?;
        if let Some(date) = date.filter(|date| Some(*date) > unused_since) {
            return Ok(Attempt::UsedAt(date));
        }
        if self.app.image_pulls.marks.volumes().contains(name) {
            return Ok(Attempt::Stays(Stays::NeededSoon));
        }
        Ok(match space.engine.caches.remove(name).await? {
            VolumeRemoval::Removed => Attempt::Gone,
            VolumeRemoval::InUse => Attempt::Refused(Stays::UsedByContainer { container: None }),
        })
    }

    /// The settings of now, unless the user chose another maximum or engine since `before`.
    fn current_settings(&self, before: &Settings) -> Option<Settings> {
        let now = (self.app.settings)().ok()?;
        let is_same = now.max_space == before.max_space && now.engine == before.engine;
        is_same.then_some(now)
    }
}

impl<E: Engines> Space<E> {
    fn images<'a>(&self, pulls: &'a ImagePulls) -> AppImages<'a, E::Images> {
        self.engine.images(pulls, PulledFor::User)
    }

    fn usage(&self, maximum: u64) -> Usage {
        Usage::new(&self.items, maximum, self.unknown_sizes)
    }

    fn item(&mut self, key: &ItemKey) -> &mut Item {
        let item = self.items.iter_mut().find(|item| item.key == *key);
        item.expect("only a removed item is taken out")
    }
}

impl<S: ImageStore> AppImages<'_, S> {
    /// Why the image with this ID and these `names` has to stay, as far as the app and the engine know.
    async fn need_of(
        &self,
        engine: &EngineId,
        id: &str,
        names: &BTreeSet<String>,
        settings: &Settings,
    ) -> Result<Option<Stays>, ImageError> {
        if let Some(in_use) = self.use_of(engine, id).await? {
            return Ok(reason(in_use));
        }
        if self.is_marked(id, names, settings).await? {
            return Ok(Some(Stays::NeededSoon));
        }
        let mut images = names.iter().map(|name| self.image(name));
        let is_claimed = images.any(|image| self.pulls.is_claimed(&image));
        Ok(is_claimed.then_some(Stays::Downloading))
    }

    /// Whether a run, a job or a check will ask for the image, by one of its names or another one.
    async fn is_marked(
        &self,
        id: &str,
        names: &BTreeSet<String>,
        settings: &Settings,
    ) -> Result<bool, ImageError> {
        let marked = self.pulls.marks.images(settings);
        if !short_names(&marked).is_disjoint(&short_names(names)) {
            return Ok(true);
        }
        for reference in marked {
            let marked_id = self.store.id(&with_default_tag(&reference)).await?;
            if marked_id.is_some_and(|marked_id| is_same_image(&marked_id, id)) {
                return Ok(true);
            }
        }
        Ok(false)
    }
}

/// Why a deletion that didn't happen has to wait. `None` if nothing needs the image.
fn reason(deletion: Deletion) -> Option<Stays> {
    match deletion {
        Deletion::UsedByJobs { .. } => Some(Stays::UsedByJob),
        Deletion::UsedByContainer { container } => Some(Stays::UsedByContainer {
            container: Some(container),
        }),
        Deletion::Deleted { .. } | Deletion::Kept | Deletion::Missing => None,
    }
}

fn content_of(content: CacheContent) -> Content {
    match content {
        CacheContent::OfRepository { repository, kind } => Content::Cache {
            repository,
            cache: kind,
        },
        CacheContent::Runners => Content::Runners,
    }
}

/// `None` if the image is gone.
fn size_of(sizes: &BTreeMap<String, u64>, id: &str) -> Option<u64> {
    let same = sizes.iter().find(|(listed, _)| is_same_image(listed, id));
    same.map(|(_, size)| *size)
}

/// An image with several names was used when a job last used one of them.
fn latest(dates: &BTreeMap<String, u64>, names: &BTreeSet<String>) -> Option<u64> {
    names
        .iter()
        .filter_map(|name| dates.get(name))
        .max()
        .copied()
}
