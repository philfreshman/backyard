//! From the change the user saw to an open pull request: one branch, one commit, one file.

use super::github::{ApiError, ApiResult, Commit, PullRequest, Repository, RepositoryApi};
use crate::log_events;
use crate::workflow_edit::{SetupAnswer, SetupOutcome, WorkflowChoice, WORKFLOW_FOLDER};
use serde::Serialize;
use sha2::{Digest, Sha256};

const BRANCH_FOLDER: &str = "backyard";
/// How much of the text's hash a branch name has. Enough to tell a few changes of a file apart.
const HASH_LENGTH: usize = 8;
/// How many branches with something else in them are passed over before the app gives up.
const MAX_BRANCHES: usize = 5;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case", rename_all_fields = "camelCase")]
pub enum PullRequestAnswer {
    Opened {
        number: u64,
        /// False if it was open already.
        is_new: bool,
    },
    /// The file changed on GitHub since the proposal was shown. Nothing was opened.
    Outdated(SetupAnswer),
    SignInNeeded,
    Refused(PullRequestRefusal),
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PullRequestRefusal {
    pub reason: RefusalReason,
    /// What GitHub said, in its own words.
    pub detail: Option<String>,
    /// A branch that the app made and couldn't remove.
    pub left_branch: Option<String>,
}

/// Why there is no pull request; the texts are in desktop/src/features/workflows/pull-request-texts.ts.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum RefusalReason {
    /// Or suspended, or waiting for an owner of the organization.
    AppNotInstalled,
    RepositoryNotSelected,
    NoWriteAccess,
    /// The organization wants the user to sign in to it first.
    OrganizationSignIn,
    FileGone,
    /// Such as a link to another file.
    NotAPlainFile,
    Archived,
    Moved,
    RateLimited,
    BranchRefused,
    PullRequestRefused,
    /// Too many branches with the names the app would use.
    NoFreeBranch,
    Failed,
}

impl PullRequestRefusal {
    fn new(reason: RefusalReason) -> Self {
        Self {
            reason,
            detail: None,
            left_branch: None,
        }
    }
}

/// Why it stopped: with an answer for the user, or because GitHub didn't play along.
enum Stop {
    Answer(PullRequestAnswer),
    Error(ApiError),
}

impl From<ApiError> for Stop {
    fn from(error: ApiError) -> Self {
        Self::Error(error)
    }
}

impl From<PullRequestRefusal> for Stop {
    fn from(refusal: PullRequestRefusal) -> Self {
        Self::Answer(PullRequestAnswer::Refused(refusal))
    }
}

/// Opens the pull request, unless the file is no longer the `version` that the user saw.
pub async fn open(
    github: &RepositoryApi<'_>,
    choice: &WorkflowChoice,
    version: &str,
) -> PullRequestAnswer {
    let answer = try_to_open(github, choice, version).await;
    if let PullRequestAnswer::Refused(refusal) = &answer {
        log_events::pull_request_refused(refusal);
    }
    answer
}

async fn try_to_open(
    github: &RepositoryApi<'_>,
    choice: &WorkflowChoice,
    version: &str,
) -> PullRequestAnswer {
    let repository = match github.repository().await {
        Ok(repository) => repository,
        Err(error) => return explain(github, None, error).await,
    };
    match open_in(github, &repository, choice, version).await {
        Ok(answer) | Err(Stop::Answer(answer)) => answer,
        Err(Stop::Error(error)) => explain(github, Some(&repository), error).await,
    }
}

async fn open_in(
    github: &RepositoryApi<'_>,
    repository: &Repository,
    choice: &WorkflowChoice,
    version: &str,
) -> Result<PullRequestAnswer, Stop> {
    if repository.archived {
        return Err(refused(RefusalReason::Archived).into());
    }
    let path = path_of(choice);
    let base = base_commit(github, repository).await?;
    let current = match github.file(&path, &base.sha).await {
        Err(ApiError::NotFound) => return Err(refused(RefusalReason::FileGone).into()),
        file => file?,
    };
    let answer = SetupAnswer::of(&current, &choice.jobs);
    let text = match &answer.outcome {
        SetupOutcome::Proposal(proposal) if answer.version == version => &proposal.text,
        _ => return Ok(PullRequestAnswer::Outdated(answer)),
    };
    // The commit is made first and the branch points at it from the start. So the branch never has
    // the old file, and its first push starts one run and not two.
    let mode = github.plain_file_mode(&base.tree.sha, &path).await?;
    let mode = mode.ok_or_else(|| refused(RefusalReason::NotAPlainFile))?;
    let tree = github
        .create_tree(&base.tree.sha, &path, &mode, text)
        .await?;
    let spot = find_branch(github, repository, &base, &tree.sha, choice, text).await?;
    let branch = match spot {
        Spot::HasPullRequest(PullRequest { number }) => {
            return Ok(PullRequestAnswer::Opened {
                number,
                is_new: false,
            })
        }
        Spot::LeftOver(name) => Branch {
            name,
            new_commit: None,
        },
        Spot::Free(name) => {
            let message = commit_message(choice);
            let commit = github.create_commit(&message, &tree.sha, &base.sha).await?;
            create_branch(github, &name, &commit).await?;
            Branch {
                name,
                new_commit: Some(commit.sha),
            }
        }
    };
    let number = create_pull_request(github, repository, choice, &branch).await?;
    Ok(PullRequestAnswer::Opened {
        number,
        is_new: true,
    })
}

fn path_of(choice: &WorkflowChoice) -> [&str; 3] {
    [WORKFLOW_FOLDER[0], WORKFLOW_FOLDER[1], &choice.file]
}

fn refused(reason: RefusalReason) -> PullRequestRefusal {
    PullRequestRefusal::new(reason)
}

async fn base_commit(github: &RepositoryApi<'_>, repository: &Repository) -> ApiResult<Commit> {
    let head = github.branch(&repository.default_branch).await?;
    github.commit(&head.ok_or(ApiError::NotFound)?).await
}

struct Branch {
    name: String,
    /// The commit it was made with just now. None if it was there before, so that it stays.
    new_commit: Option<String>,
}

/// Where the change can go.
enum Spot {
    Free(String),
    /// An earlier try got as far as the branch, with exactly this change.
    LeftOver(String),
    HasPullRequest(PullRequest),
}

/// The name depends on the change alone, so a second click finds what the first one made.
async fn find_branch(
    github: &RepositoryApi<'_>,
    repository: &Repository,
    base: &Commit,
    tree: &str,
    choice: &WorkflowChoice,
    text: &str,
) -> Result<Spot, Stop> {
    for number in 1..=MAX_BRANCHES {
        let name = branch_name(&choice.file, text, number);
        let Some(head) = github.branch(&name).await? else {
            return Ok(Spot::Free(name));
        };
        if let Some(found) = github.open_pull_request(repository, &name).await? {
            if has_only_this_change(github, found, &head, choice, text).await? {
                return Ok(Spot::HasPullRequest(found));
            }
            continue;
        }
        let commit = github.commit(&head).await?;
        let is_same_change = commit.tree.sha == tree
            && matches!(commit.parents.as_slice(), [parent] if parent.sha == base.sha);
        if is_same_change {
            return Ok(Spot::LeftOver(name));
        }
    }
    Err(refused(RefusalReason::NoFreeBranch).into())
}

/// Anyone who can write to the repository may have pushed something else to the branch since.
async fn has_only_this_change(
    github: &RepositoryApi<'_>,
    pull_request: PullRequest,
    head: &str,
    choice: &WorkflowChoice,
    text: &str,
) -> ApiResult<bool> {
    let path = path_of(choice);
    if github.changed_files(pull_request).await? != [path.join("/")] {
        return Ok(false);
    }
    match github.file(&path, head).await {
        // The pull request deletes it.
        Err(ApiError::NotFound) => Ok(false),
        file => Ok(file? == text),
    }
}

fn branch_name(file: &str, text: &str, number: usize) -> String {
    let stem = file.rsplit_once('.').map_or(file, |(stem, _)| stem);
    let hash: String = Sha256::digest(text)
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect::<String>()
        .chars()
        .take(HASH_LENGTH)
        .collect();
    let suffix = match number {
        1 => String::new(),
        _ => format!("-{number}"),
    };
    format!("{BRANCH_FOLDER}/{}-{hash}{suffix}", plain(stem))
}

/// Git doesn't allow every character in the name of a branch.
fn plain(name: &str) -> String {
    let only_plain = |c: char| if c.is_ascii_alphanumeric() { c } else { '-' };
    let plain: String = name.chars().map(only_plain).collect();
    match plain.trim_matches('-') {
        "" => "workflow".into(),
        plain => plain.into(),
    }
}

async fn create_branch(
    github: &RepositoryApi<'_>,
    name: &str,
    commit: &Commit,
) -> Result<(), Stop> {
    match github.create_branch(name, &commit.sha).await {
        Err(ApiError::Refused(detail)) => Err(PullRequestRefusal {
            detail: Some(detail),
            ..refused(RefusalReason::BranchRefused)
        }
        .into()),
        // GitHub may have made it all the same.
        Err(ApiError::Unclear(detail)) => Err(PullRequestRefusal {
            detail: Some(detail),
            left_branch: remove_branch(github, name, &commit.sha).await,
            ..refused(RefusalReason::Failed)
        }
        .into()),
        result => Ok(result?),
    }
}

async fn create_pull_request(
    github: &RepositoryApi<'_>,
    repository: &Repository,
    choice: &WorkflowChoice,
    branch: &Branch,
) -> Result<u64, Stop> {
    let title = title(choice);
    let text = description(choice);
    let base = &repository.default_branch;
    let error = match github
        .create_pull_request(&title, &text, &branch.name, base)
        .await
    {
        Ok(PullRequest { number }) => return Ok(number),
        Err(error) => error,
    };
    // Removing the branch would close a pull request of which only the answer got lost.
    let found = github.open_pull_request(repository, &branch.name).await;
    let left_branch = match (found, &branch.new_commit) {
        (Ok(Some(PullRequest { number })), _) => return Ok(number),
        (Ok(None), Some(commit)) => remove_branch(github, &branch.name, commit).await,
        _ => Some(branch.name.clone()),
    };
    let detail = match error {
        ApiError::Refused(detail) | ApiError::Unclear(detail) => Some(detail),
        ApiError::NotForTheApp => Some("the App may not open pull requests here".into()),
        ApiError::RateLimited => Some("too many requests".into()),
        _ => None,
    };
    Err(PullRequestRefusal {
        reason: RefusalReason::PullRequestRefused,
        detail,
        left_branch,
    }
    .into())
}

/// Removes the branch that the app made with `commit`, and returns its name if it may still be there.
/// A branch at another commit is someone else's: they made it, or pushed to it, in the same moment.
async fn remove_branch(github: &RepositoryApi<'_>, name: &str, commit: &str) -> Option<String> {
    let is_gone = match github.branch(name).await {
        Ok(Some(head)) if head == commit => github.delete_branch(name).await.is_ok(),
        Ok(_) => true,
        Err(_) => false,
    };
    (!is_gone).then(|| name.into())
}

/// Turns GitHub's error into something the user can act on.
async fn explain(
    github: &RepositoryApi<'_>,
    repository: Option<&Repository>,
    error: ApiError,
) -> PullRequestAnswer {
    let refusal = match error {
        ApiError::SignedOut => return PullRequestAnswer::SignInNeeded,
        ApiError::NotFound | ApiError::NotForTheApp => {
            refused(missing_access(github, repository).await)
        }
        ApiError::OrganizationSignIn => refused(RefusalReason::OrganizationSignIn),
        ApiError::RateLimited => refused(RefusalReason::RateLimited),
        ApiError::Moved => refused(RefusalReason::Moved),
        ApiError::Refused(detail) | ApiError::Unclear(detail) => PullRequestRefusal {
            detail: Some(detail),
            ..refused(RefusalReason::Failed)
        },
    };
    PullRequestAnswer::Refused(refusal)
}

/// GitHub only says no, not whose access is missing: the App's or the user's own.
async fn missing_access(
    github: &RepositoryApi<'_>,
    repository: Option<&Repository>,
) -> RefusalReason {
    match github.is_app_installed().await {
        Ok(false) => RefusalReason::AppNotInstalled,
        Ok(true) if repository.and_then(Repository::user_can_write) == Some(false) => {
            RefusalReason::NoWriteAccess
        }
        _ => RefusalReason::RepositoryNotSelected,
    }
}

fn title(WorkflowChoice { file, .. }: &WorkflowChoice) -> String {
    format!("Let jobs of {file} run on my machine with Backyard")
}

fn commit_message(choice: &WorkflowChoice) -> String {
    let jobs = choice.jobs.join(", ");
    format!(
        "{}\n\nThe pick job asks Backyard where these jobs run: {jobs}. If my machine is offline or someone else started the run, they run on GitHub as before.",
        title(choice)
    )
}

fn description(choice: &WorkflowChoice) -> String {
    let jobs: Vec<_> = choice.jobs.iter().map(|job| code(job)).collect();
    format!(
        "This changes only {}. The `pick` job asks [Backyard](https://github.com/philfreshman/backyard) where these jobs run: {}.\n\nThey run on my machine if I started the run and the machine is online. Otherwise they run on GitHub as before.\n\nIf a rule for this branch requires one of these jobs, require `pick` too.",
        code(&choice.file),
        jobs.join(", ")
    )
}

/// A name from the repository, so that nothing in it is taken for Markdown or a mention.
fn code(name: &str) -> String {
    format!("`{}`", name.replace('`', "'"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_the_branch_after_the_file_and_the_change() {
        // The hash is the start of `printf 'new file' | shasum -a 256`.
        assert_eq!(branch_name("ci.yml", "new file", 1), "backyard/ci-b37d2cbf");
        assert_ne!(
            branch_name("ci.yml", "new file", 1),
            branch_name("ci.yml", "another", 1)
        );
        assert!(branch_name("..a b~^:ü.yml", "new file", 3).starts_with("backyard/a-b-"));
        assert!(branch_name("ü.yml", "new file", 1).starts_with("backyard/workflow-"));
    }
}
