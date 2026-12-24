//! Finds text and errors in a log.

use super::plain::{is_error, plain_text};
use super::transcript::{Transcript, TranscriptStep};
use regex::RegexBuilder;
use serde::Serialize;

/// The longest text to search for. The window doesn't let the user type more.
const MAX_SEARCH_BYTES: usize = 1000;

/// The lines of a step that have the text.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct StepHits {
    /// The position of the step.
    pub step: usize,
    /// The numbers of the lines, counted from 0.
    pub lines: Vec<u64>,
}

/// Where a line is.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct Place {
    pub step: usize,
    pub line: u64,
}

impl Transcript {
    /// Every line that has `text` in what the window shows of it, in any step. Capital letters
    /// don't matter, and no character has a special meaning.
    pub fn search(&self, text: &str) -> Vec<StepHits> {
        if text.is_empty() || text.len() > MAX_SEARCH_BYTES {
            return Vec::new();
        }
        let wanted = RegexBuilder::new(&regex::escape(text))
            .case_insensitive(true)
            .build();
        let Ok(wanted) = wanted else {
            return Vec::new();
        };
        let has_text = |line: &str| plain_text(line).is_some_and(|line| wanted.is_match(&line));
        let steps = self.steps.iter().enumerate();
        steps
            .map(|(step, log)| StepHits {
                step,
                lines: log.numbers_of(has_text).collect(),
            })
            .filter(|hits| !hits.lines.is_empty())
            .collect()
    }

    /// The first error of the step that failed. If it marks none, its last line, since a step ends
    /// where it failed. If no step failed, the first error of any.
    pub fn first_error(&self) -> Option<Place> {
        let first_in = |step: usize| {
            let line = self.steps[step].numbers_of(is_error).next()?;
            Some(Place { step, line })
        };
        let Some(failed) = self.failed_step() else {
            return (0..self.steps.len()).find_map(first_in);
        };
        first_in(failed).or_else(|| {
            let is_shown = |line: &str| plain_text(line).is_some();
            let last = self.steps[failed].numbers_of(is_shown).last()?;
            Some(Place {
                step: failed,
                line: last,
            })
        })
    }
}

impl TranscriptStep {
    fn numbers_of<'a>(
        &'a self,
        is_wanted: impl Fn(&str) -> bool + 'a,
    ) -> impl Iterator<Item = u64> + 'a {
        let numbered = (self.first..).zip(&self.lines);
        numbered
            .filter(move |(_, line)| is_wanted(&line.text))
            .map(|(number, _)| number)
    }
}

#[cfg(test)]
mod tests {
    use super::super::transcript::tests::{step, transcript};
    use super::*;
    use crate::job_log::StepState::{Failed, Succeeded};

    fn hits(log: &Transcript, text: &str) -> Vec<(usize, Vec<u64>)> {
        let hits = log.search(text).into_iter();
        hits.map(|hits| (hits.step, hits.lines)).collect()
    }

    #[test]
    fn finds_text_in_every_step() {
        let mut test = step("Test", Failed, &["ok", "1 Failed", "failed again"]);
        test.first = 100;
        let log = transcript(vec![
            step("Build", Succeeded, &["nothing failed", "done"]),
            step("Quiet", Succeeded, &[]),
            test,
        ]);

        assert_eq!(hits(&log, "FAILED"), [(0, vec![0]), (2, vec![101, 102])]);
        assert_eq!(hits(&log, "missing"), []);
    }

    #[test]
    fn the_text_is_no_pattern() {
        let log = transcript(vec![step(
            "Build",
            Succeeded,
            &["a.b (x)", "aXb", r"C:\dir", "[1] 100% $HOME"],
        )]);

        assert_eq!(hits(&log, "a.b"), [(0, vec![0])]);
        assert_eq!(hits(&log, "(x"), [(0, vec![0])]);
        assert_eq!(hits(&log, r":\d"), [(0, vec![2])]);
        assert_eq!(hits(&log, "] 100% $"), [(0, vec![3])]);
        assert_eq!(hits(&log, ".*"), []);
    }

    #[test]
    fn finds_what_the_window_shows_and_nothing_else() {
        let log = transcript(vec![step(
            "Build",
            Succeeded,
            &["sp\u{1b}[31mlit\u{1b}[0m", "##[error]no", "##[endgroup]"],
        )]);

        assert_eq!(hits(&log, "split"), [(0, vec![0])]);
        assert_eq!(hits(&log, "error: no"), [(0, vec![1])]);
        assert_eq!(hits(&log, "31m"), []);
        assert_eq!(hits(&log, "endgroup"), []);
    }

    #[test]
    fn ignores_the_case_of_letters_outside_ascii_too() {
        let log = transcript(vec![step(
            "Build",
            Succeeded,
            &["PRÜFUNG", "Straße", "İ İ Ende"],
        )]);

        assert_eq!(hits(&log, "prüf"), [(0, vec![0])]);
        assert_eq!(hits(&log, "strasse"), []);
        // The first letter takes more bytes in lower case.
        assert_eq!(hits(&log, "i ENDE"), []);
        assert_eq!(hits(&log, "İ ENDE"), [(0, vec![2])]);
    }

    #[test]
    fn searches_for_nothing_without_a_sensible_text() {
        let log = transcript(vec![step("Build", Succeeded, &["a"])]);

        assert_eq!(hits(&log, ""), []);
        assert_eq!(hits(&log, &"a".repeat(MAX_SEARCH_BYTES + 1)), []);
    }

    #[test]
    fn the_first_error_is_the_one_of_the_step_that_failed() {
        let log = transcript(vec![
            step("Lint", Succeeded, &["##[error]ignored"]),
            step("Test", Failed, &["running", "##[error]one", "##[error]two"]),
        ]);

        assert_eq!(log.first_error(), Some(Place { step: 1, line: 1 }));
    }

    #[test]
    fn a_failed_step_that_marks_no_error_failed_at_its_end() {
        let log = transcript(vec![
            step("Lint", Succeeded, &["##[error]ignored"]),
            step("Test", Failed, &["running", "killed", "##[endgroup]"]),
        ]);

        assert_eq!(log.first_error(), Some(Place { step: 1, line: 1 }));
    }

    #[test]
    fn without_a_failed_step_any_error_counts() {
        let marked = transcript(vec![
            step("Build", Succeeded, &["fine"]),
            step("Lint", Succeeded, &["##[error]ignored"]),
        ]);
        let clean = transcript(vec![step("Build", Succeeded, &["error: a word"])]);

        assert_eq!(marked.first_error(), Some(Place { step: 1, line: 0 }));
        assert_eq!(clean.first_error(), None);
    }
}
