//! What happened to the runs of the linked repositories since the app started: approved for this
//! device, sent to GitHub, or how far their jobs got here. Kept in memory only.

use crate::connection::{JobAction, JobAssignment, JobOutcome, JobStatus, RunApproval, RunRefusal};
use crate::redact;
use serde::Serialize;
use std::collections::{BTreeMap, VecDeque};

/// Enough to find the runs one push starts; the job history is a different thing (`crate::history`).
const MAX_RUNS: usize = 20;

/// The conclusion of a job that did what it should.
const SUCCESS: &str = "success";

/// What became of a run, as far as this device can tell.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "name", rename_all = "camelCase")]
pub enum RunState {
    /// `pick` chose this device; no job has arrived yet.
    Approved,
    /// A job arrived. Its image and container are being made ready.
    Preparing,
    Running,
    /// The jobs ended. `conclusion` is GitHub's result, once and if the worker passes it on.
    Finished {
        conclusion: Option<String>,
    },
    /// `pick` sent the run to GitHub.
    Refused {
        reason: String,
    },
    /// It was meant to run here, but didn't start, so the worker moves it to GitHub.
    HandedBack {
        detail: Option<String>,
    },
}

/// The part of a run that the app shows.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RunView {
    pub run_id: u64,
    pub repository: String,
    pub state: RunState,
    /// Whether at least one of its jobs really started on this device.
    pub ran_here: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum JobState {
    Preparing,
    Running,
    Finished { conclusion: Option<String> },
    NotStarted { detail: String },
}

struct Job {
    state: JobState,
    ran_here: bool,
}

struct Run {
    run_id: u64,
    repository: String,
    refusal: Option<String>,
    /// Went to GitHub after it had been approved for this device.
    handed_back: bool,
    jobs: BTreeMap<u64, Job>,
}

impl Run {
    fn new(run_id: u64, repository: &str) -> Self {
        Self {
            run_id,
            repository: repository.to_string(),
            refusal: None,
            handed_back: false,
            jobs: BTreeMap::new(),
        }
    }

    fn ran_here(&self) -> bool {
        self.jobs.values().any(|job| job.ran_here)
    }

    fn is_under_way(&self) -> bool {
        matches!(self.state(), RunState::Preparing | RunState::Running)
    }

    /// Whether nothing more has to be followed: it ended, or it is GitHub's now.
    fn is_over(&self) -> bool {
        !self.is_under_way() && self.state() != RunState::Approved
    }

    fn state(&self) -> RunState {
        if let Some(detail) = self.not_started() {
            return RunState::HandedBack {
                detail: Some(detail),
            };
        }
        if self.handed_back {
            return RunState::HandedBack { detail: None };
        }
        if let Some(reason) = &self.refusal {
            return RunState::Refused {
                reason: reason.clone(),
            };
        }
        self.progress()
    }

    fn not_started(&self) -> Option<String> {
        self.jobs.values().find_map(|job| match &job.state {
            JobState::NotStarted { detail } => Some(detail.clone()),
            _ => None,
        })
    }

    fn progress(&self) -> RunState {
        let has = |state: JobState| self.jobs.values().any(|job| job.state == state);
        if self.jobs.is_empty() {
            RunState::Approved
        } else if has(JobState::Running) {
            RunState::Running
        } else if has(JobState::Preparing) {
            RunState::Preparing
        } else {
            RunState::Finished {
                conclusion: self.conclusion(),
            }
        }
    }

    /// The first result that isn't a success, else what all jobs share. Unknown if any job's is.
    fn conclusion(&self) -> Option<String> {
        let results: Vec<_> = self
            .jobs
            .values()
            .filter_map(|job| match &job.state {
                JobState::Finished { conclusion } => Some(conclusion.as_deref()),
                _ => None,
            })
            .collect();
        let unsuccessful = results.iter().flatten().find(|result| **result != SUCCESS);
        match unsuccessful {
            Some(result) => Some(result.to_string()),
            None if results.contains(&None) => None,
            None => Some(SUCCESS.to_string()),
        }
    }

    fn view(&self) -> RunView {
        RunView {
            run_id: self.run_id,
            repository: self.repository.clone(),
            state: self.state(),
            ran_here: self.ran_here(),
        }
    }
}

/// Follows runs through the worker's messages and the results of the containers here.
#[derive(Default)]
pub struct RunTracker {
    /// Oldest first.
    runs: VecDeque<Run>,
}

impl RunTracker {
    pub fn approved(&mut self, approval: &RunApproval) {
        let under_way = self
            .find(approval.run_id)
            .is_some_and(|run| run.is_under_way());
        if !under_way {
            self.start_over(approval.run_id, &approval.repository);
        }
    }

    pub fn refused(&mut self, refusal: &RunRefusal) {
        let was_meant_for_here = self
            .find(refusal.run_id)
            .is_some_and(|run| run.refusal.is_none() && !run.ran_here());
        if was_meant_for_here {
            if let Some(run) = self.find(refusal.run_id) {
                run.handed_back = true;
            }
            return;
        }
        let run = self.start_over(refusal.run_id, &refusal.repository);
        run.refusal = Some(refusal.reason.clone());
    }

    pub fn job_arrived(&mut self, job: &JobAssignment) {
        // The approval may have been missed while the device reconnected.
        if self.find(job.run_id).is_none() {
            self.start_over(job.run_id, &job.repository);
        }
        if let Some(run) = self.find(job.run_id) {
            run.jobs.insert(
                job.job_id,
                Job {
                    state: JobState::Preparing,
                    ran_here: false,
                },
            );
        }
    }

    /// Takes over what GitHub says about a job that arrived here.
    pub fn job_status(&mut self, status: &JobStatus) {
        let Some(job) = self.find_job(status.run_id, status.job_id) else {
            return;
        };
        match status.action {
            JobAction::Queued => {}
            JobAction::InProgress => {
                job.ran_here = true;
                // Webhooks can overtake each other.
                if !matches!(job.state, JobState::Finished { .. }) {
                    job.state = JobState::Running;
                }
            }
            // Cancelling is how the worker moves a job that couldn't start here.
            JobAction::Completed if matches!(job.state, JobState::NotStarted { .. }) => {}
            JobAction::Completed => {
                job.state = JobState::Finished {
                    conclusion: status.conclusion.clone(),
                }
            }
        }
    }

    /// Takes over how the job's container ended.
    pub fn job_ended(&mut self, run_id: u64, job_id: u64, outcome: JobOutcome, detail: &str) {
        let Some(job) = self.find_job(run_id, job_id) else {
            return;
        };
        job.ran_here |= outcome == JobOutcome::Succeeded;
        if matches!(job.state, JobState::Finished { .. }) {
            return;
        }
        job.state = if job.ran_here {
            JobState::Finished { conclusion: None }
        } else {
            JobState::NotStarted {
                // An engine can repeat the runner's credential in its error.
                detail: redact::without_secrets(detail),
            }
        };
    }

    /// The newest run of a repository, preferring those meant for this device: one push can start
    /// several workflows, and one that went to GitHub mustn't hide one that came here.
    pub fn latest(&self, repository: &str) -> Option<RunView> {
        let newest_first = || {
            self.runs
                .iter()
                .rev()
                .filter(|run| run.repository.eq_ignore_ascii_case(repository))
        };
        newest_first()
            .find(|run| run.refusal.is_none())
            .or_else(|| newest_first().next())
            .map(Run::view)
    }

    pub fn any_ran_here(&self) -> bool {
        self.runs.iter().any(Run::ran_here)
    }

    /// Adds the run as the newest one, without what was known of an earlier attempt.
    fn start_over(&mut self, run_id: u64, repository: &str) -> &mut Run {
        self.runs.retain(|run| run.run_id != run_id);
        if self.runs.len() == MAX_RUNS {
            self.forget_one();
        }
        self.runs.push_back(Run::new(run_id, repository));
        self.runs.back_mut().expect("a run was just added")
    }

    /// The oldest run that is over makes room. Other people's runs can come in any number, and
    /// mustn't push out one whose job is still to come or runs here.
    fn forget_one(&mut self) {
        let oldest_over = self.runs.iter().position(Run::is_over);
        self.runs.remove(oldest_over.unwrap_or(0));
    }

    fn find(&mut self, run_id: u64) -> Option<&mut Run> {
        self.runs.iter_mut().find(|run| run.run_id == run_id)
    }

    fn find_job(&mut self, run_id: u64, job_id: u64) -> Option<&mut Job> {
        self.find(run_id)?.jobs.get_mut(&job_id)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::connection::JobDetails;

    const REPOSITORY: &str = "octo/repo";

    fn approval(run_id: u64) -> RunApproval {
        RunApproval {
            run_id,
            repository: REPOSITORY.into(),
            image: None,
        }
    }

    fn refusal(run_id: u64, reason: &str) -> RunRefusal {
        RunRefusal {
            run_id,
            repository: REPOSITORY.into(),
            reason: reason.into(),
            ..RunRefusal::default()
        }
    }

    fn assignment(run_id: u64, job_id: u64) -> JobAssignment {
        JobAssignment {
            run_id,
            job_id,
            repository: REPOSITORY.into(),
            triggering_actor: None,
            labels: vec![],
            image: None,
            jit_config: None,
            details: JobDetails::default(),
        }
    }

    fn status(run_id: u64, job_id: u64, action: JobAction, conclusion: Option<&str>) -> JobStatus {
        JobStatus {
            run_id,
            job_id,
            action,
            conclusion: conclusion.map(Into::into),
            started_at: None,
            completed_at: None,
            delivery: None,
            details: JobDetails::default(),
        }
    }

    fn state(tracker: &RunTracker) -> RunState {
        tracker.latest(REPOSITORY).expect("a run").state
    }

    fn finished(conclusion: Option<&str>) -> RunState {
        RunState::Finished {
            conclusion: conclusion.map(Into::into),
        }
    }

    #[test]
    fn follows_a_job_from_the_approval_to_its_result() {
        let mut tracker = RunTracker::default();
        assert_eq!(tracker.latest(REPOSITORY), None);

        tracker.approved(&approval(1));
        assert_eq!(state(&tracker), RunState::Approved);

        tracker.job_arrived(&assignment(1, 10));
        assert_eq!(state(&tracker), RunState::Preparing);
        assert!(!tracker.latest(REPOSITORY).unwrap().ran_here);

        tracker.job_status(&status(1, 10, JobAction::InProgress, None));
        assert_eq!(state(&tracker), RunState::Running);
        assert!(tracker.latest(REPOSITORY).unwrap().ran_here);

        // The runner exits with 0 even when the job failed, so it can't say how the job ended.
        tracker.job_ended(1, 10, JobOutcome::Succeeded, "runner exited with 0");
        assert_eq!(state(&tracker), finished(None));

        tracker.job_status(&status(1, 10, JobAction::Completed, Some("failure")));
        assert_eq!(state(&tracker), finished(Some("failure")));
    }

    #[test]
    fn keeps_the_result_that_came_before_the_runner_stopped() {
        let mut tracker = RunTracker::default();
        tracker.job_arrived(&assignment(1, 10));
        tracker.job_status(&status(1, 10, JobAction::InProgress, None));
        tracker.job_status(&status(1, 10, JobAction::Completed, Some("success")));

        tracker.job_ended(1, 10, JobOutcome::Succeeded, "runner exited with 0");

        assert_eq!(state(&tracker), finished(Some("success")));
    }

    #[test]
    fn notices_a_job_without_any_webhook() {
        let mut tracker = RunTracker::default();
        tracker.job_arrived(&assignment(1, 10));

        tracker.job_ended(1, 10, JobOutcome::Succeeded, "runner exited with 0");

        assert!(tracker.latest(REPOSITORY).unwrap().ran_here);
    }

    #[test]
    fn says_why_a_run_went_to_github() {
        let mut tracker = RunTracker::default();

        tracker.refused(&refusal(1, "fork_pull_request"));

        let run = tracker.latest(REPOSITORY).unwrap();
        assert_eq!(
            run.state,
            RunState::Refused {
                reason: "fork_pull_request".into()
            }
        );
        assert!(!run.ran_here);
    }

    #[test]
    fn a_job_that_could_not_start_here_goes_back_to_github() {
        let mut tracker = RunTracker::default();
        tracker.approved(&approval(1));
        tracker.job_arrived(&assignment(1, 10));
        let handed_back = RunState::HandedBack {
            detail: Some("could not pull the image".into()),
        };

        tracker.job_ended(1, 10, JobOutcome::NotStarted, "could not pull the image");
        assert_eq!(state(&tracker), handed_back);
        assert!(!tracker.latest(REPOSITORY).unwrap().ran_here);

        // The worker cancels the run before it moves it.
        tracker.job_status(&status(1, 10, JobAction::Completed, Some("cancelled")));
        assert_eq!(state(&tracker), handed_back);

        // The Backyard App re-runs the run, and `pick` refuses it as the App isn't the owner.
        tracker.refused(&refusal(1, "triggering_actor_not_owner"));
        assert_eq!(state(&tracker), handed_back);
    }

    #[test]
    fn a_reason_for_not_starting_never_has_a_secret() {
        let secret = "correct-horse/batteries";
        redact::remember(secret);
        let mut tracker = RunTracker::default();
        tracker.job_arrived(&assignment(1, 10));

        let detail = format!("bad request: {secret}");
        tracker.job_ended(1, 10, JobOutcome::NotStarted, &detail);

        let expected = RunState::HandedBack {
            detail: Some(format!("bad request: {}", redact::HIDDEN)),
        };
        assert_eq!(state(&tracker), expected);
    }

    #[test]
    fn a_runner_that_failed_before_its_job_started_did_not_run_it() {
        let mut tracker = RunTracker::default();
        tracker.job_arrived(&assignment(1, 10));

        tracker.job_ended(1, 10, JobOutcome::Failed, "runner exited with 1");

        let run = tracker.latest(REPOSITORY).unwrap();
        assert!(!run.ran_here);
        assert!(matches!(run.state, RunState::HandedBack { .. }));
    }

    #[test]
    fn an_approved_run_that_never_started_went_back_to_github() {
        let mut tracker = RunTracker::default();
        tracker.approved(&approval(1));

        tracker.refused(&refusal(1, "triggering_actor_not_owner"));

        assert_eq!(state(&tracker), RunState::HandedBack { detail: None });
    }

    #[test]
    fn a_re_run_starts_over() {
        let mut tracker = RunTracker::default();
        tracker.approved(&approval(1));
        tracker.job_arrived(&assignment(1, 10));
        tracker.job_ended(1, 10, JobOutcome::NotStarted, "no image");

        tracker.approved(&approval(1));

        assert_eq!(state(&tracker), RunState::Approved);
    }

    #[test]
    fn a_second_approval_of_a_run_keeps_its_jobs() {
        // A workflow can ask more than once, for example with an image per job.
        let mut tracker = RunTracker::default();
        tracker.approved(&approval(1));
        tracker.job_arrived(&assignment(1, 10));

        tracker.approved(&approval(1));

        assert_eq!(state(&tracker), RunState::Preparing);
    }

    #[test]
    fn a_run_with_several_jobs_is_as_far_as_its_busiest_one() {
        let mut tracker = RunTracker::default();
        for job in [10, 11, 12] {
            tracker.job_arrived(&assignment(1, job));
        }
        tracker.job_status(&status(1, 10, JobAction::Completed, Some("failure")));
        assert_eq!(state(&tracker), RunState::Preparing);
        tracker.job_status(&status(1, 11, JobAction::InProgress, None));
        assert_eq!(state(&tracker), RunState::Running);

        for job in [11, 12] {
            tracker.job_status(&status(1, job, JobAction::Completed, Some("success")));
        }
        assert_eq!(state(&tracker), finished(Some("failure")));
    }

    #[test]
    fn a_job_cancelled_before_it_started_did_not_run_here() {
        let mut tracker = RunTracker::default();
        tracker.job_arrived(&assignment(1, 10));

        tracker.job_status(&status(1, 10, JobAction::Completed, Some("cancelled")));

        let run = tracker.latest(REPOSITORY).unwrap();
        assert_eq!(run.state, finished(Some("cancelled")));
        assert!(!run.ran_here);
    }

    #[test]
    fn ignores_the_status_of_jobs_it_was_not_given() {
        // Webhooks also name jobs of an approved run that this device never got.
        let mut tracker = RunTracker::default();
        tracker.job_status(&status(9, 90, JobAction::InProgress, None));
        assert_eq!(tracker.latest(REPOSITORY), None);

        tracker.approved(&approval(1));
        tracker.job_status(&status(1, 10, JobAction::InProgress, None));
        assert_eq!(state(&tracker), RunState::Approved);
    }

    #[test]
    fn shows_the_run_that_came_here_when_another_went_to_github() {
        // One push can start several workflows.
        let mut tracker = RunTracker::default();
        tracker.approved(&approval(1));
        tracker.refused(&refusal(2, "actor_not_owner"));
        assert_eq!(tracker.latest(REPOSITORY).unwrap().run_id, 1);

        tracker.approved(&approval(3));
        assert_eq!(tracker.latest(REPOSITORY).unwrap().run_id, 3);
    }

    #[test]
    fn keeps_repositories_apart_and_ignores_the_case_of_their_names() {
        let mut tracker = RunTracker::default();
        tracker.approved(&approval(1));

        assert_eq!(tracker.latest("octo/other"), None);
        assert_eq!(tracker.latest("Octo/Repo").unwrap().run_id, 1);
    }

    #[test]
    fn forgets_the_oldest_runs() {
        let mut tracker = RunTracker::default();
        tracker.refused(&RunRefusal {
            repository: "octo/old".into(),
            ..refusal(1, "actor_not_owner")
        });
        for run in 2..=(MAX_RUNS as u64 + 1) {
            tracker.refused(&refusal(run, "actor_not_owner"));
        }

        assert_eq!(tracker.latest("octo/old"), None);
        assert!(tracker.latest(REPOSITORY).is_some());
    }

    #[test]
    fn keeps_a_run_that_is_not_over_while_others_go_to_github() {
        // In a busy repository, other people's runs ask all the time.
        let mut tracker = RunTracker::default();
        tracker.approved(&approval(1));
        tracker.approved(&approval(2));
        tracker.job_arrived(&assignment(2, 20));
        for run in 3..=(2 * MAX_RUNS as u64) {
            tracker.refused(&refusal(run, "actor_not_owner"));
        }

        tracker.job_arrived(&assignment(1, 10));
        tracker.job_status(&status(1, 10, JobAction::InProgress, None));
        tracker.job_ended(2, 20, JobOutcome::Succeeded, "runner exited with 0");

        assert!(tracker.any_ran_here());
        assert_eq!(state(&tracker), finished(None));
    }

    #[test]
    fn forgets_even_unfinished_runs_when_there_are_too_many() {
        let mut tracker = RunTracker::default();
        for run in 1..=(MAX_RUNS as u64 + 1) {
            tracker.approved(&approval(run));
        }

        assert_eq!(tracker.runs.len(), MAX_RUNS);
        assert!(tracker.find(1).is_none());
    }

    #[test]
    fn serializes_for_the_guide() {
        let mut tracker = RunTracker::default();
        tracker.refused(&refusal(1, "actor_not_owner"));

        assert_eq!(
            serde_json::to_value(tracker.latest(REPOSITORY)).unwrap(),
            serde_json::json!({
                "runId": 1,
                "repository": REPOSITORY,
                "state": { "name": "refused", "reason": "actor_not_owner" },
                "ranHere": false
            })
        );
    }
}
