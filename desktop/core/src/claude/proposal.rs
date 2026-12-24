//! What the window gets: what would be sent, and later the answer.

use super::{Accepted, AcceptedProposals, Claude, Computer, Failure, Processor, Request};
use crate::log_events;
use crate::workflow::{claude_can_try, Reviewed};
use crate::workflow_edit::{version_of, SetupAnswer, WorkflowChoice};
use serde::Serialize;

/// Everything that is sent, before it is. The user's note comes on top.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Preview {
    pub version: String,
    pub instructions: String,
    pub message: String,
    pub is_installed: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum PreviewOutcome {
    Preview(Preview),
    /// The file changed on GitHub, so that Claude isn't needed or can't help any more.
    Outdated(SetupAnswer),
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Proposed {
    /// To ask for the new file by. None if Claude left every job alone.
    pub id: Option<String>,
    pub reviewed: Reviewed,
    /// Of this computer. Jobs could run on another one on GitHub.
    pub processor: Processor,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum AskOutcome {
    Proposed(Proposed),
    /// The file on GitHub is no longer the one the user saw. Nothing was sent.
    Outdated(SetupAnswer),
    Failed(Failure),
}

fn request(text: &str, choice: &WorkflowChoice, note: &str) -> Request {
    Request {
        file: text.to_owned(),
        jobs: choice.jobs.clone(),
        computer: Computer::current(),
        note: note.to_owned(),
    }
}

/// `text` is the file as it is on GitHub right now.
pub fn preview(claude: &Claude, choice: &WorkflowChoice, text: &str) -> PreviewOutcome {
    if !claude_can_try(text, &choice.jobs) {
        return PreviewOutcome::Outdated(SetupAnswer::of(text, &choice.jobs));
    }
    let request = request(text, choice, "");
    PreviewOutcome::Preview(Preview {
        version: version_of(text),
        instructions: request.instructions(),
        message: request.message(None),
        is_installed: claude.is_installed(),
    })
}

/// Sends the file only if it is still the `version` that the user saw.
pub async fn ask(
    question: &super::Question<'_>,
    accepted: &AcceptedProposals,
    choice: &WorkflowChoice,
    text: &str,
    version: &str,
    note: &str,
) -> AskOutcome {
    if version_of(text) != version || !claude_can_try(text, &choice.jobs) {
        return AskOutcome::Outdated(SetupAnswer::of(text, &choice.jobs));
    }
    let request = request(text, choice, note);
    match question.ask(&request).await {
        Ok(reviewed) => AskOutcome::Proposed(Proposed {
            id: reviewed.proposal.as_ref().map(|proposal| {
                accepted.keep(Accepted {
                    version: version.to_owned(),
                    repository: choice.repository.clone(),
                    file: choice.file.clone(),
                    text: proposal.text.clone(),
                })
            }),
            reviewed,
            processor: request.computer.processor,
        }),
        Err(failure) => {
            log_events::claude_failed(&failure);
            AskOutcome::Failed(failure)
        }
    }
}
