//! Which results of jobs the user is told about, and with which words. The app shell only shows
//! them.

use crate::history::{JobHistory, JobRecord, JobState};
use crate::settings::{NotifyWhen, Settings};

/// A result that is older when it gets here sends no notification. After days without a
/// connection, a whole pile of them can arrive at once, and the page with the runs has them all.
pub const RESULT_IS_NEWS_MS: u64 = 60 * 60 * 1000;

/// Has nothing from the job's log, because a notification can show on a locked screen.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct JobNotification {
    /// The job that a click opens.
    pub job_id: u64,
    pub title: String,
    pub body: String,
}

/// The notifications for the results that came since the last call.
pub fn due(history: &JobHistory, settings: &Settings, now: u64) -> Vec<JobNotification> {
    history
        .take_new_results()
        .iter()
        .filter(|job| is_news(job, now) && is_wanted(job, settings))
        .filter_map(notification)
        .collect()
}

fn is_news(job: &JobRecord, now: u64) -> bool {
    job.ended_at
        .is_none_or(|ended_at| now.saturating_sub(ended_at) < RESULT_IS_NEWS_MS)
}

fn is_wanted(job: &JobRecord, settings: &Settings) -> bool {
    match settings.notify_when(&job.repository) {
        NotifyWhen::Always => true,
        NotifyWhen::Failures => has_failed(&job.state),
        NotifyWhen::Never => false,
    }
}

const FAILURE: &str = "failure";
const STARTUP_FAILURE: &str = "startup_failure";
const TIMED_OUT: &str = "timed_out";

/// What the page with the runs calls failed too (desktop/src/job-history-texts.ts). A job that was
/// cancelled or moved to GitHub hasn't failed.
fn has_failed(state: &JobState) -> bool {
    let JobState::Finished {
        conclusion: Some(conclusion),
    } = state
    else {
        return false;
    };
    [FAILURE, STARTUP_FAILURE, TIMED_OUT].contains(&conclusion.as_str())
}

fn notification(job: &JobRecord) -> Option<JobNotification> {
    let ending = ending(job)?;
    let name = job
        .name
        .clone()
        .unwrap_or_else(|| format!("Job {}", job.job_id));
    Some(JobNotification {
        job_id: job.job_id,
        title: format!("{name} {ending}"),
        body: job.repository.clone(),
    })
}

fn ending(job: &JobRecord) -> Option<String> {
    let conclusion = match &job.state {
        JobState::NotStarted { .. } => return Some("didn't start here".into()),
        JobState::Finished { conclusion } => conclusion.as_deref()?,
        JobState::Preparing | JobState::Running => return None,
    };
    Some(match conclusion {
        FAILURE | STARTUP_FAILURE => "failed".into(),
        TIMED_OUT => "timed out".into(),
        "success" => "passed".into(),
        // Cancelling is how the worker takes a run away from this machine.
        "cancelled" if job.moved_because.is_some() => "moved to GitHub".into(),
        "cancelled" => "was cancelled".into(),
        other => format!("ended: {}", other.replace('_', " ")),
    })
}
