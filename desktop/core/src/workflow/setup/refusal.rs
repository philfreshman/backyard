//! Why Backyard doesn't propose a change. The codes are stable: the app's texts rely on them.

use super::super::jobs::Job;
use super::super::verdict::Problem;
use serde::Serialize;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum RefusalCode {
    /// The file can't be read, so GitHub doesn't run it either; `problems` says why.
    NotAWorkflow,
    /// Something is written in a way that can't be changed line by line, such as `{ … }`.
    UnusualLayout,
    /// The file isn't UTF-8, so the text here isn't quite the text on GitHub.
    UnreadableCharacters,
    /// The job shares text with other parts of the file through a YAML anchor.
    SharedText,
    /// Another workflow calls this one, and may not let it ask for `id-token: write`.
    CalledByOthers,
    /// A job that isn't Backyard's is called `pick`.
    NameTaken,
    /// The existing `pick` job has something to fix first; `problems` says what.
    PickNeedsFix,
    /// There is more than one `pick` job.
    SeveralPicks,
    /// The existing `pick` job waits for other jobs, can be skipped or may fail unnoticed. The
    /// ticked job could then be skipped too, or have no runner.
    PickCanBeSkipped,
    /// No job was ticked.
    NothingTicked,
    /// The ticked job isn't in the file.
    UnknownJob,
    /// The job can't run on the user's machine; its blockers say why.
    CannotRunHere,
    /// `runs-on` is an expression, such as a matrix value, that would have to be rewritten.
    ComputedRunner,
    /// The job's `if` lets it run although a job it waits for failed. Without an answer of `pick`,
    /// GitHub has no runner for it.
    RunsAfterFailures,
    /// The job looks at the results of all jobs in its `needs`, and `pick` would become one.
    LooksAtAllNeeds,
    /// Every ticked job already goes where `pick` says.
    NothingToChange,
    /// With the change, the file would still have `problems`.
    StillHasProblems,
    /// The change would touch more than it should. Never expected; checked all the same.
    ChangesTooMuch,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Refusal {
    pub code: RefusalCode,
    /// The ID of the job it is about; none if it is about the whole file.
    pub job: Option<String>,
    /// Where to look in the file, counted from 1.
    pub line: Option<usize>,
    pub problems: Vec<Problem>,
}

impl Refusal {
    pub(super) fn of_file(code: RefusalCode) -> Self {
        Self {
            code,
            job: None,
            line: None,
            problems: vec![],
        }
    }

    pub(super) fn of_job(code: RefusalCode, job: &Job) -> Self {
        Self {
            job: Some(job.id.to_owned()),
            line: Some(job.line),
            ..Self::of_file(code)
        }
    }

    pub(super) fn with_problems(self, problems: Vec<Problem>) -> Self {
        Self { problems, ..self }
    }
}
