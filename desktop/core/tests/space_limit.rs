//! The limit for the disk space, on an engine without containers. What needs a job is in `jobs.rs`.

#[path = "support/fake_engine.rs"]
mod fake_engine;

use backyard_core::cache::{volumes_of_job, AppCaches, CacheKind, CacheVolume};
use backyard_core::cache_dates::CacheDates;
use backyard_core::engine::EngineChoice;
use backyard_core::executor::RUNNER_CACHE_VOLUME;
use backyard_core::image_pulls::{AppImages, Change, ImagePulls, PulledFor};
use backyard_core::images::{ImageStore, PulledImagesFile};
use backyard_core::jobs::Engines;
use backyard_core::settings::Settings;
use backyard_core::space_limit::{Setup, SpaceLimit, SpaceWakes, QUIET_AFTER_START};
use fake_engine::{FakeEngine, IMAGE_SIZE, VOLUME_SIZE};
use serde_json::json;
use std::cell::Cell;
use std::future::Future;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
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
    settings: Arc<Mutex<Settings>>,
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
        let settings = Arc::new(Mutex::new(Settings {
            engine: FakeEngine::choice(),
            ..Settings::default()
        }));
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
            settings: Box::new(move || Ok(loaded.lock().unwrap().clone())),
            image_pulls: pulls.clone(),
            caches: caches.clone(),
            wakes: wakes.clone(),
            quiet_for: QUIET_AFTER_START,
            now,
        };
        let limit = SpaceLimit::new(setup, move || {
            counted.fetch_add(1, Ordering::Relaxed);
        });
        Self {
            engine,
            settings,
            pulls,
            caches,
            limit,
            wakes,
            changes,
            folder,
        }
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
        self.settings.lock().unwrap().max_space = Some(bytes);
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
    app.settings
        .lock()
        .unwrap()
        .repository_images
        .extend([chosen]);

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
async fn a_pass_stops_when_the_engine_changes() {
    let app = App::with_images().await;

    let changes = async { app.settings.lock().unwrap().engine = EngineChoice::Auto };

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
    std::fs::write(app.folder.path().join("caches.json"), "not readable").unwrap();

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

    app.runs_for(QUIET_AFTER_START + Duration::from_secs(1))
        .await;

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
