//! The limit for the disk space, on an engine without containers. What needs a job is in `jobs.rs`.

#[path = "support/fake_engine.rs"]
mod fake_engine;

use backyard_core::cache::{volumes_of_job, AppCaches, CacheKind, CacheVolume};
use backyard_core::cache_dates::CacheDates;
use backyard_core::engine::EngineChoice;
use backyard_core::executor::RUNNER_CACHE_VOLUME;
use backyard_core::image_catalogue;
use backyard_core::image_pulls::{AppImages, Change, ImagePulls, PulledFor};
use backyard_core::images::{ImageStore, PulledImagesFile};
use backyard_core::jobs::Engines;
use backyard_core::settings::{Settings, SettingsFile};
use backyard_core::space::{Item, ItemKey, Stays};
use backyard_core::space_limit::{Setup, SpaceLimit, SpaceWakes, TightDownload, QUIET_AFTER_START};
use fake_engine::{FakeEngine, IMAGE_SIZE, PROCESSOR, VOLUME_SIZE};
use serde_json::json;
use std::cell::Cell;
use std::collections::BTreeMap;
use std::future::Future;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tempfile::TempDir;

const REPOSITORY: &str = "octo/repo";
/// In the order in which they were last used.
const OLDEST: &str = "ruby:4";
const NEXT: &str = "python:3";
const NEWEST: &str = "node:22";
const PATIENCE: Duration = Duration::from_secs(8);

thread_local! {
    /// Each test has a thread of its own.
    static CLOCK: Cell<u64> = const { Cell::new(1000) };
}

fn now() -> u64 {
    CLOCK.get()
}

struct App {
    engine: FakeEngine,
    settings: Arc<SettingsFile>,
    pulls: Arc<ImagePulls>,
    caches: Arc<AppCaches>,
    limit: SpaceLimit<FakeEngine>,
    wakes: SpaceWakes,
    /// How often the window was told to look again.
    changes: Arc<AtomicUsize>,
    folder: TempDir,
}

impl App {
    fn start() -> Self {
        let folder = tempfile::tempdir().unwrap();
        let own = PulledImagesFile::new(folder.path().join("images.json"));
        let dates = CacheDates::new(folder.path().join("caches.json"));
        let engine = FakeEngine::new();
        let settings = SettingsFile::new(folder.path().join("settings.json"));
        let settings = Arc::new(settings);
        let wakes = SpaceWakes::default();
        let released = wakes.clone();
        let pulls = Arc::new(ImagePulls::new(own, move |change| {
            if change == Change::Released {
                released.apply();
            }
        }));
        let caches = Arc::new(AppCaches::new(dates));
        let loaded = settings.clone();
        let changes = Arc::<AtomicUsize>::default();
        let counted = changes.clone();
        let setup = Setup {
            engines: engine.clone(),
            settings: Box::new(move || loaded.load().map_err(|e| e.to_string())),
            image_pulls: pulls.clone(),
            caches: caches.clone(),
            wakes: wakes.clone(),
            quiet_for: QUIET_AFTER_START,
            now,
        };
        let limit = SpaceLimit::new(setup, move || {
            counted.fetch_add(1, Ordering::Relaxed);
        });
        let app = Self {
            engine,
            settings,
            pulls,
            caches,
            limit,
            wakes,
            changes,
            folder,
        };
        app.change_settings(|settings| settings.engine = FakeEngine::choice());
        app
    }

    fn change_settings(&self, change: impl FnOnce(&mut Settings)) {
        let change = |settings: &mut Settings| {
            change(settings);
            Ok(())
        };
        self.settings.change(change).unwrap();
    }

    fn maximum(&self) -> Option<u64> {
        self.settings.load().unwrap().max_space
    }

    /// Jobs ran in each of the images, one after the other.
    async fn with_images() -> Self {
        let app = Self::start();
        for (at, image) in (1..).zip([OLDEST, NEXT, NEWEST]) {
            app.downloads(image).await;
            app.uses(image, at).await;
        }
        app
    }

    /// The caches of a repository, and nothing else.
    fn with_caches() -> Self {
        let app = Self::start();
        app.engine.has_caches_of(REPOSITORY);
        app
    }

    async fn with_an_image_and_newer_caches() -> Self {
        let app = Self::with_caches();
        app.downloads(OLDEST).await;
        app.uses(OLDEST, 1).await;
        app.uses_caches_of(REPOSITORY, 2);
        app
    }

    /// Versions that an update replaced. On this engine, the ID of an image is its name.
    fn with_replaced_versions(versions: &[&str]) -> Self {
        let app = Self::start();
        let replaced: BTreeMap<_, _> = versions.iter().map(|id| (id, NEXT)).collect();
        let notes = json!({ "replaced": { "made up": replaced } });
        app.writes("images.json", &notes.to_string());
        for id in versions {
            app.engine.has_image(id);
        }
        app
    }

    fn writes(&self, file: &str, content: &str) {
        std::fs::write(self.folder.path().join(file), content).unwrap();
    }

    fn uses_caches_of(&self, repository: &str, at: u64) {
        let dates = &self.caches.dates;
        dates.note_use(&FakeEngine::id(), repository, at).unwrap();
    }

    async fn images(&self) -> AppImages<'_, FakeEngine> {
        let engine = self.engine.in_use(&FakeEngine::choice()).await.unwrap();
        engine.images(&self.pulls, PulledFor::User)
    }

    async fn downloads(&self, image: &str) {
        self.images().await.download(image).await;
    }

    async fn uses(&self, image: &str, at: u64) {
        let engine = FakeEngine::id();
        self.pulls.note_use(&self.engine, &engine, image, at).await;
    }

    fn run_is_approved(&self, image: Option<&str>) {
        let run = json!({ "runId": 1, "repository": REPOSITORY, "image": image });
        let run = serde_json::from_value(run).unwrap();
        self.pulls.marks.mark_run(&run);
    }

    fn allows(&self, bytes: u64) {
        self.change_settings(|settings| settings.max_space = Some(bytes));
    }

    /// Room for this many images, and not for a cache more.
    async fn keeps_images(&self, count: u64) -> Vec<String> {
        self.allows(count * IMAGE_SIZE);
        self.limit.apply().await;
        self.engine.images()
    }

    /// The same, and something happens while the limit already removes the first image.
    async fn keeps_images_and(
        &self,
        count: u64,
        something_happens: impl Future<Output = ()>,
    ) -> Vec<String> {
        self.allows(count * IMAGE_SIZE);
        self.while_removing(something_happens).await;
        self.engine.images()
    }

    async fn while_removing(&self, something_happens: impl Future<Output = ()>) {
        self.engine.next_removal_hangs();
        let meanwhile = async {
            let begins = async {
                while self.engine.removals() == 0 {
                    tokio::task::yield_now().await;
                }
            };
            tokio::time::timeout(PATIENCE, begins).await.unwrap();
            something_happens.await;
            self.engine.removal_ends();
        };
        tokio::join!(self.limit.apply(), meanwhile);
    }

    /// Lets the limit follow its wakes for a while.
    async fn runs_for(&self, time: Duration) {
        let runs = tokio::time::timeout(time, self.limit.run());
        assert!(runs.await.is_err(), "it goes on");
    }

    async fn clears_caches(&self) -> Vec<String> {
        self.allows(0);
        self.limit.apply().await;
        self.engine.volumes()
    }
}

fn tools() -> String {
    CacheVolume::of(REPOSITORY, CacheKind::Tools).name
}

#[tokio::test]
async fn without_a_maximum_nothing_goes() {
    let app = App::with_images().await;
    app.engine.has_caches_of(REPOSITORY);

    app.limit.apply().await;

    assert_eq!(app.engine.images().len(), 3);
    assert_eq!(app.engine.volumes().len(), 4);
}

#[tokio::test]
async fn images_and_caches_go_in_one_order() {
    let app = App::with_images().await;
    app.engine.has_caches_of(REPOSITORY);
    // Between the first two images.
    app.uses_caches_of(REPOSITORY, 1);
    app.uses(NEXT, 5).await;
    app.uses(NEWEST, 6).await;

    app.allows(2 * IMAGE_SIZE + VOLUME_SIZE);
    app.limit.apply().await;

    assert_eq!(app.engine.images(), [NEWEST, NEXT]);
    assert_eq!(app.engine.volumes().len(), 1);
}

#[tokio::test]
async fn the_limit_leaves_images_of_the_user() {
    let app = App::with_images().await;
    app.engine.has_image("my-own:dev");

    assert_eq!(app.keeps_images(0).await, ["my-own:dev"]);
}

#[tokio::test]
async fn the_limit_leaves_an_image_that_a_job_holds() {
    let app = App::with_images().await;
    let images = app.images().await;
    let _hold = images.hold(OLDEST, 7).await;

    assert_eq!(app.keeps_images(1).await, [OLDEST]);
}

#[tokio::test]
async fn what_an_approved_run_needs_stays() {
    let app = App::with_images().await;
    app.engine.has_caches_of(REPOSITORY);
    app.engine.has_caches_of("octo/other");
    app.run_is_approved(None);
    let chosen = (REPOSITORY.into(), "docker.io/library/ruby:4".into());
    app.change_settings(|settings| settings.repository_images.extend([chosen]));

    assert_eq!(app.keeps_images(0).await, [OLDEST]);
    let mut needed = volumes_of_job(REPOSITORY);
    needed.sort();
    let mut left = app.engine.volumes();
    left.sort();
    assert_eq!(left, needed);
}

#[tokio::test]
async fn what_a_run_needs_stays_although_the_removal_goes_on() {
    let app = App::with_images().await;
    let is_approved = async { app.run_is_approved(Some(NEXT)) };

    assert_eq!(app.keeps_images_and(0, is_approved).await, [NEXT]);
}

#[tokio::test]
async fn an_image_that_a_run_needs_under_another_name_stays() {
    let app = App::with_images().await;
    app.engine.has_alias("my-ruby:1", OLDEST);
    app.run_is_approved(Some("my-ruby:1"));

    assert_eq!(app.keeps_images(0).await, [OLDEST]);
}

#[tokio::test]
async fn an_image_that_is_being_checked_stays() {
    let app = App::with_images().await;
    let _checked = app.pulls.marks.mark_image(OLDEST);

    assert_eq!(app.keeps_images(0).await, [OLDEST]);
}

#[tokio::test]
async fn an_image_that_is_being_updated_stays() {
    let app = App::with_images().await;
    app.engine.next_download_hangs();
    let images = app.images().await;
    let mut update = Box::pin(images.update(OLDEST));
    assert!(futures_util::poll!(&mut update).is_pending());

    assert_eq!(app.keeps_images(0).await, [OLDEST]);
}

#[tokio::test]
async fn an_update_waits_until_the_removal_of_its_image_ends() {
    let app = App::with_images().await;
    let images = app.images().await;
    let mut update = Box::pin(images.update(OLDEST));
    let begins = async { assert!(futures_util::poll!(&mut update).is_pending()) };
    app.keeps_images_and(2, begins).await;

    assert!(!update.await.unwrap(), "it is gone");
    assert_eq!(app.engine.images(), [NEWEST, NEXT]);
}

/// The window says so before an update.
#[tokio::test]
async fn an_update_does_not_count_as_a_use() {
    let app = App::with_images().await;
    app.engine.registry_gets_newer(OLDEST);
    CLOCK.set(CLOCK.get() + 1);
    assert!(app.images().await.update(OLDEST).await.unwrap());

    assert_eq!(app.keeps_images(2).await, [NEWEST, NEXT]);
}

/// The window says so before a download.
#[tokio::test]
async fn a_new_image_goes_if_everything_else_has_to_stay() {
    let app = App::with_images().await;
    let images = app.images().await;
    let mut holds = Vec::new();
    for (job, image) in (1..).zip([OLDEST, NEXT, NEWEST]) {
        holds.push(images.hold(image, job).await);
    }
    app.downloads("golang:1").await;

    assert_eq!(app.keeps_images(3).await, [NEWEST, NEXT, OLDEST]);
}

#[tokio::test]
async fn an_item_that_was_used_since_it_was_chosen_stays() {
    let app = App::with_images().await;

    let is_used = app.uses(NEXT, 9);

    assert_eq!(app.keeps_images_and(1, is_used).await, [NEXT]);
}

#[tokio::test]
async fn a_pass_stops_when_the_maximum_changes() {
    let app = App::with_images().await;

    let changes = async { app.allows(2 * IMAGE_SIZE) };

    assert_eq!(app.keeps_images_and(0, changes).await, [NEWEST, NEXT]);
}

#[tokio::test]
async fn caches_stay_when_the_maximum_is_lifted_meanwhile() {
    let app = App::with_an_image_and_newer_caches().await;

    let lifts = async { app.change_settings(|settings| settings.max_space = None) };

    assert!(app.keeps_images_and(0, lifts).await.is_empty());
    assert_eq!(app.engine.volumes().len(), 4);
}

#[tokio::test]
async fn a_replaced_version_stays_when_the_maximum_is_lifted_meanwhile() {
    let app = App::with_replaced_versions(&["python:old", "python:older"]);

    let lifts = async { app.change_settings(|settings| settings.max_space = None) };

    assert_eq!(app.keeps_images_and(0, lifts).await.len(), 1);
}

#[tokio::test]
async fn a_pass_stops_when_the_dates_cannot_be_read_any_more() {
    let app = App::with_an_image_and_newer_caches().await;
    app.downloads(NEWEST).await;
    app.uses(NEWEST, 3).await;

    let breaks = async { app.writes("caches.json", "not readable") };

    assert_eq!(app.keeps_images_and(0, breaks).await, [NEWEST]);
}

#[tokio::test]
async fn a_pass_stops_when_the_engine_changes() {
    let app = App::with_images().await;

    let changes = async { app.change_settings(|settings| settings.engine = EngineChoice::Auto) };

    assert_eq!(app.keeps_images_and(0, changes).await, [NEWEST, NEXT]);
}

#[tokio::test]
async fn an_image_that_the_user_deletes_meanwhile_counts_as_gone() {
    let app = App::with_images().await;

    let deletes = async {
        let images = app.images().await;
        // The app doesn't hear of it.
        images.store.remove(NEXT).await.unwrap();
    };

    assert_eq!(app.keeps_images_and(1, deletes).await, [NEWEST]);
}

#[tokio::test]
async fn an_image_that_cannot_be_removed_does_not_keep_the_others() {
    let app = App::with_images().await;
    app.engine.cannot_remove_image(OLDEST);

    assert_eq!(app.keeps_images(1).await, [OLDEST]);
}

#[tokio::test]
async fn a_long_error_of_the_engine_is_shortened() {
    const LENGTH: usize = 100_000;
    let app = App::start();
    let image = "a".repeat(LENGTH) + ":1";
    app.downloads(&image).await;
    app.engine.cannot_remove_image(&image);

    app.keeps_images(0).await;

    let problem = app.limit.view().await.unwrap().problem.unwrap();
    assert!(problem.starts_with("aaa") && problem.len() < LENGTH / 10);
}

#[tokio::test]
async fn the_limit_leaves_a_cache_that_a_job_holds() {
    let app = App::with_caches();
    let _hold = app.caches.holds.hold([tools()]).await;

    assert_eq!(app.clears_caches().await, [tools()]);
}

#[tokio::test]
async fn the_limit_leaves_the_runner_volume_during_a_job() {
    let app = App::with_caches();
    let hold = app.caches.holds.hold(volumes_of_job("octo/other")).await;

    assert_eq!(app.clears_caches().await, [RUNNER_CACHE_VOLUME]);

    drop(hold);
    assert!(app.clears_caches().await.is_empty());
}

#[tokio::test]
async fn a_volume_in_use_stays_and_the_next_one_goes() {
    let app = App::with_caches();
    app.engine.uses_volume(&tools());

    assert_eq!(app.clears_caches().await, [tools()]);
}

#[tokio::test]
async fn a_cache_that_is_needed_meanwhile_stays() {
    let app = App::with_an_image_and_newer_caches().await;
    app.keeps_images_and(0, async { app.run_is_approved(None) })
        .await;
    assert_eq!(app.engine.volumes().len(), 4);

    let app = App::with_an_image_and_newer_caches().await;
    let mut hold = None;
    let begins = async { hold = Some(app.caches.holds.hold([tools()]).await) };
    app.keeps_images_and(0, begins).await;
    assert_eq!(app.engine.volumes(), [tools()]);
}

#[tokio::test]
async fn a_cache_that_was_used_since_it_was_chosen_stays() {
    let app = App::with_an_image_and_newer_caches().await;
    app.engine.has_caches_of("octo/other");
    app.uses_caches_of("octo/other", 3);
    let left = 4 * VOLUME_SIZE;
    app.allows(left);

    app.while_removing(async { app.uses_caches_of(REPOSITORY, 4) })
        .await;

    // The runner volume is the last one of both.
    let other = CacheVolume::of("octo/other", CacheKind::Tools).name;
    assert!(app.engine.volumes().contains(&tools()));
    assert!(!app.engine.volumes().contains(&other));
}

#[tokio::test]
async fn a_cache_of_unknown_size_stays() {
    let app = App::with_caches();
    app.engine.cannot_measure(&tools());

    assert_eq!(app.clears_caches().await, [tools()]);
}

#[tokio::test]
async fn nothing_goes_without_an_order() {
    let app = App::with_images().await;
    app.writes("caches.json", "not readable");

    assert_eq!(app.keeps_images(0).await.len(), 3);
}

#[tokio::test(start_paused = true)]
async fn space_is_below_the_maximum_after_a_download() {
    let app = App::with_images().await;
    app.allows(3 * IMAGE_SIZE);
    app.runs_for(QUIET_AFTER_START).await;
    assert_eq!(app.engine.images().len(), 3);

    CLOCK.set(CLOCK.get() + 1);
    app.downloads("golang:1").await;
    app.runs_for(Duration::from_secs(1)).await;

    assert_eq!(app.engine.images(), ["golang:1", NEWEST, NEXT]);
    assert_eq!(app.changes.load(Ordering::Relaxed), 1);
}

#[tokio::test(start_paused = true)]
async fn nothing_goes_in_the_first_minutes() {
    let app = App::with_images().await;
    app.allows(0);
    app.wakes.apply();

    app.runs_for(QUIET_AFTER_START - Duration::from_secs(1))
        .await;
    assert_eq!(app.engine.images().len(), 3);

    app.runs_for(Duration::from_secs(2)).await;
    assert!(app.engine.images().is_empty());
}

#[tokio::test(start_paused = true)]
async fn an_image_used_by_the_first_job_is_newer_than_undated_ones() {
    let app = App::start();
    for image in [OLDEST, NEXT] {
        app.downloads(image).await;
    }
    // Alphabetically, the other one would stay. The job is faster than the limit.
    app.wakes.look(5);
    app.uses(NEXT, 6).await;
    app.wakes.apply();
    app.allows(IMAGE_SIZE);
    CLOCK.set(9);
    tokio::time::advance(QUIET_AFTER_START).await;

    app.runs_for(Duration::from_secs(1)).await;

    assert_eq!(app.engine.images(), [NEXT]);
}

#[tokio::test(start_paused = true)]
async fn the_window_hears_only_of_news() {
    let app = App::with_images().await;
    app.limit.apply().await;
    assert_eq!(app.changes.load(Ordering::Relaxed), 0);

    app.engine.cannot_remove_image(OLDEST);
    for _ in 0..2 {
        app.keeps_images(2).await;
    }

    // The first time, another image went instead, and there was a problem. Then there was none.
    assert_eq!(app.changes.load(Ordering::Relaxed), 2);
}

/// On the fake engine, the ID of an image is its name.
fn key(image: &str) -> ItemKey {
    ItemKey::Image(image.into())
}

fn keys(items: &[Item]) -> Vec<ItemKey> {
    items.iter().map(|item| item.key.clone()).collect()
}

/// Room for one of the three images.
const SMALLEST: u64 = 20_000_000_000;

impl App {
    /// Three images, of which only one fits into the smallest maximum.
    async fn with_large_images() -> Self {
        let app = Self::with_images().await;
        app.engine.sizes_images(SMALLEST);
        app
    }

    /// What the user has to confirm, if it isn't saved.
    async fn saves(&self, maximum: Option<u64>, shown: &[&str]) -> Option<Vec<ItemKey>> {
        let shown: Vec<_> = shown.iter().map(|image| key(image)).collect();
        let saved = self.limit.save(&self.settings, maximum, &shown).await;
        saved.unwrap().map(|usage| keys(&usage.goes))
    }
}

#[tokio::test]
async fn a_longer_list_is_confirmed_again() {
    let app = App::with_large_images().await;
    let shown = app.limit.preview(SMALLEST).await.unwrap().goes;
    assert_eq!(keys(&shown), [key(OLDEST), key(NEXT)]);
    CLOCK.set(CLOCK.get() + 1);
    app.downloads("golang:1").await;

    let to_confirm = app.saves(Some(SMALLEST), &[OLDEST, NEXT]).await;

    let longer = [OLDEST, NEXT, NEWEST];
    assert_eq!(to_confirm, Some(longer.map(key).to_vec()));
    assert_eq!(app.maximum(), None);
    assert_eq!(app.saves(Some(SMALLEST), &longer).await, None);
    assert_eq!(app.maximum(), Some(SMALLEST));
}

#[tokio::test]
async fn a_shorter_list_is_fine() {
    let app = App::with_large_images().await;
    app.images().await.store.remove(OLDEST).await.unwrap();

    assert_eq!(app.saves(Some(SMALLEST), &[OLDEST, NEXT]).await, None);
    assert_eq!(app.maximum(), Some(SMALLEST));
}

#[tokio::test(start_paused = true)]
async fn a_confirmed_maximum_is_met_right_away() {
    let app = App::with_large_images().await;
    app.runs_for(QUIET_AFTER_START).await;

    app.saves(Some(SMALLEST), &[OLDEST, NEXT]).await;
    app.runs_for(Duration::from_secs(1)).await;

    assert_eq!(app.engine.images(), [NEWEST]);
}

#[tokio::test]
async fn no_limit_needs_no_question() {
    let app = App::with_images().await;
    app.allows(SMALLEST);
    app.engine.is_unreachable();

    assert_eq!(app.saves(None, &[]).await, None);
    assert_eq!(app.maximum(), None);
}

#[tokio::test]
async fn without_an_engine_no_maximum_is_saved() {
    let app = App::with_images().await;
    app.engine.is_unreachable();

    let saved = app.limit.save(&app.settings, Some(SMALLEST), &[]).await;

    assert!(saved.is_err());
    assert_eq!(app.maximum(), None);
    let view = app.limit.view().await.unwrap();
    assert!(view.usage.is_none() && view.problem.is_some());
}

#[tokio::test(start_paused = true)]
async fn the_window_sees_what_goes_next_and_what_stays() {
    let app = App::with_images().await;
    app.engine.has_caches_of(REPOSITORY);
    app.engine.cannot_measure(&tools());
    let view = async || app.limit.view().await.unwrap();

    let first = view().await;
    assert!(first.is_starting);
    let usage = first.usage.unwrap();
    assert_eq!(usage.used, 3 * IMAGE_SIZE + 3 * VOLUME_SIZE);
    assert_eq!(usage.unknown_sizes, 1);
    assert_eq!(usage.first_in_line.unwrap().key, key(OLDEST));

    tokio::time::advance(QUIET_AFTER_START).await;
    app.engine.cannot_remove_image(OLDEST);
    app.keeps_images(0).await;
    let last = view().await;
    assert!(!last.is_starting);
    assert!(last.problem.is_some(), "one image could not be removed");
    let usage = last.usage.unwrap();
    assert!(usage.goes.is_empty());
    assert_eq!(usage.stays[0].stays, Some(Stays::Failed));
}

/// A list that names it would be wrong, although it would stay in the end.
#[tokio::test]
async fn the_user_is_not_asked_about_what_is_needed() {
    let app = App::with_replaced_versions(&["python:old"]);
    app.engine.has_caches_of(REPOSITORY);
    app.downloads(OLDEST).await;
    app.run_is_approved(Some(OLDEST));
    let images = app.images().await;
    let _hold = images.hold(NEXT, 7).await;
    let _cache_hold = app.caches.holds.hold([tools()]).await;

    let usage = app.limit.preview(0).await.unwrap();

    assert_eq!(keys(&usage.goes), []);
    let why = |wanted: ItemKey| {
        let item = usage.stays.iter().find(|item| item.key == wanted);
        item.unwrap().stays.clone().unwrap()
    };
    assert_eq!(why(key("python:old")), Stays::UsedByJob);
    assert_eq!(why(key(OLDEST)), Stays::NeededSoon);
    assert_eq!(why(ItemKey::Cache(tools())), Stays::UsedByJob);
    let runners = ItemKey::Cache(RUNNER_CACHE_VOLUME.into());
    assert_eq!(why(runners), Stays::NeededSoon);
}

#[tokio::test]
async fn warns_before_a_download_that_may_not_fit() {
    let app = App::with_images().await;
    let used = 3 * IMAGE_SIZE;
    let estimate = 4 * image_catalogue::find("golang:1")
        .unwrap()
        .download_size(PROCESSOR);
    // An image in use can have a name that isn't in the list.
    let names = ["my-go:1".into(), "docker.io/library/golang:1".into()];
    let warning = async || app.limit.tight_download(&names).await;
    assert_eq!(warning().await, None, "there is no maximum");

    app.allows(used + estimate);
    assert_eq!(warning().await, None, "it fits");

    let maximum = used + estimate - 1;
    app.allows(maximum);
    let expected = TightDownload {
        used,
        estimate,
        maximum,
    };
    assert_eq!(warning().await, Some(expected));

    let unknown_size = ["octo/ci:1".into()];
    assert_eq!(app.limit.tight_download(&unknown_size).await, None);
    app.engine.is_unreachable();
    assert_eq!(warning().await, None, "nobody knows what is used");
}
