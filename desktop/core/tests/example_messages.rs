//! App and worker agree on their messages only by hand. Both test against the same examples: here,
//! that the app writes them and understands them, and in `worker/test/devices/example-messages.test.ts`
//! the same for the worker.

use backyard_core::connection::{
    DeviceMessage, JobAction, JobAssignment, JobDetails, JobOutcome, JobStatus, PauseState,
    RunApproval, RunRefusal, WorkerMessage,
};
use backyard_core::report_detail::ReportDetail;
use serde::Deserialize;
use serde_json::Value;
use std::collections::BTreeMap;
use std::fmt::Debug;
use std::path::Path;

/// By type and by what is special about it.
type Messages<T> = BTreeMap<String, BTreeMap<String, T>>;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Examples {
    device_to_worker: Messages<Value>,
    worker_to_device: Messages<Value>,
}

const WHAT_TO_DO: &str = "The app and example-messages.json disagree. If the message should \
    change, change its example, this test, and the worker's test next to the examples. Older \
    versions of the worker may still be deployed";

const REPOSITORY: &str = "octo/repo";
const STARTED: u64 = 1_798_106_400_000;
const ENDED: u64 = 1_798_106_490_000;
/// Of a run and its job.
const IDS: (u64, u64) = (42, 9001);
/// JavaScript has no larger whole numbers that are exact.
const LARGEST_IDS: (u64, u64) = ((1 << 53) - 1, (1 << 53) - 1);

fn examples() -> Examples {
    let file = include_str!("../../../worker/test/devices/example-messages.json");
    serde_json::from_str(file).unwrap()
}

fn by_type<T>(messages: impl IntoIterator<Item = (&'static str, &'static str, T)>) -> Messages<T> {
    let mut sorted = Messages::new();
    for (kind, case, message) in messages {
        let cases = sorted.entry(kind.into()).or_default();
        let replaced = cases.insert(case.into(), message);
        assert!(replaced.is_none(), "two examples for {kind}: {case}");
    }
    sorted
}

fn names_of<T>(messages: &Messages<T>) -> Vec<String> {
    let each = messages.iter();
    each.flat_map(|(kind, cases)| cases.keys().map(move |case| format!("{kind}: {case}")))
        .collect()
}

/// One message after the other, because nobody finds the difference between two whole lists.
fn assert_same<T: PartialEq + Debug>(left: Messages<T>, right: Messages<T>, what_left_is: &str) {
    assert_eq!(
        names_of(&left),
        names_of(&right),
        "left is what {what_left_is}. {WHAT_TO_DO}"
    );
    for (kind, cases) in &left {
        for (case, message) in cases {
            assert_eq!(
                message, &right[kind][case],
                "{kind}: {case}. Left is what {what_left_is}. {WHAT_TO_DO}"
            );
        }
    }
}

/// If a new message doesn't compile here, add an example of it to `written_by_the_app` as well.
fn type_of(message: &DeviceMessage) -> &'static str {
    match message {
        DeviceMessage::Auth { .. } => "auth",
        DeviceMessage::Ping => "ping",
        DeviceMessage::JobFinished { .. } => "job_finished",
        DeviceMessage::Received { .. } => "received",
        DeviceMessage::Pause { .. } => "pause",
        DeviceMessage::Resume => "resume",
    }
}

fn finished(
    (run_id, job_id): (u64, u64),
    outcome: JobOutcome,
    detail: Option<&str>,
) -> DeviceMessage {
    DeviceMessage::JobFinished {
        run_id,
        job_id,
        outcome,
        detail: detail.map(|text| ReportDetail::new(text, Path::new("/Users/mira"))),
    }
}

fn written_by_the_app() -> Vec<(&'static str, DeviceMessage)> {
    // Too long only for JavaScript, which counts an emoji as two.
    let long_error = format!("could not pull node: {}", "🚀".repeat(600));
    let received = |delivery: &str| DeviceMessage::Received {
        delivery: delivery.into(),
    };
    let pause = |id, only_if_idle| DeviceMessage::Pause { id, only_if_idle };
    vec![
        (
            "a signed challenge",
            DeviceMessage::Auth {
                signature: "the signature in base64url".into(),
            },
        ),
        ("a heartbeat", DeviceMessage::Ping),
        (
            "succeeded",
            finished(IDS, JobOutcome::Succeeded, Some("runner exited with 0")),
        ),
        (
            "failed, with the largest IDs",
            finished(
                LARGEST_IDS,
                JobOutcome::Failed,
                Some("runner exited with 1"),
            ),
        ),
        (
            "not started, with an error as long as the worker allows, cut before an emoji",
            finished(IDS, JobOutcome::NotStarted, Some(&long_error)),
        ),
        ("without a detail", finished(IDS, JobOutcome::Failed, None)),
        ("the result of a job", received("job:9001")),
        ("a refused run", received("run:42:1")),
        ("at once", pause(1, false)),
        ("only without open runs", pause(2, true)),
        ("the end of a pause", DeviceMessage::Resume),
    ]
}

#[test]
fn the_app_writes_the_messages_that_the_worker_is_tested_with() {
    let written = written_by_the_app().into_iter().map(|(case, message)| {
        let json = serde_json::to_value(&message).unwrap();
        (type_of(&message), case, json)
    });

    assert_same(
        by_type(written),
        examples().device_to_worker,
        "the app writes",
    );
}

fn approval(image: Option<&str>) -> WorkerMessage {
    WorkerMessage::Prepare(RunApproval {
        run_id: 42,
        repository: REPOSITORY.into(),
        image: image.map(Into::into),
    })
}

fn all_details() -> JobDetails {
    JobDetails {
        run_attempt: Some(2),
        name: Some("test (22)".into()),
        workflow: Some("CI".into()),
        branch: Some("main".into()),
        commit: Some("0123456789abcdef0123456789abcdef01234567".into()),
    }
}

fn first_attempt(name: Option<&str>) -> JobDetails {
    JobDetails {
        run_attempt: Some(1),
        name: name.map(Into::into),
        ..JobDetails::default()
    }
}

fn job(details: JobDetails) -> JobAssignment {
    JobAssignment {
        run_id: 42,
        job_id: 9001,
        repository: REPOSITORY.into(),
        triggering_actor: None,
        labels: vec!["backyard-42".into()],
        image: None,
        jit_config: Some("a credential for one job".into()),
        details,
    }
}

fn status(action: JobAction, details: JobDetails) -> JobStatus {
    JobStatus {
        run_id: 42,
        job_id: 9001,
        action,
        conclusion: None,
        started_at: None,
        completed_at: None,
        delivery: None,
        details,
    }
}

fn completed(conclusion: &str, details: JobDetails) -> JobStatus {
    JobStatus {
        conclusion: Some(conclusion.into()),
        completed_at: Some(ENDED),
        ..status(JobAction::Completed, details)
    }
}

fn kept_result(conclusion: &str, details: JobDetails) -> JobStatus {
    JobStatus {
        started_at: Some(STARTED),
        delivery: Some("job:9001".into()),
        ..completed(conclusion, details)
    }
}

fn refusals() -> [(&'static str, RunRefusal); 2] {
    [
        (
            "the owner's run, moved from the device",
            RunRefusal {
                run_id: 42,
                repository: REPOSITORY.into(),
                reason: "device_lost".into(),
                run_attempt: Some(2),
                workflow_file: Some("ci.yml".into()),
                refused_at: Some(STARTED),
                moved_from: Some(1),
                delivery: Some("run:42:2".into()),
            },
        ),
        (
            "someone else's run",
            RunRefusal {
                run_id: 43,
                repository: REPOSITORY.into(),
                reason: "actor_not_owner".into(),
                run_attempt: Some(1),
                workflow_file: None,
                refused_at: Some(STARTED),
                moved_from: None,
                delivery: Some("run:43:1".into()),
            },
        ),
    ]
}

fn jobs() -> [(&'static str, JobAssignment); 3] {
    let cut_name = format!("{}\u{FFFD}", "x".repeat(254));
    [
        (
            "with everything",
            JobAssignment {
                triggering_actor: Some("octocat".into()),
                image: Some("node:22".into()),
                ..job(all_details())
            },
        ),
        ("with only what every job has", job(first_attempt(None))),
        (
            "with a name cut in the middle of an emoji",
            job(first_attempt(Some(&cut_name))),
        ),
    ]
}

fn statuses() -> [(&'static str, JobStatus); 5] {
    let running = JobStatus {
        started_at: Some(STARTED),
        ..status(JobAction::InProgress, first_attempt(Some("test (22)")))
    };
    [
        ("queued", status(JobAction::Queued, first_attempt(None))),
        ("in progress", running),
        (
            "completed, with everything",
            kept_result("failure", all_details()),
        ),
        (
            "completed, with a date before 1970 from GitHub",
            completed("cancelled", first_attempt(None)),
        ),
        (
            "a result that waited for the device",
            kept_result("success", first_attempt(None)),
        ),
    ]
}

fn understood_by_the_app() -> Messages<WorkerMessage> {
    let features = ["run_refused", "job_conclusion", "pause", "deliveries"];
    let pause_state = |id, paused, open_runs| {
        WorkerMessage::PauseState(PauseState {
            id,
            paused,
            open_runs,
        })
    };
    let mut messages = vec![
        (
            "challenge",
            "after connecting",
            WorkerMessage::Challenge {
                nonce: "a random text".into(),
            },
        ),
        (
            "ready",
            "with what this worker can do",
            WorkerMessage::Ready {
                features: features.map(Into::into).to_vec(),
            },
        ),
        ("pong", "the answer to a heartbeat", WorkerMessage::Pong),
        ("prepare", "with an image", approval(Some("node:22"))),
        ("prepare", "without an image", approval(None)),
        ("pause_state", "paused", pause_state(1, true, 0)),
        ("pause_state", "not paused", pause_state(2, false, 2)),
    ];
    messages.extend(
        refusals().map(|(case, run)| ("run_refused", case, WorkerMessage::RunRefused(run))),
    );
    messages.extend(jobs().map(|(case, job)| ("job", case, WorkerMessage::Job(job))));
    messages.extend(
        statuses().map(|(case, status)| ("job_status", case, WorkerMessage::JobStatus(status))),
    );
    by_type(messages)
}

/// A message the app doesn't know is `WorkerMessage::Other`, so a new one fails here as well.
#[test]
fn the_app_understands_the_messages_that_the_worker_sends() {
    let parse = |(case, message): (String, Value)| {
        let parsed = serde_json::from_str(&message.to_string());
        let parsed = parsed.unwrap_or_else(|error| panic!("{case}: {error} in {message}"));
        (case, parsed)
    };
    let parsed: Messages<WorkerMessage> = examples()
        .worker_to_device
        .into_iter()
        .map(|(kind, cases)| (kind, cases.into_iter().map(parse).collect()))
        .collect();

    assert_same(
        parsed,
        understood_by_the_app(),
        "the app reads from the example",
    );
}
