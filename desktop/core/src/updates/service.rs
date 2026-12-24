//! Finds updates and chooses the moment to install them.
//!
//! An update waits until nothing is running here and the worker says that no approved run may
//! still send a job. If that doesn't happen for `MAX_WAIT`, or once the user asks for the update,
//! the worker is told to send no new runs, and the app waits for the ones it has.

use super::{
    DownloadError, Input, LastUpdate, Offer, Phase, Place, Problem, ProblemKind, RecordFile,
    Request, UpdateView, Updater, Updates,
};
use crate::activity::{Activity, Running};
use crate::app_log;
use crate::connection::{ConnectionStatus, DeviceMessage, Outgoing, PauseState};
use std::future::Future;
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::{mpsc, watch};
use tokio::time::Instant;

const MINUTE: Duration = Duration::from_secs(60);
const HOUR: Duration = Duration::from_secs(60 * 60);

/// The app connects and picks up its work before it looks for updates.
pub const FIRST_CHECK_DELAY: Duration = Duration::from_secs(10);
pub const CHECK_INTERVAL: Duration = Duration::from_secs(6 * 60 * 60);
/// The wait after a failed check or download. Doubles up to `CHECK_INTERVAL`.
pub const FIRST_RETRY: Duration = Duration::from_secs(5 * 60);

/// How long an update waits for a quiet moment before the app stops taking new runs.
pub const MAX_WAIT: Duration = Duration::from_secs(4 * 60 * 60);
/// How long the app takes no new runs at most. GitHub ends a job after six hours by default.
pub const MAX_DRAIN: Duration = Duration::from_secs(6 * 60 * 60);
/// A window that was in front this recently is in use. Also the time a user has to finish linking
/// a repository in the browser, which a restart would break off.
pub const WINDOW_UNUSED: Duration = Duration::from_secs(30 * 60);
/// After this long offline, the worker has handed everything over to GitHub. It does so after two
/// minutes; the rest is reserve.
pub const HANDED_OVER_AFTER: Duration = Duration::from_secs(10 * 60);
/// An older worker can't say whether a run is still open. It is taken as over after this long
/// without a word about any run.
pub const QUIET_WITH_OLD_WORKER: Duration = Duration::from_secs(30 * 60);

/// How often the worker is asked. Also renews the pause, which ends after five minutes.
pub const ASK_INTERVAL: Duration = MINUTE;
pub const ANSWER_TIMEOUT: Duration = Duration::from_secs(30);
/// How long an answer counts. Well below the five minutes after which new runs come again.
const ANSWER_COUNTS_FOR: Duration = Duration::from_secs(2 * 60);
/// How often to look at what doesn't announce its changes, such as the window.
const LOOK_INTERVAL: Duration = MINUTE;

/// What the service needs from the rest of the app.
pub struct Setup {
    pub current_version: String,
    pub automatic: bool,
    pub last: LastUpdate,
    pub record: RecordFile,
    pub activity: Activity,
    pub status: watch::Receiver<ConnectionStatus>,
    pub to_worker: mpsc::UnboundedSender<Outgoing>,
}

pub struct Service<U> {
    updater: Arc<U>,
    record: RecordFile,
    inputs: mpsc::UnboundedReceiver<Input>,
    running: watch::Receiver<Running>,
    status: watch::Receiver<ConnectionStatus>,
    to_worker: mpsc::UnboundedSender<Outgoing>,
    view: watch::Sender<UpdateView>,

    worker: Worker,
    last_run_seen: Instant,
    /// The latest question to the worker on this connection, until it is taken back.
    asked: Option<Question>,
    last_question: u64,

    next_check: Instant,
    retry: Duration,
    /// This version is only installed on the user's click.
    failed_version: Option<String>,
    /// What the user asked for and the service hasn't acted on yet.
    wants_check: bool,
    wants_install: bool,
    wants_runs: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Worker {
    Offline { since: Instant },
    Online { can_pause: bool },
}

/// A `pause` the worker was sent.
#[derive(Debug, Clone, Copy)]
struct Question {
    id: u64,
    at: Instant,
    only_if_idle: bool,
    answer: Option<PauseState>,
}

impl Question {
    fn is_due_again(&self, only_if_idle: bool, now: Instant) -> bool {
        let interval = if self.answer.is_some() {
            ASK_INTERVAL
        } else {
            ANSWER_TIMEOUT
        };
        self.only_if_idle != only_if_idle || now >= self.at + interval
    }
}

/// How waiting for the right moment ended.
enum Moment {
    Now,
    /// The user changed their mind, or the runs took too long.
    Later,
}

impl<U: Updater> Service<U> {
    /// The service, and the handle the rest of the app talks to it with.
    pub fn new(updater: Arc<U>, setup: Setup) -> (Updates, Self) {
        let (inputs, input_receiver) = mpsc::unbounded_channel();
        let (view, view_receiver) = watch::channel(UpdateView {
            current_version: setup.current_version,
            automatic: setup.automatic,
            by_hand: updater.place() == Place::ByHand,
            updated: setup.last.updated,
            phase: Phase::NotChecked,
            offer: None,
            problem: setup.last.failed_version.as_deref().map(not_started),
        });
        if let Some(version) = &setup.last.failed_version {
            app_log::warn(format_args!(
                "update: {version} was installed but didn't start"
            ));
        }
        let now = Instant::now();
        let service = Self {
            updater,
            record: setup.record,
            inputs: input_receiver,
            running: setup.activity.watch(),
            status: setup.status,
            to_worker: setup.to_worker,
            view,
            worker: Worker::Offline { since: now },
            last_run_seen: now,
            asked: None,
            last_question: 0,
            next_check: now + FIRST_CHECK_DELAY,
            retry: FIRST_RETRY,
            failed_version: setup.last.failed_version,
            wants_check: false,
            wants_install: false,
            wants_runs: false,
        };
        let updates = Updates {
            inputs: Some(inputs),
            view: view_receiver,
        };
        (updates, service)
    }

    /// Runs for as long as the app does.
    pub async fn run(mut self) {
        loop {
            while !self.is_check_due() {
                self.news(self.next_check).await;
            }
            if let Some(offer) = self.check().await {
                self.bring(offer).await;
            }
        }
    }

    fn is_check_due(&self) -> bool {
        self.wants_check || Instant::now() >= self.next_check
    }

    async fn check(&mut self) -> Option<Offer> {
        self.wants_check = false;
        self.show(Phase::Checking);
        let updater = self.updater.clone();
        match self.during(async move { updater.check().await }).await {
            Ok(offer) => {
                self.next_check = Instant::now() + CHECK_INTERVAL;
                self.clear_problem(ProblemKind::Check);
                let phase = if offer.is_some() {
                    // Replaced before anyone sees it, unless the user has to decide.
                    Phase::Available {
                        place: self.updater.place(),
                    }
                } else {
                    self.retry = FIRST_RETRY;
                    Phase::UpToDate
                };
                self.view.send_modify(|view| {
                    view.offer.clone_from(&offer);
                    view.phase = phase;
                });
                offer
            }
            Err(detail) => {
                self.check_again_soon();
                self.report(ProblemKind::Check, detail);
                self.view.send_modify(|view| {
                    view.offer = None;
                    view.phase = Phase::NotChecked;
                });
                None
            }
        }
    }

    /// Installs `offer` when the time has come. Returns when it is time to look for a newer one.
    async fn bring(&mut self, offer: Offer) {
        self.wants_install = false;
        let mut downloaded = false;
        // After a failure, only the user or the next check starts another attempt.
        let mut failed = false;
        loop {
            if failed || !self.may_go_on(&offer) {
                self.wants_install = false;
                self.show(Phase::Available {
                    place: self.updater.place(),
                });
                if self.is_check_due() {
                    return;
                }
                self.news(self.next_check.min(Instant::now() + LOOK_INTERVAL))
                    .await;
                failed = failed && !self.wants_install;
                continue;
            }
            if !downloaded {
                downloaded = self.download().await;
                failed = !downloaded;
                continue;
            }
            match self.moment(|service| service.may_go_on(&offer)).await {
                Moment::Now => {
                    self.install(&offer).await;
                    failed = true;
                }
                Moment::Later => self.wants_install = false,
            }
        }
    }

    /// Whether to work on `offer` now: because the user asked, or by itself.
    fn may_go_on(&self, offer: &Offer) -> bool {
        match self.updater.place() {
            Place::ReadOnly | Place::ByHand => false,
            Place::NeedsPermission => self.wants_install,
            Place::Replaceable => {
                let failed_before = self.failed_version.as_ref() == Some(&offer.version);
                self.wants_install || (self.view.borrow().automatic && !failed_before)
            }
        }
    }

    async fn download(&mut self) -> bool {
        self.show(Phase::Downloading);
        let updater = self.updater.clone();
        match self.during(async move { updater.download().await }).await {
            Ok(()) => {
                self.retry = FIRST_RETRY;
                self.view.send_modify(|view| view.problem = None);
                return true;
            }
            Err(DownloadError::Failed(detail)) => {
                self.check_again_soon();
                self.report(ProblemKind::Download, detail);
            }
            // Downloading it again right away would bring the same.
            Err(DownloadError::Refused(detail)) => self.report(ProblemKind::Refused, detail),
        }
        false
    }

    /// Waits until a restart takes nothing away from anyone, for as long as `may_go_on`.
    async fn moment(&mut self, may_go_on: impl Fn(&Self) -> bool) -> Moment {
        self.wants_runs = false;
        let mut drain_from = Instant::now() + MAX_WAIT;
        loop {
            let now = Instant::now();
            if self.wants_install {
                drain_from = drain_from.min(now);
            }
            let draining = now >= drain_from;
            if self.wants_runs || now >= drain_from + MAX_DRAIN || !may_go_on(self) {
                self.take_runs();
                return Moment::Later;
            }
            if self.is_free(draining) {
                return Moment::Now;
            }
            self.show(self.waiting_phase(draining));
            self.hold_back_runs(draining);
            self.news(now + LOOK_INTERVAL.min(ANSWER_TIMEOUT)).await;
        }
    }

    fn waiting_phase(&self, draining: bool) -> Phase {
        let old_worker = matches!(self.worker, Worker::Online { can_pause: false });
        if !draining || old_worker {
            return Phase::Waiting { old_worker };
        }
        Phase::Finishing {
            jobs: self.running.borrow().jobs,
            open_runs: self.answer().map(|answer| answer.open_runs),
        }
    }

    /// Whether nothing here is unfinished, and the worker has nothing to come.
    fn is_free(&self, draining: bool) -> bool {
        self.is_idle_here() && (draining || self.is_window_unused()) && self.is_worker_done()
    }

    fn is_idle_here(&self) -> bool {
        let mut running = *self.running.borrow();
        if self.is_handed_over() {
            // The worker has given these jobs to GitHub and no longer waits for their results.
            running.reports = 0;
        }
        running.is_idle()
    }

    fn is_window_unused(&self) -> bool {
        self.updater.window().unused_for >= WINDOW_UNUSED
    }

    fn is_worker_done(&self) -> bool {
        match self.worker {
            Worker::Offline { .. } => self.is_handed_over(),
            Worker::Online { can_pause: false } => {
                self.last_run_seen.elapsed() >= QUIET_WITH_OLD_WORKER
            }
            Worker::Online { can_pause: true } => self.asked.is_some_and(|question| {
                question.at.elapsed() < ANSWER_COUNTS_FOR
                    && question
                        .answer
                        .is_some_and(|answer| answer.paused && answer.open_runs == 0)
            }),
        }
    }

    fn is_handed_over(&self) -> bool {
        matches!(self.worker, Worker::Offline { since } if since.elapsed() >= HANDED_OVER_AFTER)
    }

    fn answer(&self) -> Option<PauseState> {
        self.asked.and_then(|question| question.answer)
    }

    /// Asks the worker to send no new runs: at once while `draining`, and otherwise only if it has
    /// none that is still open.
    fn hold_back_runs(&mut self, draining: bool) {
        if self.worker != (Worker::Online { can_pause: true }) {
            return;
        }
        let is_quiet_here = self.is_idle_here() && self.is_window_unused();
        if !draining && !is_quiet_here {
            // Work started here after the worker had paused.
            if self.answer().is_some_and(|answer| answer.paused) {
                self.take_runs();
            }
            return;
        }
        let only_if_idle = !draining;
        let now = Instant::now();
        if self
            .asked
            .is_some_and(|question| !question.is_due_again(only_if_idle, now))
        {
            return;
        }
        self.last_question += 1;
        let id = self.last_question;
        self.asked = Some(Question {
            id,
            at: now,
            only_if_idle,
            answer: None,
        });
        self.tell_worker(DeviceMessage::Pause { id, only_if_idle });
    }

    /// Ends a pause, also one the worker is still working on. Needed after a lost connection too:
    /// the pause ended with it, but one that wasn't sent yet goes out on the next connection.
    fn take_runs(&mut self) {
        if self.asked.take().is_some() {
            self.tell_worker(DeviceMessage::Resume);
        }
    }

    fn tell_worker(&self, message: DeviceMessage) {
        // The connection only ends with the app.
        let _ = self.to_worker.send(message.into());
    }

    /// Installs and restarts. Returns only if that fails. Nothing slow may come between the
    /// `moment` before this and `install`, which ends the app on Windows.
    async fn install(&mut self, offer: &Offer) {
        app_log::info(format_args!("update: installing {}", offer.version));
        self.show(Phase::Installing);
        let window_open = self.updater.window().open;
        let installed = match self.record.installing(&offer.version, window_open) {
            Ok(()) => {
                let updater = self.updater.clone();
                self.during(async move { updater.install().await }).await
            }
            Err(error) => Err(error.to_string()),
        };
        if let Err(detail) = installed {
            // If this can't be written either, the next start takes the update as not started.
            let _ = self.record.failed(&offer.version);
            self.failed_version = Some(offer.version.clone());
            self.wants_install = false;
            self.take_runs();
            self.report(ProblemKind::Install, detail);
            return;
        }
        self.moment_after_installing().await;
        self.show(Phase::Installing);
        self.updater.restart();
        // Nothing more to do in this version.
        std::future::pending::<()>().await;
    }

    /// Installing can take longer than a pause lasts, for example while macOS asks for a password,
    /// and the connection can come back meanwhile. So a run may have been approved since.
    async fn moment_after_installing(&mut self) {
        self.wants_install = true;
        while let Moment::Later = self.moment(|_| true).await {
            self.wants_install = false;
        }
    }

    /// Waits for `work` while still taking in what happens meanwhile.
    async fn during<T>(&mut self, work: impl Future<Output = T>) -> T {
        tokio::pin!(work);
        loop {
            tokio::select! {
                done = &mut work => return done,
                () = self.news(Instant::now() + HOUR) => {}
            }
        }
    }

    /// Waits until something happens, at most until `until`.
    async fn news(&mut self, until: Instant) {
        tokio::select! {
            Some(input) = self.inputs.recv() => self.take_in(input),
            Ok(()) = self.status.changed() => self.note_status(),
            Ok(()) = self.running.changed() => {}
            () = tokio::time::sleep_until(until) => {}
        }
    }

    fn take_in(&mut self, input: Input) {
        match input {
            Input::Request(Request::Check) => self.wants_check = true,
            Input::Request(Request::Install) => self.wants_install = true,
            Input::Request(Request::KeepTakingRuns) => self.wants_runs = true,
            Input::Request(Request::SetAutomatic(automatic)) => {
                self.view.send_modify(|view| view.automatic = automatic);
            }
            Input::Ready { can_pause } => {
                self.take_runs();
                self.worker = Worker::Online { can_pause };
                self.note_status();
            }
            Input::PauseState(state) => {
                if let Some(question) = self.asked.as_mut().filter(|asked| asked.id == state.id) {
                    question.answer = Some(state);
                }
            }
            Input::RunSeen => self.last_run_seen = Instant::now(),
        }
    }

    fn note_status(&mut self) {
        let offline = *self.status.borrow_and_update() == ConnectionStatus::Offline;
        if offline && !matches!(self.worker, Worker::Offline { .. }) {
            self.take_runs();
            self.worker = Worker::Offline {
                since: Instant::now(),
            };
        }
    }

    fn check_again_soon(&mut self) {
        self.next_check = Instant::now() + self.retry;
        self.retry = (self.retry * 2).min(CHECK_INTERVAL);
    }

    fn show(&self, phase: Phase) {
        self.view.send_if_modified(|view| {
            let changed = view.phase != phase;
            view.phase = phase;
            changed
        });
    }

    fn report(&self, kind: ProblemKind, detail: String) {
        app_log::warn(format_args!("update: {kind:?} problem, {detail}"));
        self.view
            .send_modify(|view| view.problem = Some(Problem { kind, detail }));
    }

    fn clear_problem(&self, kind: ProblemKind) {
        self.view.send_if_modified(|view| {
            let solved = view.problem.as_ref().is_some_and(|p| p.kind == kind);
            if solved {
                view.problem = None;
            }
            solved
        });
    }
}

fn not_started(version: &str) -> Problem {
    Problem {
        kind: ProblemKind::NotStarted,
        detail: version.to_string(),
    }
}
