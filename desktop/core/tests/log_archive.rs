//! Logs of jobs from the end of the job until they are deleted (docs/live-log.md).

use backyard_core::connection::{
    JobAction, JobAssignment, JobDetails, JobOutcome, JobStatus, WorkerEvent,
};
use backyard_core::github_log::{GithubLog, RunJob};
use backyard_core::history::JobHistory;
use backyard_core::job_log::{Frame, JobLogs, LogLine, LogState, StepState, WantedLines};
use backyard_core::log_archive::{
    FailureSummary, LogArchive, LogError, Place, SavedSize, Transcript, TranscriptStep,
};
use backyard_core::redact;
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
        let page = Frame::Page("t_build_1.log".into(), format!("{line}\n").into_bytes());
        self.live.add(job_id, &page);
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

    /// The step that runs fails.
    fn step_fails(&self, job_id: u64) {
        let result = "Update job result with current step result 'Failed'.";
        self.says(job_id, "StepsRunner", result);
    }

    fn github_says(&self, job_id: u64, conclusion: &str) {
        let status = WorkerEvent::JobStatus(JobStatus {
            run_id: 1,
            job_id,
            action: JobAction::Completed,
            conclusion: Some(conclusion.into()),
            started_at: None,
            completed_at: Some(NOW),
            delivery: None,
            details: JobDetails::default(),
        });
        self.history.on_event(&status, NOW);
    }

    fn failure(&self, job_id: u64) -> Option<FailureSummary> {
        let job = self.history.job(job_id).unwrap();
        self.archive.failure_summary(&job).unwrap()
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
    assert!(text.starts_with("Lines can be missing in this log"));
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
fn a_failed_job_has_a_summary_also_after_a_restart() {
    let app = App::new();
    app.begins(415, NOW);
    app.prints(415, "1 failed");
    app.step_fails(415);
    app.ends(415, NOW);

    let before_github_says_so = app.failure(415);
    app.github_says(415, "failure");
    let app = app.restart(NOW + DAY);

    let summary = app.failure(415).unwrap();
    assert_eq!(summary.step, Some(0));
    assert_eq!(
        summary.text,
        "This GitHub Actions job failed.\n\nRepository: octo/repo\nJob: Job 415\n\
        Failed step: Build\n\nAll lines of this step:\n\n1 failed\n"
    );
    assert_eq!(before_github_says_so, Some(summary));
}

#[test]
fn a_failed_job_has_a_summary_also_if_nobody_saw_the_step_fail() {
    let app = App::new();
    app.begins(415, NOW);
    app.prints(415, "halfway");
    app.archive.keep_all();
    let app = app.restart(NOW + 1);
    assert_eq!(app.failure(415), None, "nobody knows yet that it failed");

    app.github_says(415, "failure");

    let summary = app.failure(415).unwrap();
    assert_eq!(summary.step, None);
    assert!(summary
        .text
        .contains("Failed step: unknown\nStep shown here: Build\n"));
    assert!(summary.text.contains("\nhalfway\n"));
    assert!(summary.text.contains("this log is incomplete"));
}

#[test]
fn a_job_that_did_not_fail_has_no_summary() {
    for conclusion in ["success", "cancelled"] {
        let app = App::new();
        app.begins(415, NOW);
        app.step_fails(415);
        app.ends(415, NOW);

        app.github_says(415, conclusion);

        assert_eq!(app.failure(415), None, "{conclusion}");
    }
}

#[test]
fn a_summary_has_no_secret_of_a_log_that_could_not_be_saved() {
    let app = App::new();
    // A file where the folder should be, so the log in memory is the one with the secret.
    std::fs::write(app.dir.path().join("logs"), "").unwrap();
    backyard_core::redact::remember("copper-lantern/meadow+rain");
    app.begins(415, NOW);
    app.prints(415, "got copper-lantern/meadow+rain");
    app.prints(415, "and https://mira:correct-horse@registry.example/v2/");
    app.step_fails(415);
    app.ends(415, NOW);

    let text = app.failure(415).unwrap().text;

    assert!(
        text.ends_with("\n\ngot [hidden]\nand https://[hidden]@registry.example/v2/\n"),
        "{text}"
    );
}

#[test]
fn a_job_without_a_log_leaves_no_file() {
    let app = App::new();
    app.live.begin(415);
    app.ends(415, NOW);

    assert_eq!(app.archive.saved_size().unwrap(), SavedSize::default());
}

#[test]
fn no_log_is_lost_when_many_jobs_end_at_once() {
    let app = App::new();
    let jobs: Vec<u64> = (1..=20).collect();
    for &job_id in &jobs {
        app.begins(job_id, NOW);
        app.prints(job_id, "done");
    }
    // Their containers are all gone before the first log is saved.
    for &job_id in &jobs {
        app.live.end(job_id);
    }

    for &job_id in &jobs {
        app.ends(job_id, NOW);
    }

    assert_eq!(app.archive.saved_size().unwrap().logs, jobs.len());
}

#[test]
fn only_a_few_logs_that_cannot_be_saved_stay_in_memory() {
    let app = App::new();
    // A file where the folder should be.
    std::fs::write(app.dir.path().join("logs"), "").unwrap();
    app.begins(100, NOW);

    for job_id in 1..=9 {
        app.runs(job_id, NOW);
    }

    assert_eq!(app.live.job_ids(), [100, 5, 6, 7, 8, 9]);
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

/// What the script in the container sends at once at most.
const CHUNK_BYTES: usize = 256 * 1024;
/// The runner begins a new page after so much.
const PAGE_BYTES: usize = 8 * 1024 * 1024;

/// The pages of a step that prints 20 MB. Each line begins with its number.
fn pages_of_a_huge_step(line_bytes: usize) -> Vec<String> {
    let lines_per_page = PAGE_BYTES / line_bytes;
    let page = |page: usize| {
        let lines = page * lines_per_page..(page + 1) * lines_per_page;
        let line = |n: usize| format!("{:.<1$}\n", format!("{n} "), line_bytes - 1);
        lines.map(line).collect()
    };
    let mut pages: Vec<String> = (0..3).map(page).collect();
    let half = pages[2].len() / line_bytes / 2 * line_bytes;
    pages[2].truncate(half);
    pages
}

impl App {
    fn gets_page(&self, job_id: u64, number: usize, page: &str) {
        let name = format!("t_huge_{number}.log");
        for chunk in page.as_bytes().chunks(CHUNK_BYTES) {
            self.live
                .add(job_id, &Frame::Page(name.clone(), chunk.to_vec()));
        }
        self.live.add(job_id, &Frame::PageEnd(name));
    }

    /// Checks that the saved step has the last lines up to number `end`, all with their right
    /// numbers, and says how many are missing before them.
    fn has_last_lines(&self, job_id: u64, end: usize) -> usize {
        let file = std::fs::read(self.log_file(job_id)).unwrap();
        let saved: serde_json::Value = serde_json::from_slice(&file).unwrap();
        let step = &saved["steps"][0];
        let first = usize::try_from(step["first"].as_u64().unwrap()).unwrap();
        let lines = step["lines"].as_array().unwrap();
        for (number, line) in (first..).zip(lines) {
            let text = line["text"].as_str().unwrap();
            assert!(text.starts_with(&format!("{number} ")), "{number}: {text}");
        }
        assert_eq!(first + lines.len(), end);
        first
    }
}

#[test]
fn a_step_with_far_more_than_8_mb_is_saved_in_order_up_to_its_last_line() {
    for (line_bytes, kept) in [(100, 20_000), (1000, PAGE_BYTES / 999)] {
        let app = App::new();
        app.begins(415, NOW);
        let pages = pages_of_a_huge_step(line_bytes);
        for (number, page) in (1..).zip(&pages) {
            app.gets_page(415, number, page);
        }
        app.ends(415, NOW);

        let end = pages.iter().map(|page| page.lines().count()).sum();
        let missing = app.has_last_lines(415, end);

        assert_eq!(end - missing, kept);
        let text = app.archive.step_text(415, 0).unwrap();
        assert!(text.starts_with(&format!("[The first {missing} lines are missing.")));
        assert!(
            !app.archive
                .view(415, WantedLines::default())
                .unwrap()
                .is_incomplete
        );
    }
}

#[test]
fn a_saved_log_counts_the_lines_that_the_script_left_out() {
    let app = App::new();
    app.begins(415, NOW);
    let pages = pages_of_a_huge_step(1000);
    let lines = |page: &str| page.lines().count();
    let skipped = u32::try_from(lines(&pages[0])).unwrap();
    app.live
        .add(415, &Frame::PageSkipped("t_huge_1.log".into(), skipped));
    app.live.add(415, &Frame::PageEnd("t_huge_1.log".into()));
    app.gets_page(415, 2, &pages[1]);
    app.gets_page(415, 3, &pages[2]);
    app.ends(415, NOW);

    let end = pages.iter().map(|page| lines(page)).sum();

    let missing = app.has_last_lines(415, end);
    assert!(missing >= lines(&pages[0]));
    let hits = app.archive.search(415, &format!("{} .", end - 1)).unwrap();
    assert_eq!(hits[0].lines, [end as u64 - 1]);
    assert!(
        !app.archive
            .view(415, WantedLines::default())
            .unwrap()
            .is_incomplete
    );
}

const GAP: &str = "[Lines are missing here. The numbers after this line are too low.]";

/// The saved log of a step that these frames are about, and whether it says that it is incomplete.
fn saved_after(frames: &[Frame]) -> (Vec<String>, bool) {
    let app = App::new();
    app.begins(415, NOW);
    for frame in frames {
        app.live.add(415, frame);
    }
    app.ends(415, NOW);
    let text = app.archive.text(415).unwrap();
    let view = app.archive.view(415, WantedLines::default()).unwrap();
    let says_so = text.starts_with("Lines can be missing in this log");
    assert_eq!(says_so, view.is_incomplete);
    (app.lines(415), says_so)
}

fn page(number: usize, text: &str) -> Frame {
    Frame::Page(format!("t_huge_{number}.log"), text.into())
}

fn page_end(number: usize) -> Frame {
    Frame::PageEnd(format!("t_huge_{number}.log"))
}

#[test]
fn a_saved_log_shows_where_the_last_lines_are_missing() {
    let piece = "x\n".repeat(CHUNK_BYTES / 2);
    let skipped = Frame::PageSkipped("t_huge_1.log".into(), 70_000);
    let mut full_page = vec![page(1, &piece); PAGE_BYTES / CHUNK_BYTES];
    full_page.push(page(1, "last of the page\n"));
    let full_and_ended = [&full_page[..], &[page_end(1)]].concat();
    let cut = [
        // A full piece has more behind it.
        vec![page(1, &piece)],
        vec![skipped],
        // The runner begins another page only for more lines.
        vec![page(1, "one\n"), page_end(1), page(2, "")],
        // And it does so once a page is full, even if that one was never seen.
        full_page,
        full_and_ended,
    ];
    for frames in cut {
        let (lines, says_so) = saved_after(&frames);
        assert_eq!(lines.last().unwrap(), GAP);
        assert!(says_so);
    }
}

#[test]
fn a_page_that_was_missed_leaves_a_mark_between_the_others() {
    let frames = [
        page(1, "one\n"),
        page_end(1),
        page(3, "three\n"),
        page_end(3),
    ];

    let (lines, says_so) = saved_after(&frames);

    assert_eq!(lines, ["one", GAP, "three"]);
    assert!(says_so);
}

#[test]
fn half_a_line_is_left_out_where_the_rest_is_missing() {
    let whole = "2026-12-24T09:47:37.5270989Z x\n";
    let mut piece = whole.repeat(CHUNK_BYTES / whole.len());
    piece.push_str(&whole[..CHUNK_BYTES - piece.len()]);

    let (lines, _) = saved_after(&[page(1, &piece)]);

    assert_eq!(lines[lines.len() - 2..], ["x", GAP]);
}

#[test]
fn a_saved_log_says_so_if_only_the_trace_had_some_of_its_lines() {
    let app = App::new();
    app.begins(415, NOW);
    app.prints(415, "one");
    app.says(415, "JobServerQueue", "Enqueue web console line queue: two");
    app.ends(415, NOW);

    assert_eq!(app.lines(415), ["one", "two"]);
    assert!(
        app.archive
            .view(415, WantedLines::default())
            .unwrap()
            .is_incomplete
    );
}

const LONG_STEPS: usize = 10;
const LINES_PER_STEP: usize = 20_000;

/// Prints 200,000 lines of 80 characters in ten steps, which is about what the app keeps at most.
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
            format!("{text:.<80}\n")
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
    app.github_says(415, "failure");
    took("failure summary", &|| drop(app.failure(415).unwrap()));
}

/// The log of a job that ran on GitHub, with one step.
fn github_log(job_id: u64, conclusion: &str, line: &str) -> GithubLog {
    GithubLog {
        repository: "octo/repo".into(),
        job: RunJob {
            job_id,
            name: Some("deploy".into()),
            status: Some("completed".into()),
            conclusion: Some(conclusion.into()),
            started_at: None,
            completed_at: None,
        },
        log: Transcript {
            is_complete: true,
            steps: vec![TranscriptStep {
                name: Some("Upload".into()),
                state: StepState::Failed,
                started_at: Some(NOW),
                ended_at: Some(NOW),
                first: 0,
                lines: vec![LogLine {
                    at: None,
                    text: line.into(),
                }],
            }],
        },
    }
}

#[test]
fn a_log_from_github_is_shown_and_searched_like_a_saved_one() {
    let app = App::new();
    let request = app.archive.begin_github_log();
    app.archive
        .show_from_github(request, github_log(900, "failure", "##[error]no room"));

    assert_eq!(app.lines(900), ["##[error]no room"]);
    assert_eq!(app.archive.search(900, "ROOM").unwrap()[0].lines, [0]);
    let error = app.archive.first_error(900).unwrap();
    assert_eq!(error, Some(Place { step: 0, line: 0 }));
    assert_eq!(app.archive.step_text(900, 0).unwrap(), "Error: no room\n");
    let summary = app.archive.github_failure_summary(900).unwrap();
    assert_eq!(summary.step, Some(0));
    assert!(summary.text.contains("Job: deploy"), "{}", summary.text);
}

#[test]
fn a_log_from_github_is_never_saved() {
    let app = App::new();
    let request = app.archive.begin_github_log();
    app.archive
        .show_from_github(request, github_log(900, "success", "done"));

    app.archive.keep_all();
    app.archive.tidy(&app.history, DAYS, NOW);

    assert_eq!(app.lines(900), ["done"], "it can still be read");
    assert_eq!(app.archive.job_ids(), [0; 0]);
    assert_eq!(app.archive.saved_size().unwrap(), SavedSize::default());
    let app = app.restart(NOW);
    let view = app.archive.view(900, WantedLines::default());
    assert!(matches!(view, Err(LogError::NotKept)));
}

#[test]
fn a_log_from_github_goes_away_with_the_saved_ones() {
    let app = App::new();
    let request = app.archive.begin_github_log();
    app.archive
        .show_from_github(request, github_log(900, "success", "done"));

    app.archive.delete_saved().unwrap();

    let view = app.archive.view(900, WantedLines::default());
    assert!(matches!(view, Err(LogError::NotKept)));
}

#[test]
fn a_log_from_github_that_comes_late_does_not_replace_a_newer_one() {
    let app = App::new();
    let slow = app.archive.begin_github_log();
    let quick = app.archive.begin_github_log();

    app.archive
        .show_from_github(quick, github_log(901, "success", "quick"));
    app.archive
        .show_from_github(slow, github_log(900, "success", "slow"));

    assert_eq!(app.lines(901), ["quick"]);
}

#[test]
fn a_log_from_github_hides_the_secrets_of_the_app() {
    let app = App::new();
    redact::remember("correct-horse/batteries+again");
    let request = app.archive.begin_github_log();
    app.archive.show_from_github(
        request,
        github_log(900, "failure", "env: correct-horse/batteries+again"),
    );

    assert_eq!(app.lines(900), ["env: [hidden]"]);
}

#[test]
fn only_a_job_that_failed_on_github_has_a_summary() {
    let app = App::new();
    let request = app.archive.begin_github_log();
    app.archive
        .show_from_github(request, github_log(900, "success", "done"));

    assert_eq!(app.archive.github_failure_summary(900), None);
    assert_eq!(app.archive.github_failure_summary(901), None);
}

#[test]
fn a_log_from_github_that_arrives_after_the_deletion_is_dropped() {
    let app = App::new();
    let request = app.archive.begin_github_log();

    app.archive.delete_saved().unwrap();
    app.archive
        .show_from_github(request, github_log(900, "success", "done"));

    let view = app.archive.view(900, WantedLines::default());
    assert!(matches!(view, Err(LogError::NotKept)));
}

#[tokio::test]
async fn a_download_from_github_stops_once_nobody_wants_its_log() {
    let app = App::new();
    let endless = std::future::pending::<()>;

    let first = app.archive.begin_github_log();
    let second = app.archive.begin_github_log();
    assert_eq!(app.archive.while_wanted(first, endless()).await, None);
    let download = async { "log" };
    let log = app.archive.while_wanted(second, download).await;
    assert_eq!(log, Some("log"));

    let deletion = async { app.archive.delete_saved().unwrap() };
    let (stopped, ()) = tokio::join!(app.archive.while_wanted(second, endless()), deletion);
    assert_eq!(stopped, None);
}
