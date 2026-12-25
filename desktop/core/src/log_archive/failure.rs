//! What went wrong in a job, as text that makes sense without the app: the step that failed and its
//! last lines. The user gives it to others, so it goes through the strict filter for secrets, also
//! where that hides harmless text.

use super::plain::{is_error, without_controls};
use super::transcript::{Transcript, TranscriptStep};
use crate::job_log::StepState;
use crate::redact;
use serde::Serialize;

/// Enough for the end of most errors, and little enough to read before it is copied.
const MAX_LINES: usize = 50;
/// A line can have 8 KB.
const MAX_BYTES: usize = 16 * 1024;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct FailureSummary {
    /// The position of the step that failed, or `None` if the log doesn't say which one did.
    pub step: Option<usize>,
    /// What the window shows and copies.
    pub text: String,
}

impl Transcript {
    /// Sums up a job that failed.
    pub fn failure_summary(&self, repository: &str, job: &str) -> FailureSummary {
        let failed = self.failed_step();
        let shown = failed.or_else(|| self.suspected_step());
        let mut text = format!(
            "This GitHub Actions job failed.\n\nRepository: {repository}\nJob: {}\n",
            clean_name(job)
        );
        if failed.is_none() {
            text.push_str("Failed step: unknown\n");
        }
        if let Some(step) = shown.map(|step| &self.steps[step]) {
            let label = failed.map_or("Step shown here", |_| "Failed step");
            text.push_str(&format!("{label}: {}\n", clean_name(step.shown_name())));
            step.write_end(&mut text, self.is_complete);
        }
        if !self.is_complete {
            text.push_str("\nLines can be missing, because this log is incomplete.\n");
        }
        FailureSummary { step: failed, text }
    }

    /// The step to show if none is known to have failed. A step that passed isn't it, even if it marks
    /// an error, because the job went on after that one.
    fn suspected_step(&self) -> Option<usize> {
        let steps = &self.steps;
        steps
            .iter()
            .position(|step| step.broke_off() && step.marks_error())
            .or_else(|| steps.iter().rposition(TranscriptStep::broke_off))
            .or_else(|| self.step_worth_looking_at())
    }
}

impl TranscriptStep {
    /// Whether it began and nobody saw it pass or fail.
    fn broke_off(&self) -> bool {
        use StepState::{Cancelled, Running, Unknown};
        matches!(self.state, Cancelled | Running | Unknown)
    }

    fn marks_error(&self) -> bool {
        self.lines.iter().any(|line| is_error(&line.text))
    }

    fn write_end(&self, text: &mut String, is_complete: bool) {
        let mut lines = String::new();
        self.write_plain_lines(&mut lines);
        // Before anything is cut off, because the filter can miss a piece of a secret.
        let lines = redact::without_secrets(&lines);
        let lines: Vec<_> = lines.trim_end().lines().collect();
        let end = last_lines(&lines);
        let has_all = self.first == 0 && end.len() == lines.len();
        let heading = match end.len() {
            0 if self.first > 0 => "The lines of this step are missing.".into(),
            0 => "There are no lines of this step.".into(),
            _ if has_all && is_complete => "All lines of this step:".into(),
            // The end of the text says that some can be missing.
            _ if has_all => "The lines of this step:".into(),
            1 => "The last line of this step:".into(),
            count => format!("The last {count} lines of this step:"),
        };
        text.push_str(&format!("\n{heading}\n"));
        if !end.is_empty() {
            text.push_str(&format!("\n{}\n", end.join("\n")));
        }
    }
}

/// As many of the last lines as fit, but always the very last one.
fn last_lines<'a, 'b>(lines: &'a [&'b str]) -> &'a [&'b str] {
    let mut bytes = 0;
    let fitting = lines.iter().rev().take(MAX_LINES).take_while(|line| {
        bytes += line.len() + 1;
        bytes <= MAX_BYTES
    });
    let count = fitting.count().max(1).min(lines.len());
    &lines[lines.len() - count..]
}

/// A matrix can put any value into the name of a job or step.
fn clean_name(name: &str) -> String {
    redact::without_secrets(&without_controls(name))
}

#[cfg(test)]
mod tests {
    use super::super::transcript::tests::{line, step, transcript};
    use super::*;
    use crate::job_log::StepState::{Cancelled, Failed, Running, Skipped, Succeeded, Unknown};

    fn summary(log: &Transcript) -> FailureSummary {
        log.failure_summary("octo/repo", "test (node 22)")
    }

    #[test]
    fn has_the_step_that_failed_first_and_its_lines() {
        let log = transcript(vec![
            step("Build", Succeeded, &["built"]),
            step(
                "Run te\u{202e}sts",
                Failed,
                &[
                    "##[group]sum",
                    "1 \u{1b}[31mfailed\u{1b}[0m",
                    "##[endgroup]",
                    "##[error]Process completed with exit code 1.",
                    "",
                ],
            ),
            step("Report", Failed, &["no report"]),
        ]);

        assert_eq!(
            summary(&log),
            FailureSummary {
                step: Some(1),
                text: "This GitHub Actions job failed.\n\n\
                    Repository: octo/repo\n\
                    Job: test (node 22)\n\
                    Failed step: Run tests\n\n\
                    All lines of this step:\n\n\
                    sum\n\
                    1 failed\n\
                    Error: Process completed with exit code 1.\n"
                    .into(),
            }
        );
    }

    #[test]
    fn has_only_the_last_lines_of_a_long_step() {
        let mut test = step("Test", Failed, &[]);
        test.lines = (0..500).map(|n| line(&format!("line {n}"))).collect();

        let text = summary(&transcript(vec![test])).text;

        assert!(text.contains("\nThe last 50 lines of this step:\n\nline 450\n"));
        assert!(text.ends_with("\nline 499\n"));
        assert!(!text.contains("line 449"));
    }

    #[test]
    fn says_so_if_the_start_of_the_step_is_gone() {
        let mut test = step("Test", Failed, &["one", "two"]);
        test.first = 1200;

        let text = summary(&transcript(vec![test])).text;

        assert!(text.ends_with("\nThe last 2 lines of this step:\n\none\ntwo\n"));
    }

    #[test]
    fn stays_short_if_the_lines_are_long() {
        let long = "x y ".repeat(2000);
        let test = step("Test", Failed, &[&long, &long, &long, "the end"]);

        let text = summary(&transcript(vec![test])).text;

        assert!(text.len() < MAX_BYTES + 1000, "{}", text.len());
        assert!(text.contains("The last 3 lines of this step:"));
        assert!(text.ends_with("\nthe end\n"));
    }

    #[test]
    fn has_the_last_line_however_long_it_is() {
        let huge = "x y ".repeat(MAX_BYTES);

        let text = summary(&transcript(vec![step("Test", Failed, &["one", &huge])])).text;

        assert!(text.contains("The last line of this step:\n\nx y x y"));
    }

    #[test]
    fn has_no_secrets_that_are_known_or_look_like_one() {
        redact::remember("lantern-orchard/velvet+tide");
        let log = transcript(vec![step(
            "Deploy lantern-orchard/velvet+tide",
            Failed,
            &[
                "sent lantern-orch\u{1b}[31mard/velvet+tide",
                "in pieces: lantern-orch",
                "ard/velvet+tide",
                "fetch https://mira:correct-horse@registry.example/v2/?of=batteries",
                "hidden by the runner: ***",
            ],
        )]);

        let text = log
            .failure_summary("octo/repo", "test lantern-orchard/velvet+tide")
            .text;

        for piece in ["lantern", "velvet", "correct-horse", "batteries"] {
            assert!(!text.contains(piece), "{piece}: {text}");
        }
        assert!(text.contains("Job: test [hidden]\nFailed step: Deploy [hidden]\n"));
        assert!(text.contains("\nsent [hidden]\n"));
        assert!(text.ends_with("\nhidden by the runner: ***\n"));
    }

    /// Only the start of a key says that it is one, and it is before the lines that are shown.
    #[test]
    fn has_no_end_of_a_secret_that_began_before_its_first_line() {
        let mut lines = vec!["-----BEGIN PRIVATE KEY-----"];
        lines.extend(["correct horse"; MAX_LINES]);
        lines.extend(["-----END PRIVATE KEY-----", "it broke"]);

        let text = summary(&transcript(vec![step("Test", Failed, &lines)])).text;

        assert!(!text.contains("correct horse"), "{text}");
        assert!(text.ends_with("\n\n[hidden]\nit broke\n"));
    }

    #[test]
    fn does_not_name_a_failed_step_if_the_log_has_none() {
        let mut log = transcript(vec![
            step("Build", Succeeded, &["built"]),
            step("Test", Unknown, &["##[error]no"]),
            step("Clean up", Succeeded, &["cleaned"]),
        ]);
        log.is_complete = false;

        assert_eq!(
            summary(&log),
            FailureSummary {
                step: None,
                text: "This GitHub Actions job failed.\n\n\
                    Repository: octo/repo\n\
                    Job: test (node 22)\n\
                    Failed step: unknown\n\
                    Step shown here: Test\n\n\
                    The lines of this step:\n\n\
                    Error: no\n\n\
                    Lines can be missing, because this log is incomplete.\n"
                    .into(),
            }
        );
    }

    #[test]
    fn shows_the_step_that_broke_off_and_not_an_error_that_the_job_ignored() {
        for state in [Unknown, Running, Cancelled] {
            let log = transcript(vec![
                step("Lint", Succeeded, &["##[error]ignored"]),
                step("Test", state, &["testing"]),
                step("Complete job", Succeeded, &["cleaned"]),
            ]);

            let FailureSummary { step, text } = summary(&log);

            assert_eq!(step, None);
            assert!(text.contains("Step shown here: Test\n"), "{text}");
        }
    }

    #[test]
    fn shows_the_last_step_that_did_something_if_all_passed() {
        let mut skipped = step("Later", Skipped, &[]);
        skipped.started_at = None;
        let log = transcript(vec![
            step("Build", Succeeded, &["built"]),
            step("Test", Succeeded, &["testing"]),
            skipped,
        ]);

        let FailureSummary { step, text } = summary(&log);

        assert_eq!(step, None);
        assert!(text.contains("Step shown here: Test\n"));
    }

    #[test]
    fn works_without_a_name_lines_or_steps() {
        let mut nameless = step("", Failed, &[]);
        nameless.name = None;

        let text = summary(&transcript(vec![nameless])).text;
        assert!(text
            .ends_with("Failed step: Step without a name\n\nThere are no lines of this step.\n"));

        let mut dropped = step("Test", Failed, &[]);
        dropped.first = 1200;
        let text = summary(&transcript(vec![dropped])).text;
        assert!(text.ends_with("\nThe lines of this step are missing.\n"));

        let text = summary(&transcript(vec![])).text;
        assert!(text.ends_with("Failed step: unknown\n"));
    }
}
