//! Logs of jobs from the end of the job until they are deleted (docs/live-log.md).

use backyard_core::connection::{JobAssignment, JobDetails, JobOutcome, WorkerEvent};
use backyard_core::history::JobHistory;
use backyard_core::job_log::{Frame, JobLogs, LogState, StepState, WantedLines};
use backyard_core::log_archive::{LogArchive, LogError, Place, SavedSize};
use std::path::PathBuf;
use std::sync::Arc;
use tempfile::TempDir;

const NOW: u64 = 1_798_000_000_000;
const DAY: u64 = 24 * 60 * 60 * 1000;
const DAYS: Option<u32> = Some(14);

/// The app with its data folder. It can end and start again.
struct App {
    dir: TempDir,
    live: Arc<JobLogs>,
    archive: LogArchive,
    history: JobHistory,
}

impl App {
    fn new() -> Self {
        Self::start(tempfile::tempdir().unwrap(), NOW)
    }

    fn start(dir: TempDir, now: u64) -> Self {
        let live = Arc::new(JobLogs::default());
        Self {
            archive: LogArchive::new(live.clone(), dir.path().join("logs")),
            history: JobHistory::load(dir.path().join("jobs.json"), now),
            live,
            dir,
        }
    }

    fn restart(self, now: u64) -> Self {
        Self::start(self.dir, now)
    }

    fn begins(&self, job_id: u64, now: u64) {
        let job = WorkerEvent::Job(JobAssignment {
            run_id: 1,
            job_id,
            repository: "octo/repo".into(),
            triggering_actor: None,
            jit_config: None,
            labels: Vec::new(),
            image: None,
            details: JobDetails::default(),
        });
        self.history.on_event(&job, now);
        self.live.begin(job_id);
        self.says(
            job_id,
            "StepsRunner",
            "Processing step: DisplayName='Build'",
        );
    }

    fn prints(&self, job_id: u64, line: &str) {
        let message = format!("Enqueue web console line queue: {line}");
        self.says(job_id, "JobServerQueue", &message);
    }

    fn says(&self, job_id: u64, source: &str, message: &str) {
        let entry = format!("[2026-12-24 09:47:37Z INFO {source}] {message}\n");
        self.live.add(job_id, &Frame::Trace(entry.into_bytes()));
    }

    fn ends(&self, job_id: u64, now: u64) {
        self.live.end(job_id);
        self.history
            .job_ended(job_id, JobOutcome::Succeeded, "", now);
        self.archive.keep(job_id);
    }

    /// A whole job that printed one line.
    fn runs(&self, job_id: u64, now: u64) {
        self.begins(job_id, now);
        self.prints(job_id, "done");
        self.ends(job_id, now);
    }

    fn lines(&self, job_id: u64) -> Vec<String> {
        let view = self.archive.view(job_id, WantedLines::default()).unwrap();
        let shown = view.shown.unwrap();
        let lines = shown.lines.into_iter().chain(shown.newest);
        lines.map(|line| line.text).collect()
    }

    fn log_file(&self, job_id: u64) -> PathBuf {
        self.dir.path().join(format!("logs/{job_id}.json"))
    }
}

#[test]
fn the_log_of_a_job_that_ran_yesterday_opens() {
    let app = App::new();
    app.runs(415, NOW);

    let app = app.restart(NOW + DAY);
    app.archive.tidy(&app.history, DAYS, NOW + DAY);

    assert_eq!(app.archive.job_ids(), [415]);
    assert_eq!(app.lines(415), ["done"]);
    let view = app.archive.view(415, WantedLines::default()).unwrap();
    assert_eq!(view.state, LogState::Ended);
    assert!(!view.is_incomplete);
}

#[test]
fn a_log_can_be_shown_at_any_time_while_it_is_saved() {
    let app = App::new();
    app.begins(415, NOW);
    app.prints(415, "one");
    assert_eq!(app.lines(415), ["one"]);
    app.prints(415, "##[error]two");
    assert_eq!(app.archive.search(415, "TWO").unwrap()[0].lines, [1]);

    app.ends(415, NOW);

    assert_eq!(app.live.job_ids(), [0; 0], "it is in the file now");
    assert_eq!(app.lines(415), ["one", "##[error]two"]);
    assert_eq!(app.archive.search(415, "TWO").unwrap()[0].lines, [1]);
    let error = app.archive.first_error(415).unwrap();
    assert_eq!(error, Some(Place { step: 0, line: 1 }));
    assert_eq!(app.archive.earlier(415, 0, 1).unwrap().lines.len(), 1);
    assert_eq!(app.archive.lines_from(415, 0, 1).unwrap().lines.len(), 1);
    assert_eq!(app.archive.step_text(415, 0).unwrap(), "one\nError: two\n");
}

#[test]
fn a_job_that_the_app_leaves_behind_keeps_what_there_is() {
    let app = App::new();
    app.begins(415, NOW);
    app.prints(415, "halfway");

    app.archive.keep_all();
    let app = app.restart(NOW + 1);
    app.archive.tidy(&app.history, DAYS, NOW + 1);

    let view = app.archive.view(415, WantedLines::default()).unwrap();
    assert!(view.is_incomplete);
    assert_eq!(view.steps[0].state, StepState::Unknown);
    assert_eq!(app.lines(415), ["halfway"]);
    let text = app.archive.text(415).unwrap();
    assert!(text.starts_with("This log is not complete"));
}

#[test]
fn text_that_leaves_the_app_has_none_of_its_secrets_even_while_the_job_runs() {
    let app = App::new();
    backyard_core::redact::remember("staple-battery/horses+pin");
    app.begins(415, NOW);
    app.prints(415, "got staple-battery/horses+pin");

    let whole = app.archive.text(415).unwrap();
    let step = app.archive.step_text(415, 0).unwrap();

    assert!(whole.ends_with("\ngot [hidden]\n"), "{whole}");
    assert_eq!(step, "got [hidden]\n");
}

#[test]
fn a_job_without_a_log_leaves_no_file() {
    let app = App::new();
    app.live.begin(415);
    app.ends(415, NOW);

    assert_eq!(app.archive.saved_size().unwrap(), SavedSize::default());
}

#[test]
fn a_log_that_cannot_be_saved_stays_until_it_can() {
    let app = App::new();
    // A file where the folder should be.
    std::fs::write(app.dir.path().join("logs"), "").unwrap();
    app.runs(415, NOW);
    assert_eq!(app.lines(415), ["done"]);
    assert_eq!(app.archive.job_ids(), [415]);

    std::fs::remove_file(app.dir.path().join("logs")).unwrap();
    app.archive.tidy(&app.history, DAYS, NOW);

    assert_eq!(app.live.job_ids(), [0; 0]);
    assert_eq!(app.lines(415), ["done"]);
}

#[test]
fn logs_go_after_the_chosen_days_also_while_the_app_keeps_running() {
    let app = App::new();
    app.runs(1, NOW);
    app.runs(2, NOW + DAY);
    app.lines(1);

    app.archive.tidy(&app.history, DAYS, NOW + 14 * DAY - 1);
    assert_eq!(app.archive.job_ids(), [1, 2]);
    app.archive.tidy(&app.history, DAYS, NOW + 14 * DAY);
    assert_eq!(app.archive.job_ids(), [2]);
    let gone = app.archive.view(1, WantedLines::default());
    assert!(matches!(gone, Err(LogError::NotKept)));

    app.archive.tidy(&app.history, Some(1), NOW + 2 * DAY);
    assert_eq!(app.archive.job_ids(), [0; 0]);
}

#[test]
fn no_log_outlives_its_job_in_the_history() {
    let app = App::new();
    app.runs(1, NOW);
    let much_later = NOW + 91 * DAY;
    app.runs(2, much_later);
    assert!(app
        .history
        .view(much_later)
        .jobs
        .iter()
        .all(|job| job.job_id == 2));

    app.archive.tidy(&app.history, None, much_later);

    assert_eq!(app.archive.job_ids(), [2]);
}

#[test]
fn deleting_all_saved_logs_leaves_running_jobs_alone() {
    let app = App::new();
    app.runs(1, NOW);
    app.begins(2, NOW);
    app.prints(2, "before");
    app.lines(1);
    // Ended, but not saved yet.
    app.begins(3, NOW);
    app.live.end(3);

    app.archive.delete_saved().unwrap();
    app.archive.keep(3);

    assert_eq!(app.archive.job_ids(), [2]);
    assert!(matches!(
        app.archive.search(1, "done"),
        Err(LogError::NotKept)
    ));
    app.prints(2, "after");
    app.ends(2, NOW);
    assert_eq!(app.lines(2), ["before", "after"]);
}

#[test]
fn a_damaged_or_missing_file_says_so_and_points_to_github() {
    let app = App::new();
    app.runs(1, NOW);
    app.runs(2, NOW);
    std::fs::write(app.log_file(1), "{\"steps\":[{\"name\":\"Bui").unwrap();
    std::fs::remove_file(app.log_file(2)).unwrap();

    let damaged = app.archive.view(1, WantedLines::default()).unwrap_err();
    let missing = app.archive.view(2, WantedLines::default()).unwrap_err();

    assert!(damaged
        .to_string()
        .contains("the file is damaged. GitHub may"));
    assert!(missing
        .to_string()
        .contains("isn't on this machine any more"));
    assert_eq!(
        app.archive.job_ids(),
        [1],
        "no link to a log that isn't there"
    );
}

const LONG_STEPS: usize = 10;
const LINES_PER_STEP: usize = 20_000;

/// Prints 200,000 lines of 100 characters in ten steps, which is about what the app keeps at most.
fn runs_a_very_long_job(app: &App, job_id: u64) {
    app.begins(job_id, NOW);
    for step in 0..LONG_STEPS {
        if step > 0 {
            let name = format!("Processing step: DisplayName='Step {step}'");
            app.says(job_id, "StepsRunner", &name);
        }
        let first = step * LINES_PER_STEP;
        let line = |n: usize| {
            let text = format!("\u{1b}[32mok\u{1b}[0m {n:>7} notes/parse reads a heading");
            format!("{text:.<100}\n")
        };
        let page: String = (first..first + LINES_PER_STEP).map(line).collect();
        let name = format!("t_record{step}_1.log");
        app.live.add(job_id, &Frame::Page(name, page.into_bytes()));
        let ends = "Update job result with current step result 'Succeeded'.";
        app.says(job_id, "StepsRunner", ends);
    }
}

#[test]
fn a_very_long_log_is_saved_whole() {
    let app = App::new();
    runs_a_very_long_job(&app, 415);
    app.ends(415, NOW);

    let hits = app.archive.search(415, "reads a heading").unwrap();

    assert_eq!(hits.len(), LONG_STEPS);
    assert!(hits.iter().all(|hits| hits.lines.len() == LINES_PER_STEP));
    let last = app.archive.search(415, " 199999 notes").unwrap();
    assert_eq!((last[0].step, &*last[0].lines), (9, &[19_999][..]));
}

/// `cargo test --release -p backyard-core --test log_archive -- --ignored --nocapture`
#[test]
#[ignore = "measures how long it takes"]
fn how_long_a_very_long_log_takes() {
    let app = App::new();
    let took = |what: &str, action: &dyn Fn()| {
        let began = std::time::Instant::now();
        action();
        println!("{what}: {:?}", began.elapsed());
    };
    // As many as the app remembers, so each line is compared with all of them.
    for job in 0..100 {
        backyard_core::redact::remember(&format!("the credential of job {job}, in plain words"));
    }
    runs_a_very_long_job(&app, 415);
    let search = |text: &'static str| {
        let hits = app.archive.search(415, text).unwrap();
        drop(serde_json::to_string(&hits).unwrap());
    };
    took("search while it runs", &|| search("199999"));
    app.live.end(415);
    took("save", &|| app.archive.keep(415));
    println!("size: {:?}", app.archive.saved_size().unwrap());
    let wanted = WantedLines::default();
    took("open", &|| drop(app.archive.view(415, wanted).unwrap()));
    took("search with 1 hit", &|| search("199999"));
    took("search with a hit in each line", &|| search("e"));
    took("search without a hit", &|| search("missing"));
    took("whole text", &|| drop(app.archive.text(415).unwrap()));
}
