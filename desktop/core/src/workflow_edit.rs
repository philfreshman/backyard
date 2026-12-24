//! Hands a changed workflow over to the user: into the clipboard, and on to GitHub's editor.
//! GitHub's editor can't be filled in from outside for a file that exists, so the user pastes it.

use crate::app_log;
use crate::github_page::{page_url, parts};
use crate::workflow::{
    claude_can_try, propose_setup, ProjectFiles, Proposal, Refusal, WorkflowFile,
};
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

pub(crate) const WORKFLOW_FOLDER: [&str; 2] = [".github", "workflows"];
/// GitHub shows a file of the default branch under this name, but doesn't edit it there.
const DEFAULT_BRANCH: &str = "HEAD";

/// The jobs the user ticked in a workflow.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowChoice {
    pub installation_id: u64,
    pub repository: String,
    /// The name of the file in `.github/workflows/`.
    pub file: String,
    pub jobs: Vec<String>,
}

/// The files the worker read, and the branch they are from.
pub struct WorkflowFolder {
    /// Unknown with a worker that doesn't name it yet.
    pub default_branch: Option<String>,
    pub files: Vec<WorkflowFile>,
    /// What the root folder has, if there are no workflows and the worker looks at it.
    pub project: Option<ProjectFiles>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SetupAnswer {
    /// Stands for the text the outcome is based on.
    pub version: String,
    pub outcome: SetupOutcome,
    /// Whether to offer that Claude looks at it. Never for a file with a proposal.
    pub claude_can_try: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum SetupOutcome {
    Proposal(Proposal),
    Refused(Refusal),
}

/// Stands for a text, and changes with it.
pub(crate) fn version_of(text: &str) -> String {
    URL_SAFE_NO_PAD.encode(Sha256::digest(text))
}

impl SetupAnswer {
    pub fn of(text: &str, jobs: &[String]) -> Self {
        Self {
            version: version_of(text),
            claude_can_try: claude_can_try(text, jobs),
            outcome: match propose_setup(text, jobs) {
                Ok(proposal) => SetupOutcome::Proposal(proposal),
                Err(refusal) => SetupOutcome::Refused(refusal),
            },
        }
    }
}

/// A page about a workflow file on GitHub.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GithubPage {
    pub url: String,
    /// Otherwise it only shows the file, and the user has to choose the pencil there.
    pub is_editor: bool,
}

impl GithubPage {
    /// Always on GitHub, whatever the names contain.
    pub fn of_workflow(repository: &str, branch: Option<&str>, file: &str) -> Self {
        let action = if branch.is_some() { "edit" } else { "blob" };
        let branch = branch.unwrap_or(DEFAULT_BRANCH);
        let path = std::iter::once(action)
            .chain(parts(branch))
            .chain(WORKFLOW_FOLDER)
            .chain(std::iter::once(file));
        Self {
            url: page_url(repository, path).into(),
            is_editor: action == "edit",
        }
    }
}

/// What to do when the user takes a proposal.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PreparedEdit {
    Ready {
        text: String,
        page: GithubPage,
    },
    /// The file changed on GitHub since the proposal was shown. Pasting that one would undo the
    /// other change, so the user gets to see a new one first.
    Outdated(SetupAnswer),
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case", rename_all_fields = "camelCase")]
pub enum Handover {
    Opened {
        is_editor: bool,
    },
    /// The new file is in the clipboard, but GitHub didn't open.
    OnlyCopied {
        url: String,
        error: String,
    },
    Outdated(SetupAnswer),
}

impl PreparedEdit {
    /// Copies the new file and then opens GitHub. Opens nothing if copying fails: the user would
    /// paste whatever was in the clipboard before.
    pub fn hand_over(
        self,
        copy: impl FnOnce(String) -> Result<(), String>,
        open: impl FnOnce(&str) -> Result<(), String>,
    ) -> Result<Handover, String> {
        let (text, page) = match self {
            Self::Ready { text, page } => (text, page),
            Self::Outdated(answer) => return Ok(Handover::Outdated(answer)),
        };
        copy(text)?;
        Ok(match open(&page.url) {
            Ok(()) => Handover::Opened {
                is_editor: page.is_editor,
            },
            Err(error) => {
                app_log::warn(format_args!("could not open GitHub: {error}"));
                Handover::OnlyCopied {
                    url: page.url,
                    error,
                }
            }
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;

    fn url(repository: &str, branch: Option<&str>, file: &str) -> String {
        GithubPage::of_workflow(repository, branch, file).url
    }

    #[test]
    fn opens_the_editor_on_the_default_branch() {
        assert_eq!(
            url("octo/one", Some("main"), "ci.yml"),
            "https://github.com/octo/one/edit/main/.github/workflows/ci.yml"
        );
    }

    #[test]
    fn encodes_unusual_names() {
        assert_eq!(
            url("octo/one", Some("release/50%#1"), "a b?&\"ü.yml"),
            "https://github.com/octo/one/edit/release/50%25%231/.github/workflows/a%20b%3F&%22%C3%BC.yml"
        );
        // Stays on GitHub, whatever the names are.
        let odd = url("octo/one", Some("//evil.test/..\\x"), "../../ci.yml");
        assert!(
            odd.starts_with("https://github.com/octo/one/edit/"),
            "{odd}"
        );
        assert!(odd.ends_with("ci.yml"), "{odd}");
    }

    #[test]
    fn opens_the_file_itself_when_the_branch_is_unknown() {
        let page = GithubPage::of_workflow("octo/one", None, "ci.yml");

        // GitHub takes HEAD for the default branch.
        assert_eq!(
            page.url,
            "https://github.com/octo/one/blob/HEAD/.github/workflows/ci.yml"
        );
        assert!(!page.is_editor);
    }

    fn ready() -> PreparedEdit {
        PreparedEdit::Ready {
            text: "new file".into(),
            page: GithubPage::of_workflow("octo/one", Some("main"), "ci.yml"),
        }
    }

    #[test]
    fn copies_first_and_then_opens_github() {
        let steps = RefCell::new(vec![]);
        let step = |step: String| {
            steps.borrow_mut().push(step);
            Ok(())
        };

        let handover =
            ready().hand_over(|text| step(format!("copy {text}")), |_| step("open".into()));

        assert_eq!(handover, Ok(Handover::Opened { is_editor: true }));
        assert_eq!(*steps.borrow(), ["copy new file", "open"]);
    }

    #[test]
    fn opens_nothing_when_copying_failed() {
        let handover = ready().hand_over(|_| Err("no clipboard".into()), |_| panic!("opened"));

        assert_eq!(handover, Err("no clipboard".into()));
    }

    #[test]
    fn says_where_to_go_when_the_browser_does_not_open() {
        let handover = ready().hand_over(|_| Ok(()), |_| Err("no browser".into()));

        assert_eq!(
            handover,
            Ok(Handover::OnlyCopied {
                url: "https://github.com/octo/one/edit/main/.github/workflows/ci.yml".into(),
                error: "no browser".into()
            })
        );
    }
}
