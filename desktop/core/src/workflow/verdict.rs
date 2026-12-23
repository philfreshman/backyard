//! What a check says about a workflow. The codes are stable: the app's texts and other features
//! rely on them.

use super::blockers::Blocker;
use serde::Serialize;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum SetupState {
    /// Doesn't use Backyard; everything runs on GitHub.
    NotSetUp,
    /// Meant to use Backyard, or broken, but doesn't work as it is.
    NeedsFix,
    /// At least one job goes where `pick` says, and nothing is wrong with the others.
    Ready,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ProblemCode {
    /// The file can't be read. `detail` says why.
    InvalidYaml,
    /// GitHub can't run the file, as it lacks the key in `detail` (`on` or `jobs`).
    NotAWorkflow,
    /// The job has neither `runs-on` nor `uses`, so GitHub refuses the whole file.
    NoRunsOn,
    /// The job names a job in `needs` that isn't there (`detail`), so GitHub refuses the whole file.
    UnknownNeed,
    /// The job waits for itself, directly or through other jobs, so GitHub refuses the whole file.
    CircularNeeds,
    /// No job runs Backyard's action.
    NoPickJob,
    /// The `pick` job lacks `id-token: write`, so it can't prove which run is asking.
    NoIdToken,
    /// The `pick` job doesn't hand on the action's `runner` output.
    NoRunnerOutput,
    /// There is a `pick` job, but no other job that could ask it.
    NobodyAsksPick,
    /// The job uses the answer of `pick`, but doesn't name it in `needs`.
    NoNeedsPick,
    /// The job could run on the user's machine, but its `runs-on` doesn't ask `pick`.
    FixedRunsOn,
    /// The job names the answer of `pick` outside `${{ … }}`, so GitHub takes the text for a label.
    MissingBraces,
    /// The job asks `pick` for an output that doesn't name the runner.
    UnknownOutput,
    /// The job asks for more than the answer of `pick`, so no runner ever fits.
    ExtraRunnerLabels,
    /// The job goes where `pick` says, but can't run on the user's machine.
    CannotRunHere,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Problem {
    pub code: ProblemCode,
    /// The ID of the job it is about; none if it is about the whole file.
    pub job: Option<String>,
    /// Where to look in the file, counted from 1.
    pub line: Option<usize>,
    pub detail: Option<String>,
}

impl Problem {
    pub(super) fn with_file(code: ProblemCode) -> Self {
        Self {
            code,
            job: None,
            line: None,
            detail: None,
        }
    }
}

/// Where a job runs with the file as it is.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Placement {
    /// Backyard's own job, which always runs on GitHub.
    Pick,
    /// Runs where `pick` says.
    FollowsPick,
    /// Could run on the user's machine, but doesn't ask `pick`.
    StaysOnGithub,
    /// Can't run on the user's machine; its blockers say why.
    CannotRunHere,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct JobCheck {
    pub id: String,
    pub placement: Placement,
    /// Why it can't run on the user's machine; empty if it can.
    pub blockers: Vec<Blocker>,
    /// Why some variants of its matrix can't, when others can.
    pub partial_blockers: Vec<Blocker>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowCheck {
    pub state: SetupState,
    pub problems: Vec<Problem>,
    /// In the order of the file; empty if the file can't be read.
    pub jobs: Vec<JobCheck>,
}

impl WorkflowCheck {
    pub(super) fn unreadable(problem: Problem) -> Self {
        Self {
            state: SetupState::NeedsFix,
            problems: vec![problem],
            jobs: vec![],
        }
    }
}
