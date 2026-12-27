//! One job in the history, and how GitHub's word and its container here change it.

use crate::connection::{JobAction, JobAssignment, JobDetails, JobOutcome, JobStatus};
use crate::redact;
use serde::{Deserialize, Serialize};

/// GitHub's words for a job that failed.
pub const FAILURE: &str = "failure";
pub const STARTUP_FAILURE: &str = "startup_failure";
pub const TIMED_OUT: &str = "timed_out";

/// How far a job got. There is no "succeeded" by itself: GitHub's runner exits with 0 even when
/// the job failed, so only GitHub can say it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "name", rename_all = "camelCase")]
pub enum JobState {
    /// It arrived. Its image and container are being made ready.
    Preparing,
    Running,
    /// `conclusion` is GitHub's result, or `None` while (or if) nobody has said it.
    Finished {
        conclusion: Option<String>,
    },
    /// Its runner never came up here, so the worker moves the run to GitHub.
    NotStarted {
        detail: String,
    },
}

/// A job that came to this machine. Times are in ms since 1970.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JobRecord {
    pub run_id: u64,
    pub job_id: u64,
    pub run_attempt: Option<u32>,
    pub repository: String,
    pub workflow: Option<String>,
    pub name: Option<String>,
    pub branch: Option<String>,
    pub commit: Option<String>,
    pub arrived_at: u64,
    pub started_at: Option<u64>,
    pub ended_at: Option<u64>,
    pub state: JobState,
    /// The app ended before the job did, so nobody here saw how it went on.
    #[serde(default)]
    pub interrupted: bool,
    /// Why the worker cancelled the job's run and started it again on GitHub, if it did.
    #[serde(default)]
    pub moved_because: Option<String>,
    /// The image that its container started in. `None` until then, and for a job from before the app
    /// noted it.
    #[serde(default)]
    pub image: Option<String>,
}

impl JobRecord {
    pub(super) fn new(job: &JobAssignment, now: u64) -> Self {
        let details = job.details.clone();
        Self {
            run_id: job.run_id,
            job_id: job.job_id,
            run_attempt: details.run_attempt,
            repository: job.repository.clone(),
            workflow: details.workflow,
            name: details.name,
            branch: details.branch,
            commit: details.commit,
            arrived_at: now,
            started_at: None,
            ended_at: None,
            state: JobState::Preparing,
            interrupted: false,
            moved_because: None,
            image: None,
        }
    }

    pub fn is_under_way(&self) -> bool {
        matches!(self.state, JobState::Preparing | JobState::Running)
    }

    /// What the page with the runs calls failed too (desktop/src/features/runs/job-history-texts.ts).
    /// A job that was cancelled or moved to GitHub hasn't failed.
    pub fn has_failed(&self) -> bool {
        let JobState::Finished {
            conclusion: Some(conclusion),
        } = &self.state
        else {
            return false;
        };
        [FAILURE, STARTUP_FAILURE, TIMED_OUT].contains(&conclusion.as_str())
    }

    /// The name that the user sees, also if GitHub didn't say one.
    pub fn shown_name(&self) -> String {
        let name = self.name.clone();
        name.unwrap_or_else(|| Self::name_without_record(self.job_id))
    }

    /// The name of a job that nothing else is known of.
    pub fn name_without_record(job_id: u64) -> String {
        format!("Job {job_id}")
    }

    /// Whether it is known how the job ended, which doesn't change any more.
    pub fn has_result(&self) -> bool {
        match &self.state {
            JobState::Finished { conclusion } => conclusion.is_some(),
            JobState::NotStarted { .. } => true,
            JobState::Preparing | JobState::Running => false,
        }
    }

    /// Takes over what GitHub says. Messages can overtake each other, or arrive twice.
    pub(super) fn follow(&mut self, status: &JobStatus, now: u64) {
        self.describe(&status.details);
        match status.action {
            JobAction::Queued => {}
            JobAction::InProgress if self.is_under_way() => {
                self.state = JobState::Running;
                self.started_at = status.started_at.or(self.started_at).or(Some(now));
            }
            JobAction::InProgress => self.started_at = self.started_at.or(status.started_at),
            JobAction::Completed => self.complete(status, now),
        }
    }

    fn complete(&mut self, status: &JobStatus, now: u64) {
        let known = match &self.state {
            // Cancelling is how the worker moves a job that couldn't start here.
            JobState::NotStarted { .. } => return,
            JobState::Finished { conclusion } => conclusion.clone(),
            JobState::Preparing | JobState::Running => None,
        };
        self.state = JobState::Finished {
            conclusion: status.conclusion.clone().or(known),
        };
        self.started_at = status.started_at.or(self.started_at);
        self.ended_at = status.completed_at.or(self.ended_at).or(Some(now));
    }

    /// Takes over how the job's container ended, unless GitHub was quicker.
    pub(super) fn container_ended(&mut self, outcome: JobOutcome, detail: &str, now: u64) {
        if !self.is_under_way() {
            return;
        }
        self.state = if outcome == JobOutcome::NotStarted {
            JobState::NotStarted {
                // An engine can repeat the runner's credential in its error.
                detail: redact::without_secrets(detail),
            }
        } else {
            JobState::Finished { conclusion: None }
        };
        self.ended_at = Some(now);
    }

    /// Nobody here follows the job any more. When and how it ended is up to GitHub to say.
    pub(super) fn interrupt(&mut self) {
        self.state = JobState::Finished { conclusion: None };
        self.interrupted = true;
    }

    /// Fills in what this message knows; one that waited on the worker comes without names.
    fn describe(&mut self, details: &JobDetails) {
        let JobDetails {
            run_attempt,
            name,
            workflow,
            branch,
            commit,
        } = details.clone();
        self.run_attempt = run_attempt.or(self.run_attempt);
        self.name = name.or(self.name.take());
        self.workflow = workflow.or(self.workflow.take());
        self.branch = branch.or(self.branch.take());
        self.commit = commit.or(self.commit.take());
    }
}
