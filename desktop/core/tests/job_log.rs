//! The live log against what the real runner writes. `real_runner/recorded.frames` holds what the
//! script in the container sent during `the_real_runner`, with actions/runner 2.339.1.

#[path = "support/real_engine.rs"]
mod real_engine;

use backyard_core::connection::{JobAssignment, JobDetails, JobOutcome};
use backyard_core::executor::{container_spec, run_job, ContainerSpec, DockerContainers};
use backyard_core::images::{ensure, DockerImages, DEFAULT_IMAGE};
use backyard_core::job_log::{
    DockerLogs, Followed, FrameReader, JobLogView, JobLogs, LogOutputStream, LogSource,
    LogSourceError, LogState, StepState, WantedLines,
};
use backyard_core::log_archive::LogArchive;
use base64::prelude::{Engine, BASE64_STANDARD};
use futures_util::StreamExt;
use std::sync::{Arc, Mutex};
use std::time::Duration;

const JOB_ID: u64 = 9001;
const RUNNER_VERSION: &str = "2.339.1";
/// Words, so that nobody takes it for a real one.
const SECRET: &str = "correct-horse-battery";

fn steps() -> serde_json::Value {
    let slow = "for i in 1 2 3 4 5; do echo \"tick $i\"; sleep 1; done";
    let secret = format!("echo 'the secret is {SECRET}'; printf '%s' '{SECRET}' | base64");
    let fails = "echo '::group::Details'; echo inner; echo '::endgroup::'; \
        printf '\\033[31mred\\033[0m\\n'; echo '::error::first%0Asecond'; exit 3";
    serde_json::json!([
        { "name": "Quick", "run": "echo one" },
        { "name": "Slow", "run": slow },
        { "name": "Secret", "run": secret },
        { "name": "Long", "run": "seq -f 'line %.0f of many' 1 2100" },
        { "name": "Skipped", "run": "echo no", "if": "false" },
        { "name": "Fails", "run": fails },
        { "name": "Always", "run": "echo last", "if": "always()" },
    ])
}

/// The log of a step as the window gets it: name, state and lines.
fn step(logs: &JobLogs, name: &str) -> (StepState, Vec<String>) {
    let step = position(&view(logs, None), name);
    let view = view(logs, Some(step));
    let shown = view.shown.unwrap();
    let lines = shown.lines.into_iter().chain(shown.newest);
    (
        view.steps[step].state,
        lines.map(|line| line.text).collect(),
    )
}

fn position(view: &JobLogView, name: &str) -> usize {
    let has_name = |step: &backyard_core::job_log::StepView| step.name.as_deref() == Some(name);
    view.steps.iter().position(has_name).unwrap()
}

fn view(logs: &JobLogs, step: Option<usize>) -> JobLogView {
    logs.view(JOB_ID, WantedLines { step, from: None }).unwrap()
}

/// What must be true of the job, however its log was read.
fn check_finished_job(logs: &JobLogs) {
    let view = view(logs, None);
    assert_eq!(view.state, LogState::Ended);
    let steps: Vec<_> = view
        .steps
        .iter()
        .map(|step| (step.name.as_deref().unwrap(), step.state))
        .collect();
    assert_eq!(
        steps,
        [
            ("Set up job", StepState::Succeeded),
            // Backyard's check that this is the approved job.
            ("Set up runner", StepState::Succeeded),
            ("Quick", StepState::Succeeded),
            ("Slow", StepState::Succeeded),
            ("Secret", StepState::Succeeded),
            ("Long", StepState::Succeeded),
            ("Skipped", StepState::Skipped),
            ("Fails", StepState::Failed),
            ("Always", StepState::Succeeded),
            ("Complete job", StepState::Succeeded),
        ]
    );
    assert_eq!(view.shown.unwrap().step, 7, "the step that failed");
    let slow = &view.steps[3];
    let took = slow.ended_at.unwrap() - slow.started_at.unwrap();
    assert!((5_000..7_000).contains(&took), "{took}");

    assert_eq!(step(logs, "Quick").1.last().unwrap(), "one");
    assert_eq!(step(logs, "Always").1.last().unwrap(), "last");
    assert!(step(logs, "Skipped").1.is_empty());
    let fails = step(logs, "Fails").1;
    assert_eq!(
        fails[fails.len() - 7..],
        [
            "##[group]Details",
            "inner",
            "##[endgroup]",
            "\u{1b}[31mred\u{1b}[0m",
            "##[error]first",
            "second",
            "##[error]Process completed with exit code 3."
        ]
    );
    let long = step(logs, "Long").1;
    assert_eq!(long.len(), 2000, "as many as the window gets at once");
    assert_eq!(long[0], "line 101 of many");
    assert_eq!(long[1999], "line 2100 of many");
}

fn check_secret_is_hidden(logs: &JobLogs, sent: &[u8]) {
    let lines = step(logs, "Secret").1;
    assert_eq!(lines[lines.len() - 2..], ["the secret is ***", "***"]);
    // Also not in the command that the runner repeats, and not in its own trace.
    let sent = String::from_utf8_lossy(sent);
    assert!(sent.contains("the secret is ***"));
    // The runner hides the secret in Base64 as well.
    for secret in [SECRET.to_string(), BASE64_STANDARD.encode(SECRET)] {
        assert!(!sent.contains(&secret), "{secret}");
    }
}

#[test]
fn shows_the_log_that_a_real_runner_wrote() {
    let sent = include_bytes!("real_runner/recorded.frames");
    let logs = JobLogs::default();
    logs.begin(JOB_ID);
    let mut reader = FrameReader::default();

    for piece in sent.chunks(1000) {
        for frame in reader.push(piece).unwrap() {
            logs.add(JOB_ID, &frame);
        }
    }
    logs.end(JOB_ID);

    check_finished_job(&logs);
    assert!(!view(&logs, None).is_incomplete);
    check_secret_is_hidden(&logs, sent);
}

/// Keeps what the script sent.
struct Recorder {
    source: DockerLogs,
    sent: Arc<Mutex<Vec<u8>>>,
}

impl LogSource for Recorder {
    async fn open(&self, container: &str) -> Result<LogOutputStream, LogSourceError> {
        let sent = self.sent.clone();
        let output = self.source.open(container).await?;
        Ok(output
            .inspect(move |bytes| {
                if let Ok(bytes) = bytes {
                    sent.lock().unwrap().extend_from_slice(bytes);
                }
            })
            .boxed())
    }
}

/// Gets the runner if the app hasn't put it on this machine.
const DOWNLOAD: &str = r#"if [ ! -x "$release/run.sh" ]; then
  release=/tmp/runner-release
  mkdir "$release"
  curl -fsSL "https://github.com/actions/runner/releases/download/v$version/actions-runner-linux-$arch-$version.tar.gz" |
    tar -xz -C "$release"
fi
"#;

/// The runner's own Node.js. On Intel and AMD it brings another one for Alpine, `node24_alpine`.
const NODE: &str = "externals/node[0-9][0-9]/bin/node";

/// The container of a job as the app makes it, up to the last command: instead of the listener,
/// which needs GitHub, `job.mjs` starts the runner's worker. The container ends `stays_for` after it.
fn real_job(name: &str, steps: &serde_json::Value, stays_for: Duration) -> ContainerSpec {
    let job = JobAssignment {
        run_id: 42,
        job_id: JOB_ID,
        repository: "octo/live-log-test".into(),
        triggering_actor: Some("octocat".into()),
        labels: vec!["backyard-42".into()],
        image: None,
        jit_config: Some("unused".into()),
        details: JobDetails::default(),
    };
    let mut spec = container_spec(&job, DEFAULT_IMAGE, RUNNER_VERSION, None).unwrap();
    // This test leaves no volumes behind.
    spec.caches.clear();
    spec.name = name.into();
    spec.env = vec![
        format!(
            "JOB={}",
            serde_json::json!({
                "secret": SECRET,
                "steps": steps,
                "staysForMs": stays_for.as_millis() as u64,
            })
        ),
        format!("JOB_SCRIPT={}", include_str!("real_runner/job.mjs")),
    ];
    let script = &spec.command[2];
    let (setup, _listener) = script.split_once("jit=").unwrap();
    let setup = setup.replace("work=$(mktemp", &format!("{DOWNLOAD}work=$(mktemp"));
    spec.command[2] = format!(
        "{setup}echo \"$JOB_SCRIPT\" >/tmp/job.mjs\n\
         set -- {NODE}\n\
         exec \"$1\" /tmp/job.mjs \"$work\" \"$JOB\"\n"
    );
    spec
}

/// On a busy machine the script is behind the runner. If the container ended together with the job, the
/// end of the log would be missing now and then, and this test would fail at random.
const TIME_TO_CATCH_UP: Duration = Duration::from_secs(5);

/// Needs an engine and the internet. Run it when the runner changed, and set
/// `BACKYARD_CI_RECORD=1` to renew `recorded.frames`:
/// `cargo test -p backyard-core --test job_log -- --ignored --exact the_real_runner`
#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs a running container engine"]
async fn the_real_runner() {
    let socket = real_engine::socket().await;
    let docker = backyard_core::engine::connect(&socket).unwrap();
    ensure(&DockerImages::new(docker.clone()), DEFAULT_IMAGE, &|_| {})
        .await
        .unwrap();
    let sent = Arc::new(Mutex::new(Vec::new()));
    let source = Recorder {
        source: DockerLogs::new(docker.clone()),
        sent: sent.clone(),
    };
    let logs = Arc::new(JobLogs::default());
    let containers = Followed::new(DockerContainers::new(docker), source, logs.clone(), JOB_ID);

    let job = tokio::spawn(async move {
        run_job(
            &containers,
            &real_job("backyard-ci-live-log-test", &steps(), TIME_TO_CATCH_UP),
        )
        .await
    });
    let delays = watch_slow_step(&logs, || job.is_finished()).await;
    let report = job.await.unwrap();

    println!("{report:?}, lines came after {delays:?} ms");
    assert_eq!(report.outcome, JobOutcome::Succeeded);
    assert_eq!(delays.len(), 5);
    assert!(delays.iter().all(|delay| *delay < 3_000), "{delays:?}");
    let sent = sent.lock().unwrap();
    check_finished_job(&logs);
    assert!(!view(&logs, None).is_incomplete);
    check_secret_is_hidden(&logs, &sent);
    if std::env::var_os("BACKYARD_CI_RECORD").is_some() {
        let file = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/tests/real_runner/recorded.frames"
        );
        std::fs::write(file, without_checksums(&sent)).unwrap();
    }
}

/// How many lines the huge steps print: more than 40 MB each, far more than the app keeps.
const HUGE_LINES: usize = 600_000;

/// Runs like [`the_real_runner`]. A step that prints much faster than the script can send is saved up
/// to its last line, with the right numbers. If the job was gone too early for that, the log says so.
///
/// Not on CI, and not while other tests run: the container ends together with the job, so how much of
/// the log comes depends on how busy the machine is, and then this can fail.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "needs a running container engine"]
async fn a_huge_step_of_the_real_runner_is_saved() {
    let socket = real_engine::socket().await;
    let docker = backyard_core::engine::connect(&socket).unwrap();
    ensure(&DockerImages::new(docker.clone()), DEFAULT_IMAGE, &|_| {})
        .await
        .unwrap();
    let logs = Arc::new(JobLogs::default());
    let source = DockerLogs::new(docker.clone());
    let containers = Followed::new(DockerContainers::new(docker), source, logs.clone(), JOB_ID);
    let huge = format!("seq -f 'line %.0f of a step that prints a lot' 1 {HUGE_LINES}");
    let steps = serde_json::json!([
        { "name": "Huge", "run": huge },
        { "name": "Pause", "run": "sleep 5" },
        { "name": "Huge at the end", "run": huge },
    ]);

    let report = run_job(
        &containers,
        &real_job("backyard-ci-huge-log-test", &steps, Duration::ZERO),
    )
    .await;
    let dir = tempfile::tempdir().unwrap();
    let archive = LogArchive::new(logs.clone(), dir.path());
    archive.keep(JOB_ID);

    assert_eq!(report.outcome, JobOutcome::Succeeded);
    assert!(logs.job_ids().is_empty(), "it is in the file now");
    let view = archive.view(JOB_ID, WantedLines::default()).unwrap();
    for name in ["Huge", "Huge at the end"] {
        let last = check_huge_step(&archive, position(&view, name), view.is_incomplete);
        println!("{name}: {last:?}, incomplete: {}", view.is_incomplete);
        assert!(last.map_or(view.is_incomplete, |last| last == HUGE_LINES));
    }
}

/// Checks that the lines of the step are in order, that nothing between them is missing without a
/// mark, and that they have their right numbers in a log without gaps. Returns the last line if nothing is
/// missing.
fn check_huge_step(archive: &LogArchive, step: usize, is_incomplete: bool) -> Option<usize> {
    let text = archive.step_text(JOB_ID, step).unwrap();
    let oldest = archive.lines_from(JOB_ID, step, 0).unwrap().oldest;
    let gap = text.split_once("[Lines are missing here.");
    let whole = gap.map_or(text.as_str(), |(whole, _)| whole);
    let printed = |line: &str| -> usize { line.split(' ').nth(1).unwrap().parse().unwrap() };
    // The first line of the text says how many are missing before it.
    let numbers: Vec<_> = whole.lines().skip(1).map(printed).collect();
    assert!(numbers.is_sorted_by(|one, next| one + 1 == *next));
    // The runner puts a few lines about the command before those of the program.
    // Without a gap, which can be so early that its mark is among the missing lines.
    if !is_incomplete {
        let first_number = usize::try_from(oldest).unwrap() + 1;
        assert!((0..20).contains(&(first_number - numbers[0])));
    }
    let after_gap = gap.map_or("", |(_, rest)| rest);
    let later: Vec<_> = after_gap.lines().skip(1).map(printed).collect();
    assert!(later.is_sorted());
    numbers.last().copied().filter(|_| gap.is_none())
}

/// Scanners take the checksums in the runner's trace for secrets. The length stays the same,
/// because the script sent it along.
fn without_checksums(sent: &[u8]) -> Vec<u8> {
    let checksum = regex::bytes::Regex::new("[0-9a-f]{40,}").unwrap();
    let zeros = |found: &regex::bytes::Captures| vec![b'0'; found[0].len()];
    checksum.replace_all(sent, zeros).into_owned()
}

/// How long each line of the step `Slow` took from the runner to here.
async fn watch_slow_step(logs: &JobLogs, is_over: impl Fn() -> bool) -> Vec<u64> {
    let mut delays = Vec::new();
    while !is_over() {
        tokio::time::sleep(Duration::from_millis(100)).await;
        let Some(view) = logs.view(JOB_ID, WantedLines::default()) else {
            continue;
        };
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_millis() as u64;
        let is_slow = |step: &usize| view.steps[*step].name.as_deref() == Some("Slow");
        if let Some(shown) = view.shown.as_ref().filter(|shown| is_slow(&shown.step)) {
            let lines = shown.lines.iter().chain(&shown.newest);
            let ticks = lines.filter(|line| line.text.starts_with("tick "));
            let new = ticks.skip(delays.len()).map(|line| now - line.at.unwrap());
            delays.extend(new.collect::<Vec<_>>());
        }
    }
    delays
}
