//! The log of one step, from its page files and from the runner's trace.
//!
//! The runner holds back up to some 4 KB of a page file, until the step ends. A step that prints
//! little would look as if it hung. The trace has each line at once, but leaves lines out when
//! there are very many. So the pages say what the log is, and the trace only adds what is newer.

use super::downloaded::KnownStep;
use super::kept_lines::KeptLines;
use super::lines::LineSplitter;
use super::page_progress::PageProgress;
use super::trace::parse_time;
use super::{LogLine, StepState};
use std::collections::VecDeque;
use std::hash::{DefaultHasher, Hash, Hasher};

/// More than the runner ever holds back, unless the lines are nearly empty.
const MAX_NEWEST_LINES: usize = 500;

/// How much of a line is compared. The end of a long one may be cut at another place in the trace,
/// where more comes before it.
const COMPARED_BYTES: usize = 1024;

/// What a line takes besides its text. It counts, or empty lines would cost nothing.
const LINE_BYTES: usize = std::mem::size_of::<LogLine>();

/// Stands where lines are missing whose number nobody knows.
const GAP: &str = "[Lines are missing here. The numbers after this line are too low.]";

pub struct StepLog {
    pub(super) record: Option<String>,
    pub name: Option<String>,
    pub state: StepState,
    pub started_at: Option<u64>,
    pub ended_at: Option<u64>,
    page: LineSplitter,
    lines: KeptLines,
    /// Lines from the trace that no page has yet.
    newest: VecDeque<LogLine>,
    /// The lines of a page that the trace hasn't shown yet, as hashes: made-up steps could take
    /// hundreds of MB with the text.
    awaited: VecDeque<u64>,
    source: Source,
    /// Whether everything of the pages so far has arrived.
    pages_ended: bool,
    progress: PageProgress,
    may_lack_lines: bool,
}

/// Where the lines come from.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Source {
    /// Only from the trace so far.
    Trace,
    /// From the job's own page, because the step's page was missed.
    JobPage,
    Pages,
}

impl StepLog {
    pub(super) fn new(record: Option<String>, name: Option<String>, state: StepState) -> Self {
        Self {
            record,
            name,
            state,
            started_at: None,
            ended_at: None,
            page: LineSplitter::default(),
            lines: KeptLines::default(),
            newest: VecDeque::new(),
            awaited: VecDeque::new(),
            source: Source::Trace,
            pages_ended: false,
            progress: PageProgress::default(),
            may_lack_lines: false,
        }
    }

    /// A step that is over, whose lines are still to be added.
    pub(super) fn known(step: KnownStep) -> Self {
        Self {
            started_at: step.started_at,
            ended_at: step.ended_at,
            ..Self::new(None, step.name, step.state)
        }
    }

    pub(super) fn add_line(&mut self, line: LogLine) {
        self.lines.add(line);
    }

    pub(super) fn start(&mut self, at: u64) {
        self.state = StepState::Running;
        self.started_at = Some(at);
    }

    pub(super) fn end(&mut self, state: StepState, at: Option<u64>) {
        self.state = state;
        self.ended_at = at.or(self.ended_at);
        self.drop_trace_if_complete();
    }

    pub fn lines(&self) -> &KeptLines {
        &self.lines
    }

    /// The lines after those, which may still change.
    pub fn newest(&self) -> &VecDeque<LogLine> {
        &self.newest
    }

    /// How much memory its lines take.
    pub(super) fn bytes(&self) -> usize {
        let newest: usize = self.newest.iter().map(|line| line.text.len()).sum();
        let count = self.lines.len() + self.newest.len();
        self.lines.bytes() + newest + count * LINE_BYTES
    }

    /// Frees `bytes` or a little more, unless the step has less.
    pub(super) fn drop_oldest_bytes(&mut self, bytes: usize) {
        let mut freed = 0;
        while freed < bytes {
            let oldest = self.lines.drop_oldest().or_else(|| self.newest.pop_front());
            let Some(line) = oldest else { return };
            freed += line.text.len() + LINE_BYTES;
        }
    }

    /// Whether it needs lines from the job's own page: a step can be so quick that the runner
    /// deletes its page before anybody sees it.
    pub(super) fn may_lack_page(&self) -> bool {
        self.source == Source::Trace
            && !matches!(self.state, StepState::Pending | StepState::Skipped)
    }

    /// Takes over the lines of the job's page that were written while the step ran.
    pub(super) fn add_from_job_page<'a>(&mut self, lines: impl Iterator<Item = &'a LogLine>) {
        self.source = Source::JobPage;
        self.newest.clear();
        for line in lines {
            self.lines.add(line.clone());
        }
    }

    /// Whether lines may be missing that the app didn't let go of itself.
    pub(super) fn may_lack_lines(&self) -> bool {
        self.may_lack_lines
    }

    /// What comes next is from this page. The runner counts the pages of a step from 1.
    pub(super) fn go_to_page(&mut self, number: u32) {
        if self.progress.go_to(number) {
            self.use_pages();
            self.newest.clear();
            self.awaited.clear();
            self.mark_gap();
        }
    }

    fn mark_gap(&mut self) {
        self.may_lack_lines = true;
        // Half a line may be left, and even its time can be cut.
        self.page = LineSplitter::default();
        self.lines.add(LogLine {
            at: None,
            text: GAP.into(),
        });
    }

    pub(super) fn add_page(&mut self, bytes: &[u8]) {
        self.use_pages();
        let mut messages = 0;
        for line in self.page.push(bytes) {
            let line = page_line(line);
            messages += usize::from(line.at.is_some());
            self.match_with_trace(&line.text);
            self.lines.add(line);
        }
        self.progress.add(bytes.len(), messages);
    }

    /// The next lines of its pages won't come, since many more follow.
    pub(super) fn skip_page(&mut self, lines: u32) {
        self.use_pages();
        self.progress.skip();
        self.page = LineSplitter::default();
        self.lines.skip(lines);
        // They may be among the skipped ones.
        self.newest.clear();
        self.awaited.clear();
    }

    fn use_pages(&mut self) {
        if self.source == Source::JobPage {
            // The page turned up after all.
            self.lines.clear();
        }
        self.source = Source::Pages;
        self.pages_ended = false;
    }

    /// Everything of a page has arrived.
    pub(super) fn end_page(&mut self) {
        self.finish_line();
        self.pages_ended = true;
        self.progress.end();
        self.drop_trace_if_complete();
    }

    /// The lines of the trace aren't needed once the step is over and its pages are here. Either can
    /// be known first.
    fn drop_trace_if_complete(&mut self) {
        if self.state.is_over() && self.pages_ended {
            self.newest.clear();
            self.awaited.clear();
        }
    }

    pub(super) fn add_from_trace(&mut self, line: LogLine) {
        if line.text.is_empty() {
            return;
        }
        let awaited = hash_of(beginning(&line.text));
        match self.awaited.iter().position(|hash| *hash == awaited) {
            Some(position) => {
                self.awaited.drain(..=position);
                // The pages have a later line, so they have these too.
                self.newest.clear();
            }
            None => push_within(&mut self.newest, line, MAX_NEWEST_LINES),
        }
    }

    /// Nothing more will come, so what no page had is part of the log.
    pub(super) fn settle(&mut self) {
        if self.progress.is_cut() {
            self.mark_gap();
        } else if self.newest.is_empty() {
            self.finish_line();
        }
        // Otherwise the page broke off in a line that the trace has as a whole.
        self.awaited = VecDeque::new();
        // The trace has only the first line of a message, and leaves some out if there are many.
        self.may_lack_lines |= !self.newest.is_empty();
        for line in std::mem::take(&mut self.newest) {
            self.lines.add(line);
        }
    }

    fn finish_line(&mut self) {
        if let Some(line) = self.page.finish() {
            self.lines.add(page_line(line));
        }
    }

    /// Lines come in the same order in both, so all before a match are in the pages as well.
    fn match_with_trace(&mut self, text: &str) {
        if text.is_empty() {
            return;
        }
        let begin = beginning(text);
        let is_same = |line: &LogLine| beginning(&line.text) == begin;
        match self.newest.iter().position(is_same) {
            Some(position) => drop(self.newest.drain(..=position)),
            None => push_within(&mut self.awaited, hash_of(begin), MAX_NEWEST_LINES),
        }
    }
}

fn beginning(text: &str) -> &[u8] {
    &text.as_bytes()[..text.len().min(COMPARED_BYTES)]
}

fn hash_of(text: &[u8]) -> u64 {
    let mut hasher = DefaultHasher::new();
    text.hash(&mut hasher);
    hasher.finish()
}

fn push_within<T>(queue: &mut VecDeque<T>, item: T, limit: usize) {
    queue.push_back(item);
    if queue.len() > limit {
        queue.pop_front();
    }
}

/// `2026-12-24T09:47:37.5270989Z text`. Further lines of the same message have no time.
pub(super) fn page_line(line: String) -> LogLine {
    let timed = line
        .split_once(' ')
        .and_then(|(time, text)| Some((parse_time(time)?, text.to_string())));
    match timed {
        Some((at, text)) => LogLine { at: Some(at), text },
        None => LogLine {
            at: None,
            text: line,
        },
    }
}

#[cfg(test)]
mod tests {
    use super::super::lines::MAX_LINE_BYTES;
    use super::*;

    const TIME: &str = "2026-12-24T09:47:37.5270989Z";

    fn running() -> StepLog {
        StepLog::new(None, None, StepState::Running)
    }

    fn page(lines: &[&str]) -> Vec<u8> {
        let lines = lines.iter().map(|line| format!("{TIME} {line}\n"));
        lines.collect::<String>().into_bytes()
    }

    fn trace(step: &mut StepLog, lines: &[&str]) {
        for text in lines {
            step.add_from_trace(LogLine {
                at: Some(1),
                text: text.to_string(),
            });
        }
    }

    /// What the window shows, and how many of these lines may still change.
    fn shown(step: &StepLog) -> (Vec<&str>, usize) {
        let lines = step.lines().iter().chain(step.newest());
        (
            lines.map(|l| l.text.as_str()).collect(),
            step.newest().len(),
        )
    }

    #[test]
    fn reads_the_time_and_the_text_of_a_page() {
        let mut step = running();

        step.add_page(&page(&["##[error]first", "", "  indented"]));
        step.add_page(b"second of the same message\n");

        let lines: Vec<_> = step.lines().iter().map(|l| l.text.as_str()).collect();
        assert_eq!(
            lines,
            [
                "##[error]first",
                "",
                "  indented",
                "second of the same message"
            ]
        );
        assert_eq!(
            step.lines().iter().next().unwrap().at,
            Some(1_798_105_657_527)
        );
        assert_eq!(step.lines().iter().last().unwrap().at, None);
    }

    #[test]
    fn shows_a_line_before_the_runner_writes_the_page() {
        let mut step = running();

        trace(&mut step, &["one", "two"]);
        assert_eq!(shown(&step), (vec!["one", "two"], 2));

        step.add_page(&page(&["one"]));
        assert_eq!(shown(&step), (vec!["one", "two"], 1));

        step.add_page(&page(&["two"]));
        assert_eq!(shown(&step), (vec!["one", "two"], 0));
    }

    #[test]
    fn a_page_may_be_quicker_than_the_trace() {
        let mut step = running();

        step.add_page(&page(&["one", "", "two"]));
        trace(&mut step, &["one", "two", "three"]);

        assert_eq!(shown(&step), (vec!["one", "", "two", "three"], 1));
    }

    #[test]
    fn lines_that_the_trace_left_out_come_from_the_page() {
        let mut step = running();
        trace(&mut step, &["1", "2", "5"]);

        step.add_page(&page(&["1", "2", "3", "4", "5", "6"]));

        assert_eq!(shown(&step), (vec!["1", "2", "3", "4", "5", "6"], 0));
    }

    #[test]
    fn a_page_that_was_ahead_with_lines_the_trace_left_out_does_not_repeat_the_rest() {
        let mut step = running();
        step.add_page(&page(&["1", "2", "3", "4"]));

        trace(&mut step, &["1", "4", "5"]);

        assert_eq!(shown(&step), (vec!["1", "2", "3", "4", "5"], 1));
    }

    #[test]
    fn lines_of_the_trace_that_come_far_too_late_do_not_stay_below_the_page() {
        let mut step = running();
        let lines: Vec<String> = (0..2000).map(|n| n.to_string()).collect();
        let lines: Vec<&str> = lines.iter().map(String::as_str).collect();
        step.add_page(&page(&lines));

        trace(&mut step, &lines[1000..]);

        assert_eq!(shown(&step), (lines, 0));
    }

    #[test]
    fn a_line_that_is_cut_is_still_the_same_line() {
        let mut step = running();
        let text = "x".repeat(3 * MAX_LINE_BYTES);
        let mut in_trace = LineSplitter::default();
        let cut = in_trace.push(format!("{text}\n").as_bytes());

        trace(&mut step, &[&cut[0]]);
        step.add_page(&page(&[&text]));
        assert_eq!(shown(&step).1, 0);

        trace(&mut step, &[&cut[0]]);
        step.add_page(&page(&[&text]));
        assert_eq!(shown(&step).1, 0);
    }

    #[test]
    fn a_page_may_end_before_the_trace_says_that_the_step_is_over() {
        let mut step = running();
        step.add_page(&page(&["one"]));
        trace(&mut step, &["one", "odd"]);

        step.end_page();
        step.end(StepState::Succeeded, None);
        step.settle();

        assert_eq!(shown(&step), (vec!["one"], 0));
    }

    #[test]
    fn the_pages_have_the_last_word() {
        let mut step = running();
        trace(&mut step, &["same", "same", "odd"]);
        step.add_page(&page(&["same", "same", "last"]));

        step.end(StepState::Succeeded, None);
        step.end_page();

        assert_eq!(shown(&step), (vec!["same", "same", "last"], 0));
    }

    #[test]
    fn a_line_that_a_page_breaks_off_in_is_not_there_twice() {
        for broken_off in ["2026-12-24T09:4", "2026-12-24T09:47:37.5270989Z tw"] {
            let mut step = running();
            trace(&mut step, &["one", "two", "three"]);
            step.add_page(&page(&["one"]));
            step.add_page(broken_off.as_bytes());

            step.settle();

            assert_eq!(shown(&step), (vec!["one", "two", "three"], 0));
        }
    }

    #[test]
    fn a_step_whose_page_was_never_seen_keeps_the_lines_of_the_trace() {
        let mut step = running();
        trace(&mut step, &["quick"]);
        step.end(StepState::Succeeded, None);

        step.settle();

        assert_eq!(shown(&step), (vec!["quick"], 0));
    }
}
