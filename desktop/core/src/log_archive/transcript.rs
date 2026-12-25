//! The log of a job as it is saved, searched and exported, wherever it came from. It knows
//! nothing of containers or files.

use crate::job_log::{
    EarlierLines, JobLogView, LogLine, LogState, ShownLines, StepState, StepView, WantedLines,
    MAX_LINES_AT_ONCE,
};
use serde::{Deserialize, Serialize};

/// The steps of a job and all their lines.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Transcript {
    /// Whether the app saw the log up to the end of the job.
    pub is_complete: bool,
    pub steps: Vec<TranscriptStep>,
}

/// Times are in ms since 1970.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TranscriptStep {
    pub name: Option<String>,
    pub state: StepState,
    pub started_at: Option<u64>,
    pub ended_at: Option<u64>,
    /// The number of the first of `lines`, counted from 0. So many lines before it are missing,
    /// because the step printed more than the app keeps.
    pub first: u64,
    pub lines: Vec<LogLine>,
}

/// Lines from somewhere in a step.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LogPart {
    /// The number of the first of `lines`, counted from 0.
    pub first: u64,
    /// The number of the oldest line there is.
    pub oldest: u64,
    /// The number after the last line there is.
    pub end: u64,
    pub lines: Vec<LogLine>,
}

impl Transcript {
    /// Answers like the log of a running job does, but nothing will change any more.
    pub fn view(&self, wanted: WantedLines) -> JobLogView {
        let current = self.step_worth_looking_at();
        let shown = wanted.step.or(current);
        JobLogView {
            state: LogState::Ended,
            is_incomplete: !self.is_complete,
            steps: self.steps.iter().map(TranscriptStep::view).collect(),
            current,
            shown: shown.and_then(|step| self.shown_lines(step, wanted.from)),
        }
    }

    /// The first step that failed, or else the last one that did something.
    pub(super) fn step_worth_looking_at(&self) -> Option<usize> {
        let steps = &self.steps;
        self.failed_step()
            .or_else(|| steps.iter().rposition(|step| step.started_at.is_some()))
            .or_else(|| steps.iter().rposition(|step| !step.lines.is_empty()))
    }

    pub(super) fn failed_step(&self) -> Option<usize> {
        let mut steps = self.steps.iter();
        steps.position(|step| step.state == StepState::Failed)
    }

    fn shown_lines(&self, step: usize, from: Option<u64>) -> Option<ShownLines> {
        let shown = self.steps.get(step)?;
        let last_ones = shown.lines.len().saturating_sub(MAX_LINES_AT_ONCE);
        let begin = from.map_or(0, |from| shown.index(from)).max(last_ones);
        let part = shown.part(begin, shown.lines.len());
        Some(ShownLines {
            step,
            first: part.first,
            oldest: part.oldest,
            lines: part.lines,
            newest: Vec::new(),
        })
    }

    /// The lines just before number `before`.
    pub fn earlier(&self, step: usize, before: u64) -> Option<EarlierLines> {
        let shown = self.steps.get(step)?;
        let end = shown.index(before);
        let part = shown.part(end.saturating_sub(MAX_LINES_AT_ONCE), end);
        Some(EarlierLines {
            first: part.first,
            oldest: part.oldest,
            lines: part.lines,
        })
    }

    /// The lines from number `from` on.
    pub fn lines_from(&self, step: usize, from: u64) -> Option<LogPart> {
        let shown = self.steps.get(step)?;
        let begin = shown.index(from);
        Some(shown.part(begin, begin + MAX_LINES_AT_ONCE))
    }
}

impl TranscriptStep {
    /// The name that the user sees.
    pub(super) fn shown_name(&self) -> &str {
        self.name.as_deref().unwrap_or("Step without a name")
    }

    /// Where the line with this number is, or would be.
    fn index(&self, number: u64) -> usize {
        let index = usize::try_from(number.saturating_sub(self.first));
        index.unwrap_or(usize::MAX).min(self.lines.len())
    }

    fn part(&self, begin: usize, end: usize) -> LogPart {
        let end = end.min(self.lines.len());
        LogPart {
            first: self.first + begin as u64,
            oldest: self.first,
            end: self.first + self.lines.len() as u64,
            lines: self.lines[begin..end].to_vec(),
        }
    }

    fn view(&self) -> StepView {
        StepView {
            name: self.name.clone(),
            state: self.state,
            started_at: self.started_at,
            ended_at: self.ended_at,
            has_lines: !self.lines.is_empty(),
        }
    }
}

#[cfg(test)]
pub(super) mod tests {
    use super::*;

    pub fn step(name: &str, state: StepState, lines: &[&str]) -> TranscriptStep {
        TranscriptStep {
            name: Some(name.into()),
            state,
            started_at: Some(1000),
            ended_at: Some(3000),
            first: 0,
            lines: lines.iter().map(|text| line(text)).collect(),
        }
    }

    pub fn line(text: &str) -> LogLine {
        LogLine {
            at: None,
            text: text.into(),
        }
    }

    pub fn transcript(steps: Vec<TranscriptStep>) -> Transcript {
        Transcript {
            is_complete: true,
            steps,
        }
    }

    /// A step whose lines are their own numbers. The ones before `first` are missing.
    fn long_step(first: u64, end: u64) -> TranscriptStep {
        TranscriptStep {
            first,
            lines: (first..end).map(|n| line(&n.to_string())).collect(),
            ..step("Long", StepState::Succeeded, &[])
        }
    }

    /// The first and the last of the lines, which are their own numbers.
    fn ends(lines: &[LogLine]) -> (&str, &str) {
        (&lines[0].text, &lines[lines.len() - 1].text)
    }

    #[test]
    fn opens_at_the_step_that_failed_first() {
        let log = transcript(vec![
            step("Build", StepState::Succeeded, &["built"]),
            step("Test", StepState::Failed, &["broken"]),
            step("Report", StepState::Failed, &["no report"]),
        ]);

        let view = log.view(WantedLines::default());

        assert_eq!(view.state, LogState::Ended);
        assert_eq!(view.current, Some(1));
        assert_eq!(view.shown.unwrap().lines, [line("broken")]);
    }

    #[test]
    fn opens_at_the_last_step_that_did_something_if_none_failed() {
        let unused = TranscriptStep {
            started_at: None,
            ..step("Never", StepState::Unknown, &[])
        };
        let log = transcript(vec![
            step("Build", StepState::Succeeded, &["built"]),
            step("Test", StepState::Succeeded, &[]),
            unused,
        ]);

        assert_eq!(log.view(WantedLines::default()).current, Some(1));
    }

    #[test]
    fn hands_out_a_long_step_in_parts() {
        let log = transcript(vec![long_step(500, 5500)]);

        let shown = log.view(WantedLines::default()).shown.unwrap();
        assert_eq!((shown.first, shown.oldest), (3500, 500));
        assert_eq!(ends(&shown.lines), ("3500", "5499"));

        let earlier = log.earlier(0, 3500).unwrap();
        assert_eq!((earlier.first, earlier.oldest), (1500, 500));
        assert_eq!(ends(&earlier.lines), ("1500", "3499"));
        assert_eq!(ends(&log.earlier(0, 700).unwrap().lines), ("500", "699"));

        let middle = log.lines_from(0, 1000).unwrap();
        assert_eq!((middle.first, middle.oldest, middle.end), (1000, 500, 5500));
        assert_eq!(ends(&middle.lines), ("1000", "2999"));
        assert_eq!(ends(&log.lines_from(0, 0).unwrap().lines), ("500", "2499"));
        assert_eq!(log.lines_from(0, 9999).unwrap().lines, []);
    }

    #[test]
    fn a_step_that_is_not_there_has_no_lines() {
        let log = transcript(vec![]);
        let wanted = WantedLines {
            step: Some(3),
            from: None,
        };

        assert_eq!(log.view(wanted).shown, None);
        assert_eq!(log.earlier(3, 0), None);
        assert_eq!(log.lines_from(3, 0), None);
    }
}
