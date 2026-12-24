//! What the app's log says about jobs, the connection and the engine. All in one place, so that
//! the same things are always called the same.

use crate::app_log::{self, Level};
use crate::claude::Failure;
use crate::connection::{JobAction, JobOutcome, WorkerEvent};
use crate::engine::{EngineHealth, EngineStatus};
use crate::pull_request::PullRequestRefusal;
use std::fmt::Display;

const CONNECTION: &str = "connection";
const ENGINE: &str = "engine";
const NOTIFICATIONS: &str = "notifications";

/// Logs what the worker said. The event of a job also holds its credential, so it is never logged
/// as a whole.
pub fn worker_event(event: &WorkerEvent) {
    match event {
        WorkerEvent::Ready { features } => app_log::changed(
            Level::Info,
            CONNECTION,
            format_args!(
                "connection: online, the worker can do {}",
                features.join(", ")
            ),
        ),
        WorkerEvent::Prepare(approval) => app_log::info(format_args!(
            "run {} of repository {}: approved, asks for {}",
            approval.run_id,
            approval.repository,
            approval.image.as_deref().unwrap_or("no image")
        )),
        WorkerEvent::RunRefused(refusal) => app_log::info(format_args!(
            "run {} of repository {}: goes to GitHub, {}",
            refusal.run_id, refusal.repository, refusal.reason
        )),
        WorkerEvent::Job(job) => app_log::info(format_args!(
            "{}: arrived for repository {}",
            job_name(job.run_id, job.job_id),
            job.repository
        )),
        WorkerEvent::JobStatus(status) if status.action == JobAction::Completed => {
            app_log::info(format_args!(
                "{}: GitHub says {}",
                job_name(status.run_id, status.job_id),
                status.conclusion.as_deref().unwrap_or("it is over")
            ));
        }
        WorkerEvent::JobStatus(_) | WorkerEvent::PauseState(_) => {}
    }
}

/// Logs that a job starts, and in which image.
pub fn job_starts(run_id: u64, job_id: u64, image: &str) {
    let job = job_name(run_id, job_id);
    app_log::info(format_args!("{job}: starts in {image}"));
}

/// Logs how a job's container ended.
pub fn job_ended(run_id: u64, job_id: u64, outcome: JobOutcome, detail: &str) {
    let job = job_name(run_id, job_id);
    match outcome {
        JobOutcome::Succeeded => app_log::info(format_args!("{job}: succeeded, {detail}")),
        JobOutcome::Failed => app_log::warn(format_args!("{job}: failed, {detail}")),
        JobOutcome::NotStarted => app_log::error(format_args!("{job}: not started, {detail}")),
    }
}

/// Logs that the system didn't take the notification of a job.
pub fn notification_failed(job_id: u64, error: impl Display) {
    app_log::warn(format_args!("notification of job {job_id}: {error}"));
}

/// Logs why there are no notifications at all, which comes up again with every job.
pub fn notifications_off(reason: impl Display) {
    app_log::changed(
        Level::Warn,
        NOTIFICATIONS,
        format_args!("notifications: {reason}"),
    );
}

fn job_name(run_id: u64, job_id: u64) -> String {
    format!("job {job_id} of run {run_id}")
}

/// Logs why a connection ended. `Ok` tells whether the device had been online. The app tries
/// again every minute, so the same reason isn't logged each time.
pub fn connection_ended(end: &Result<bool, impl Display>) {
    let log = |message: &dyn Display| {
        app_log::changed(
            Level::Warn,
            CONNECTION,
            format_args!("connection: {message}"),
        );
    };
    match end {
        Ok(true) => log(&"closed"),
        Ok(false) => log(&"closed before the device was online"),
        Err(error) => log(error),
    }
}

/// Logs which engine is used, and whether it answers.
pub fn engine_status(status: &EngineStatus) {
    let socket = status.socket.as_deref();
    let (level, message) = match &status.health {
        EngineHealth::Healthy {
            product,
            version,
            api_version,
        } => {
            let socket = socket.unwrap_or_default();
            let message = format!("{product} {version} (API {api_version}) at {socket}");
            (Level::Info, message)
        }
        EngineHealth::Unreachable { error } => {
            let place = socket.map(|socket| format!("not reachable at {socket}: "));
            let message = format!("{}{error}", place.unwrap_or_default());
            (Level::Warn, message)
        }
    };
    app_log::changed(level, ENGINE, format_args!("engine: {message}"));
}

/// Logs why Claude Code gave no proposal. The window shows this, but the command didn't fail.
pub fn claude_failed(failure: &Failure) {
    if *failure != Failure::Cancelled {
        app_log::warn(format_args!("claude: no proposal, {failure:?}"));
    }
}

/// Logs why there is no pull request, which is an answer to the window as well.
pub fn pull_request_refused(refusal: &PullRequestRefusal) {
    let detail = refusal.detail.iter().map(|detail| format!(", {detail}"));
    let branch = refusal.left_branch.iter();
    let branch = branch.map(|branch| format!(", left the branch {branch}"));
    let more: String = detail.chain(branch).collect();
    app_log::warn(format_args!("pull request: {:?}{more}", refusal.reason));
}

/// Logs an error that the window shows. Some of what the window asks for fails again and again,
/// for example while no engine runs.
pub fn command_failed(command: &str, error: &str) {
    app_log::changed(
        Level::Warn,
        command,
        format_args!("{command} failed: {error}"),
    );
}
