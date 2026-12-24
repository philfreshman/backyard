//! The log of one step, from its page files and from the runner's trace.
//!
//! The runner holds back up to some 4 KB of a page file, until the step ends. A step that prints
//! little would look as if it hung. The trace has each line at once, but leaves lines out when
//! there are very many. So the pages say what the log is, and the trace only adds what is newer.

use super::kept_lines::KeptLines;
use super::lines::LineSplitter;
use super::trace::parse_time;
use super::{LogLine, StepState};
use std::collections::VecDeque;

/// More than the runner ever holds back, unless the lines are nearly empty.
const MAX_NEWEST_LINES: usize = 500;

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
    /// Lines of a page that the trace hasn't shown yet.
    awaited: VecDeque<String>,
    source: Source,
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
        }
    }

    pub(super) fn start(&mut self, at: u64) {
        self.state = StepState::Running;
        self.started_at = Some(at);
    }

    pub(super) fn end(&mut self, state: StepState, at: Option<u64>) {
        self.state = state;
        self.ended_at = at.or(self.ended_at);
    }

    pub fn lines(&self) -> &KeptLines {
        &self.lines
    }

    /// The lines after those, which may still change.
    pub fn newest(&self) -> &VecDeque<LogLine> {
        &self.newest
    }

    /// Frees `bytes` or a little more, unless the step has less.
    pub(super) fn drop_oldest_bytes(&mut self, bytes: usize) {
        let target = self.lines.bytes().saturating_sub(bytes);
        while self.lines.bytes() > target {
            self.lines.drop_oldest();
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

    pub(super) fn add_page(&mut self, bytes: &[u8]) {
        self.use_pages();
        for line in self.page.push(bytes) {
            let line = page_line(line);
            self.match_with_trace(&line.text);
            self.lines.add(line);
        }
    }

    /// The next lines of its pages won't come, since many more follow.
    pub(super) fn skip_page(&mut self, lines: u32) {
        self.use_pages();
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
    }

    /// Everything of a page has arrived. The lines of the trace aren't needed once the step is over.
    pub(super) fn end_page(&mut self) {
        self.finish_line();
        if self.state.is_over() {
            self.newest.clear();
            self.awaited.clear();
        }
    }

    pub(super) fn add_from_trace(&mut self, line: LogLine) {
        if line.text.is_empty() {
            return;
        }
        match self.awaited.iter().position(|text| *text == line.text) {
            Some(position) => drop(self.awaited.drain(..=position)),
            None => push_within(&mut self.newest, line, MAX_NEWEST_LINES),
        }
    }

    /// Nothing more will come, so what no page had is part of the log.
    pub(super) fn settle(&mut self) {
        self.finish_line();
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
        match self.newest.iter().position(|line| line.text == text) {
            Some(position) => drop(self.newest.drain(..=position)),
            None => push_within(&mut self.awaited, text.to_string(), MAX_NEWEST_LINES),
        }
    }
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
    fn the_pages_have_the_last_word() {
        let mut step = running();
        trace(&mut step, &["same", "same", "odd"]);
        step.add_page(&page(&["same", "same", "last"]));

        step.end(StepState::Succeeded, None);
        step.end_page();

        assert_eq!(shown(&step), (vec!["same", "same", "last"], 0));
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
