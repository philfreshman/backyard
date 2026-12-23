//! The rules for a change that somebody else made, and which of them one breaks. The codes are
//! stable: the app's texts rely on them.

use serde::Serialize;

/// Longer IDs are no names that anybody chose.
const MAX_JOB_ID: usize = 100;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum RuleCode {
    /// The answer isn't what was asked for, or has no file in it.
    UnusableAnswer,
    /// GitHub can't read the new file.
    NotAWorkflow,
    /// A line break that editors don't show.
    HiddenLineBreak,
    /// A job is missing, new, has another name or stands somewhere else.
    JobsChanged,
    /// The added job isn't Backyard's, word for word.
    PickJobChanged,
    /// The added job isn't the first one.
    PickNotFirst,
    /// Something changed outside the jobs, such as a trigger.
    OutsideJobsChanged,
    /// A job changed that wasn't chosen.
    OtherJobChanged,
    /// More than `needs` and `runs-on` changed in a chosen job.
    TooMuchChanged,
    /// `needs` lost a job, or got another one than `pick`.
    NeedsChanged,
    /// The job could end up on a runner that is neither the one from before nor the answer of
    /// `pick`, or it isn't clear on which.
    RunnerChanged,
    /// A comment between the lines that may change is new, gone or different.
    CommentsChanged,
    /// The job shares text with another part of the file, or isn't written line by line.
    SharedText,
    /// A line changed that had to stay.
    LineChanged,
    /// The workflow check finds something in the new file.
    StillHasProblems,
    /// The chosen job changed, but doesn't go where `pick` says.
    NotMoved,
    /// The job would run although `pick` failed, and have no runner.
    RunsAfterFailures,
    /// The job looks at the results of all jobs in `needs`, and `pick` became one.
    LooksAtAllNeeds,
    /// The answer says about a job that it changed or stayed, and that isn't so.
    WrongReport,
    /// The answer doesn't say why a job changed, or why a chosen one stayed as it was.
    MissingReason,
}

/// A rule that a change broke.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, thiserror::Error)]
#[error("{}", self.explain())]
pub struct BrokenRule {
    pub code: RuleCode,
    /// The ID of the job it is about, if it is about one.
    pub job: Option<String>,
    /// Where to look in the new file, counted from 1.
    pub line: Option<usize>,
}

impl BrokenRule {
    pub fn of_file(code: RuleCode) -> Self {
        Self {
            code,
            job: None,
            line: None,
        }
    }

    pub(super) fn of_job(code: RuleCode, job: &str) -> Self {
        Self {
            job: Some(job.to_owned()),
            ..Self::of_file(code)
        }
    }

    pub(super) fn at_line(line: usize) -> Self {
        Self {
            line: Some(line),
            ..Self::of_file(RuleCode::LineChanged)
        }
    }

    /// One sentence for whoever made the change. Repeats nothing from the file except the ID of a
    /// job, and only if it looks like one: a file could use anything else to give orders.
    pub fn explain(&self) -> String {
        let job = match self.job.as_deref() {
            Some(id) if is_plain_id(id) => format!("the job \"{id}\""),
            _ => "one of the jobs".to_owned(),
        };
        let line = self.line.unwrap_or_default();
        match self.code {
            RuleCode::UnusableAnswer => "The answer was not JSON with the whole new file in it.".into(),
            RuleCode::NotAWorkflow => "The new file is not a workflow that GitHub can read.".into(),
            RuleCode::HiddenLineBreak => "The new file has line breaks that editors do not show.".into(),
            RuleCode::JobsChanged => "A job was removed, renamed, moved or added. Only Backyard's own job may be added, and only if the file has none yet.".into(),
            RuleCode::PickJobChanged => "The added job is not Backyard's job word for word, including its comment, or it has the wrong name.".into(),
            RuleCode::PickNotFirst => "The added job is not the first one.".into(),
            RuleCode::OutsideJobsChanged => "Something outside the jobs changed.".into(),
            RuleCode::OtherJobChanged => format!("Something changed in {job}, which had to stay as it was."),
            RuleCode::TooMuchChanged => format!("Something other than `needs` and `runs-on` changed in {job}."),
            RuleCode::NeedsChanged => format!("The list `needs` of {job} may only get Backyard's job as its last entry. All others must stay, in the same order."),
            RuleCode::RunnerChanged => format!("With the new `runs-on`, {job} could run somewhere else than before and than Backyard's job says. Variants that do not run on `ubuntu-latest` or `ubuntu-<version>` must stay where they are. Use only `==`, `!=`, `&&`, `||`, `!`, `contains`, `startsWith` and `endsWith`."),
            RuleCode::CommentsChanged => "A comment in or next to `needs` or `runs-on` was changed, added or removed.".into(),
            RuleCode::SharedText => format!("The changed lines of {job} are shared with another part of the file or do not stand on their own."),
            RuleCode::LineChanged => format!("Line {line} of the new file is not as it was, or a line is missing or new there. Comments, blank lines and spaces count too."),
            RuleCode::StillHasProblems => "The new file still has a problem that keeps it from working.".into(),
            RuleCode::NotMoved => format!("Something changed in {job}, but it does not wait for Backyard's job and run where it says."),
            RuleCode::RunsAfterFailures => format!("Because of its `if`, {job} can run although a job before it failed. Without an answer it would have no runner, so it must stay as it was."),
            RuleCode::LooksAtAllNeeds => format!("An expression in {job} looks at all jobs in `needs`, and Backyard's job became one of them. The job must stay as it was."),
            RuleCode::WrongReport => format!("What the answer says about {job} is not what happened in the file."),
            RuleCode::MissingReason => format!("The answer gives no reason for {job}. Every job in `changes`, and every chosen job that stays, needs one."),
        }
    }
}

fn is_plain_id(id: &str) -> bool {
    id.len() <= MAX_JOB_ID
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-'))
}
