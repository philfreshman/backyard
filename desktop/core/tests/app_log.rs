//! What the app writes to its log while it works. The log is one for the whole process, so each
//! test looks for messages that only it causes.

use backyard_core::app_log;
use backyard_core::claude::Failure;
use backyard_core::connection::{JobOutcome, WorkerEvent, WorkerMessage};
use backyard_core::engine::{EngineChoice, EngineHealth, EngineStatus};
use backyard_core::log_events;
use backyard_core::pull_request::{PullRequestRefusal, RefusalReason};
use backyard_core::workflow_edit::{GithubPage, PreparedEdit};
use std::path::Path;
use std::sync::OnceLock;
use tempfile::TempDir;

fn start_log() {
    static FOLDER: OnceLock<TempDir> = OnceLock::new();
    FOLDER.get_or_init(|| {
        let folder = tempfile::tempdir().unwrap();
        app_log::start(folder.path(), Path::new("/Users/mira"));
        folder
    });
}

#[track_caller]
fn assert_logged(expected: &str) {
    let log = app_log::read();
    let is_there = log.lines().any(|line| line.ends_with(expected));
    assert!(is_there, "no {expected:?} in\n{log}");
}

fn worker_says(frame: &str) {
    let event = match serde_json::from_str(frame).unwrap() {
        WorkerMessage::Ready { features } => WorkerEvent::Ready { features },
        WorkerMessage::Prepare(approval) => WorkerEvent::Prepare(approval),
        WorkerMessage::RunRefused(refusal) => WorkerEvent::RunRefused(refusal),
        WorkerMessage::Job(job) => WorkerEvent::Job(job),
        WorkerMessage::JobStatus(status) => WorkerEvent::JobStatus(status),
        other => panic!("not an event: {other:?}"),
    };
    log_events::worker_event(&event);
}

#[test]
fn follows_a_run_by_its_ids() {
    start_log();

    worker_says(r#"{"type":"prepare","runId":71,"repository":"octo/one","image":"node:22"}"#);
    worker_says(
        r#"{"type":"job","runId":71,"jobId":72,"repository":"octo/one","labels":[],"jitConfig":"for one job","name":"hush job","workflow":"hush flow","branch":"hush-branch"}"#,
    );
    log_events::job_starts(71, 72, "node:22");
    log_events::job_ended(71, 72, JobOutcome::NotStarted, "could not pull node:22");
    worker_says(
        r#"{"type":"job_status","runId":71,"jobId":72,"action":"completed","conclusion":"failure"}"#,
    );
    worker_says(
        r#"{"type":"run_refused","runId":73,"repository":"octo/one","reason":"device_offline"}"#,
    );

    assert_logged("info  run 71 of repository octo/one: approved, asks for node:22");
    assert_logged("info  job 72 of run 71: arrived for repository octo/one");
    assert_logged("info  job 72 of run 71: starts in node:22");
    assert_logged("error job 72 of run 71: not started, could not pull node:22");
    assert_logged("info  job 72 of run 71: GitHub says failure");
    assert_logged("info  run 73 of repository octo/one: goes to GitHub, device_offline");
    // A report couldn't hide these, as it only knows the names of repositories.
    assert!(!app_log::read().contains("hush"));
}

#[test]
fn says_how_a_job_ended() {
    start_log();

    log_events::job_ended(1, 81, JobOutcome::Succeeded, "runner exited with 0");
    log_events::job_ended(1, 82, JobOutcome::Failed, "runner exited with 1");

    assert_logged("info  job 81 of run 1: succeeded, runner exited with 0");
    assert_logged("warn  job 82 of run 1: failed, runner exited with 1");
}

#[test]
fn follows_the_connection() {
    start_log();

    worker_says(r#"{"type":"ready","features":["run_refused","pause"]}"#);
    log_events::connection_ended(&Ok::<_, String>(true));
    log_events::connection_ended(&Err("HTTP error: 403 Forbidden"));
    log_events::connection_ended(&Err("HTTP error: 403 Forbidden"));

    assert_logged("info  connection: online, the worker can do run_refused, pause");
    assert_logged("warn  connection: closed");
    assert_logged("warn  connection: HTTP error: 403 Forbidden");
    assert_eq!(app_log::read().matches("403 Forbidden").count(), 1);
}

#[test]
fn says_why_claude_or_github_did_not_help() {
    start_log();

    log_events::claude_failed(&Failure::Failed("Could not start.".into()));
    log_events::claude_failed(&Failure::Cancelled);
    log_events::pull_request_refused(&PullRequestRefusal {
        reason: RefusalReason::BranchRefused,
        detail: Some("Repository rule violations found".into()),
        left_branch: Some("backyard/ci".into()),
    });
    let edit = PreparedEdit::Ready {
        text: "new file".into(),
        page: GithubPage {
            url: "https://github.com/octo/one/edit/main/ci.yml".into(),
            is_editor: true,
        },
    };
    edit.hand_over(|_| Ok(()), |_| Err("no browser".into()))
        .unwrap();

    assert_logged(r#"warn  claude: no proposal, Failed("Could not start.")"#);
    assert_logged(
        "warn  pull request: BranchRefused, Repository rule violations found, left the branch backyard/ci",
    );
    assert_logged("warn  could not open GitHub: no browser");
    // The user wanted that.
    assert!(!app_log::read().contains("Cancelled"));
}

#[test]
fn says_which_engine_is_used() {
    start_log();
    let status = |socket: Option<&str>, health| EngineStatus {
        choice: EngineChoice::Auto,
        engines: vec![],
        socket: socket.map(Into::into),
        health,
    };
    let healthy = EngineHealth::Healthy {
        product: "Podman Engine".into(),
        version: "5.4.0".into(),
        api_version: "1.41".into(),
    };
    let unreachable = |error: &str| EngineHealth::Unreachable {
        error: error.into(),
    };

    log_events::engine_status(&status(Some("/Users/mira/p.sock"), healthy));
    log_events::engine_status(&status(Some("/run/d.sock"), unreachable("no answer")));
    log_events::engine_status(&status(None, unreachable("no container engine found")));

    assert_logged("info  engine: Podman Engine 5.4.0 (API 1.41) at ~/p.sock");
    assert_logged("warn  engine: not reachable at /run/d.sock: no answer");
    assert_logged("warn  engine: no container engine found");
}

#[test]
fn has_the_reason_of_a_crash() {
    start_log();

    let crashed = std::thread::spawn(|| panic!("the sky fell")).join();

    assert!(crashed.is_err());
    let log = app_log::read();
    let line = log.lines().find(|line| line.ends_with("the sky fell"));
    assert!(
        line.is_some_and(|line| line.contains("error crash: ")),
        "{log}"
    );
}
