//! A run that went to GitHub, although its workflow asks for this machine.

use super::record::{JobRecord, JobState};
use super::SavedHistory;
use crate::connection::RunRefusal;
use serde::{Deserialize, Serialize};

/// The reasons for a run that someone else started, or started again.
const SOMEONE_ELSES: [&str; 2] = ["actor_not_owner", "triggering_actor_not_owner"];

/// Nothing is known of its jobs or how it ended: the worker only passes on why it went there.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GithubRun {
    pub run_id: u64,
    pub run_attempt: Option<u32>,
    pub repository: String,
    /// Missing if someone else started the run, or it is from a fork.
    pub workflow_file: Option<String>,
    /// One of the reasons in docs/pick.md, or one that a newer worker knows.
    pub reason: String,
    /// In ms since 1970.
    pub refused_at: u64,
}

impl GithubRun {
    fn new(refusal: &RunRefusal, now: u64) -> Self {
        let refusal = refusal.clone();
        Self {
            run_id: refusal.run_id,
            run_attempt: refusal.run_attempt,
            repository: refusal.repository,
            workflow_file: refusal.workflow_file,
            reason: refusal.reason,
            refused_at: refusal.refused_at.unwrap_or(now),
        }
    }

    pub(super) fn is_someone_elses(&self) -> bool {
        SOMEONE_ELSES.contains(&self.reason.as_str())
    }

    fn is_same_attempt(&self, other: &Self) -> bool {
        (self.run_id, self.run_attempt) == (other.run_id, other.run_attempt)
    }
}

impl SavedHistory {
    /// Lists the run, unless a job of it is already here and can say why it went away.
    pub(super) fn went_to_github(&mut self, refusal: &RunRefusal, now: u64) {
        if self.explain_jobs(refusal) || self.is_known_move(refusal) {
            return;
        }
        let run = GithubRun::new(refusal, now);
        self.github_runs
            .retain(|known| !known.is_same_attempt(&run));
        self.github_runs.push(run);
        // One that waited on the worker can be older than the last one here.
        self.github_runs.sort_by_key(|run| run.refused_at);
    }

    /// Notes the reason on the jobs of the attempt that was moved. Returns whether there are any.
    fn explain_jobs(&mut self, refusal: &RunRefusal) -> bool {
        let Some(moved_from) = refusal.moved_from else {
            return false;
        };
        let mut is_explained = false;
        for job in self.jobs_of(refusal.run_id) {
            if job.run_attempt.is_none_or(|attempt| attempt == moved_from) {
                job.moved_because = Some(refusal.reason.clone());
                is_explained = true;
            }
        }
        is_explained
    }

    /// An older worker calls a run that it moved itself somebody else's.
    fn is_known_move(&mut self, refusal: &RunRefusal) -> bool {
        refusal.run_attempt.is_none()
            && self
                .jobs_of(refusal.run_id)
                .any(|job| matches!(job.state, JobState::NotStarted { .. }))
    }

    fn jobs_of(&mut self, run_id: u64) -> impl Iterator<Item = &mut JobRecord> {
        self.jobs.iter_mut().filter(move |job| job.run_id == run_id)
    }
}
