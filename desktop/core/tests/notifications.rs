//! Which results of jobs lead to a notification, from the worker's message to the words.

use backyard_core::connection::{
    JobAction, JobAssignment, JobDetails, JobOutcome, JobStatus, RunRefusal, WorkerEvent,
};
use backyard_core::history::JobHistory;
use backyard_core::notifications::{self, JobNotification, RESULT_IS_NEWS_MS};
use backyard_core::settings::{NotifyWhen, Settings};

const NOW: u64 = 1_798_106_400_000;
const REPOSITORY: &str = "octo/repo";

struct Machine {
    dir: tempfile::TempDir,
    history: JobHistory,
    settings: Settings,
}

impl Machine {
    /// A machine that is running these jobs.
    fn running(jobs: &[u64]) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let history = JobHistory::load(dir.path().join("jobs.json"), NOW);
        for job_id in jobs {
            history.on_event(&WorkerEvent::Job(assignment(*job_id)), NOW);
        }
        Self {
            dir,
            history,
            settings: Settings::default(),
        }
    }

    /// The app ended and starts again.
    fn restart(self) -> Self {
        let history = JobHistory::load(self.dir.path().join("jobs.json"), NOW);
        Self { history, ..self }
    }

    fn runner_exits(&self, job_id: u64) {
        let detail = "runner exited with 0";
        self.history
            .job_ended(job_id, JobOutcome::Succeeded, detail, NOW);
    }

    fn never_starts(&self, job_id: u64) {
        let detail = "could not pull node:22";
        self.history
            .job_ended(job_id, JobOutcome::NotStarted, detail, NOW);
    }

    fn github_says(&self, job_id: u64, conclusion: &str) {
        self.receive(result(job_id, Some(conclusion)));
    }

    fn receive(&self, status: JobStatus) {
        self.history.on_event(&WorkerEvent::JobStatus(status), NOW);
    }

    fn went_to_github(&self, refusal: RunRefusal) {
        self.history
            .on_event(&WorkerEvent::RunRefused(refusal), NOW);
    }

    fn due(&self) -> Vec<JobNotification> {
        notifications::due(&self.history, &self.settings, NOW)
    }

    fn titles(&self) -> Vec<String> {
        self.due().into_iter().map(|due| due.title).collect()
    }
}

fn assignment(job_id: u64) -> JobAssignment {
    JobAssignment {
        run_id: 1,
        job_id,
        repository: REPOSITORY.into(),
        triggering_actor: Some("octocat".into()),
        labels: vec![],
        image: None,
        jit_config: None,
        details: JobDetails {
            name: Some("test".into()),
            ..JobDetails::default()
        },
    }
}

fn result(job_id: u64, conclusion: Option<&str>) -> JobStatus {
    JobStatus {
        run_id: 1,
        job_id,
        action: JobAction::Completed,
        conclusion: conclusion.map(Into::into),
        started_at: None,
        completed_at: Some(NOW),
        delivery: None,
        details: JobDetails::default(),
    }
}

fn refusal(run_id: u64) -> RunRefusal {
    RunRefusal {
        run_id,
        repository: REPOSITORY.into(),
        reason: "device_offline".into(),
        run_attempt: Some(1),
        refused_at: Some(NOW),
        ..RunRefusal::default()
    }
}

/// The run of the jobs here, which the worker started again on GitHub.
fn moved() -> RunRefusal {
    RunRefusal {
        reason: "device_lost".into(),
        run_attempt: Some(2),
        moved_from: Some(1),
        ..refusal(1)
    }
}

#[test]
fn a_failed_job_sends_a_notification_with_its_name_and_repository() {
    let machine = Machine::running(&[10]);
    assert_eq!(machine.due(), []);

    machine.github_says(10, "failure");

    assert_eq!(
        machine.due(),
        [JobNotification {
            job_id: 10,
            title: "test failed".into(),
            body: REPOSITORY.into(),
        }]
    );
}

#[test]
fn a_result_that_comes_twice_sends_one_notification() {
    let machine = Machine::running(&[10]);

    machine.github_says(10, "failure");
    machine.github_says(10, "failure");
    assert_eq!(machine.due().len(), 1);

    machine.github_says(10, "failure");
    assert_eq!(machine.due(), []);
}

#[test]
fn the_runner_may_exit_before_or_after_the_result() {
    for result_comes_first in [true, false] {
        let machine = Machine::running(&[10]);

        if result_comes_first {
            machine.github_says(10, "failure");
            machine.runner_exits(10);
        } else {
            machine.runner_exits(10);
            assert_eq!(machine.due(), []);
            machine.github_says(10, "failure");
        }

        assert_eq!(machine.due().len(), 1);
    }
}

#[test]
fn a_restart_neither_repeats_nor_loses_a_notification() {
    let machine = Machine::running(&[10, 11]);
    machine.github_says(10, "failure");
    assert_eq!(machine.due().len(), 1);

    let machine = machine.restart();
    assert_eq!(machine.due(), []);
    // The worker sends again what it kept for this machine.
    machine.github_says(10, "failure");
    machine.github_says(11, "failure");

    let jobs: Vec<_> = machine.due().iter().map(|due| due.job_id).collect();
    assert_eq!(jobs, [11]);
}

#[test]
fn every_job_that_failed_sends_its_own() {
    let machine = Machine::running(&[10, 11]);

    machine.github_says(10, "failure");
    machine.github_says(11, "failure");

    assert_eq!(machine.due().len(), 2);
}

#[test]
fn says_what_became_of_a_job_that_counts_as_failed() {
    for (conclusion, title) in [
        ("failure", "test failed"),
        ("startup_failure", "test failed"),
        ("timed_out", "test timed out"),
    ] {
        let machine = Machine::running(&[10]);
        machine.github_says(10, conclusion);
        assert_eq!(machine.titles(), [title]);
    }
}

#[test]
fn only_failures_send_one_unless_the_user_wants_more() {
    for conclusion in ["success", "cancelled", "skipped"] {
        let machine = Machine::running(&[10]);
        machine.github_says(10, conclusion);
        assert_eq!(machine.titles(), [] as [&str; 0], "{conclusion}");
    }
}

#[test]
fn a_job_that_moved_to_github_hasnt_failed() {
    let machine = Machine::running(&[10]);

    machine.never_starts(10);

    assert_eq!(machine.due(), []);
}

#[test]
fn a_job_without_a_known_result_sends_none() {
    let machine = Machine::running(&[10]);

    machine.receive(result(10, None));
    machine.runner_exits(10);

    assert_eq!(machine.due(), []);
}

#[test]
fn a_job_whose_name_the_worker_doesnt_know_goes_by_its_number() {
    let machine = Machine::running(&[]);
    let nameless = JobAssignment {
        details: JobDetails::default(),
        ..assignment(10)
    };
    machine.history.on_event(&WorkerEvent::Job(nameless), NOW);

    machine.github_says(10, "failure");

    assert_eq!(machine.titles(), ["Job 10 failed"]);
}

#[test]
fn a_repository_that_is_switched_off_sends_none() {
    let mut machine = Machine::running(&[10, 11]);
    machine
        .settings
        .set_notifications(REPOSITORY, NotifyWhen::Never);
    machine.github_says(10, "failure");
    assert_eq!(machine.due(), []);

    machine
        .settings
        .set_notifications("octo/other", NotifyWhen::Never);
    machine
        .settings
        .set_notifications(REPOSITORY, NotifyWhen::Failures);
    machine.github_says(11, "failure");
    assert_eq!(machine.due().len(), 1);
}

#[test]
fn a_repository_stays_switched_off_when_its_name_changes_case() {
    let mut machine = Machine::running(&[10]);
    machine
        .settings
        .set_notifications("Octo/Repo", NotifyWhen::Never);

    machine.github_says(10, "failure");

    assert_eq!(machine.due(), []);
}

#[test]
fn tells_how_every_job_ended_if_the_user_wants_that() {
    for (conclusion, title) in [
        ("success", "test passed"),
        ("failure", "test failed"),
        ("timed_out", "test timed out"),
        ("cancelled", "test was cancelled"),
        ("action_required", "test ended: action required"),
    ] {
        let mut machine = Machine::running(&[10]);
        machine
            .settings
            .set_notifications(REPOSITORY, NotifyWhen::Always);
        machine.github_says(10, conclusion);
        assert_eq!(machine.titles(), [title]);
    }
}

#[test]
fn tells_once_that_a_job_didnt_start_here_if_the_user_wants_that() {
    let mut machine = Machine::running(&[10]);
    machine
        .settings
        .set_notifications(REPOSITORY, NotifyWhen::Always);

    machine.never_starts(10);
    // The worker cancels the run to move it to GitHub.
    machine.github_says(10, "cancelled");

    // Not why: the reason can have text from the engine.
    assert_eq!(
        machine.due(),
        [JobNotification {
            job_id: 10,
            title: "test didn't start here".into(),
            body: REPOSITORY.into(),
        }]
    );
}

#[test]
fn old_results_that_arrive_late_send_none() {
    let machine = Machine::running(&[10, 11]);

    for (job_id, age) in [(10, RESULT_IS_NEWS_MS), (11, RESULT_IS_NEWS_MS - 1)] {
        machine.receive(JobStatus {
            completed_at: Some(NOW - age),
            ..result(job_id, Some("failure"))
        });
    }

    let jobs: Vec<_> = machine.due().iter().map(|due| due.job_id).collect();
    assert_eq!(jobs, [11]);
}

#[test]
fn runs_that_went_to_github_send_none() {
    // As many as the worker can keep for a machine that was off.
    const KEPT_BY_THE_WORKER: u64 = 150;
    let mut machine = Machine::running(&[10]);
    machine
        .settings
        .set_notifications(REPOSITORY, NotifyWhen::Always);

    for run_id in 2..2 + KEPT_BY_THE_WORKER {
        machine.went_to_github(refusal(run_id));
    }
    assert_eq!(machine.due(), []);

    machine.github_says(10, "failure");
    assert_eq!(machine.titles(), ["test failed"]);
}

#[test]
fn a_job_that_was_cancelled_to_move_it_hasnt_failed() {
    let machine = Machine::running(&[10]);

    machine.github_says(10, "cancelled");
    machine.went_to_github(moved());

    assert_eq!(machine.due(), []);
}

#[test]
fn tells_once_that_a_job_was_moved_if_the_user_wants_that() {
    let mut machine = Machine::running(&[10]);
    machine
        .settings
        .set_notifications(REPOSITORY, NotifyWhen::Always);

    machine.went_to_github(moved());
    assert_eq!(machine.due(), []);
    machine.github_says(10, "cancelled");

    assert_eq!(machine.titles(), ["test moved to GitHub"]);
    assert_eq!(machine.due(), []);
}

#[test]
fn why_a_job_was_cancelled_can_come_too_late_for_its_notification() {
    let mut machine = Machine::running(&[10]);
    machine
        .settings
        .set_notifications(REPOSITORY, NotifyWhen::Always);

    machine.github_says(10, "cancelled");
    assert_eq!(machine.titles(), ["test was cancelled"]);
    machine.went_to_github(moved());

    assert_eq!(machine.due(), []);
}

#[test]
fn a_job_that_failed_before_its_run_was_moved_still_counts_as_failed() {
    let machine = Machine::running(&[10]);

    machine.went_to_github(moved());
    machine.github_says(10, "failure");

    assert_eq!(machine.titles(), ["test failed"]);
}
