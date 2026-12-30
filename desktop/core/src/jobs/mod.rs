//! The life of a job on this machine: the worker says that a run or a job comes, its image is
//! downloaded or the job runs, and everybody hears of it in the right order.
//!
//! The order matters because an update may restart the app as soon as no work counts
//! ([`crate::updates`]), and because whoever hears of a [`Change`] asks for the news at once.

mod engine;

pub use engine::{DockerEngines, EngineInUse, Engines};

use crate::activity::{Activity, InProgress, Work};
use crate::app_log;
use crate::cache::{volumes_of_job, AppCaches, WorkspaceLeases};
use crate::cache_dates::CacheDates;
use crate::connection::{
    DeviceMessage, JobAssignment, JobOutcome, Outgoing, RunApproval, WorkerEvent,
};
use crate::engine::EngineId;
use crate::executor::{self, Engine, JobReport};
use crate::guide::Guide;
use crate::history::JobHistory;
use crate::image_access::ImageAccess;
use crate::image_pulls::{AppImages, ImagePulls, PulledFor};
use crate::images;
use crate::job_log::Followed;
use crate::log_archive::LogArchive;
use crate::log_events;
use crate::marks::Mark;
use crate::report_detail::ReportDetail;
use crate::runner_version::RunnerVersions;
use crate::settings::Settings;
use crate::space_limit::SpaceWakes;
use crate::updates::Updates;
use std::future::Future;
use std::path::PathBuf;
use std::sync::Arc;
use tokio::sync::mpsc;

/// What has to be asked for again.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Change {
    Guide,
    /// The history of jobs and runs. There may be results that the user wants to be told.
    History,
    /// Which jobs have a log.
    Logs,
    /// What is in the cache volumes.
    Caches,
}

type LoadSettings = dyn Fn() -> Result<Settings, String> + Send + Sync;
type OnChange = dyn Fn(Change) + Send + Sync;

/// What the jobs share with the rest of the app.
pub struct Setup<E> {
    pub engines: E,
    /// Asked again for each run and job, because the user can change the settings meanwhile.
    pub settings: Box<LoadSettings>,
    pub guide: Arc<Guide>,
    pub history: Arc<JobHistory>,
    pub logs: Arc<LogArchive>,
    pub image_pulls: Arc<ImagePulls>,
    pub caches: Arc<AppCaches>,
    pub space: SpaceWakes,
    pub runner_versions: RunnerVersions,
    pub activity: Activity,
    pub updates: Arc<Updates>,
    pub to_worker: mpsc::UnboundedSender<Outgoing>,
    /// The home folder, which no report names.
    pub home: PathBuf,
    /// The time in ms since 1970.
    pub now: fn() -> u64,
}

pub struct Jobs<E> {
    app: Setup<E>,
    /// Which repositories' work folder volumes a running job uses.
    workspaces: WorkspaceLeases,
    changed: Box<OnChange>,
}

impl<E: Engines> Jobs<E> {
    /// `changed` hears of a change once it can be seen.
    pub fn new(app: Setup<E>, changed: impl Fn(Change) + Send + Sync + 'static) -> Self {
        Self {
            app,
            workspaces: WorkspaceLeases::default(),
            changed: Box::new(changed),
        }
    }

    /// Acts on the worker's messages for as long as they come: downloads the image of each run that
    /// `pick` approves, so the job can start right away, and runs each job in its own container.
    pub async fn follow(self: Arc<Self>, mut events: mpsc::UnboundedReceiver<WorkerEvent>) {
        while let Some(event) = events.recv().await {
            self.on_event(event);
        }
    }

    fn on_event(self: &Arc<Self>, event: WorkerEvent) {
        log_events::worker_event(&event);
        self.app.guide.on_event(&event);
        (self.changed)(Change::Guide);
        self.record(&event);
        self.begin_work(&event);
        // Last: the updates must find the work that the event brings already counted.
        self.app.updates.on_event(&event);
    }

    /// Keeps what the worker says in the history, and tells it what needn't be sent again.
    fn record(&self, event: &WorkerEvent) {
        if let Some(receipt) = self.app.history.on_event(event, (self.app.now)()) {
            self.tell_worker(receipt.into());
        }
        if matches!(
            event,
            WorkerEvent::Job(_) | WorkerEvent::JobStatus(_) | WorkerEvent::RunRefused(_)
        ) {
            (self.changed)(Change::History);
        }
    }

    /// Starts what `event` asks for. It counts as work from here on, not from when its task starts, and
    /// what it needs is marked.
    fn begin_work(self: &Arc<Self>, event: &WorkerEvent) {
        if matches!(event, WorkerEvent::Prepare(_) | WorkerEvent::Job(_)) {
            self.app.space.look((self.app.now)());
        }
        match event {
            WorkerEvent::Prepare(approval) => {
                let work = self.app.activity.begin(Work::ImageDownload);
                self.app.image_pulls.marks.mark_run(approval);
                tokio::spawn(self.clone().prepare(approval.clone(), work));
            }
            WorkerEvent::Job(job) => {
                let work = self.app.activity.begin(Work::Job);
                let mark = self.app.image_pulls.marks.mark_job(job);
                tokio::spawn(self.clone().run(job.clone(), work, mark));
            }
            // The guide and the history have taken these in.
            WorkerEvent::Ready { .. }
            | WorkerEvent::RunRefused(_)
            | WorkerEvent::JobStatus(_)
            | WorkerEvent::PauseState(_) => {}
        }
    }

    /// Downloads the image of a run whose jobs are still to come.
    async fn prepare(self: Arc<Self>, approval: RunApproval, _work: InProgress) {
        if let Err(error) = self.download_image(&approval).await {
            app_log::error(format_args!(
                "could not pull the image for run {}: {error}",
                approval.run_id
            ));
        }
    }

    async fn download_image(&self, approval: &RunApproval) -> Result<(), String> {
        let (settings, engine) = self.settings_and_engine().await?;
        let image = choose_image(&settings, &approval.repository, approval.image.as_deref());
        let may_use_login = settings.images_with_login(&approval.repository);
        let images = engine.images(&self.app.image_pulls, PulledFor::Job);
        let images = images.with_login_for(&may_use_login);
        let prepared = images.prepare(&image, &|_| {}).await;
        prepared.map(drop).map_err(|e| e.to_string())
    }

    /// Runs one job from its arrival until the worker's report is on its way.
    async fn run(self: Arc<Self>, job: JobAssignment, work: InProgress, mark: Mark) {
        let report = match self.settings_and_engine().await {
            Ok((settings, engine)) => self.execute(&job, mark, &settings, engine).await,
            Err(error) => JobReport {
                outcome: JobOutcome::NotStarted,
                detail: error,
            },
        };
        self.end(&job, &report);
        // The report counts by now, so the app is never idle in between.
        drop(work);
    }

    async fn settings_and_engine(&self) -> Result<(Settings, EngineInUse<E>), String> {
        let settings = (self.app.settings)()?;
        let engine = self.app.engines.in_use(&settings.engine).await?;
        Ok((settings, engine))
    }

    /// Runs the job in its container on `engine`. The `mark` ends once the job holds what it needs.
    async fn execute(
        &self,
        job: &JobAssignment,
        mark: Mark,
        settings: &Settings,
        engine: EngineInUse<E>,
    ) -> JobReport {
        let image = choose_image(settings, &job.repository, job.image.as_deref());
        log_events::job_starts(job.run_id, job.job_id, &image);
        let may_use_login = settings.images_with_login(&job.repository);
        let images = engine.images(&self.app.image_pulls, PulledFor::Job);
        let images = images.with_login_for(&may_use_login);
        // Nobody deletes the image or the caches until the container of the job is gone.
        let hold = images.hold(&image, job.job_id).await;
        let caches = volumes_of_job(&job.repository);
        let cache_hold = self.app.caches.holds.hold(caches).await;
        drop(mark);
        self.app.image_pulls.marks.end_run(job.run_id);
        let removes_replaced = self.removes_replaced_images(&engine);
        let runner_version = self.app.runner_versions.latest().await;
        let live_logs = self.app.logs.live().clone();
        let notes_start = self.notes_start(job, &image, &engine);
        let containers = Followed::new(engine.containers, engine.logs, live_logs, job.job_id)
            .on_start(notes_start);
        let (report, _) = executor::execute(
            job,
            &image,
            runner_version.map_err(|e| e.to_string()),
            &self.workspaces,
            Engine {
                images: &images,
                containers: &containers,
                caches: &engine.caches,
            },
        )
        .await;
        (self.changed)(Change::Caches);
        drop((hold, cache_hold));
        // The report doesn't wait for this.
        let space = self.app.space.clone();
        tokio::spawn(async move {
            removes_replaced.await;
            space.apply();
        });
        report
    }

    /// Removes the old versions of images that updates replaced. This job may have been the last one
    /// that needed one of them.
    fn removes_replaced_images(
        &self,
        engine: &EngineInUse<E>,
    ) -> impl Future<Output = ()> + Send + 'static {
        let image_pulls = self.app.image_pulls.clone();
        let (store, id) = (engine.store.clone(), engine.id.clone());
        let (processor, logins) = (engine.processor, engine.logins.clone());
        async move {
            let images = AppImages {
                store,
                pulls: &image_pulls,
                engine: id,
                processor,
                pulled_for: PulledFor::Job,
                access: ImageAccess::new(logins),
            };
            images.remove_replaced().await;
        }
    }

    /// Notes that the container of a job has started in `image` on `engine`.
    fn notes_start(
        &self,
        job: &JobAssignment,
        image: &str,
        engine: &EngineInUse<E>,
    ) -> impl Fn() + Send + Sync + 'static {
        let (history, image_pulls) = (self.app.history.clone(), self.app.image_pulls.clone());
        let (caches, repository) = (self.app.caches.clone(), job.repository.clone());
        let (job_id, image, now) = (job.job_id, image.to_string(), self.app.now);
        let (store, engine) = (engine.store.clone(), engine.id.clone().ok());
        move || {
            let now = now();
            history.job_started(job_id, &image, now);
            let Some(engine) = engine.clone() else { return };
            let (image_pulls, store, image) = (image_pulls.clone(), store.clone(), image.clone());
            let (caches, repository) = (caches.clone(), repository.clone());
            // It asks the engine, and the job doesn't wait for that.
            tokio::spawn(async move {
                note_use_of_caches(&caches.dates, &engine, &repository, now);
                image_pulls.note_use(&store, &engine, &image, now).await;
            });
        }
    }

    /// Tells everybody how a job ended. A change is announced only once it can be seen, and what
    /// goes on after this counts as work of its own.
    fn end(self: &Arc<Self>, job: &JobAssignment, report: &JobReport) {
        let (run_id, job_id) = (job.run_id, job.job_id);
        let JobReport { outcome, detail } = report;
        log_events::job_ended(run_id, job_id, *outcome, detail);
        self.app.guide.job_ended(run_id, job_id, *outcome, detail);
        (self.changed)(Change::Guide);
        let now = (self.app.now)();
        self.app.history.job_ended(job_id, *outcome, detail, now);
        (self.changed)(Change::History);
        self.keep_log(job_id);
        let finished = DeviceMessage::JobFinished {
            run_id,
            job_id,
            outcome: *outcome,
            detail: Some(ReportDetail::new(detail, &self.app.home)),
        };
        self.tell_worker(Outgoing::report(finished, &self.app.activity));
    }

    /// Saves the log of a job that is over, without anybody waiting for it.
    fn keep_log(self: &Arc<Self>, job_id: u64) {
        // An update must not restart the app in between.
        let work = self.app.activity.begin(Work::Request);
        let jobs = self.clone();
        tokio::task::spawn_blocking(move || {
            let _work = work;
            jobs.app.logs.keep(job_id);
            jobs.tidy_logs();
        });
    }

    /// Deletes logs that got too old. Takes a while, so call it where no job has to wait.
    pub fn tidy_logs(&self) {
        // Without readable settings nobody knows how long the user wants to keep them.
        let settings = (self.app.settings)().ok();
        let days = settings.map(|settings| settings.keep_logs_days);
        let now = (self.app.now)();
        self.app.logs.tidy(&self.app.history, days, now);
        (self.changed)(Change::Logs);
    }

    fn tell_worker(&self, message: Outgoing) {
        // Nobody listening only means the app is shutting down.
        let _ = self.app.to_worker.send(message);
    }
}

/// If this fails, the last use stays older than it is.
fn note_use_of_caches(dates: &CacheDates, engine: &EngineId, repository: &str, now: u64) {
    if let Err(error) = dates.note_use(engine, repository, now) {
        app_log::error(format_args!(
            "could not note that a job uses its caches: {error}"
        ));
    }
}

/// The image for a run or a job of `repository` that asks for `requested`.
pub(crate) fn choose_image(
    settings: &Settings,
    repository: &str,
    requested: Option<&str>,
) -> String {
    let default = settings.repository_images.get(repository);
    images::choose_image(requested, default.map(String::as_str))
}
