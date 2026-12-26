//! A log as plain text, for the clipboard and for a file.

use super::plain::{plain_text, without_controls};
use super::transcript::{Transcript, TranscriptStep};
use crate::job_log::StepState;

const INCOMPLETE: &str =
    "Lines can be missing in this log, because Backyard didn't get all of it.\n\n";

impl Transcript {
    /// Every step under a heading of its own.
    pub fn text(&self) -> String {
        let mut text = String::new();
        if !self.is_complete {
            text.push_str(INCOMPLETE);
        }
        for (index, step) in self.steps.iter().enumerate() {
            if index > 0 {
                text.push('\n');
            }
            let name = without_controls(step.shown_name());
            let state = state_text(step.state);
            text.push_str(&format!("==== {}. {name} ({state}) ====\n", index + 1));
            step.write_lines(&mut text);
        }
        text
    }

    /// The lines of one step.
    pub fn step_text(&self, step: usize) -> Option<String> {
        let mut text = String::new();
        self.steps.get(step)?.write_lines(&mut text);
        Some(text)
    }
}

impl TranscriptStep {
    fn write_lines(&self, text: &mut String) {
        if self.first > 0 {
            text.push_str(&format!(
                "[The first {} lines are missing. The step printed more than Backyard keeps.]\n",
                self.first
            ));
        }
        self.write_plain_lines(text);
    }

    /// What the window shows of its lines.
    pub(super) fn write_plain_lines(&self, text: &mut String) {
        for line in self.lines.iter().filter_map(|line| plain_text(&line.text)) {
            text.push_str(&line);
            text.push('\n');
        }
    }
}

/// The words of the window (`src/features/runs/job-log-texts.ts`), in the middle of a sentence.
fn state_text(state: StepState) -> &'static str {
    match state {
        StepState::Pending => "waiting",
        StepState::Running => "running",
        StepState::Succeeded => "passed",
        StepState::Failed => "failed",
        StepState::Cancelled => "cancelled",
        StepState::Skipped => "skipped",
        StepState::Unknown => "unknown",
    }
}

#[cfg(test)]
mod tests {
    use super::super::transcript::tests::{step, transcript};
    use super::*;

    #[test]
    fn a_log_as_text_has_its_steps_and_no_colors() {
        let mut long = step(
            "Test",
            StepState::Failed,
            &["##[error]no \u{1b}[31mred\u{1b}[0m"],
        );
        long.first = 1200;
        let log = transcript(vec![
            step(
                "Bu\u{202e}ild\n",
                StepState::Succeeded,
                &["##[group]Install", "one", "##[endgroup]", "", "two"],
            ),
            TranscriptStep {
                name: None,
                ..step("", StepState::Skipped, &[])
            },
            long,
        ]);

        assert_eq!(
            log.text(),
            "==== 1. Build (passed) ====\nInstall\none\n\ntwo\n\n\
            ==== 2. Step without a name (skipped) ====\n\n\
            ==== 3. Test (failed) ====\n\
            [The first 1200 lines are missing. The step printed more than Backyard keeps.]\n\
            Error: no red\n"
        );
    }

    #[test]
    fn an_incomplete_log_says_so() {
        let mut log = transcript(vec![step("Build", StepState::Unknown, &["one"])]);
        log.is_complete = false;

        assert!(log.text().starts_with("Lines can be missing in this log"));
    }

    #[test]
    fn one_step_as_text_has_only_its_lines() {
        let log = transcript(vec![
            step("Build", StepState::Succeeded, &["one"]),
            step("Test", StepState::Succeeded, &["two", "three"]),
        ]);

        assert_eq!(log.step_text(1).as_deref(), Some("two\nthree\n"));
        assert_eq!(log.step_text(2), None);
    }
}
