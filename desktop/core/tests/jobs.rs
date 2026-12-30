//! The life of a job on this machine, from the worker's message to the report, on an engine without
//! containers. The app's log is one for the whole process, so each test has a job of its own.

#[path = "support/fake_engine.rs"]
mod fake_engine;
#[path = "support/test_log.rs"]
mod test_log;

use backyard_core::activity::{Activity, Running};
use backyard_core::app_log;
use backyard_core::cache::{self, volumes_of_job, AppCaches, CacheGroup, CacheStore, Cleared};
use backyard_core::cache_dates::CacheDates;
use backyard_core::connection::{
    ConnectionStatus, DeviceMessage, JobOutcome, Outgoing, WorkerEvent,
};
use backyard_core::engine::{EngineChoice, EngineHealth, EngineStatus};
use backyard_core::executor::RUNNER_CACHE_VOLUME;
use backyard_core::guide::Guide;
use backyard_core::history::{JobHistory, JobState};
use backyard_core::image_catalogue;
use backyard_core::image_download::{ImageDownload, PullProgress};
use backyard_core::image_pulls::{ImagePulls, PulledFor};
use backyard_core::images::{Deletion, PulledImagesFile};
use backyard_core::job_log::{Frame, WantedLines};
use backyard_core::jobs::{Change, Engines, Jobs, Setup};
use backyard_core::links::LinkedInstallation;
use backyard_core::log_archive::LogArchive;
use backyard_core::problem_report::{Facts, PartId, ProblemReports, ReportChoice};
use backyard_core::runner_version::RunnerVersions;
use backyard_core::runs::RunState;
use backyard_core::settings::Settings;
use backyard_core::space_limit::{self, SpaceLimit, SpaceWakes};
use backyard_core::updates::{
    self, DownloadError, LastUpdate, Offer, Place, RecordFile, Updater, Updates, WindowUse,
};
use fake_engine::{login_in_all_forms, FakeEngine, IMAGE_SIZE, PROCESSOR, VOLUME_SIZE};
use serde_json::json;
use std::collections::BTreeSet;
use std::future::Future;
use std::path::Path;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::task::{Context, Wake, Waker};
use std::time::Duration;
use tempfile::TempDir;
use test_log::start_log;
use tokio::sync::{mpsc, watch};
use url::Url;
use wiremock::{Mock, MockServer, ResponseTemplate};

const NOW: u64 = 1_798_000_000_000;
const DAY: u64 = 24 * 60 * 60 * 1000;
/// What the ID of a run has over the ID of its job, so nobody can mistake one for the other.
const RUN_IDS_FROM: u64 = 10_000;
/// Not where home folders usually are: those are hidden in any case.
const HOME: &str = "/srv/mira";
const REPOSITORY: &str = "octo/repo";
const REGISTRY_USER: &str = "mira";
const REGISTRY_WORDS: &str = "correct-horse/batteries";
const LATEST_RUNNER: &str = "https://github.com/actions/runner/releases/tag/v2.330.0";
/// Long enough for a slow machine, and no test that passes waits for it.
const PATIENCE: Duration = Duration::from_secs(8);
const LOOK_AGAIN_AFTER: Duration = Duration::from_millis(5);

/// Never has an update, so only what it hears of wakes the service.
struct NoUpdates;

impl Updater for NoUpdates {
    async fn check(&self) -> Result<Option<Offer>, String> {
        Ok(None)
    }
    async fn download(&self) -> Result<(), DownloadError> {
        Ok(())
    }
    async fn install(&self) -> Result<(), String> {
        Ok(())
    }
    fn place(&self) -> Place {
        Place::ReadOnly
    }
    fn window(&self) -> WindowUse {
        WindowUse {
            open: false,
            unused_for: Duration::ZERO,
        }
    }
    fn restart(&self) {}
}

/// Notes what counts as work in the very moment in which news first arrives somewhere. Whoever
/// waits for the news in a task looks too late to notice a wrong order.
struct FirstNews {
    activity: Activity,
    running: Mutex<Option<Running>>,
}

impl Wake for FirstNews {
    fn wake(self: Arc<Self>) {
        let running = *self.activity.watch().borrow();
        self.running.lock().unwrap().get_or_insert(running);
    }
}

impl FirstNews {
    /// `poll` has to ask for the news once, with the context it gets.
    fn of(activity: &Activity, poll: impl FnOnce(&mut Context<'_>) -> bool) -> Arc<Self> {
        let news = Arc::new(Self {
            activity: activity.clone(),
            running: Mutex::default(),
        });
        let waker = Waker::from(news.clone());
        assert!(poll(&mut Context::from_waker(&waker)), "there is news");
        news
    }

    async fn running(&self) -> Running {
        until("news", || self.running.lock().unwrap().is_some()).await;
        self.running.lock().unwrap().unwrap()
    }
}

/// What everybody knows when a change is announced.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Seen {
    change: Change,
    guide: Option<RunState>,
    history: Option<JobState>,
    app_log_has_end: bool,
    running: Running,
}

type LoadedSettings = Result<Settings, String>;
type SharedSettings = Arc<Mutex<LoadedSettings>>;

struct App {
    jobs: Arc<Jobs<FakeEngine>>,
    engine: FakeEngine,
    history: Arc<JobHistory>,
    logs: Arc<LogArchive>,
    image_pulls: Arc<ImagePulls>,
    caches: Arc<AppCaches>,
    activity: Activity,
    limit: Arc<SpaceLimit<FakeEngine>>,
    settings: SharedSettings,
    /// Whoever asks for the settings waits.
    settings_hang: Arc<AtomicBool>,
    /// Each change of the job that the app was started for.
    seen: Arc<Mutex<Vec<Seen>>>,
    from_worker: mpsc::UnboundedSender<WorkerEvent>,
    to_worker: mpsc::UnboundedReceiver<Outgoing>,
    updates: Pin<Box<dyn Future<Output = ()>>>,
    _status: watch::Sender<ConnectionStatus>,
    _github: MockServer,
    run_id: u64,
    job_id: u64,
    /// The app's data folder.
    dir: TempDir,
    /// The home folder of the user.
    home: TempDir,
}

impl Drop for App {
    fn drop(&mut self) {
        // The runtime waits for whoever still asks.
        self.settings_hang.store(false, Ordering::Relaxed);
    }
}

fn settings() -> Settings {
    Settings {
        engine: FakeEngine::choice(),
        ..Settings::default()
    }
}

fn links() -> [LinkedInstallation; 1] {
    [LinkedInstallation {
        installation_id: 5,
        repositories: vec![REPOSITORY.into()],
    }]
}

/// GitHub's address of the latest runner, which leads to `latest`.
async fn github(latest: &str) -> (MockServer, RunnerVersions) {
    let server = MockServer::start().await;
    Mock::given(wiremock::matchers::any())
        .respond_with(ResponseTemplate::new(302).insert_header("location", latest))
        .mount(&server)
        .await;
    let versions = RunnerVersions::new(Url::parse(&server.uri()).unwrap());
    (server, versions)
}

fn updates_without_news(
    record: RecordFile,
    activity: &Activity,
    status: watch::Receiver<ConnectionStatus>,
    to_worker: &mpsc::UnboundedSender<Outgoing>,
) -> (Updates, updates::Service<NoUpdates>) {
    let setup = updates::Setup {
        current_version: "0.1.0".into(),
        automatic: true,
        last: LastUpdate::default(),
        record,
        activity: activity.clone(),
        status,
        to_worker: to_worker.clone(),
    };
    updates::Service::new(Arc::new(NoUpdates), setup)
}

/// Gives the settings to whoever asks, but not while `hang` is set.
fn loads(settings: &SharedSettings, hang: &Arc<AtomicBool>) -> impl Fn() -> LoadedSettings {
    let (settings, hang) = (settings.clone(), hang.clone());
    move || {
        while hang.load(Ordering::Relaxed) {
            std::thread::sleep(LOOK_AGAIN_AFTER);
        }
        settings.lock().unwrap().clone()
    }
}

/// The limit for the disk space, which reads the settings also while they hang for others.
fn limit(
    engine: &FakeEngine,
    settings: &SharedSettings,
    image_pulls: &Arc<ImagePulls>,
    caches: &Arc<AppCaches>,
    wakes: &SpaceWakes,
) -> SpaceLimit<FakeEngine> {
    let setup = space_limit::Setup {
        engines: engine.clone(),
        settings: Box::new(loads(settings, &Arc::default())),
        image_pulls: image_pulls.clone(),
        caches: caches.clone(),
        wakes: wakes.clone(),
        quiet_for: Duration::ZERO,
        now: || NOW,
    };
    SpaceLimit::new(setup, || {})
}

/// Notes at each change what is known of the job by then.
fn looks_at(
    (run_id, job_id): (u64, u64),
    guide: Arc<Guide>,
    history: Arc<JobHistory>,
    activity: &Activity,
    seen: &Arc<Mutex<Vec<Seen>>>,
) -> impl Fn(Change) {
    let (activity, seen) = (activity.clone(), seen.clone());
    let end = format!("job {job_id} of run {run_id}: succeeded");
    move |change| {
        let now = Seen {
            change,
            guide: guide.snapshot(&links()).run.map(|run| run.state),
            history: history.job(job_id).map(|job| job.state),
            app_log_has_end: app_log::read().contains(&end),
            running: *activity.watch().borrow(),
        };
        seen.lock().unwrap().push(now);
    }
}

impl App {
    async fn start(job_id: u64) -> Self {
        Self::start_with(job_id, github(LATEST_RUNNER).await).await
    }

    /// The app without its window, for a job with this ID.
    async fn start_with(
        job_id: u64,
        (github, runner_versions): (MockServer, RunnerVersions),
    ) -> Self {
        start_log();
        let run_id = RUN_IDS_FROM + job_id;
        let dir = tempfile::tempdir().unwrap();
        let path = |name: &str| dir.path().join(name);
        let engine = FakeEngine::new();
        let guide = Arc::new(Guide::load(path("guide.json"), true));
        let history = Arc::new(JobHistory::load(path("jobs.json"), NOW));
        let logs = Arc::new(LogArchive::new(Arc::default(), path("logs")));
        let own_images = PulledImagesFile::new(path("images.json"));
        let image_pulls = Arc::new(ImagePulls::new(own_images, |_| {}));
        let caches = Arc::new(AppCaches::new(CacheDates::new(path("caches.json"))));
        let activity = Activity::default();
        let (to_worker, outgoing) = mpsc::unbounded_channel();
        let (status, status_receiver) = watch::channel(ConnectionStatus::Online);
        let record = RecordFile::new(path("update.json"));
        let (updates, service) =
            updates_without_news(record, &activity, status_receiver, &to_worker);
        let settings = Arc::new(Mutex::new(Ok(settings())));
        let settings_hang = Arc::<AtomicBool>::default();
        let seen = Arc::<Mutex<Vec<Seen>>>::default();
        let space = SpaceWakes::default();
        let limit = limit(&engine, &settings, &image_pulls, &caches, &space);
        let setup = Setup {
            engines: engine.clone(),
            settings: Box::new(loads(&settings, &settings_hang)),
            guide: guide.clone(),
            history: history.clone(),
            logs: logs.clone(),
            image_pulls: image_pulls.clone(),
            caches: caches.clone(),
            space,
            runner_versions,
            activity: activity.clone(),
            updates: Arc::new(updates),
            to_worker,
            home: HOME.into(),
            now: || NOW,
        };
        let look = looks_at((run_id, job_id), guide, history.clone(), &activity, &seen);
        let jobs = Arc::new(Jobs::new(setup, look));
        let (from_worker, events) = mpsc::unbounded_channel();
        tokio::spawn(jobs.clone().follow(events));
        Self {
            jobs,
            engine,
            history,
            logs,
            image_pulls,
            caches,
            activity,
            limit: Arc::new(limit),
            settings,
            settings_hang,
            seen,
            from_worker,
            to_worker: outgoing,
            updates: Box::pin(service.run()),
            _status: status,
            _github: github,
            run_id,
            job_id,
            dir,
            home: tempfile::tempdir().unwrap(),
        }
    }

    fn change_settings(&self, change: impl FnOnce(&mut Settings)) {
        change(self.settings.lock().unwrap().as_mut().unwrap());
    }

    /// What `docker login` leaves for the registry of [`PRIVATE_IMAGE`].
    fn logs_in(&self) {
        let login = json!({ "username": REGISTRY_USER, "password": REGISTRY_WORDS });
        let folder = self.home.path().join(".docker");
        std::fs::create_dir(&folder).unwrap();
        let logins = json!({ "auths": { PRIVATE_REGISTRY: login } }).to_string();
        std::fs::write(folder.join("config.json"), logins).unwrap();
        self.engine.finds_logins_in(self.home.path().into());
    }

    /// What "Download" does in Settings.
    async fn download(&self, image: &str) {
        let engine = self.engine.in_use(&FakeEngine::choice()).await.unwrap();
        let images = engine.images(&self.image_pulls, PulledFor::User);
        let chosen = self
            .settings
            .lock()
            .unwrap()
            .clone()
            .unwrap()
            .chosen_images();
        images.with_login_for(&chosen).download(image).await;
    }

    /// The problem report that the user can save, with everything that may be in one.
    fn problem_report(&self) -> String {
        let reports = ProblemReports::default();
        let report = reports.prepare(Facts {
            app_version: "0.1.0".into(),
            system: "macOS".into(),
            status: ConnectionStatus::Online,
            engine: EngineStatus {
                choice: FakeEngine::choice(),
                engines: vec![],
                socket: None,
                health: EngineHealth::Unreachable {
                    error: "stopped".into(),
                },
            },
            settings: self.settings.lock().unwrap().clone(),
            log: app_log::read(),
            repositories: vec![REPOSITORY.into()],
            home: HOME.into(),
        });
        let choice = ReportChoice {
            id: report.id,
            parts: vec![PartId::Settings, PartId::Log],
            hide_repositories: false,
        };
        reports.file(&choice).unwrap()
    }

    fn settings_are_unreadable(&self, problem: &str) {
        *self.settings.lock().unwrap() = Err(problem.into());
    }

    fn worker_says(&self, event: WorkerEvent) {
        self.from_worker.send(event).unwrap();
    }

    fn run_is_approved(&self, image: Option<&str>) {
        let approval = json!({ "runId": self.run_id, "repository": REPOSITORY, "image": image });
        let approval = serde_json::from_value(approval).unwrap();
        self.worker_says(WorkerEvent::Prepare(approval));
    }

    fn job_arrives(&self, image: Option<&str>) {
        self.other_job_arrives(self.job_id, image);
    }

    fn other_job_arrives(&self, job_id: u64, image: Option<&str>) {
        let job = json!({
            "runId": self.run_id,
            "jobId": job_id,
            "repository": REPOSITORY,
            "triggeringActor": "octocat",
            "labels": [],
            "image": image,
            "jitConfig": "words for one job",
        });
        let job = serde_json::from_value(job).unwrap();
        self.worker_says(WorkerEvent::Job(job));
    }

    fn github_says_how_the_job_ended(&self, conclusion: &str) {
        let status = json!({
            "runId": self.run_id,
            "jobId": self.job_id,
            "repository": REPOSITORY,
            "action": "completed",
            "conclusion": conclusion,
            "completedAt": NOW,
        });
        let status = serde_json::from_value(status).unwrap();
        self.worker_says(WorkerEvent::JobStatus(status));
    }

    fn run_goes_to_github(&self, run_id: u64, delivery: &str) {
        let refusal = json!({
            "runId": run_id,
            "repository": REPOSITORY,
            "reason": "device_offline",
            "delivery": delivery,
        });
        let refusal = serde_json::from_value(refusal).unwrap();
        self.worker_says(WorkerEvent::RunRefused(refusal));
    }

    async fn runs_containers(&self, count: usize) {
        let are_there = || self.engine.job_containers().len() == count;
        until("the containers of the jobs", are_there).await;
    }

    /// Containers that download the runner, which come before those of the jobs.
    async fn runs_runner_downloads(&self, count: usize) {
        let are_there = || self.engine.runner_downloads() == count;
        until("the downloads of the runner", are_there).await;
    }

    /// What "Delete" does. On this engine, the ID of an image is its name.
    async fn delete(&self, image: &str) -> Deletion {
        let engine = self.engine.in_use(&FakeEngine::choice()).await.unwrap();
        let images = engine.images(&self.image_pulls, PulledFor::User);
        images.delete(image).await.unwrap()
    }

    /// What "Clear" does for the tool caches.
    async fn clear_tools(&self) -> Cleared {
        let cleared = cache::clear(&self.engine, &self.caches.holds, CacheGroup::Tools);
        cleared.await.unwrap()
    }

    /// A job ran and left its caches.
    async fn has_run_a_job(&mut self) {
        self.job_arrives(None);
        self.runs_containers(1).await;
        self.engine.lets_a_job_end();
        self.next_report().await;
        self.is_idle().await;
    }

    /// From now on, images and caches take up this many bytes at most.
    fn limits_space_to(&self, bytes: u64) {
        self.change_settings(|settings| settings.max_space = Some(bytes));
        let limit = self.limit.clone();
        tokio::spawn(async move { limit.run().await });
    }

    /// Does something else while the engine is busy with the removal of the image.
    async fn delete_and(&self, image: &str, something_else: impl Future<Output = ()>) {
        self.engine.next_removal_hangs();
        let meanwhile = async {
            until("the removal", || self.engine.removals() == 1).await;
            something_else.await;
            self.engine.removal_ends();
        };

        let (deleted, ()) = tokio::join!(self.delete(image), meanwhile);

        assert_eq!(deleted, Deletion::Deleted { space_reclaimed: 1 });
    }

    /// Those that a run or a job will need, without those that a job holds.
    fn marked_images(&self) -> Vec<String> {
        let images = self.image_pulls.marks.images(&settings());
        images.into_iter().collect()
    }

    async fn is_idle(&self) {
        let running = self.activity.watch();
        until("an app without work", || running.borrow().is_idle()).await;
    }

    async fn next_message(&mut self) -> DeviceMessage {
        self.next_outgoing().await.message().clone()
    }

    /// The message counts as a report until it is dropped.
    async fn next_outgoing(&mut self) -> Outgoing {
        let message = tokio::time::timeout(PATIENCE, self.to_worker.recv()).await;
        message.expect("no message to the worker").unwrap()
    }

    /// How the job ended, and why, as the worker hears it.
    async fn next_report(&mut self) -> (JobOutcome, String) {
        let message = self.next_message().await;
        let DeviceMessage::JobFinished {
            run_id,
            job_id,
            outcome,
            detail,
        } = message
        else {
            panic!("not a report: {message:?}");
        };
        assert_eq!((run_id, job_id), (self.run_id, self.job_id));
        let detail = serde_json::to_value(detail).unwrap();
        (outcome, detail.as_str().unwrap().to_string())
    }

    /// What counts when the updates first hear of something.
    fn first_news_of_updates(&mut self) -> Arc<FirstNews> {
        FirstNews::of(&self.activity, |context| {
            self.updates.as_mut().poll(context).is_pending()
        })
    }

    /// What counts when the first message to the worker is on its way.
    fn first_message(&mut self) -> Arc<FirstNews> {
        FirstNews::of(&self.activity, |context| {
            self.to_worker.poll_recv(context).is_pending()
        })
    }

    fn seen(&self) -> Vec<Seen> {
        self.seen.lock().unwrap().clone()
    }

    fn changes(&self) -> Vec<Change> {
        self.seen().iter().map(|seen| seen.change).collect()
    }
}

async fn until(what: &str, is_so: impl Fn() -> bool) {
    let looks = async {
        while !is_so() {
            tokio::time::sleep(LOOK_AGAIN_AFTER).await;
        }
    };
    let ends = tokio::time::timeout(PATIENCE, looks).await;
    assert!(ends.is_ok(), "waited in vain for {what}");
}

async fn logged(message: &str) {
    until(message, || app_log::read().contains(message)).await;
}

// The tests of the order that the worker's messages are taken in run on one thread, so no task can
// begin before the message is dealt with.

#[tokio::test]
async fn a_job_counts_before_the_updates_hear_of_it() {
    let mut app = App::start(101).await;
    let news = app.first_news_of_updates();

    app.job_arrives(None);

    let one_job = Running {
        jobs: 1,
        ..Running::default()
    };
    assert_eq!(news.running().await, one_job);
}

#[tokio::test]
async fn the_download_for_a_run_counts_before_the_updates_hear_of_it() {
    let mut app = App::start(102).await;
    let news = app.first_news_of_updates();

    app.run_is_approved(None);

    let one_download = Running {
        image_downloads: 1,
        ..Running::default()
    };
    assert_eq!(news.running().await, one_download);
}

#[tokio::test]
async fn the_updates_hear_what_the_worker_says() {
    let mut app = App::start(103).await;
    let news = app.first_news_of_updates();

    app.worker_says(WorkerEvent::Ready { features: vec![] });

    assert!(news.running().await.is_idle());
}

#[tokio::test]
async fn the_guide_and_the_history_know_a_job_when_its_arrival_is_announced() {
    let app = App::start(104).await;

    app.job_arrives(None);
    app.runs_containers(1).await;

    let arrival = |change, history| Seen {
        change,
        guide: Some(RunState::Preparing),
        history,
        app_log_has_end: false,
        running: Running::default(),
    };
    let expected = [
        arrival(Change::Guide, None),
        arrival(Change::History, Some(JobState::Preparing)),
    ];
    assert_eq!(app.seen(), expected);
    logged("job 104 of run 10104: arrived for repository octo/repo").await;
    logged("job 104 of run 10104: starts in ghcr.io/catthehacker/ubuntu:act-24.04").await;
}

#[tokio::test]
async fn announces_the_history_only_for_what_is_in_it() {
    let app = App::start(105).await;

    app.worker_says(WorkerEvent::Ready { features: vec![] });
    app.run_is_approved(None);
    app.run_goes_to_github(1051, "first");
    until("the last change", || app.changes().len() == 4).await;

    use Change::{Guide, History};
    assert_eq!(app.changes(), [Guide, Guide, Guide, History]);
}

#[tokio::test]
async fn announces_the_result_that_github_gives_a_job() {
    let app = App::start(106).await;
    app.job_arrives(None);
    app.runs_containers(1).await;
    let before = app.seen().len();

    app.github_says_how_the_job_ended("failure");
    until("both changes", || app.seen().len() == before + 2).await;

    let last = app.seen().pop().unwrap();
    let conclusion = Some("failure".to_string());
    assert_eq!(last.change, Change::History);
    assert_eq!(last.history, Some(JobState::Finished { conclusion }));
}

#[tokio::test(flavor = "multi_thread")]
async fn tells_everybody_in_order_how_a_job_ended() {
    let mut app = App::start(201).await;
    app.job_arrives(None);
    app.runs_containers(1).await;
    let before = app.seen().len();
    let report = app.first_message();
    // Holds up the log, which is only deleted by its age once the settings are there.
    app.settings_hang.store(true, Ordering::Relaxed);

    app.engine.lets_a_job_end();
    let at_report = report.running().await;

    let one_job = Running {
        jobs: 1,
        ..Running::default()
    };
    let finished = RunState::Finished { conclusion: None };
    let ended = JobState::Finished { conclusion: None };
    let seen = |change, guide: &RunState, history: &JobState, app_log_has_end| Seen {
        change,
        guide: Some(guide.clone()),
        history: Some(history.clone()),
        app_log_has_end,
        running: one_job,
    };
    let expected = [
        seen(
            Change::Caches,
            &RunState::Preparing,
            &JobState::Preparing,
            false,
        ),
        seen(Change::Guide, &finished, &JobState::Preparing, true),
        seen(Change::History, &finished, &ended, true),
    ];
    assert_eq!(app.seen()[before..], expected);
    // The log and the report count before the job stops counting.
    let everything = Running {
        jobs: 1,
        reports: 1,
        requests: 1,
        ..Running::default()
    };
    assert_eq!(at_report, everything);
    assert_eq!(app.history.job(201).unwrap().ended_at, Some(NOW));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_report_counts_until_it_is_sent() {
    let mut app = App::start(202).await;
    app.job_arrives(None);
    app.engine.lets_a_job_end();

    let report = app.next_outgoing().await;

    let only_report = Running {
        reports: 1,
        ..Running::default()
    };
    let running = app.activity.watch();
    until("the end of the job", || *running.borrow() == only_report).await;
    drop(report);
    app.is_idle().await;
}

#[test]
fn saving_the_log_counts_before_it_can_begin() {
    let one_blocking_thread = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .max_blocking_threads(1)
        .build()
        .unwrap();
    one_blocking_thread.block_on(async {
        let mut app = App::start(205).await;
        app.job_arrives(None);
        app.runs_containers(1).await;
        let report = app.first_message();
        // Keeps the only thread that could save the log until `busy` is dropped.
        let (busy, is_free) = std::sync::mpsc::channel::<()>();
        tokio::task::spawn_blocking(move || is_free.recv());

        app.engine.lets_a_job_end();

        assert_eq!(report.running().await.requests, 1);
        drop(busy);
    });
}

#[tokio::test(flavor = "multi_thread")]
async fn saving_the_log_holds_up_nobody() {
    let mut app = App::start(203).await;
    app.job_arrives(None);
    app.runs_containers(1).await;
    app.settings_hang.store(true, Ordering::Relaxed);

    app.engine.lets_a_job_end();
    assert_eq!(app.next_report().await.0, JobOutcome::Succeeded);

    let only_log = Running {
        requests: 1,
        ..Running::default()
    };
    let running = app.activity.watch();
    until("the end of the job", || *running.borrow() == only_log).await;
    let saved = app.dir.path().join("logs/203.json");
    until("the saved log", || saved.exists()).await;
    assert!(!app.changes().contains(&Change::Logs));

    app.settings_hang.store(false, Ordering::Relaxed);
    app.is_idle().await;
    assert_eq!(app.changes().last(), Some(&Change::Logs));
    assert!(app.logs.live().job_ids().is_empty());
}

#[tokio::test]
async fn the_log_of_a_running_job_can_be_shown() {
    let app = App::start(204).await;

    app.job_arrives(None);

    let steps = || {
        let view = app.logs.view(204, WantedLines::default());
        view.map_or(0, |view| view.steps.len())
    };
    until("the first step", || steps() == 1).await;
}

#[tokio::test]
async fn a_job_without_readable_settings_does_not_start() {
    let mut app = App::start(301).await;
    let problem = format!("{HOME}/settings.json is corrupt");
    app.settings_are_unreadable(&problem);

    app.job_arrives(None);

    let reason = "~/settings.json is corrupt".to_string();
    assert_eq!(app.next_report().await, (JobOutcome::NotStarted, reason));
    let last = app.seen().pop().unwrap();
    let detail = Some(problem.clone());
    assert_eq!(last.guide, Some(RunState::HandedBack { detail }));
    assert_eq!(last.history, Some(JobState::NotStarted { detail: problem }));
    assert!(app.engine.job_containers().is_empty());
}

#[tokio::test]
async fn a_job_without_an_engine_does_not_start() {
    let mut app = App::start(302).await;
    app.change_settings(|settings| settings.engine = EngineChoice::Auto);

    app.job_arrives(None);

    let reason = "no engine is running".to_string();
    assert_eq!(app.next_report().await, (JobOutcome::NotStarted, reason));
    logged("job 302 of run 10302: not started, no engine is running").await;
}

#[tokio::test]
async fn a_job_without_a_runner_does_not_start() {
    let mut app = App::start_with(303, github("https://github.com/login").await).await;

    app.job_arrives(None);

    let (outcome, reason) = app.next_report().await;
    assert_eq!(outcome, JobOutcome::NotStarted);
    assert!(reason.contains("actions/runner release"), "{reason}");
    assert!(app.engine.job_containers().is_empty());
}

#[tokio::test]
async fn says_why_the_image_of_a_run_was_not_downloaded() {
    let app = App::start(304).await;
    app.change_settings(|settings| settings.engine = EngineChoice::Auto);

    app.run_is_approved(None);

    logged("could not pull the image for run 10304: no engine is running").await;
    app.is_idle().await;
}

#[tokio::test]
async fn confirms_only_what_the_history_has_saved() {
    let mut app = App::start(401).await;
    // Where the file is written first, so nothing can be saved.
    let in_the_way = app.dir.path().join("jobs.json.tmp");
    std::fs::create_dir(&in_the_way).unwrap();
    app.run_goes_to_github(4011, "first");
    until("the refused run", || {
        app.changes().contains(&Change::History)
    })
    .await;
    std::fs::remove_dir(&in_the_way).unwrap();

    app.run_goes_to_github(4012, "second");

    let delivery = "second".to_string();
    assert_eq!(
        app.next_message().await,
        DeviceMessage::Received { delivery }
    );
    let saved = std::fs::read_to_string(app.dir.path().join("jobs.json")).unwrap();
    assert!(saved.contains("4012"), "{saved}");
}

#[tokio::test]
async fn a_run_and_its_job_use_the_same_image() {
    for (asks_for, gets) in [(None, "node:22"), (Some("python:3"), "python:3")] {
        let app = App::start(501).await;
        app.change_settings(|settings| {
            let images = &mut settings.repository_images;
            images.insert(REPOSITORY.into(), "node:22".into());
        });

        app.run_is_approved(asks_for);
        until("the download", || !app.engine.downloads().is_empty()).await;
        app.is_idle().await;
        assert_eq!(app.engine.downloads(), [gets]);

        app.job_arrives(asks_for);
        app.runs_containers(1).await;
        assert_eq!(app.engine.job_containers()[0].image, gets);
        assert_eq!(app.engine.downloads(), [gets]);
    }
}

const PRIVATE_REGISTRY: &str = "ghcr.io";
const PRIVATE_IMAGE: &str = "ghcr.io/octo/private:1";

/// The app with a registry that gives out [`PRIVATE_IMAGE`] only for a login.
async fn start_with_private_image(job_id: u64) -> App {
    let app = App::start(job_id).await;
    app.engine.has_private_image(PRIVATE_IMAGE);
    app
}

#[tokio::test]
async fn an_image_that_the_user_chose_is_downloaded_with_their_login() {
    let choose_default =
        |settings: &mut Settings| settings.set_repository_image(REPOSITORY, Some(PRIVATE_IMAGE));
    let add = |settings: &mut Settings| settings.add_image(PRIVATE_IMAGE);
    let is_default = start_with_private_image(520).await;
    is_default.change_settings(|settings| choose_default(settings).unwrap());
    let is_added = start_with_private_image(521).await;
    is_added.change_settings(|settings| add(settings).unwrap());

    for (app, asks_for) in [(is_default, None), (is_added, Some(PRIVATE_IMAGE))] {
        app.logs_in();
        app.run_is_approved(asks_for);
        until("the download", || !app.engine.downloads().is_empty()).await;
        app.is_idle().await;
        assert_eq!(app.engine.logins_sent_for(), [PRIVATE_IMAGE]);

        app.delete(PRIVATE_IMAGE).await;
        app.job_arrives(asks_for);
        app.runs_containers(1).await;
        assert_eq!(app.engine.logins_sent_for(), [PRIVATE_IMAGE; 2]);
    }
}

#[tokio::test]
async fn a_job_without_a_login_for_its_image_does_not_start() {
    let mut app = start_with_private_image(522).await;
    app.change_settings(|settings| settings.add_image(PRIVATE_IMAGE).unwrap());

    app.job_arrives(Some(PRIVATE_IMAGE));

    let reason = "could not pull ghcr.io/octo/private:1: ghcr.io/octo/private:1 doesn't exist, or needs a login to ghcr.io. Run `docker login ghcr.io`.";
    let expected = (JobOutcome::NotStarted, reason.to_string());
    assert_eq!(app.next_report().await, expected);
}

#[tokio::test]
async fn a_workflow_cannot_use_the_login_for_an_image_of_its_choice() {
    let mut app = start_with_private_image(523).await;
    app.logs_in();
    // The login is for the jobs of that repository.
    let other = "octo/other";
    app.change_settings(|settings| {
        let set = settings.set_repository_image(other, Some(PRIVATE_IMAGE));
        set.unwrap();
    });

    app.run_is_approved(Some(PRIVATE_IMAGE));
    logged("could not pull the image for run 10523: ghcr.io/octo/private:1 doesn't exist").await;
    app.job_arrives(Some(PRIVATE_IMAGE));

    let (outcome, reason) = app.next_report().await;
    assert_eq!(outcome, JobOutcome::NotStarted);
    assert!(reason.contains("add it in Settings"), "{reason}");
    assert!(app.engine.logins_sent_for().is_empty());
}

/// The path and the contents of each file in `folder`, also in the folders in it.
fn files_in(folder: &Path) -> Vec<(String, String)> {
    let entries = std::fs::read_dir(folder).unwrap();
    let paths = entries.map(|entry| entry.unwrap().path());
    let files = paths.flat_map(|path| match path.is_dir() {
        true => files_in(&path),
        false => {
            let contents = std::fs::read(&path).unwrap();
            let contents = String::from_utf8_lossy(&contents).into_owned();
            vec![(path.display().to_string(), contents)]
        }
    });
    files.collect()
}

/// The promise of docs/security.md, with an engine that repeats the login in its errors.
#[tokio::test]
async fn a_login_is_in_no_file_log_message_or_report() {
    let mut app = start_with_private_image(524).await;
    app.logs_in();
    app.engine.repeats_logins();
    app.change_settings(|settings| settings.add_image(PRIVATE_IMAGE).unwrap());

    app.run_is_approved(Some(PRIVATE_IMAGE));
    logged("could not pull the image for run 10524: bad header").await;
    app.is_idle().await;
    app.download(PRIVATE_IMAGE).await;
    app.job_arrives(Some(PRIVATE_IMAGE));
    let (_, to_worker) = app.next_report().await;
    app.is_idle().await;

    assert_eq!(app.engine.logins_sent_for(), [PRIVATE_IMAGE; 3]);
    let texts = |texts: [(&str, String); 5]| texts.map(|(name, text)| (name.to_string(), text));
    let have_the_error = texts([
        ("the message to the worker", to_worker),
        ("the app's log", app_log::read()),
        ("a problem report", app.problem_report()),
        (
            "the downloads in the window",
            serde_json::to_string(&app.image_pulls.view()).unwrap(),
        ),
        (
            "the job history",
            serde_json::to_string(&app.history.view(NOW)).unwrap(),
        ),
    ]);
    for (name, text) in &have_the_error {
        assert!(
            text.contains("bad header"),
            "{name} lacks the error: {text}"
        );
    }
    let files = files_in(app.dir.path());
    let has_error = |(name, text): &(String, String)| {
        name.ends_with("jobs.json") && text.contains("bad header")
    };
    assert!(files.iter().any(has_error), "{files:?}");
    for (name, text) in have_the_error.iter().chain(&files) {
        for form in login_in_all_forms(REGISTRY_USER, REGISTRY_WORDS, PRIVATE_REGISTRY) {
            assert!(!text.contains(&form), "{form} is in {name}: {text}");
        }
    }
}

#[tokio::test]
async fn a_job_does_not_wait_for_the_download_of_its_run() {
    let app = App::start(502).await;
    app.engine.next_download_hangs();
    app.run_is_approved(Some("python:3"));
    until("the download", || !app.engine.downloads().is_empty()).await;
    let running = app.image_pulls.view().running;
    let size = image_catalogue::find("python:3").unwrap();
    let size = size.download_size(PROCESSOR);
    assert_eq!(running[0].pulled_for, PulledFor::Job);
    assert_eq!(
        running[0].progress,
        ImageDownload::of(PullProgress::START, size)
    );

    let one_download = Running {
        image_downloads: 1,
        ..Running::default()
    };
    assert_eq!(*app.activity.watch().borrow(), one_download);

    app.job_arrives(Some("python:3"));

    app.runs_containers(1).await;
    assert_eq!(app.engine.downloads(), ["python:3", "python:3"]);
}

#[tokio::test]
async fn the_download_that_a_job_waits_for_is_not_the_users() {
    let app = App::start(506).await;
    app.engine.next_download_hangs();

    app.job_arrives(Some("python:3"));
    until("the download", || !app.engine.downloads().is_empty()).await;

    // The user can only cancel their own downloads.
    let running = app.image_pulls.view().running;
    assert_eq!(running[0].pulled_for, PulledFor::Job);
}

#[tokio::test]
async fn an_image_that_a_job_downloaded_is_the_apps_own() {
    let app = App::start(503).await;

    app.job_arrives(Some("python:3"));
    app.runs_containers(1).await;

    let engine = app.engine.in_use(&FakeEngine::choice()).await.unwrap();
    let images = engine.images(&app.image_pulls, PulledFor::User);
    let own = images.own_images().await.unwrap();
    assert_eq!(own.into_iter().collect::<Vec<_>>(), ["python:3"]);
}

#[tokio::test]
async fn the_history_knows_the_image_once_the_container_of_the_job_has_started() {
    let app = App::start(507).await;
    app.engine.next_runner_download_hangs();
    let image = || app.history.job(507).unwrap().image;

    app.job_arrives(Some("python:3"));
    // This one has the same image, but it isn't the job.
    app.runs_runner_downloads(1).await;
    assert_eq!(image(), None);

    app.engine.runner_download_ends();
    until("the image of the job", || image().is_some()).await;
    assert_eq!(image().as_deref(), Some("python:3"));
}

#[tokio::test]
async fn an_image_was_last_used_when_the_container_of_a_job_started_in_it() {
    let app = App::start(509).await;
    app.engine.next_runner_download_hangs();
    let last_used = || app.image_pulls.last_used(&FakeEngine::id()).unwrap();

    app.job_arrives(Some("python:3"));
    app.runs_runner_downloads(1).await;
    assert!(last_used().is_empty());

    app.engine.runner_download_ends();
    until("the last use", || !last_used().is_empty()).await;
    assert_eq!(last_used()["python:3"], NOW);
}

#[tokio::test]
async fn the_history_has_no_image_of_a_job_that_did_not_start() {
    let mut app = App::start(508).await;
    app.engine.next_job_does_not_start();

    app.job_arrives(Some("python:3"));

    assert_eq!(app.next_report().await.0, JobOutcome::NotStarted);
    assert_eq!(app.history.job(508).unwrap().image, None);
}

#[tokio::test]
async fn an_image_is_not_deleted_while_a_job_needs_it() {
    let mut app = App::start(510).await;
    let used = || Deletion::UsedByJobs { jobs: vec![510] };
    app.engine.next_runner_download_hangs();

    app.job_arrives(Some("python:3"));
    app.runs_runner_downloads(1).await;
    assert_eq!(app.delete("python:3").await, used(), "it is made ready");

    app.engine.runner_download_ends();
    app.runs_containers(1).await;
    assert_eq!(app.delete("python:3").await, used(), "it is running");
    assert_eq!(app.engine.removals(), 0);

    app.engine.lets_a_job_end();
    app.next_report().await;
    let deleted = Deletion::Deleted { space_reclaimed: 1 };
    assert_eq!(app.delete("python:3").await, deleted);
}

#[tokio::test]
async fn a_job_waits_until_its_image_is_deleted_and_then_downloads_it_again() {
    let app = App::start(511).await;
    app.run_is_approved(Some("python:3"));
    until("the image", || app.engine.downloads().len() == 1).await;
    app.is_idle().await;
    let meanwhile = async {
        app.job_arrives(Some("python:3"));
        // It would find the image and count on it.
        logged("job 511 of run 10511: starts in python:3").await;
        tokio::time::sleep(LOOK_AGAIN_AFTER).await;
        assert_eq!(app.engine.runner_downloads(), 0);
    };

    app.delete_and("python:3", meanwhile).await;

    app.runs_containers(1).await;
    assert_eq!(app.engine.downloads(), ["python:3", "python:3"]);
}

#[tokio::test]
async fn a_download_for_a_run_waits_until_the_removal_of_its_image_ends() {
    let app = App::start(521).await;
    app.download("python:3").await;
    let meanwhile = async {
        app.run_is_approved(Some("python:3"));
        tokio::time::sleep(LOOK_AGAIN_AFTER).await;
    };

    app.delete_and("python:3", meanwhile).await;

    until("the image", || app.engine.downloads().len() == 2).await;
    app.is_idle().await;
    assert_eq!(app.engine.images(), ["python:3"]);
}

#[tokio::test(flavor = "multi_thread")]
async fn what_a_job_needs_stays_before_the_engine_answers() {
    let app = App::start(522).await;
    for image in ["python:3", "ruby:4"] {
        app.download(image).await;
    }
    app.engine.has_caches_of(REPOSITORY);
    app.engine.has_caches_of("octo/other");
    app.change_settings(|settings| settings.max_space = Some(0));
    app.settings_hang.store(true, Ordering::Relaxed);

    app.job_arrives(Some("python:3"));

    until("the mark", || app.marked_images() == ["python:3"]).await;
    app.limit.apply().await;

    assert_eq!(app.engine.images(), ["python:3"]);
    let volumes: BTreeSet<_> = app.engine.volumes().into_iter().collect();
    assert_eq!(volumes, volumes_of_job(REPOSITORY).into_iter().collect());
}

#[tokio::test]
async fn space_is_below_the_maximum_after_a_job() {
    let mut app = App::start(523).await;
    for image in ["python:3", "ruby:4"] {
        app.download(image).await;
    }
    app.limits_space_to(IMAGE_SIZE + 4 * VOLUME_SIZE);

    app.job_arrives(Some("ruby:4"));
    app.runs_containers(1).await;
    assert_eq!(app.engine.images().len(), 2);
    app.engine.next_removal_hangs();
    app.engine.lets_a_job_end();

    // The removal of the other image doesn't hold up the report.
    until("the removal", || app.engine.removals() == 1).await;
    assert_eq!(app.next_report().await.0, JobOutcome::Succeeded);
    app.engine.removal_ends();
    until("space", || app.engine.images() == ["ruby:4"]).await;
    assert_eq!(app.engine.volumes().len(), 4);
}

#[tokio::test]
async fn a_run_makes_the_app_look_for_what_has_no_date() {
    let app = App::start(524).await;
    let date_of_caches = |repository| {
        let volume = volumes_of_job(repository).remove(0);
        let date = app.caches.dates.date(&FakeEngine::id(), &volume);
        date.unwrap()
    };
    let limit = app.limit.clone();
    tokio::spawn(async move { limit.run().await });
    app.engine.has_caches_of("octo/first");
    until("the start", || date_of_caches("octo/first") == Some(NOW)).await;

    app.engine.has_caches_of("octo/second");
    app.run_is_approved(Some("python:3"));

    until("the date", || date_of_caches("octo/second") == Some(NOW)).await;
}

#[tokio::test]
async fn a_mark_ends_with_the_holds_of_the_job() {
    let app = App::start(525).await;
    app.run_is_approved(Some("python:3"));
    until("the image", || app.engine.downloads().len() == 1).await;
    app.is_idle().await;
    assert_eq!(app.marked_images(), ["python:3"]);

    app.job_arrives(Some("python:3"));
    app.runs_containers(1).await;

    assert!(app.marked_images().is_empty());
    assert!(app.image_pulls.marks.volumes().is_empty());
}

#[tokio::test]
async fn an_old_version_of_an_image_goes_after_a_job_and_the_report_does_not_wait() {
    let mut app = App::start(513).await;
    // An update replaced it. On this engine, the ID of an image is its name.
    let notes = json!({ "replaced": { "made up": { "python:old": "python:3" } } });
    std::fs::write(app.dir.path().join("images.json"), notes.to_string()).unwrap();
    app.engine.has_image("python:old");
    app.engine.next_removal_hangs();

    app.job_arrives(Some("python:3"));
    app.runs_containers(1).await;
    assert_eq!(app.engine.removals(), 0);

    app.engine.lets_a_job_end();
    assert_eq!(app.next_report().await.0, JobOutcome::Succeeded);
    until("the removal", || app.engine.removals() == 1).await;
    app.is_idle().await;

    app.engine.removal_ends();
    until("only the newer version", || {
        app.engine.images() == ["python:3"]
    })
    .await;
}

#[tokio::test]
async fn a_job_does_not_wait_for_the_removal_of_another_image() {
    let app = App::start(512).await;
    app.run_is_approved(Some("ruby:4"));
    until("the image", || app.engine.downloads().len() == 1).await;
    app.is_idle().await;
    let meanwhile = async {
        app.job_arrives(Some("python:3"));
        app.runs_containers(1).await;
    };

    app.delete_and("ruby:4", meanwhile).await;
}

#[tokio::test]
async fn two_jobs_at_once_do_not_share_the_work_folder() {
    let app = App::start(504).await;

    app.job_arrives(None);
    app.runs_containers(1).await;
    app.other_job_arrives(505, None);
    app.runs_containers(2).await;

    let containers = app.engine.job_containers();
    let volumes = |job: usize| containers[job].caches.len();
    assert_eq!((volumes(0), volumes(1)), (3, 2));
    // Two of them were there already.
    assert_eq!(app.engine.volume_creations(), 5);
    assert_eq!(app.engine.volumes().len(), 4);
}

const STAYS: Cleared = Cleared {
    removed: 0,
    in_use: 1,
};
const GOES: Cleared = Cleared {
    removed: 1,
    in_use: 0,
};

#[tokio::test]
async fn a_cache_stays_while_a_job_downloads_its_runner() {
    let mut app = App::start(514).await;
    app.has_run_a_job().await;
    app.engine.next_runner_download_hangs();
    app.other_job_arrives(515, None);
    app.runs_runner_downloads(2).await;

    // The job has no container yet that would tell the engine.
    assert_eq!(app.clear_tools().await, STAYS);

    app.engine.runner_download_ends();
    app.runs_containers(2).await;
    assert_eq!(app.clear_tools().await, STAYS);
}

#[tokio::test]
async fn notes_when_a_job_last_used_its_caches() {
    let app = App::start(520).await;
    app.job_arrives(None);
    app.runs_containers(1).await;

    let noted = || !app.caches.dates.repositories().unwrap().is_empty();
    until("the note", noted).await;

    let volumes = app.engine.list().await.unwrap();
    assert_eq!(volumes.len(), 4);
    let later = NOW + 1;
    let dates = app
        .caches
        .dates
        .unused_since(&FakeEngine::id(), &volumes, later);
    assert!(dates.unwrap().into_values().all(|date| date == NOW));
}

#[tokio::test]
async fn the_runner_volume_stays_while_a_job_runs() {
    let mut app = App::start(519).await;
    app.job_arrives(None);
    app.runs_containers(1).await;
    let caches = app.caches.clone();
    let removal = async || {
        caches
            .holds
            .begin_removal(RUNNER_CACHE_VOLUME)
            .await
            .is_some()
    };

    assert!(!removal().await);

    app.engine.lets_a_job_end();
    app.next_report().await;
    assert!(removal().await);
}

#[tokio::test]
async fn a_cache_can_go_after_the_job() {
    let mut app = App::start(516).await;
    app.has_run_a_job().await;

    assert_eq!(app.clear_tools().await, GOES);

    assert_eq!(app.engine.volumes().len(), 3);
}

#[tokio::test]
async fn a_job_waits_until_its_cache_is_removed_and_then_creates_it_again() {
    let mut app = App::start(517).await;
    app.has_run_a_job().await;
    app.engine.next_volume_removal_hangs();
    let clears = async { assert_eq!(app.clear_tools().await, GOES) };
    let meanwhile = async {
        until("the removal", || app.engine.volume_removals().len() == 1).await;
        app.other_job_arrives(518, None);
        logged("job 518 of run 10517: starts in").await;
        tokio::time::sleep(LOOK_AGAIN_AFTER).await;
        assert_eq!(app.engine.runner_downloads(), 1);
        app.engine.volume_removal_ends();
    };

    tokio::join!(clears, meanwhile);

    app.runs_containers(2).await;
    assert_eq!(app.engine.volumes().len(), 4);
}

#[tokio::test]
async fn logs_stay_as_long_as_the_settings_say() {
    let app = App::start(601).await;
    // A job from 20 days ago.
    let long_ago = NOW - 20 * DAY;
    let job = json!({ "runId": 1, "jobId": 602, "repository": REPOSITORY, "labels": [] });
    let job = WorkerEvent::Job(serde_json::from_value(job).unwrap());
    app.history.on_event(&job, long_ago);
    app.history
        .job_ended(602, JobOutcome::Succeeded, "", long_ago);
    let step = "[2026-12-04 09:47:37Z INFO StepsRunner] Processing step: DisplayName='Build'\n";
    app.logs.live().begin(602);
    app.logs.live().add(602, &Frame::Trace(step.into()));
    app.logs.live().end(602);
    app.logs.keep(602);

    app.change_settings(|settings| settings.keep_logs_days = 30);
    app.jobs.tidy_logs();
    assert_eq!(app.logs.job_ids(), [602]);

    app.settings_are_unreadable("corrupt");
    app.jobs.tidy_logs();
    assert_eq!(app.logs.job_ids(), [602]);

    *app.settings.lock().unwrap() = Ok(settings());
    app.change_settings(|settings| settings.keep_logs_days = 14);
    app.jobs.tidy_logs();
    assert!(app.logs.job_ids().is_empty());
    assert_eq!(app.changes(), [Change::Logs; 3]);
}
