//! The nightly update of the app's images, on an engine without containers.

#[path = "support/fake_engine.rs"]
mod fake_engine;
#[path = "support/test_log.rs"]
mod test_log;

use backyard_core::activity::{Activity, Work};
use backyard_core::app_log;
use backyard_core::engine::EngineChoice;
use backyard_core::image_pulls::{ImagePulls, PulledFor};
use backyard_core::image_updates::UpdateState;
use backyard_core::images::PulledImagesFile;
use backyard_core::jobs::Engines;
use backyard_core::nightly::NightlyUpdates;
use backyard_core::settings::{Settings, SettingsFile};
use fake_engine::FakeEngine;
use serde_json::json;
use std::sync::{Arc, Mutex};
use tempfile::TempDir;
use test_log::start_log;

const DAY: u64 = 24 * 60 * 60 * 1000;
/// When the user turned the updates on.
const TURNED_ON: u64 = 1_798_000_000_000;
/// At least one night later, wherever this runs.
const NOW: u64 = TURNED_ON + DAY;

const NODE: &str = "node:22";
const PYTHON: &str = "python:3";
const PRIVATE: &str = "ghcr.io/octo/ci:1";
const REGISTRY_USER: &str = "mira";
const REGISTRY_WORDS: &str = "correct-horse/batteries";

/// Why [`PRIVATE`] isn't updated at night although the user chose it.
const NEEDS_A_CLICK: &str = "ghcr.io/octo/ci:1 doesn't exist, or needs a login to ghcr.io. The nightly update uses no login: choose Update in Settings.";

/// An app that downloaded some images, of which the registry has newer versions now.
struct App {
    engine: FakeEngine,
    settings: SettingsFile,
    pulls: ImagePulls,
    activity: Activity,
    folder: TempDir,
}

impl App {
    fn with_outdated(images: &[&str]) -> Self {
        let folder = tempfile::tempdir().unwrap();
        let app = Self {
            engine: FakeEngine::new(),
            settings: SettingsFile::new(folder.path().join("settings.json")),
            pulls: ImagePulls::new(notes_in(&folder), |_| {}),
            activity: Activity::default(),
            folder,
        };
        app.chooses(FakeEngine::choice());
        for image in images {
            app.engine.has_image(image);
            app.engine.registry_gets_newer(image);
            let notes = notes_in(&app.folder);
            notes.record(&FakeEngine::id(), image, image).unwrap();
        }
        app
    }

    fn chooses(&self, engine: EngineChoice) {
        let choose = |settings: &mut Settings| {
            settings.engine = engine;
            Ok(())
        };
        self.settings.change(choose).unwrap();
    }

    fn nightly(&self) -> NightlyUpdates<'_, FakeEngine> {
        NightlyUpdates {
            engines: &self.engine,
            settings: &self.settings,
            pulls: &self.pulls,
            activity: &self.activity,
        }
    }

    fn turned_on(self) -> Self {
        self.nightly().set_automatic(true, TURNED_ON).unwrap();
        self
    }

    /// The user chose [`PRIVATE`] and has a login for it.
    fn may_use_a_login(&self) {
        let choose = |settings: &mut Settings| settings.add_image(PRIVATE);
        self.settings.change(choose).unwrap();
        let folder = self.folder.path().join(".docker");
        std::fs::create_dir(&folder).unwrap();
        let login = json!({ "username": REGISTRY_USER, "password": REGISTRY_WORDS });
        let logins = json!({ "auths": { "ghcr.io": login } }).to_string();
        std::fs::write(folder.join("config.json"), logins).unwrap();
        self.engine.has_private_image(PRIVATE);
        self.engine.finds_logins_in(self.folder.path().into());
    }

    /// What Settings does when it shows the images.
    async fn checks_for_updates_by_day(&self) {
        let engine = self.engine.in_use(&FakeEngine::choice()).await.unwrap();
        let chosen = self.settings.load().unwrap().chosen_images();
        let images = engine.images(&self.pulls, PulledFor::User);
        let updates = images.with_login_for(&chosen).updates(NOW).await.unwrap();
        assert_eq!(updates[0].state, UpdateState::Available);
    }

    fn last_run(&self) -> Option<u64> {
        notes_in(&self.folder).last_nightly_update().unwrap()
    }
}

fn logged(message: &str) {
    app_log::flush();
    let log = app_log::read();
    assert!(log.contains(message), "{log}");
}

fn notes_in(folder: &TempDir) -> PulledImagesFile {
    PulledImagesFile::new(folder.path().join("images.json"))
}

#[tokio::test]
async fn updates_the_apps_images_once_a_night() {
    let app = App::with_outdated(&[NODE, PYTHON]).turned_on();
    app.engine.has_image("the-users:own");
    app.engine.registry_gets_newer("the-users:own");

    app.nightly().run_if_due(NOW).await;
    assert_eq!(app.engine.downloads(), [NODE, PYTHON]);
    assert_eq!(app.last_run(), Some(NOW));

    app.engine.registry_gets_newer(NODE);
    app.nightly().run_if_due(NOW + 1).await;
    assert_eq!(app.engine.downloads().len(), 2);
}

#[tokio::test]
async fn does_nothing_unless_the_user_wants_it() {
    let app = App::with_outdated(&[NODE]);

    app.nightly().run_if_due(NOW).await;

    assert!(app.engine.downloads().is_empty());
    let app = app.turned_on();
    app.nightly().set_automatic(false, TURNED_ON).unwrap();
    app.nightly().run_if_due(NOW).await;
    assert!(app.engine.downloads().is_empty());
}

#[tokio::test]
async fn does_not_start_right_after_it_was_turned_on() {
    let app = App::with_outdated(&[NODE]).turned_on();

    app.nightly().run_if_due(TURNED_ON).await;

    assert!(app.engine.downloads().is_empty());
}

#[tokio::test]
async fn waits_until_no_job_is_running() {
    let app = App::with_outdated(&[NODE]).turned_on();
    let job = app.activity.begin(Work::Job);
    app.nightly().run_if_due(NOW).await;
    assert!(app.engine.downloads().is_empty());
    assert_eq!(app.last_run(), Some(TURNED_ON));

    drop(job);
    app.nightly().run_if_due(NOW).await;

    assert_eq!(app.engine.downloads(), [NODE]);
}

#[tokio::test]
async fn starts_no_further_image_once_a_job_arrives() {
    let app = App::with_outdated(&[NODE, PYTHON]).turned_on();
    let job = Arc::new(Mutex::new(None));
    let (arrived, activity) = (job.clone(), app.activity.clone());
    app.engine.when_a_download_begins(move || {
        let counts = *activity.watch().borrow();
        assert_eq!(counts.image_downloads, 1, "a restart has to wait");
        *arrived.lock().unwrap() = Some(activity.begin(Work::Job));
    });

    app.nightly().run_if_due(NOW).await;
    assert_eq!(app.engine.downloads(), [NODE]);
    assert_eq!(app.last_run(), Some(TURNED_ON));

    job.lock().unwrap().take();
    app.nightly().run_if_due(NOW).await;
    assert_eq!(app.engine.downloads(), [NODE, PYTHON]);
    assert_eq!(app.last_run(), Some(NOW));
}

#[tokio::test]
async fn waits_for_an_engine() {
    let app = App::with_outdated(&[NODE]).turned_on();
    app.chooses(EngineChoice::Socket {
        path: "/not/running.sock".into(),
    });

    app.nightly().run_if_due(NOW).await;
    assert_eq!(app.last_run(), Some(TURNED_ON));

    app.chooses(FakeEngine::choice());
    app.nightly().run_if_due(NOW).await;
    assert_eq!(app.engine.downloads(), [NODE]);
}

#[tokio::test]
async fn leaves_out_a_chosen_image_that_needs_a_login_and_goes_on() {
    start_log();
    let app = App::with_outdated(&[PRIVATE, PYTHON]).turned_on();
    app.may_use_a_login();

    app.nightly().run_if_due(NOW).await;

    assert_eq!(app.engine.downloads(), [PYTHON]);
    assert_eq!(app.last_run(), Some(NOW));
    logged(&format!(
        "could not check {PRIVATE} for updates: {NEEDS_A_CLICK}"
    ));
}

#[tokio::test]
async fn uses_no_login_for_an_update_that_was_found_with_one() {
    start_log();
    let app = App::with_outdated(&[PRIVATE, PYTHON]).turned_on();
    app.may_use_a_login();
    app.checks_for_updates_by_day().await;

    app.nightly().run_if_due(NOW).await;

    assert_eq!(app.engine.downloads(), [PRIVATE, PYTHON]);
    assert!(app.engine.logins_sent_for().is_empty());
    logged(&format!("could not update {PRIVATE}: {NEEDS_A_CLICK}"));
}

#[tokio::test(start_paused = true)]
async fn gives_up_on_a_download_that_hangs() {
    let app = App::with_outdated(&[NODE, PYTHON]).turned_on();
    app.engine.next_download_hangs();

    app.nightly().run_if_due(NOW).await;

    assert_eq!(app.engine.downloads(), [NODE, PYTHON]);
    assert!(app.activity.watch().borrow().is_idle());
    assert_eq!(app.last_run(), Some(NOW));
}
