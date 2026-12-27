use super::*;
use crate::connection::{JobAction, JobAssignment, JobDetails, JobStatus, RunRefusal};

const NOW: u64 = 1_798_106_400_000;
const MINUTE: u64 = 60_000;
const DAY: u64 = 24 * 60 * MINUTE;

struct Machine {
    dir: tempfile::TempDir,
    history: JobHistory,
}

impl Machine {
    fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let history = JobHistory::load(dir.path().join("jobs.json"), NOW);
        Self { dir, history }
    }

    fn file(&self) -> PathBuf {
        self.dir.path().join("jobs.json")
    }

    /// The app ended and starts again.
    fn restart(self, now: u64) -> Self {
        let history = JobHistory::load(self.file(), now);
        Self { history, ..self }
    }

    fn restart_with(self, saved: &SavedHistory) -> Self {
        json_file::write(&self.file(), saved).unwrap();
        self.restart(NOW)
    }

    fn job_arrives(&self, job_id: u64, now: u64) {
        let event = WorkerEvent::Job(assignment(job_id));
        assert_eq!(self.history.on_event(&event, now), None);
    }

    fn github_says(&self, status: JobStatus, now: u64) -> Option<DeviceMessage> {
        self.history.on_event(&WorkerEvent::JobStatus(status), now)
    }

    fn went_to_github(&self, refusal: RunRefusal, now: u64) -> Option<DeviceMessage> {
        self.history
            .on_event(&WorkerEvent::RunRefused(refusal), now)
    }

    fn github_runs(&self) -> Vec<GithubRun> {
        self.history.view(NOW).github_runs
    }

    fn runner_exits(&self, job_id: u64, now: u64) {
        let detail = "runner exited with 0";
        self.history
            .job_ended(job_id, JobOutcome::Succeeded, detail, now);
    }

    fn jobs(&self) -> Vec<JobRecord> {
        self.history.view(NOW).jobs
    }

    fn job(&self) -> JobRecord {
        let mut jobs = self.jobs();
        assert_eq!(jobs.len(), 1);
        jobs.remove(0)
    }
}

fn details() -> JobDetails {
    JobDetails {
        run_attempt: Some(2),
        name: Some("test".into()),
        workflow: Some("CI".into()),
        branch: Some("main".into()),
        commit: Some("0123abc".into()),
    }
}

fn assignment(job_id: u64) -> JobAssignment {
    JobAssignment {
        run_id: 1,
        job_id,
        repository: "octo/repo".into(),
        triggering_actor: Some("octocat".into()),
        labels: vec![],
        image: None,
        jit_config: Some("jit-secret".into()),
        details: details(),
    }
}

/// A message without anything that only a newer worker knows.
fn status(job_id: u64, action: JobAction) -> JobStatus {
    JobStatus {
        run_id: 1,
        job_id,
        action,
        conclusion: None,
        started_at: None,
        completed_at: None,
        delivery: None,
        details: JobDetails::default(),
    }
}

fn started(job_id: u64) -> JobStatus {
    JobStatus {
        started_at: Some(NOW + MINUTE),
        ..status(job_id, JobAction::InProgress)
    }
}

/// GitHub's result, as the worker keeps it for a device that is offline.
fn result(job_id: u64, conclusion: &str) -> JobStatus {
    JobStatus {
        conclusion: Some(conclusion.into()),
        started_at: Some(NOW + MINUTE),
        completed_at: Some(NOW + 3 * MINUTE),
        delivery: Some(format!("job:{job_id}")),
        ..status(job_id, JobAction::Completed)
    }
}

fn finished(conclusion: Option<&str>) -> JobState {
    JobState::Finished {
        conclusion: conclusion.map(Into::into),
    }
}

#[test]
fn records_a_job_from_its_arrival_to_its_end() {
    let machine = Machine::new();

    machine.job_arrives(10, NOW);
    assert_eq!(
        machine.job(),
        JobRecord {
            run_id: 1,
            job_id: 10,
            run_attempt: Some(2),
            repository: "octo/repo".into(),
            workflow: Some("CI".into()),
            name: Some("test".into()),
            branch: Some("main".into()),
            commit: Some("0123abc".into()),
            arrived_at: NOW,
            started_at: None,
            ended_at: None,
            state: JobState::Preparing,
            interrupted: false,
            moved_because: None,
            image: None,
        }
    );

    machine.github_says(started(10), NOW);
    assert_eq!(machine.job().state, JobState::Running);
    assert_eq!(machine.job().started_at, Some(NOW + MINUTE));

    machine.github_says(result(10, "success"), NOW);
    let job = machine.job();
    assert_eq!(job.state, finished(Some("success")));
    assert_eq!(job.ended_at, Some(NOW + 3 * MINUTE));
    assert_eq!(job.name.as_deref(), Some("test"));
}

#[test]
fn a_failed_job_is_failed_although_its_runner_exits_with_0() {
    for result_comes_first in [true, false] {
        let machine = Machine::new();
        machine.job_arrives(10, NOW);
        machine.github_says(started(10), NOW);

        if result_comes_first {
            machine.github_says(result(10, "failure"), NOW);
            machine.runner_exits(10, NOW + 9 * MINUTE);
        } else {
            machine.runner_exits(10, NOW + 9 * MINUTE);
            assert_eq!(machine.job().state, finished(None));
            machine.github_says(result(10, "failure"), NOW);
        }

        assert_eq!(machine.job().state, finished(Some("failure")));
        assert_eq!(machine.job().ended_at, Some(NOW + 3 * MINUTE));
    }
}

#[test]
fn never_guesses_a_result_that_an_older_worker_leaves_out() {
    let machine = Machine::new();
    machine.job_arrives(10, NOW);
    machine.github_says(status(10, JobAction::InProgress), NOW + MINUTE);
    machine.github_says(status(10, JobAction::Completed), NOW + 2 * MINUTE);
    machine.runner_exits(10, NOW + 3 * MINUTE);

    let job = machine.job();
    assert_eq!(job.state, finished(None));
    // Without GitHub's times, those of this machine have to do.
    assert_eq!(job.started_at, Some(NOW + MINUTE));
    assert_eq!(job.ended_at, Some(NOW + 2 * MINUTE));
}

#[test]
fn messages_that_come_twice_or_too_late_change_nothing() {
    let machine = Machine::new();
    machine.job_arrives(10, NOW);
    machine.github_says(result(10, "failure"), NOW);
    let ended = machine.job();

    machine.github_says(started(10), NOW + DAY);
    machine.github_says(result(10, "failure"), NOW + DAY);
    machine.github_says(status(10, JobAction::Completed), NOW + DAY);

    assert_eq!(machine.job(), ended);
}

#[test]
fn a_job_that_never_started_here_stays_that_way() {
    let machine = Machine::new();
    machine.job_arrives(10, NOW);
    let detail = "could not pull node:22";
    machine
        .history
        .job_ended(10, JobOutcome::NotStarted, detail, NOW);

    // The worker cancels the run to move it to GitHub.
    machine.github_says(result(10, "cancelled"), NOW);

    let not_started = JobState::NotStarted {
        detail: detail.into(),
    };
    assert_eq!(machine.job().state, not_started);
}

#[test]
fn a_job_cancelled_on_github_is_cancelled() {
    let machine = Machine::new();
    machine.job_arrives(10, NOW);
    machine.github_says(started(10), NOW);
    machine.github_says(result(10, "cancelled"), NOW);
    machine.runner_exits(10, NOW);

    assert_eq!(machine.job().state, finished(Some("cancelled")));
}

#[test]
fn leaves_out_jobs_that_never_came_here() {
    let machine = Machine::new();

    // The worker needn't keep its result all the same.
    let answer = machine.github_says(result(10, "success"), NOW);

    assert!(answer.is_some());
    assert_eq!(machine.jobs(), []);
}

#[test]
fn survives_a_restart_without_the_runners_credential() {
    let machine = Machine::new();
    machine.job_arrives(10, NOW);
    machine.github_says(result(10, "failure"), NOW);
    machine.job_arrives(11, NOW + 1);
    machine.github_says(result(11, "success"), NOW);
    let before = machine.jobs();

    let machine = machine.restart(NOW + DAY);

    assert_eq!(machine.jobs(), before);
    let ids: Vec<_> = before.iter().map(|job| job.job_id).collect();
    assert_eq!(ids, [11, 10]);
    let file = std::fs::read_to_string(machine.file()).unwrap();
    assert!(!file.contains("jit-secret"));
}

#[test]
fn a_job_doesnt_run_forever_when_the_app_quits() {
    let machine = Machine::new();
    machine.job_arrives(10, NOW);
    machine.github_says(started(10), NOW);

    let machine = machine.restart(NOW + DAY);

    let job = machine.job();
    assert_eq!(job.state, finished(None));
    assert!(job.interrupted);
    assert_eq!(job.ended_at, None);

    // The worker kept the result for this machine.
    let answer = machine.github_says(result(10, "cancelled"), NOW + DAY);
    let job = machine.job();
    assert_eq!(job.state, finished(Some("cancelled")));
    assert_eq!(job.ended_at, Some(NOW + 3 * MINUTE));
    assert_eq!(
        answer,
        Some(DeviceMessage::Received {
            delivery: "job:10".into()
        })
    );
}

#[test]
fn confirms_a_result_only_once_it_is_saved() {
    let machine = Machine::new();
    machine.job_arrives(10, NOW);
    // A folder in the place of the file, so that writing fails.
    std::fs::remove_file(machine.file()).unwrap();
    std::fs::create_dir(machine.file()).unwrap();

    assert_eq!(machine.github_says(result(10, "failure"), NOW), None);
    assert_eq!(machine.job().state, finished(Some("failure")));

    std::fs::remove_dir(machine.file()).unwrap();
    assert!(machine.github_says(result(10, "failure"), NOW).is_some());
    let machine = machine.restart(NOW);
    assert_eq!(machine.job().state, finished(Some("failure")));
}

#[test]
fn forgets_jobs_after_a_while_even_without_a_restart() {
    let machine = Machine::new();
    machine.job_arrives(10, NOW);
    machine.github_says(result(10, "success"), NOW);
    machine.job_arrives(11, NOW + DAY);
    machine.github_says(result(11, "success"), NOW + DAY);

    let end = NOW + KEPT_DAYS * DAY;
    assert_eq!(machine.history.view(end - 1).jobs.len(), 2);
    assert_eq!(machine.history.view(end).jobs.len(), 1);
    assert!(!std::fs::read_to_string(machine.file())
        .unwrap()
        .contains(r#""jobId": 10"#));
}

#[test]
fn never_forgets_a_job_that_is_still_running() {
    let machine = Machine::new();
    machine.job_arrives(10, NOW);
    machine.github_says(started(10), NOW);

    let jobs = machine.history.view(NOW + 2 * KEPT_DAYS * DAY).jobs;

    assert_eq!(jobs.len(), 1);
}

#[test]
fn keeps_a_limited_number_of_jobs() {
    let machine = Machine::new();
    machine.job_arrives(0, NOW);
    machine.github_says(result(0, "success"), NOW);
    let numbered = |job_id| JobRecord {
        job_id,
        ..machine.job()
    };
    let jobs = (1..=MAX_JOBS as u64).map(numbered).collect();
    let saved = SavedHistory {
        jobs,
        ..SavedHistory::default()
    };
    json_file::write(&machine.file(), &saved).unwrap();

    let machine = machine.restart(NOW);
    machine.job_arrives(9000, NOW);

    let jobs = machine.jobs();
    assert_eq!(jobs.len(), MAX_JOBS);
    assert_eq!(jobs.first().unwrap().job_id, 9000);
    assert_eq!(jobs.last().unwrap().job_id, 2);
}

#[test]
fn a_file_that_cant_be_read_is_kept_and_the_user_is_told() {
    let machine = Machine::new();
    std::fs::write(machine.file(), r#"{"jobs": [{"runId""#).unwrap();

    let machine = machine.restart(NOW);
    machine.job_arrives(10, NOW);

    assert_eq!(machine.jobs().len(), 1);
    assert!(machine.history.view(NOW).was_unreadable);
    let aside = machine.dir.path().join("jobs.unreadable.json");
    assert_eq!(
        std::fs::read_to_string(aside).unwrap(),
        r#"{"jobs": [{"runId""#
    );
    // The new history is fine.
    assert!(!machine.restart(NOW).history.view(NOW).was_unreadable);
}

#[test]
fn reads_a_file_with_only_the_fields_every_version_knows() {
    let machine = Machine::new();
    let file = r#"{"jobs":[{"runId":1,"jobId":10,"repository":"octo/repo","arrivedAt":1798106400000,"state":{"name":"finished","conclusion":"success"},"fromTheFuture":true}]}"#;
    std::fs::write(machine.file(), file).unwrap();

    let job = machine.restart(NOW).job();

    assert_eq!(job.state, finished(Some("success")));
    assert_eq!(job.name, None);
    assert_eq!(job.image, None);
}

#[test]
fn remembers_the_image_that_a_job_ran_in() {
    let machine = Machine::new();
    machine.job_arrives(10, NOW);
    assert_eq!(machine.job().image, None);

    machine.history.job_started(10, "node:22", NOW);
    machine.runner_exits(10, NOW + MINUTE);

    let job = machine.restart(NOW).job();
    assert_eq!(job.image.as_deref(), Some("node:22"));
}

/// A run of someone else, or one that found this machine offline.
fn refusal(run_id: u64, reason: &str) -> RunRefusal {
    RunRefusal {
        run_id,
        run_attempt: Some(1),
        repository: "octo/repo".into(),
        workflow_file: Some("ci.yml".into()),
        reason: reason.into(),
        refused_at: Some(NOW - DAY),
        moved_from: None,
        delivery: Some(format!("run:{run_id}:1")),
    }
}

/// The worker moved attempt 2 of the run with the jobs of these tests.
fn moved(reason: &str) -> RunRefusal {
    RunRefusal {
        run_attempt: Some(3),
        moved_from: Some(2),
        ..refusal(1, reason)
    }
}

/// What a worker from before the job history says.
fn older_refusal(run_id: u64, reason: &str) -> RunRefusal {
    RunRefusal {
        run_id,
        repository: "octo/repo".into(),
        reason: reason.into(),
        ..RunRefusal::default()
    }
}

#[test]
fn lists_a_run_that_went_to_github_while_the_machine_was_off() {
    let machine = Machine::new();

    let answer = machine.went_to_github(refusal(7, "device_offline"), NOW);

    let expected = GithubRun {
        run_id: 7,
        run_attempt: Some(1),
        repository: "octo/repo".into(),
        workflow_file: Some("ci.yml".into()),
        reason: "device_offline".into(),
        refused_at: NOW - DAY,
    };
    assert_eq!(machine.github_runs(), vec![expected.clone()]);
    assert_eq!(machine.jobs(), []);
    assert_eq!(
        answer,
        Some(DeviceMessage::Received {
            delivery: "run:7:1".into()
        })
    );
    assert_eq!(machine.restart(NOW).github_runs(), vec![expected]);
}

#[test]
fn lists_a_run_once_although_its_reason_comes_twice() {
    let machine = Machine::new();
    machine.went_to_github(refusal(7, "device_offline"), NOW);
    machine.went_to_github(refusal(7, "device_offline"), NOW + MINUTE);
    assert_eq!(machine.github_runs().len(), 1);

    let re_run = RunRefusal {
        run_attempt: Some(2),
        ..refusal(7, "device_paused")
    };
    machine.went_to_github(re_run, NOW);
    assert_eq!(machine.github_runs().len(), 2);
}

#[test]
fn sorts_runs_by_when_they_went_to_github() {
    let machine = Machine::new();
    let at = |run_id, refused_at| RunRefusal {
        refused_at: Some(refused_at),
        ..refusal(run_id, "device_offline")
    };
    machine.went_to_github(at(2, NOW - 2), NOW);
    machine.went_to_github(at(3, NOW - 3), NOW);
    machine.went_to_github(at(1, NOW - 1), NOW);

    let ids: Vec<_> = machine.github_runs().iter().map(|r| r.run_id).collect();
    assert_eq!(ids, [1, 2, 3]);
}

#[test]
fn a_moved_run_explains_the_job_that_was_here_instead_of_a_second_entry() {
    let machine = Machine::new();
    machine.job_arrives(10, NOW);
    machine.github_says(started(10), NOW);
    machine.github_says(result(10, "cancelled"), NOW);

    let answer = machine.went_to_github(moved("device_lost"), NOW);

    assert!(answer.is_some());
    assert_eq!(machine.github_runs(), []);
    assert_eq!(machine.job().moved_because.as_deref(), Some("device_lost"));
    let machine = machine.restart(NOW);
    assert_eq!(machine.job().moved_because.as_deref(), Some("device_lost"));
}

#[test]
fn a_moved_run_whose_job_never_arrived_is_listed() {
    let machine = Machine::new();
    // A job of another attempt says nothing about this one.
    machine.job_arrives(10, NOW);
    let later = RunRefusal {
        run_attempt: Some(5),
        moved_from: Some(4),
        ..moved("device_lost")
    };

    machine.went_to_github(later, NOW);

    assert_eq!(machine.github_runs().len(), 1);
    assert_eq!(machine.job().moved_because, None);
}

#[test]
fn a_run_that_someone_else_started_again_is_listed_next_to_its_first_attempt() {
    let machine = Machine::new();
    machine.job_arrives(10, NOW);
    machine.github_says(result(10, "success"), NOW);
    let re_run = RunRefusal {
        run_attempt: Some(3),
        ..refusal(1, "triggering_actor_not_owner")
    };

    machine.went_to_github(re_run, NOW);

    assert_eq!(machine.github_runs().len(), 1);
    assert_eq!(machine.job().moved_because, None);
}

#[test]
fn takes_what_an_older_worker_says_about_a_run() {
    let machine = Machine::new();

    let answer = machine.went_to_github(older_refusal(7, "actor_not_owner"), NOW);

    assert_eq!(answer, None);
    let run = machine.github_runs().remove(0);
    assert_eq!((run.run_attempt, run.refused_at), (None, NOW));
}

#[test]
fn an_older_workers_word_on_a_run_that_didnt_start_here_adds_nothing() {
    let machine = Machine::new();
    machine.job_arrives(10, NOW);
    let detail = "could not pull node:22";
    machine
        .history
        .job_ended(10, JobOutcome::NotStarted, detail, NOW);

    // The App's re-run looks like someone else's to an older worker.
    machine.went_to_github(older_refusal(1, "triggering_actor_not_owner"), NOW);

    assert_eq!(machine.github_runs(), []);
}

#[test]
fn confirms_a_reason_only_once_it_is_saved() {
    let machine = Machine::new();
    std::fs::create_dir(machine.file()).unwrap();

    assert_eq!(
        machine.went_to_github(refusal(7, "device_offline"), NOW),
        None
    );

    std::fs::remove_dir(machine.file()).unwrap();
    assert!(machine
        .went_to_github(refusal(7, "device_offline"), NOW)
        .is_some());
}

/// The runs on GitHub once `newest` joined a full list, where it is the first one.
fn runs_after(machine: &Machine, newest: RunRefusal) -> Vec<GithubRun> {
    let run_id = newest.run_id;
    machine.went_to_github(newest, NOW);
    let runs = machine.github_runs();
    assert_eq!(runs.len(), MAX_GITHUB_RUNS);
    assert_eq!(runs.first().unwrap().run_id, run_id);
    runs
}

#[test]
fn forgets_runs_on_github_after_a_while_and_keeps_a_limited_number() {
    let machine = Machine::new();
    machine.job_arrives(10, NOW);
    machine.went_to_github(refusal(100, "actor_not_owner"), NOW);
    let numbered = |run_id| GithubRun {
        run_id,
        ..machine.github_runs().remove(0)
    };
    let saved = SavedHistory {
        jobs: machine.jobs(),
        github_runs: (100..100 + MAX_GITHUB_RUNS as u64).map(numbered).collect(),
    };
    let machine = machine.restart_with(&saved);

    let runs = runs_after(&machine, refusal(7000, "actor_not_owner"));

    assert_eq!(runs.last().unwrap().run_id, 101);
    // Other people's runs push out no job.
    assert_eq!(machine.jobs().len(), 1);
    let later = NOW + (KEPT_DAYS + 1) * DAY;
    assert_eq!(machine.history.view(later).github_runs, []);
}

#[test]
fn other_peoples_runs_never_push_out_one_of_the_owner() {
    let machine = Machine::new();
    let at = |run_id, reason, refused_at| RunRefusal {
        refused_at: Some(refused_at),
        ..refusal(run_id, reason)
    };
    machine.went_to_github(at(1, "device_offline", NOW - DAY), NOW);
    machine.went_to_github(at(2, "actor_not_owner", NOW), NOW);
    let someone_elses = machine.github_runs().remove(0);
    let own = machine.github_runs().remove(1);
    let others = (100..100 + MAX_GITHUB_RUNS as u64 - 1).map(|run_id| GithubRun {
        run_id,
        ..someone_elses.clone()
    });
    let saved = SavedHistory {
        github_runs: std::iter::once(own.clone()).chain(others).collect(),
        ..SavedHistory::default()
    };
    let machine = machine.restart_with(&saved);

    let runs = runs_after(&machine, at(7000, "triggering_actor_not_owner", NOW));

    assert_eq!(runs.last(), Some(&own));
    assert!(!runs.iter().any(|run| run.run_id == 100));
}

#[test]
fn a_reason_for_not_starting_never_has_a_secret_in_the_file() {
    let machine = Machine::new();
    machine.job_arrives(10, NOW);

    let detail = r#"bad request: {"Env":["BACKYARD_CI_JIT_CONFIG=jit-secret"]}"#;
    machine
        .history
        .job_ended(10, JobOutcome::NotStarted, detail, NOW);

    let file = std::fs::read_to_string(machine.file()).unwrap();
    assert!(!file.contains("jit-secret"), "{file}");
    assert!(file.contains("bad request"), "{file}");
}

#[test]
fn names_the_repositories_of_its_jobs() {
    let machine = Machine::new();
    machine.job_arrives(10, NOW);
    machine.job_arrives(11, NOW);

    assert_eq!(machine.history.repositories(), ["octo/repo"]);
}

#[test]
fn names_a_repository_that_only_has_runs_on_github() {
    let machine = Machine::new();
    machine.job_arrives(10, NOW);
    let elsewhere = RunRefusal {
        repository: "octo/private-plans".into(),
        ..refusal(7, "device_offline")
    };
    machine.went_to_github(elsewhere, NOW);

    // A problem report hides the names that this list has.
    assert_eq!(
        machine.history.repositories(),
        ["octo/private-plans", "octo/repo"]
    );
}
