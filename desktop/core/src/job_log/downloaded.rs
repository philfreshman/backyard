//! The log of a job that ran on GitHub, cut into its steps.
//!
//! GitHub hands it out as one text that doesn't say where a step begins. It names the steps and
//! their times apart from it, but only to the second, so lines from within a second can belong to
//! either step. There, the first line that the runner prints for a step decides.

use super::job::keep_within_limit;
use super::lines::LineSplitter;
use super::step::{page_line, StepLog};
use super::{LogLine, StepState, MAX_STEPS};
use crate::log_archive::{Transcript, TranscriptStep};

const MS_PER_SECOND: u64 = 1000;

/// How the first line of a step can begin. An action made of several steps prints the first one for
/// each of them as well, so by itself it doesn't prove a new step.
const FIRST_LINES: [&str; 3] = [
    "##[group]Run ",
    "Post job cleanup.",
    "Cleaning up orphan processes",
];

/// What the only step is called if GitHub names none.
const WHOLE_LOG: &str = "Whole log";

/// What GitHub says about a step. Times are in ms since 1970, to the second.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct KnownStep {
    pub name: Option<String>,
    pub state: StepState,
    pub started_at: Option<u64>,
    pub ended_at: Option<u64>,
}

impl KnownStep {
    fn has_run(&self) -> bool {
        self.started_at.is_some() && self.state != StepState::Skipped
    }
}

pub struct DownloadedLog {
    text: LineSplitter,
    steps: Vec<StepLog>,
    /// The positions of the steps that can have lines, in their order. Never empty.
    ran: Vec<usize>,
    /// The place in `ran` of the step that the last line belongs to.
    current: usize,
}

impl DownloadedLog {
    /// `job` is how the whole job went.
    pub fn new(mut known: Vec<KnownStep>, job: StepState) -> Self {
        known.truncate(MAX_STEPS);
        if !known.iter().any(KnownStep::has_run) {
            // The lines have to go somewhere.
            known = vec![KnownStep {
                name: Some(WHOLE_LOG.into()),
                state: job,
                started_at: None,
                ended_at: None,
            }];
        }
        let ran = match known.as_slice() {
            [_only] => vec![0],
            steps => (0..steps.len())
                .filter(|step| steps[*step].has_run())
                .collect(),
        };
        Self {
            text: LineSplitter::default(),
            steps: known.into_iter().map(StepLog::known).collect(),
            ran,
            current: 0,
        }
    }

    /// Takes in the next piece of the text.
    pub fn push(&mut self, bytes: &[u8]) {
        for line in self.text.push(bytes) {
            self.add(line);
        }
        keep_within_limit(&mut self.steps);
    }

    /// The log, once all of the text is here.
    pub fn finish(mut self) -> Transcript {
        if let Some(line) = self.text.finish() {
            self.add(line);
        }
        Transcript {
            is_complete: true,
            steps: self.steps.iter().map(TranscriptStep::of).collect(),
        }
    }

    fn add(&mut self, line: String) {
        let line = page_line(line);
        // Further lines of a message have no time and stay with the first one.
        if let Some(at) = line.at {
            self.go_to_step_at(at / MS_PER_SECOND * MS_PER_SECOND, is_first_line(&line));
        }
        self.steps[self.ran[self.current]].add_line(line);
    }

    /// Goes on to the step that a line from this second belongs to.
    fn go_to_step_at(&mut self, second: u64, is_first: bool) {
        // A first line begins one step, however many of them share its second.
        let mut may_begin = is_first;
        while let Some(next) = self.ran.get(self.current + 1) {
            let begins_later = self.steps[*next].started_at > Some(second);
            let is_over = self.steps[self.ran[self.current]].ended_at < Some(second);
            if begins_later || !(is_over || may_begin) {
                return;
            }
            self.current += 1;
            may_begin = false;
        }
    }
}

fn is_first_line(line: &LogLine) -> bool {
    FIRST_LINES.iter().any(|first| line.text.starts_with(first))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 2026-12-24T09:47:00Z
    const MINUTE: u64 = 1_798_105_620_000;

    /// A step that ran between these seconds.
    fn step(name: &str, from: u64, until: u64) -> KnownStep {
        KnownStep {
            name: Some(name.into()),
            state: StepState::Succeeded,
            started_at: Some(MINUTE + from * MS_PER_SECOND),
            ended_at: Some(MINUTE + until * MS_PER_SECOND),
        }
    }

    fn skipped(name: &str, at: u64) -> KnownStep {
        KnownStep {
            state: StepState::Skipped,
            ..step(name, at, at)
        }
    }

    /// Each line with the second it is from.
    fn text(lines: &[(&str, &str)]) -> String {
        let lines = lines
            .iter()
            .map(|(second, text)| format!("2026-12-24T09:47:{second}0000Z {text}\n"));
        format!("\u{feff}{}", lines.collect::<String>())
    }

    fn cut(steps: Vec<KnownStep>, text: &str) -> Transcript {
        let mut log = DownloadedLog::new(steps, StepState::Failed);
        // However the pieces fall.
        for piece in text.as_bytes().chunks(7) {
            log.push(piece);
        }
        log.finish()
    }

    /// The name and the lines of each step.
    fn shown(log: &Transcript) -> Vec<(&str, Vec<&str>)> {
        let steps = log.steps.iter();
        steps
            .map(|step| {
                let lines = step.lines.iter().map(|line| line.text.as_str());
                (step.name.as_deref().unwrap(), lines.collect())
            })
            .collect()
    }

    #[test]
    fn gives_each_step_the_lines_from_its_time() {
        let steps = vec![step("Set up job", 0, 2), step("Build", 3, 9)];

        let log = cut(
            steps,
            &text(&[
                ("00.100", "Runner"),
                ("02.900", "ready"),
                ("03.000", "##[group]Run make"),
                ("09.999", "built"),
            ]),
        );

        assert_eq!(
            shown(&log),
            [
                ("Set up job", vec!["Runner", "ready"]),
                ("Build", vec!["##[group]Run make", "built"]),
            ]
        );
        assert!(log.is_complete);
        assert_eq!(log.steps[1].lines[0].at, Some(MINUTE + 3000));
        assert_eq!(log.steps[1].started_at, Some(MINUTE + 3000));
    }

    #[test]
    fn a_first_line_separates_steps_within_one_second() {
        let steps = vec![
            step("Set up job", 0, 1),
            step("One", 1, 1),
            step("Two", 1, 1),
            step("Post One", 1, 1),
            step("Complete job", 1, 1),
        ];

        let log = cut(
            steps,
            &text(&[
                ("01.100", "ready"),
                ("01.200", "##[group]Run one"),
                ("01.300", "1"),
                ("01.400", "##[group]Run two"),
                ("01.500", "2"),
                ("01.600", "Post job cleanup."),
                ("01.700", "Cleaning up orphan processes"),
            ]),
        );

        assert_eq!(
            shown(&log),
            [
                ("Set up job", vec!["ready"]),
                ("One", vec!["##[group]Run one", "1"]),
                ("Two", vec!["##[group]Run two", "2"]),
                ("Post One", vec!["Post job cleanup."]),
                ("Complete job", vec!["Cleaning up orphan processes"]),
            ]
        );
    }

    #[test]
    fn an_action_of_several_steps_keeps_its_lines() {
        let steps = vec![step("Action", 1, 5), step("Next", 6, 7)];

        let log = cut(
            steps,
            &text(&[
                ("01.000", "##[group]Run octo/action"),
                ("03.000", "##[group]Run inner"),
                ("06.000", "##[group]Run next"),
            ]),
        );

        assert_eq!(log.steps[0].lines.len(), 2);
        assert_eq!(log.steps[1].lines.len(), 1);
    }

    #[test]
    fn steps_that_printed_nothing_or_were_skipped_have_no_lines() {
        let steps = vec![
            step("One", 0, 1),
            step("Silent", 2, 3),
            skipped("Skipped", 4),
            step("Last", 4, 5),
        ];

        let log = cut(steps, &text(&[("00.000", "1"), ("04.000", "4")]));

        assert_eq!(
            shown(&log),
            [
                ("One", vec!["1"]),
                ("Silent", vec![]),
                ("Skipped", vec![]),
                ("Last", vec!["4"]),
            ]
        );
    }

    #[test]
    fn lines_without_a_time_stay_with_the_one_before() {
        let steps = vec![step("One", 0, 1), step("Two", 2, 3)];

        let log = cut(
            steps,
            "2026-12-24T09:47:02.0000000Z first\nsecond\n\nno line break",
        );

        assert_eq!(shown(&log)[1].1, ["first", "second", "", "no line break"]);
    }

    #[test]
    fn without_steps_the_whole_log_is_one() {
        for steps in [vec![], vec![skipped("Never", 0)]] {
            let log = cut(steps, &text(&[("00.000", "1"), ("09.000", "2")]));

            assert_eq!(shown(&log), [(WHOLE_LOG, vec!["1", "2"])]);
            assert_eq!(log.steps[0].state, StepState::Failed);
        }
    }

    #[test]
    fn forgets_the_oldest_lines_of_a_very_long_log() {
        let mut log = DownloadedLog::new(vec![step("Loud", 0, 1)], StepState::Succeeded);
        for _ in 0..30_000 {
            log.push(b"2026-12-24T09:47:00.0000000Z noise\n");
        }
        log.push(b"2026-12-24T09:47:00.0000000Z the end\n");

        let log = log.finish();

        assert_eq!(log.steps[0].first, 10_001);
        assert_eq!(log.steps[0].lines.last().unwrap().text, "the end");
    }
}
