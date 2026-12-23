//! When the app installs an update of itself, against a fake updater and a fake worker. Time is
//! paused: waiting for hours takes no time.

use backyard_core::activity::{Activity, Work};
use backyard_core::connection::{
    ConnectionStatus, DeviceMessage, Outgoing, PauseState, RunApproval, WorkerEvent,
};
use backyard_core::updates::{
    DownloadError, LastUpdate, Offer, Phase, Place, ProblemKind, RecordFile, Request, Service,
    Setup, UpdateView, Updater, Updates, WindowUse, CHECK_INTERVAL, FIRST_CHECK_DELAY, FIRST_RETRY,
    HANDED_OVER_AFTER, MAX_DRAIN, MAX_WAIT, QUIET_WITH_OLD_WORKER, WINDOW_UNUSED,
};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::{mpsc, watch};

const MINUTE: Duration = Duration::from_secs(60);
const CURRENT: &str = "0.1.0";
const NEWER: &str = "0.2.0";

struct FakeUpdater {
    check: Mutex<Result<Option<Offer>, String>>,
    download: Mutex<Result<(), DownloadError>>,
    install: Mutex<Result<(), String>>,
    /// How long installing takes.
    install_time: Mutex<Duration>,
    place: Mutex<Place>,
    window: Mutex<WindowUse>,
    did: Mutex<Vec<&'static str>>,
}

impl FakeUpdater {
    fn note(&self, step: &'static str) {
        self.did.lock().unwrap().push(step);
    }

    fn count(&self, step: &str) -> usize {
        self.did
            .lock()
            .unwrap()
            .iter()
            .filter(|s| **s == step)
            .count()
    }
}

impl Updater for FakeUpdater {
    async fn check(&self) -> Result<Option<Offer>, String> {
        self.note("check");
        self.check.lock().unwrap().clone()
    }

    async fn download(&self) -> Result<(), DownloadError> {
        self.note("download");
        self.download.lock().unwrap().clone()
    }

    async fn install(&self) -> Result<(), String> {
        self.note("install");
        let time = *self.install_time.lock().unwrap();
        tokio::time::sleep(time).await;
        self.install.lock().unwrap().clone()
    }

    fn place(&self) -> Place {
        *self.place.lock().unwrap()
    }

    fn window(&self) -> WindowUse {
        *self.window.lock().unwrap()
    }

    fn restart(&self) {
        self.note("restart");
    }
}

/// The worker's side of pausing: answers like the real one (worker/test/devices/pause.test.ts).
#[derive(Default)]
struct FakeWorker {
    open_runs: usize,
    paused: bool,
    silent: bool,
    heard: Vec<DeviceMessage>,
}

struct App {
    updater: Arc<FakeUpdater>,
    updates: Arc<Updates>,
    activity: Activity,
    status: watch::Sender<ConnectionStatus>,
    worker: Arc<Mutex<FakeWorker>>,
    /// Whether messages get through to the worker. They wait while they don't.
    line: watch::Sender<bool>,
    dir: tempfile::TempDir,
}

struct Given {
    automatic: bool,
    last: LastUpdate,
    offer: bool,
    place: Place,
}

impl Default for Given {
    fn default() -> Self {
        Self {
            automatic: true,
            last: LastUpdate::default(),
            offer: true,
            place: Place::Replaceable,
        }
    }
}

fn offer() -> Offer {
    Offer {
        version: NEWER.into(),
        notes: "Faster starts".into(),
    }
}

fn start(given: Given) -> App {
    let dir = tempfile::tempdir().unwrap();
    let updater = Arc::new(FakeUpdater {
        check: Mutex::new(Ok(given.offer.then(offer))),
        download: Mutex::new(Ok(())),
        install: Mutex::new(Ok(())),
        install_time: Mutex::new(Duration::ZERO),
        place: Mutex::new(given.place),
        window: Mutex::new(WindowUse {
            open: false,
            unused_for: WINDOW_UNUSED,
        }),
        did: Mutex::default(),
    });
    let activity = Activity::default();
    let (status, status_rx) = watch::channel(ConnectionStatus::Offline);
    let (to_worker, outgoing) = mpsc::unbounded_channel();
    let (updates, service) = Service::new(
        updater.clone(),
        Setup {
            current_version: CURRENT.into(),
            automatic: given.automatic,
            last: given.last,
            record: RecordFile::new(dir.path().join("data/update.json")),
            activity: activity.clone(),
            status: status_rx,
            to_worker,
        },
    );
    tokio::spawn(service.run());
    let updates = Arc::new(updates);
    let worker = Arc::new(Mutex::new(FakeWorker::default()));
    let (line, line_rx) = watch::channel(false);
    tokio::spawn(answer(worker.clone(), line_rx, outgoing, updates.clone()));
    App {
        updater,
        updates,
        activity,
        status,
        worker,
        line,
        dir,
    }
}

async fn answer(
    worker: Arc<Mutex<FakeWorker>>,
    mut line: watch::Receiver<bool>,
    mut outgoing: mpsc::UnboundedReceiver<Outgoing>,
    updates: Arc<Updates>,
) {
    while let Some(message) = outgoing.recv().await {
        if line.wait_for(|works| *works).await.is_err() {
            return;
        }
        let message = message.message().clone();
        let mut worker = worker.lock().unwrap();
        worker.heard.push(message.clone());
        match message {
            DeviceMessage::Pause { id, only_if_idle } => {
                worker.paused = !only_if_idle || worker.open_runs == 0;
                if !worker.silent {
                    updates.on_event(&WorkerEvent::PauseState(PauseState {
                        id,
                        paused: worker.paused,
                        open_runs: worker.open_runs,
                    }));
                }
            }
            DeviceMessage::Resume => worker.paused = false,
            _ => {}
        }
    }
}

impl App {
    fn connect(&self) {
        self.connect_to(&["run_refused", "pause"]);
    }

    fn connect_to(&self, features: &[&str]) {
        // The pause belongs to the connection.
        self.worker.lock().unwrap().paused = false;
        self.line.send_replace(true);
        self.status.send_replace(ConnectionStatus::Online);
        self.updates.on_event(&WorkerEvent::Ready {
            features: features.iter().map(|name| name.to_string()).collect(),
        });
    }

    fn disconnect(&self) {
        self.break_line();
        self.status.send_replace(ConnectionStatus::Offline);
    }

    /// The app doesn't notice this at once.
    fn break_line(&self) {
        self.line.send_replace(false);
    }

    fn view(&self) -> UpdateView {
        self.updates.view()
    }

    fn restarted(&self) -> bool {
        self.updater.count("restart") > 0
    }

    fn paused(&self) -> bool {
        self.worker.lock().unwrap().paused
    }

    fn open_runs(&self, open: usize) {
        self.worker.lock().unwrap().open_runs = open;
    }

    fn pauses(&self) -> usize {
        let worker = self.worker.lock().unwrap();
        let is_pause = |message: &&DeviceMessage| matches!(message, DeviceMessage::Pause { .. });
        worker.heard.iter().filter(is_pause).count()
    }

    /// Passes the time until the first check, and lets everything that follows from it happen.
    async fn find_update(&self) {
        pass(FIRST_CHECK_DELAY + Duration::from_secs(1)).await;
    }
}

async fn pass(time: Duration) {
    tokio::time::sleep(time).await;
}

/// Long enough for the app to notice that something has changed.
async fn soon() {
    pass(2 * MINUTE).await;
}

#[tokio::test(start_paused = true)]
async fn installs_an_update_while_nothing_is_running() {
    let app = start(Given::default());
    app.connect();

    app.find_update().await;

    assert_eq!(
        *app.updater.did.lock().unwrap(),
        ["check", "download", "install", "restart"]
    );
    // New runs go to GitHub from the last look until the app is gone.
    assert!(app.paused());
    assert_eq!(app.view().phase, Phase::Installing);
}

/// On Windows the installer ends the app, so nothing after `install` runs.
#[tokio::test(start_paused = true)]
async fn everything_is_done_before_an_installer_that_ends_the_app() {
    let app = start(Given::default());
    app.connect();
    *app.updater.install_time.lock().unwrap() = Duration::MAX;
    let job = app.activity.begin(Work::Job);
    app.find_update().await;
    assert_eq!(app.updater.count("install"), 0);

    drop(job);
    soon().await;

    assert_eq!(app.updater.count("install"), 1);
    assert!(app.paused(), "the worker sends nothing to an app that ends");
    let record = RecordFile::new(app.dir.path().join("data/update.json"));
    assert!(record.finish(&NEWER.parse().unwrap()).updated);
}

#[tokio::test(start_paused = true)]
async fn stays_as_it_is_without_a_newer_version() {
    let app = start(Given {
        offer: false,
        ..Given::default()
    });
    app.connect();
    assert_eq!(app.view().phase, Phase::NotChecked);

    app.find_update().await;
    assert_eq!(app.view().phase, Phase::UpToDate);
    assert_eq!(app.updater.count("check"), 1);

    pass(CHECK_INTERVAL).await;
    assert_eq!(app.updater.count("check"), 2);
    assert_eq!(app.updater.count("download"), 0);
}

#[tokio::test(start_paused = true)]
async fn checks_again_soon_after_a_check_that_failed() {
    let app = start(Given::default());
    app.connect();
    *app.updater.check.lock().unwrap() = Err("no network".into());

    app.find_update().await;
    let problem = app.view().problem.unwrap();
    assert_eq!(
        (problem.kind, problem.detail.as_str()),
        (ProblemKind::Check, "no network")
    );

    *app.updater.check.lock().unwrap() = Ok(Some(offer()));
    pass(FIRST_RETRY).await;
    assert!(app.restarted());
    assert_eq!(app.view().problem, None);
}

#[tokio::test(start_paused = true)]
async fn waits_for_all_work_on_this_machine() {
    for work in [
        Work::Job,
        Work::Report,
        Work::ImageDownload,
        Work::EngineStart,
        Work::Request,
    ] {
        let app = start(Given::default());
        app.connect();
        let in_progress = app.activity.begin(work);

        app.find_update().await;
        pass(MAX_WAIT / 2).await;
        assert_eq!(app.updater.count("install"), 0, "{work:?}");
        assert_eq!(app.view().phase, Phase::Waiting { old_worker: false });
        assert!(!app.paused(), "new runs still come while there is time");

        drop(in_progress);
        soon().await;
        assert!(app.restarted(), "{work:?}");
    }
}

#[tokio::test(start_paused = true)]
async fn waits_for_approved_runs_whose_jobs_are_still_to_come() {
    let app = start(Given::default());
    app.connect();
    app.open_runs(1);

    app.find_update().await;
    pass(MAX_WAIT / 2).await;
    assert_eq!(app.updater.count("install"), 0);
    assert!(!app.paused());

    app.open_runs(0);
    soon().await;
    assert!(app.restarted());
}

#[tokio::test(start_paused = true)]
async fn waits_while_the_user_has_the_window_in_front() {
    let app = start(Given::default());
    app.connect();
    app.updater.window.lock().unwrap().unused_for = Duration::ZERO;

    app.find_update().await;
    pass(MAX_WAIT / 2).await;
    assert_eq!(app.updater.count("install"), 0);

    app.updater.window.lock().unwrap().unused_for = WINDOW_UNUSED;
    soon().await;
    assert!(app.restarted());
}

#[tokio::test(start_paused = true)]
async fn waits_for_the_user_offline_too() {
    let app = start(Given::default());
    app.updater.window.lock().unwrap().unused_for = Duration::ZERO;

    pass(MAX_WAIT / 2).await;

    assert_eq!(app.updater.count("install"), 0);
}

#[tokio::test(start_paused = true)]
async fn takes_no_new_runs_after_waiting_too_long() {
    let app = start(Given::default());
    app.connect();
    app.open_runs(2);
    let job = app.activity.begin(Work::Job);
    app.find_update().await;

    pass(MAX_WAIT).await;
    assert!(app.paused());
    assert_eq!(
        app.view().phase,
        Phase::Finishing {
            jobs: 1,
            open_runs: Some(2)
        }
    );

    // The worker ends a pause that isn't renewed within five minutes.
    let before = app.pauses();
    pass(10 * MINUTE).await;
    assert!(app.pauses() >= before + 9);

    drop(job);
    soon().await;
    assert_eq!(app.updater.count("install"), 0, "two runs are still open");

    app.open_runs(0);
    soon().await;
    assert!(app.restarted());
}

#[tokio::test(start_paused = true)]
async fn takes_runs_again_if_the_ones_it_has_never_end() {
    let app = start(Given::default());
    app.connect();
    let job = app.activity.begin(Work::Job);
    app.find_update().await;

    pass(MAX_WAIT + MAX_DRAIN + MINUTE).await;
    assert!(!app.paused());
    assert_eq!(app.view().phase, Phase::Waiting { old_worker: false });

    // The update isn't forgotten.
    pass(MAX_WAIT).await;
    assert!(app.paused());
    drop(job);
    soon().await;
    assert!(app.restarted());
}

#[tokio::test(start_paused = true)]
async fn stops_new_runs_at_once_when_the_user_asks_for_the_update() {
    let app = start(Given::default());
    app.connect();
    app.updater.window.lock().unwrap().unused_for = Duration::ZERO;
    let job = app.activity.begin(Work::Job);
    app.find_update().await;
    soon().await;

    app.updates.request(Request::Install);
    pass(Duration::from_secs(1)).await;
    assert!(app.paused());
    assert_eq!(app.updater.count("install"), 0);

    drop(job);
    soon().await;
    assert!(app.restarted());
}

#[tokio::test(start_paused = true)]
async fn stops_new_runs_at_once_even_if_the_worker_was_just_asked() {
    let app = start(Given::default());
    app.connect();
    app.open_runs(1);
    app.find_update().await;
    assert_eq!((app.pauses(), app.paused()), (1, false));

    app.updates.request(Request::Install);
    pass(Duration::from_secs(1)).await;

    assert!(app.paused());
}

#[tokio::test(start_paused = true)]
async fn takes_runs_again_when_the_user_changes_their_mind() {
    let app = start(Given::default());
    app.connect();
    let job = app.activity.begin(Work::Job);
    app.find_update().await;
    app.updates.request(Request::Install);
    pass(Duration::from_secs(1)).await;

    app.updates.request(Request::KeepTakingRuns);
    pass(Duration::from_secs(1)).await;
    assert!(!app.paused());
    pass(MAX_WAIT / 2).await;
    assert!(!app.paused());

    drop(job);
    soon().await;
    assert!(app.restarted(), "a quiet moment is still used");
}

#[tokio::test(start_paused = true)]
async fn pauses_again_after_a_lost_connection() {
    let app = start(Given::default());
    app.connect();
    app.open_runs(1);
    app.find_update().await;
    app.updates.request(Request::Install);
    soon().await;

    app.disconnect();
    pass(Duration::from_secs(1)).await;
    assert_eq!(
        app.view().phase,
        Phase::Finishing {
            jobs: 0,
            open_runs: None
        }
    );
    pass(HANDED_OVER_AFTER / 2).await;
    assert_eq!(app.updater.count("install"), 0, "the run may still be ours");

    app.connect();
    pass(Duration::from_secs(1)).await;
    assert!(app.paused());
    app.open_runs(0);
    soon().await;
    assert!(app.restarted());
}

#[tokio::test(start_paused = true)]
async fn pauses_again_after_a_reconnect_that_nobody_noticed() {
    let app = start(Given::default());
    app.connect();
    app.open_runs(1);
    app.find_update().await;
    app.updates.request(Request::Install);
    // Half a minute after the last question, so the next one isn't due yet.
    pass(Duration::from_secs(90)).await;

    app.connect();
    pass(Duration::from_secs(1)).await;

    assert!(app.paused());
}

#[tokio::test(start_paused = true)]
async fn installs_offline_once_the_worker_has_handed_its_runs_to_github() {
    let app = start(Given::default());
    app.connect();
    app.open_runs(1);
    let job = app.activity.begin(Work::Job);
    let _report = app.activity.begin(Work::Report);
    app.find_update().await;
    app.disconnect();

    pass(HANDED_OVER_AFTER + MINUTE).await;
    assert_eq!(app.updater.count("install"), 0, "a job still runs here");

    drop(job);
    soon().await;
    assert!(app.restarted(), "nobody waits for the result any more");
}

#[tokio::test(start_paused = true)]
async fn installs_on_a_machine_that_was_never_linked() {
    let app = start(Given::default());

    pass(HANDED_OVER_AFTER + 2 * MINUTE).await;

    assert!(app.restarted());
}

#[tokio::test(start_paused = true)]
async fn waits_for_a_long_quiet_time_with_an_older_worker() {
    let app = start(Given::default());
    app.connect_to(&["run_refused"]);
    app.find_update().await;
    app.updates.request(Request::Install);
    pass(QUIET_WITH_OLD_WORKER / 2).await;
    assert_eq!(app.view().phase, Phase::Waiting { old_worker: true });

    // Another job of the run may follow.
    app.updates.on_event(&WorkerEvent::Prepare(RunApproval {
        run_id: 1,
        repository: "octo/repo".into(),
        image: None,
    }));
    pass(QUIET_WITH_OLD_WORKER - 2 * MINUTE).await;
    assert_eq!(app.updater.count("install"), 0);

    pass(4 * MINUTE).await;
    assert!(app.restarted());
    assert_eq!(app.pauses(), 0, "it would close the connection");
}

#[tokio::test(start_paused = true)]
async fn asks_again_when_the_worker_does_not_answer() {
    let app = start(Given::default());
    app.connect();
    app.worker.lock().unwrap().silent = true;
    app.find_update().await;
    pass(5 * MINUTE).await;
    assert_eq!(app.updater.count("install"), 0);

    app.worker.lock().unwrap().silent = false;
    soon().await;

    assert!(app.restarted());
}

#[tokio::test(start_paused = true)]
async fn takes_runs_again_if_work_started_just_before_the_pause() {
    let app = start(Given::default());
    app.connect();
    app.worker.lock().unwrap().silent = true;
    app.find_update().await;
    assert!(app.paused(), "asked, but not answered yet");
    let _engine = app.activity.begin(Work::EngineStart);
    let last_id = app.pauses() as u64;

    app.updates.on_event(&WorkerEvent::PauseState(PauseState {
        id: last_id,
        paused: true,
        open_runs: 0,
    }));
    pass(Duration::from_secs(1)).await;

    assert_eq!(app.updater.count("install"), 0);
    assert!(!app.paused());
}

#[tokio::test(start_paused = true)]
async fn installs_only_while_the_worker_holds_back_new_runs() {
    let app = start(Given::default());
    app.connect();
    app.worker.lock().unwrap().silent = true;
    app.find_update().await;

    app.updates.on_event(&WorkerEvent::PauseState(PauseState {
        id: app.pauses() as u64,
        paused: false,
        open_runs: 0,
    }));
    pass(Duration::from_secs(1)).await;

    assert_eq!(app.updater.count("install"), 0);
}

#[tokio::test(start_paused = true)]
async fn restarts_only_after_work_that_began_during_the_installation() {
    let app = start(Given::default());
    app.connect();
    *app.updater.install_time.lock().unwrap() = MINUTE;
    app.find_update().await;
    let work = app.activity.begin(Work::EngineStart);

    pass(20 * MINUTE).await;
    assert_eq!(app.updater.count("install"), 1);
    assert!(!app.restarted());
    assert!(app.pauses() > 10, "the pause is kept up");

    drop(work);
    soon().await;
    assert!(app.restarted());
}

#[tokio::test(start_paused = true)]
async fn finishes_a_run_that_was_approved_during_the_installation() {
    let app = start(Given::default());
    app.connect();
    // Longer than a pause lasts, for example while macOS asks for a password.
    *app.updater.install_time.lock().unwrap() = 10 * MINUTE;
    app.find_update().await;
    app.worker.lock().unwrap().paused = false;
    app.open_runs(1);

    pass(20 * MINUTE).await;
    assert_eq!(app.updater.count("install"), 1);
    assert!(!app.restarted(), "a job of the run may still come");
    assert!(app.paused());
    assert_eq!(
        app.view().phase,
        Phase::Finishing {
            jobs: 0,
            open_runs: Some(1)
        }
    );

    app.open_runs(0);
    soon().await;
    assert!(app.restarted());
    assert_eq!(app.updater.count("install"), 1);
}

#[tokio::test(start_paused = true)]
async fn asks_the_worker_if_it_comes_back_during_the_installation() {
    let app = start(Given::default());
    *app.updater.install_time.lock().unwrap() = 5 * MINUTE;
    pass(HANDED_OVER_AFTER + 2 * MINUTE).await;
    assert_eq!(app.updater.count("install"), 1);

    app.connect();
    app.open_runs(1);
    pass(10 * MINUTE).await;
    assert!(!app.restarted());

    app.open_runs(0);
    soon().await;
    assert!(app.restarted());
}

#[tokio::test(start_paused = true)]
async fn takes_runs_again_if_the_user_wants_so_after_the_installation() {
    let app = start(Given::default());
    app.connect();
    *app.updater.install_time.lock().unwrap() = MINUTE;
    app.find_update().await;
    let job = app.activity.begin(Work::Job);
    pass(2 * MINUTE).await;
    assert!(app.paused());

    app.updates.request(Request::KeepTakingRuns);
    soon().await;
    assert!(!app.paused());

    drop(job);
    soon().await;
    assert!(app.restarted());
    assert_eq!(app.updater.count("install"), 1, "it is already in place");
}

#[tokio::test(start_paused = true)]
async fn takes_back_a_pause_that_was_still_on_its_way_when_the_connection_broke() {
    let app = start(Given::default());
    app.connect();
    let _job = app.activity.begin(Work::Job);
    app.find_update().await;
    app.break_line();
    app.updates.request(Request::Install);
    soon().await;
    app.disconnect();
    app.updates.request(Request::KeepTakingRuns);
    soon().await;

    app.connect();
    soon().await;

    assert!(app.pauses() > 0);
    assert!(!app.paused());
}

mod by_hand {
    use super::*;

    fn manual() -> App {
        let app = start(Given {
            automatic: false,
            ..Given::default()
        });
        app.connect();
        app
    }

    #[tokio::test(start_paused = true)]
    async fn waits_for_the_click_before_downloading() {
        let app = manual();

        app.find_update().await;
        pass(24 * 60 * MINUTE).await;
        assert_eq!(app.updater.count("download"), 0);
        let view = app.view();
        assert_eq!(view.offer, Some(offer()));
        assert_eq!(
            view.phase,
            Phase::Available {
                place: Place::Replaceable
            }
        );
        assert!(app.updater.count("check") > 1, "a newer one may have come");

        app.updates.request(Request::Install);
        soon().await;
        assert!(app.restarted());
    }

    #[tokio::test(start_paused = true)]
    async fn goes_back_to_waiting_for_the_click() {
        let app = manual();
        let _job = app.activity.begin(Work::Job);
        app.find_update().await;
        app.updates.request(Request::Install);
        soon().await;

        app.updates.request(Request::KeepTakingRuns);
        soon().await;

        assert!(!app.paused());
        assert!(matches!(app.view().phase, Phase::Available { .. }));
    }

    #[tokio::test(start_paused = true)]
    async fn installs_the_update_it_shows_once_updates_are_automatic() {
        let app = manual();
        app.find_update().await;

        app.updates.request(Request::SetAutomatic(true));
        soon().await;

        assert!(app.restarted());
    }

    #[tokio::test(start_paused = true)]
    async fn stops_waiting_once_updates_are_no_longer_automatic() {
        let app = start(Given::default());
        app.connect();
        let job = app.activity.begin(Work::Job);
        app.find_update().await;
        pass(MAX_WAIT).await;
        assert!(app.paused());

        app.updates.request(Request::SetAutomatic(false));
        soon().await;
        drop(job);
        soon().await;

        assert!(!app.paused());
        assert_eq!(app.updater.count("install"), 0);
        assert!(!app.view().automatic);
    }

    #[tokio::test(start_paused = true)]
    async fn checks_when_the_user_asks() {
        let app = start(Given {
            offer: false,
            ..Given::default()
        });
        app.find_update().await;

        app.updates.request(Request::Check);
        pass(Duration::from_secs(1)).await;

        assert_eq!(app.updater.count("check"), 2);
    }

    #[tokio::test(start_paused = true)]
    async fn asks_for_a_password_only_after_a_click() {
        let app = start(Given::default());
        app.connect();
        *app.updater.place.lock().unwrap() = Place::NeedsPermission;
        app.find_update().await;
        pass(MAX_WAIT * 2).await;
        assert_eq!(app.updater.count("install"), 0);

        app.updates.request(Request::Install);
        soon().await;
        assert!(app.restarted());
    }

    #[tokio::test(start_paused = true)]
    async fn only_announces_what_it_cannot_install() {
        for place in [Place::ReadOnly, Place::ByHand] {
            let app = start(Given::default());
            app.connect();
            *app.updater.place.lock().unwrap() = place;
            app.find_update().await;

            app.updates.request(Request::Install);
            soon().await;

            assert_eq!(app.updater.count("download"), 0, "{place:?}");
            assert!(!app.paused());
            assert_eq!(app.view().phase, Phase::Available { place });
        }
    }

    #[tokio::test(start_paused = true)]
    async fn says_from_the_start_that_the_user_installs_new_versions() {
        assert!(!start(Given::default()).view().by_hand);
        let given = Given {
            place: Place::ByHand,
            ..Given::default()
        };

        assert!(start(given).view().by_hand);
    }
}

mod problems {
    use super::*;

    #[tokio::test(start_paused = true)]
    async fn asks_less_and_less_often_while_checks_fail() {
        let app = start(Given::default());
        *app.updater.check.lock().unwrap() = Err("no network".into());

        pass(CHECK_INTERVAL).await;

        // After 0, 5, 15, 35, 75, 155 and 315 minutes.
        assert_eq!(app.updater.count("check"), 7);
    }

    #[tokio::test(start_paused = true)]
    async fn downloads_again_after_a_download_that_broke_off() {
        let app = start(Given::default());
        app.connect();
        *app.updater.download.lock().unwrap() = Err(DownloadError::Failed("broke off".into()));
        app.find_update().await;
        assert_eq!(app.view().problem.unwrap().kind, ProblemKind::Download);
        assert!(!app.paused());

        *app.updater.download.lock().unwrap() = Ok(());
        pass(FIRST_RETRY + MINUTE).await;

        assert!(app.restarted());
    }

    #[tokio::test(start_paused = true)]
    async fn never_installs_a_refused_download() {
        let app = start(Given::default());
        app.connect();
        *app.updater.download.lock().unwrap() = Err(DownloadError::Refused("changed".into()));

        app.find_update().await;
        pass(2 * CHECK_INTERVAL).await;

        assert_eq!(app.updater.count("install"), 0);
        assert_eq!(app.view().problem.unwrap().kind, ProblemKind::Refused);
        assert_eq!(app.updater.count("download"), 3, "not over and over");
    }

    #[tokio::test(start_paused = true)]
    async fn takes_runs_again_after_a_failed_installation() {
        let app = start(Given::default());
        app.connect();
        *app.updater.install.lock().unwrap() = Err("disk full".into());

        app.find_update().await;

        assert!(!app.paused());
        assert!(!app.restarted());
        let problem = app.view().problem.unwrap();
        assert_eq!(
            (problem.kind, problem.detail.as_str()),
            (ProblemKind::Install, "disk full")
        );

        // Not again by itself, but when the user asks.
        pass(3 * CHECK_INTERVAL).await;
        assert_eq!(app.updater.count("install"), 1);
        assert_eq!(app.view().problem.unwrap().kind, ProblemKind::Install);
        let record = RecordFile::new(app.dir.path().join("data/update.json"));
        assert!(!record.finish(&NEWER.parse().unwrap()).updated);
        *app.updater.install.lock().unwrap() = Ok(());
        app.updates.request(Request::Install);
        soon().await;
        assert!(app.restarted());
    }

    #[tokio::test(start_paused = true)]
    async fn installs_nothing_if_it_could_not_tell_afterwards_how_it_went() {
        let app = start(Given::default());
        app.connect();
        // A file where the data folder should be.
        std::fs::write(app.dir.path().join("data"), "").unwrap();

        app.find_update().await;

        assert_eq!(app.updater.count("install"), 0);
        assert_eq!(app.view().problem.unwrap().kind, ProblemKind::Install);
        assert!(!app.paused());
    }

    #[tokio::test(start_paused = true)]
    async fn does_not_repeat_an_update_that_did_not_start() {
        let app = start(Given {
            last: LastUpdate {
                failed_version: Some(NEWER.into()),
                ..LastUpdate::default()
            },
            ..Given::default()
        });
        app.connect();

        app.find_update().await;
        soon().await;

        assert_eq!(app.updater.count("install"), 0);
        assert_eq!(app.view().problem.unwrap().kind, ProblemKind::NotStarted);

        // The next version may work.
        *app.updater.check.lock().unwrap() = Ok(Some(Offer {
            version: "0.2.1".into(),
            ..offer()
        }));
        pass(CHECK_INTERVAL).await;
        assert!(app.restarted());
    }
}

#[tokio::test(start_paused = true)]
async fn the_next_start_knows_about_the_update() {
    let app = start(Given::default());
    app.connect();
    app.find_update().await;
    assert!(app.restarted());

    let last =
        RecordFile::new(app.dir.path().join("data/update.json")).finish(&NEWER.parse().unwrap());

    assert!(last.updated);
    assert!(last.keep_window_closed);
    let next = start(Given {
        last,
        offer: false,
        ..Given::default()
    });
    assert!(next.view().updated);
}
