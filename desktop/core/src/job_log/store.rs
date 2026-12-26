//! The logs of the running jobs in memory, and of those that ended until they are saved.

use super::frames::Frame;
use super::job::JobLog;
use super::{KeptLines, LogLine, StepLog, StepState};
use crate::log_archive::{LogPart, Transcript, TranscriptStep};
use serde::{Deserialize, Serialize};
use std::sync::{Mutex, MutexGuard, PoisonError};
use std::time::Duration;
use tokio::time::Instant;

/// How many logs that can't be saved stay here. The oldest go first.
const MAX_UNSAVED: usize = 5;
/// How many lines the window gets at once.
pub const MAX_LINES_AT_ONCE: usize = 2000;
/// The runner needs some seconds until its first step. After this time it isn't coming.
const FIRST_STEP_TIMEOUT: Duration = Duration::from_secs(60);

struct Kept {
    job_id: u64,
    began: Instant,
    has_ended: bool,
    /// The rest of the log will never come, although the job may go on.
    is_broken_off: bool,
    /// Saving it was tried. Until then it stays, however many other jobs end at the same time.
    is_unsaved: bool,
    log: JobLog,
}

impl Kept {
    fn is_incomplete(&self) -> bool {
        self.is_broken_off || (self.has_ended && self.log.may_lack_lines())
    }

    fn state(&self) -> LogState {
        let has_steps = !self.log.steps().is_empty();
        let is_late = self.began.elapsed() > FIRST_STEP_TIMEOUT;
        match (has_steps, self.has_ended) {
            (true, true) => LogState::Ended,
            (true, false) => LogState::Following,
            (false, false) if !is_late => LogState::Waiting,
            (false, _) => LogState::Unavailable,
        }
    }

    /// The step that runs. Between two steps it is the last one, and in the end the one that failed
    /// first.
    fn current_step(&self) -> Option<usize> {
        let steps = self.log.steps();
        let is = |state: StepState| move |step: &StepLog| step.state == state;
        let running = steps.iter().rposition(is(StepState::Running));
        let failed = || steps.iter().position(is(StepState::Failed));
        running
            .or_else(|| failed().filter(|_| self.has_ended))
            .or_else(|| steps.iter().rposition(|step| step.started_at.is_some()))
            .or_else(|| steps.iter().rposition(|step| !step.lines().is_empty()))
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum LogState {
    /// The runner is starting.
    Waiting,
    Following,
    Ended,
    /// The files aren't there, or look different from what the app knows.
    Unavailable,
}

/// Which lines the window wants next.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Deserialize)]
pub struct WantedLines {
    /// The position of the step, or `None` for the current one.
    pub step: Option<usize>,
    /// The number of the first line of this step that it doesn't have yet, or `None` if it has none.
    pub from: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct JobLogView {
    pub state: LogState,
    /// The log ended before the job did, so its last lines are missing.
    pub is_incomplete: bool,
    pub steps: Vec<StepView>,
    /// The position of the step that is worth looking at now.
    pub current: Option<usize>,
    pub shown: Option<ShownLines>,
}

/// Times are in ms since 1970.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StepView {
    pub name: Option<String>,
    pub state: StepState,
    pub started_at: Option<u64>,
    pub ended_at: Option<u64>,
    pub has_lines: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ShownLines {
    pub step: usize,
    /// The number of the first of `lines`, counted from 0. It is higher than what was asked for
    /// if there were too many lines in between.
    pub first: u64,
    /// The number of the oldest line that [`JobLogs::earlier`] still has.
    pub oldest: u64,
    pub lines: Vec<LogLine>,
    /// The lines after those. They may still change, so they come again each time.
    pub newest: Vec<LogLine>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EarlierLines {
    pub first: u64,
    pub oldest: u64,
    pub lines: Vec<LogLine>,
}

#[derive(Default)]
pub struct JobLogs {
    /// In the order in which the jobs began.
    kept: Mutex<Vec<Kept>>,
}

impl JobLogs {
    pub fn begin(&self, job_id: u64) {
        let mut kept = self.lock();
        kept.retain(|job| job.job_id != job_id);
        kept.push(Kept {
            job_id,
            began: Instant::now(),
            has_ended: false,
            is_broken_off: false,
            is_unsaved: false,
            log: JobLog::default(),
        });
    }

    pub fn add(&self, job_id: u64, frame: &Frame) {
        if let Some(job) = find(&mut self.lock(), job_id) {
            match frame {
                Frame::Trace(bytes) => job.log.add_trace(bytes),
                Frame::Page(name, bytes) => job.log.add_page(name, bytes),
                Frame::PageSkipped(name, lines) => job.log.skip_page(name, *lines),
                Frame::PageEnd(name) => job.log.end_page(name),
            }
        }
    }

    /// Nothing more will come of this job.
    pub fn end(&self, job_id: u64) {
        let mut kept = self.lock();
        if let Some(job) = find(&mut kept, job_id).filter(|job| !job.has_ended) {
            job.has_ended = true;
            job.log.end();
        }
    }

    /// The log of this job that ended can't be saved now, or has nothing to save.
    pub fn stay_unsaved(&self, job_id: u64) {
        let mut kept = self.lock();
        if let Some(job) = find(&mut kept, job_id) {
            job.is_unsaved = job.has_ended;
        }
        while kept.iter().filter(|job| job.is_unsaved).count() > MAX_UNSAVED {
            let Some(oldest) = kept.iter().position(|job| job.is_unsaved) else {
                return;
            };
            kept.remove(oldest);
        }
    }

    /// Nothing more will come, although there was more to say.
    pub fn break_off(&self, job_id: u64) {
        if let Some(job) = find(&mut self.lock(), job_id).filter(|job| !job.has_ended) {
            job.is_broken_off = true;
        }
        self.end(job_id);
    }

    /// Everything there is of a job's log now. It is complete only once the job is over.
    pub fn transcript(&self, job_id: u64) -> Option<Transcript> {
        let mut kept = self.lock();
        let job = find(&mut kept, job_id)?;
        Some(Transcript {
            is_complete: job.has_ended && !job.is_incomplete(),
            steps: job.log.steps().iter().map(TranscriptStep::of).collect(),
        })
    }

    /// Lets go of the log of a job that ended.
    pub fn forget(&self, job_id: u64) {
        self.lock()
            .retain(|job| job.job_id != job_id || !job.has_ended);
    }

    /// The jobs that ended and whose log is still here.
    pub fn ended(&self) -> Vec<u64> {
        let kept = self.lock();
        let ended = kept.iter().filter(|job| job.has_ended);
        ended.map(|job| job.job_id).collect()
    }

    /// The jobs whose log can be shown.
    pub fn job_ids(&self) -> Vec<u64> {
        self.lock().iter().map(|job| job.job_id).collect()
    }

    pub fn view(&self, job_id: u64, wanted: WantedLines) -> Option<JobLogView> {
        let mut kept = self.lock();
        let job = find(&mut kept, job_id)?;
        let current = job.current_step();
        Some(JobLogView {
            state: job.state(),
            is_incomplete: job.is_incomplete(),
            steps: job.log.steps().iter().map(StepView::of).collect(),
            current,
            shown: wanted
                .step
                .or(current)
                .and_then(|step| shown_lines(&job.log, step, wanted.from)),
        })
    }

    /// The lines just before number `before`.
    pub fn earlier(&self, job_id: u64, step: usize, before: u64) -> Option<EarlierLines> {
        let mut kept = self.lock();
        let lines = lines_of(&mut kept, job_id, step)?;
        let oldest = lines.first();
        let end = position(before, oldest).min(lines.len());
        let begin = end.saturating_sub(MAX_LINES_AT_ONCE);
        Some(EarlierLines {
            first: oldest + begin as u64,
            oldest,
            lines: lines.range(begin, end).cloned().collect(),
        })
    }

    /// The lines from number `from` on, without those that may still change.
    pub fn lines_from(&self, job_id: u64, step: usize, from: u64) -> Option<LogPart> {
        let mut kept = self.lock();
        let lines = lines_of(&mut kept, job_id, step)?;
        let oldest = lines.first();
        let begin = position(from, oldest).min(lines.len());
        Some(LogPart {
            first: oldest + begin as u64,
            oldest,
            end: oldest + lines.len() as u64,
            lines: lines
                .range(begin, begin + MAX_LINES_AT_ONCE)
                .cloned()
                .collect(),
        })
    }

    /// A log that couldn't be read must not keep the window from the others.
    fn lock(&self) -> MutexGuard<'_, Vec<Kept>> {
        self.kept.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

impl StepView {
    fn of(step: &StepLog) -> Self {
        Self {
            name: step.name.clone(),
            state: step.state,
            started_at: step.started_at,
            ended_at: step.ended_at,
            has_lines: !step.lines().is_empty() || !step.newest().is_empty(),
        }
    }
}

impl TranscriptStep {
    /// A step that hasn't ended counts as one whose end nobody saw.
    pub(super) fn of(step: &StepLog) -> Self {
        let lines = step.lines();
        Self {
            name: step.name.clone(),
            state: match step.state {
                state if state.is_over() => state,
                _ => StepState::Unknown,
            },
            started_at: step.started_at,
            ended_at: step.ended_at,
            first: lines.first(),
            lines: lines.iter().chain(step.newest()).cloned().collect(),
        }
    }
}

fn find(kept: &mut [Kept], job_id: u64) -> Option<&mut Kept> {
    kept.iter_mut().find(|job| job.job_id == job_id)
}

fn lines_of(kept: &mut [Kept], job_id: u64, step: usize) -> Option<&KeptLines> {
    Some(find(kept, job_id)?.log.steps().get(step)?.lines())
}

/// Where a line with this number is.
fn position(number: u64, oldest: u64) -> usize {
    usize::try_from(number.saturating_sub(oldest)).unwrap_or(usize::MAX)
}

fn shown_lines(log: &JobLog, step: usize, from: Option<u64>) -> Option<ShownLines> {
    let shown = log.steps().get(step)?;
    let lines = shown.lines();
    let oldest = lines.first();
    let last_ones = lines.len().saturating_sub(MAX_LINES_AT_ONCE);
    let wanted = from.map_or(0, |from| position(from, oldest));
    let begin = wanted.max(last_ones).min(lines.len());
    Some(ShownLines {
        step,
        first: oldest + begin as u64,
        oldest,
        lines: lines.range(begin, lines.len()).cloned().collect(),
        newest: shown.newest().iter().cloned().collect(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    const JOB_ID: u64 = 7;
    const PAGE: &str = "t_a_1.log";

    fn started(names: &[&str]) -> JobLogs {
        let logs = JobLogs::default();
        logs.begin(JOB_ID);
        for name in names {
            says(
                &logs,
                "StepsRunner",
                &format!("Processing step: DisplayName='{name}'"),
            );
        }
        logs
    }

    fn says(logs: &JobLogs, source: &str, message: &str) {
        let entry = format!("[2026-12-24 09:47:37Z INFO {source}] {message}\n");
        logs.add(JOB_ID, &Frame::Trace(entry.into_bytes()));
    }

    fn prints(logs: &JobLogs, count: usize) {
        let lines: String = (0..count).map(|n| format!("{n}\n")).collect();
        logs.add(JOB_ID, &Frame::Page(PAGE.into(), lines.into_bytes()));
    }

    fn state(logs: &JobLogs) -> LogState {
        logs.view(JOB_ID, WantedLines::default()).unwrap().state
    }

    /// The step, the number of the first line, and how many there are.
    fn shown(logs: &JobLogs, step: Option<usize>, from: Option<u64>) -> (usize, u64, usize) {
        let view = logs.view(JOB_ID, WantedLines { step, from }).unwrap();
        let shown = view.shown.unwrap();
        (shown.step, shown.first, shown.lines.len())
    }

    #[test]
    fn the_window_gets_only_the_lines_it_lacks() {
        let logs = started(&["Build"]);
        prints(&logs, 10);

        assert_eq!(shown(&logs, None, None), (0, 0, 10));
        assert_eq!(shown(&logs, Some(0), Some(7)), (0, 7, 3));
        assert_eq!(shown(&logs, Some(0), Some(10)), (0, 10, 0));
        assert_eq!(shown(&logs, Some(0), Some(99)), (0, 10, 0));
    }

    #[test]
    fn a_long_log_starts_with_its_last_lines_and_goes_back_on_request() {
        let logs = started(&["Build"]);
        prints(&logs, 5000);

        assert_eq!(shown(&logs, None, None), (0, 3000, 2000));
        assert_eq!(
            shown(&logs, None, Some(10)),
            (0, 3000, 2000),
            "too far behind"
        );

        let earlier = logs.earlier(JOB_ID, 0, 3000).unwrap();
        assert_eq!((earlier.first, earlier.lines.len()), (1000, 2000));
        assert_eq!(earlier.lines[0].text, "1000");
        let earliest = logs.earlier(JOB_ID, 0, 1000).unwrap();
        assert_eq!((earliest.first, earliest.lines.len()), (0, 1000));
    }

    #[test]
    fn a_step_or_a_job_that_is_not_there_has_no_lines() {
        let logs = started(&["Build"]);
        let wanted = WantedLines {
            step: Some(5),
            from: None,
        };

        assert_eq!(logs.view(JOB_ID, wanted).unwrap().shown, None);
        assert_eq!(logs.view(8, WantedLines::default()), None);
        assert_eq!(logs.earlier(JOB_ID, 5, 0), None);
    }

    #[test]
    fn the_current_step_is_the_last_one_until_the_job_is_over() {
        let logs = started(&["Build"]);
        let ends = |result: &str| {
            let message = format!("Update job result with current step result '{result}'.");
            says(&logs, "StepsRunner", &message);
        };
        let current = || logs.view(JOB_ID, WantedLines::default()).unwrap().current;
        ends("Failed");
        says(
            &logs,
            "StepsRunner",
            "Processing step: DisplayName='Report'",
        );
        assert_eq!(current(), Some(1));
        ends("Succeeded");
        assert_eq!(current(), Some(1), "between two steps");

        logs.end(JOB_ID);

        assert_eq!(current(), Some(0), "the one that failed");
    }

    #[tokio::test(start_paused = true)]
    async fn says_when_no_step_comes() {
        let logs = started(&[]);
        assert_eq!(state(&logs), LogState::Waiting);

        tokio::time::advance(FIRST_STEP_TIMEOUT + Duration::from_secs(1)).await;
        assert_eq!(state(&logs), LogState::Unavailable);

        says(&logs, "StepsRunner", "Processing step: DisplayName='Late'");
        assert_eq!(state(&logs), LogState::Following);
    }

    #[test]
    fn keeps_the_last_logs_that_cannot_be_saved_and_all_others() {
        let logs = JobLogs::default();
        for job_id in 1..=9 {
            logs.begin(job_id);
        }
        for job_id in 2..=9 {
            logs.end(job_id);
        }
        assert_eq!(logs.job_ids().len(), 9, "nobody tried to save them yet");

        for job_id in (1..=9).filter(|job_id| *job_id != 3) {
            logs.stay_unsaved(job_id);
        }

        assert_eq!(logs.job_ids(), [1, 3, 5, 6, 7, 8, 9]);
    }

    #[test]
    fn hands_out_lines_from_the_middle_of_a_log() {
        let logs = started(&["Build"]);
        prints(&logs, 5000);

        let part = logs.lines_from(JOB_ID, 0, 100).unwrap();

        assert_eq!((part.first, part.oldest, part.end), (100, 0, 5000));
        assert_eq!((part.lines.len(), &*part.lines[0].text), (2000, "100"));
        assert_eq!(logs.lines_from(JOB_ID, 0, 9999).unwrap().lines, []);
        assert_eq!(logs.lines_from(JOB_ID, 5, 0), None);
    }

    #[test]
    fn everything_of_a_log_includes_the_newest_lines() {
        let logs = started(&["Build", "Test"]);
        prints(&logs, 2);
        says(
            &logs,
            "JobServerQueue",
            "Enqueue web console line queue: newest",
        );

        let running = logs.transcript(JOB_ID).unwrap();
        logs.end(JOB_ID);
        let ended = logs.transcript(JOB_ID).unwrap();

        assert!(!running.is_complete && ended.is_complete);
        assert_eq!(running.steps, ended.steps);
        let build = &running.steps[0];
        assert_eq!(build.state, StepState::Unknown);
        assert_eq!(logs.transcript(8), None);
    }

    #[test]
    fn a_log_that_was_broken_off_says_so() {
        let logs = started(&["Build"]);

        logs.break_off(JOB_ID);
        logs.end(JOB_ID);

        let view = logs.view(JOB_ID, WantedLines::default()).unwrap();
        assert!(view.is_incomplete);
        assert_eq!(view.state, LogState::Ended);
        assert!(!logs.transcript(JOB_ID).unwrap().is_complete);
    }

    #[test]
    fn forgets_only_what_ended() {
        let logs = JobLogs::default();
        for job_id in 1..=3 {
            logs.begin(job_id);
        }
        logs.end(1);
        logs.end(2);
        assert_eq!(logs.ended(), [1, 2]);

        logs.forget(2);
        logs.forget(3);

        assert_eq!(logs.job_ids(), [1, 3]);
    }
}
