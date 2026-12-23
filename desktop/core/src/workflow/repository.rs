//! The verdict on all workflow files of a repository together.

use super::check_workflow;
use super::verdict::{SetupState, WorkflowCheck};
use serde::{Deserialize, Serialize};

/// Why the worker left out a file's text.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SkipReason {
    TooLarge,
    TooManyFiles,
}

/// A file in `.github/workflows/`, as the worker passes it on.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct WorkflowFile {
    pub name: String,
    #[serde(flatten)]
    pub content: FileContent,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FileContent {
    Text(String),
    Skipped(SkipReason),
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct FileCheck {
    pub name: String,
    pub outcome: FileOutcome,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum FileOutcome {
    Checked(WorkflowCheck),
    Skipped(SkipReason),
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct RepositoryCheck {
    /// None when a file that was skipped could change the answer.
    pub state: Option<SetupState>,
    /// Empty if the repository has no workflow at all.
    pub workflows: Vec<FileCheck>,
}

pub fn check_repository(files: Vec<WorkflowFile>) -> RepositoryCheck {
    let workflows: Vec<FileCheck> = files
        .into_iter()
        .map(|file| FileCheck {
            name: file.name,
            outcome: match file.content {
                FileContent::Text(text) => FileOutcome::Checked(check_workflow(&text)),
                FileContent::Skipped(reason) => FileOutcome::Skipped(reason),
            },
        })
        .collect();
    RepositoryCheck {
        state: overall_state(&workflows),
        workflows,
    }
}

/// Something to fix matters most. A workflow that isn't set up only counts when none is ready:
/// many repositories have workflows, such as a release, that belong on GitHub.
fn overall_state(workflows: &[FileCheck]) -> Option<SetupState> {
    let any = |state: SetupState| {
        workflows.iter().any(
            |file| matches!(&file.outcome, FileOutcome::Checked(check) if check.state == state),
        )
    };
    let is_any_skipped = workflows
        .iter()
        .any(|file| matches!(file.outcome, FileOutcome::Skipped(_)));
    if any(SetupState::NeedsFix) {
        Some(SetupState::NeedsFix)
    } else if any(SetupState::Ready) {
        Some(SetupState::Ready)
    } else if is_any_skipped {
        None
    } else {
        Some(SetupState::NotSetUp)
    }
}
