//! Changes a workflow so that the ticked jobs can run on the user's machine
//! (docs/workflow-setup.md).
//!
//! Edits the text instead of writing the YAML anew, so everything else stays as it is, down to
//! comments and line endings. Refuses whatever it can't change by its fixed rules: no proposal is
//! better than a wrong one.

mod answer;
mod comparison;
mod job;
mod notes;
mod pick_job;
mod refusal;
mod text;

use super::jobs::Job;
use super::verdict::{JobCheck, Placement, SetupState, WorkflowCheck};
use super::yaml::Node;
use super::{check_workflow, read};
use answer::{problems_of, Answer};
pub use comparison::{compare_setup, ForbiddenChange, Line, LineChange, Row};
pub use notes::{Note, NoteCode};
pub use refusal::{Refusal, RefusalCode};
use serde::Serialize;
use text::Edit;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Proposal {
    /// The whole new file.
    pub text: String,
    /// The old and the new file side by side.
    pub rows: Vec<Row>,
    /// What else the change means for the workflow.
    pub notes: Vec<Note>,
}

/// Whether the user can tick a job.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum JobChoice {
    Available,
    /// Goes where `pick` says already.
    AlreadySetUp,
    Refused(Refusal),
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct JobOption {
    pub id: String,
    pub choice: JobChoice,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct SetupOptions {
    /// Why the file can't be changed at all; it then has no `jobs` to choose from.
    pub refusal: Option<Refusal>,
    /// Without the `pick` job, in the order of the file.
    pub jobs: Vec<JobOption>,
}

/// Which jobs of the file can be ticked. A proposal can still be refused, as only the finished
/// change shows whether the whole file works.
pub fn setup_options(text: &str) -> SetupOptions {
    let refused = |refusal| SetupOptions {
        refusal: Some(refusal),
        jobs: vec![],
    };
    let tree = match read_file(text) {
        Ok(tree) => tree,
        Err(refusal) => return refused(refusal),
    };
    match File::new(text, &tree) {
        Ok(file) => SetupOptions {
            refusal: None,
            jobs: file.options(),
        },
        Err(refusal) => refused(refusal),
    }
}

fn read_file(text: &str) -> Result<Node, Refusal> {
    if text.contains(char::REPLACEMENT_CHARACTER) {
        return Err(Refusal::of_file(RefusalCode::UnreadableCharacters));
    }
    read(text)
        .map_err(|problem| Refusal::of_file(RefusalCode::NotAWorkflow).with_problems(vec![problem]))
}

/// The file with a `pick` job, and with the ticked `jobs` going where it says.
///
/// Checks its own work: a proposal is always *Ready*, and only the intended lines differ.
pub fn propose_setup(text: &str, jobs: &[String]) -> Result<Proposal, Refusal> {
    let tree = read_file(text)?;
    let file = File::new(text, &tree)?;
    let changed = text::apply(text, file.edits(jobs)?);
    let rows = compare_setup(text, &changed, jobs)
        .map_err(|_| Refusal::of_file(RefusalCode::ChangesTooMuch))?;
    let check = check_workflow(&changed);
    let follows_pick = |id: &String| {
        let mut checks = check.jobs.iter();
        checks.any(|job| job.id == *id && job.placement == Placement::FollowsPick)
    };
    if check.state != SetupState::Ready || !jobs.iter().all(follows_pick) {
        return Err(Refusal::of_file(RefusalCode::StillHasProblems).with_problems(check.problems));
    }
    Ok(Proposal {
        text: changed,
        rows,
        notes: notes::notes(&file, jobs),
    })
}

/// A workflow whose jobs can be changed.
struct File<'a> {
    text: &'a str,
    jobs_key: &'a Node,
    jobs: Vec<Job<'a>>,
    line_ending: &'static str,
    /// What the file is like before the change.
    check: WorkflowCheck,
    answer: Answer,
}

impl<'a> File<'a> {
    fn new(text: &'a str, tree: &'a Node) -> Result<Self, Refusal> {
        let refuse = |code| Err(Refusal::of_file(code));
        let Some((jobs_key, jobs_node)) = tree.entry("jobs") else {
            return refuse(RefusalCode::NotAWorkflow);
        };
        if jobs_node.source.is_marked {
            return refuse(RefusalCode::SharedText);
        }
        if jobs_node.source.is_flow || has_old_line_endings(text) {
            return refuse(RefusalCode::UnusualLayout);
        }
        let jobs = Job::all_of(tree);
        let check = check_workflow(text);
        let answer = Answer::of(tree, &jobs, &check)?;
        let rest = &text[text::line_end(text, jobs_key.source.range.end)..];
        Ok(Self {
            text,
            jobs_key,
            jobs,
            line_ending: if rest.starts_with('\r') { "\r\n" } else { "\n" },
            check,
            answer,
        })
    }

    fn edits(&self, ticked: &[String]) -> Result<Vec<Edit>, Refusal> {
        if ticked.is_empty() {
            return Err(Refusal::of_file(RefusalCode::NothingTicked));
        }
        if let Some(id) = ticked.iter().find(|id| !self.has_job(id)) {
            return Err(Refusal {
                job: Some(id.clone()),
                ..Refusal::of_file(RefusalCode::UnknownJob)
            });
        }
        let mut edits = vec![];
        for job in self.jobs.iter().filter(|job| is_listed(ticked, job)) {
            edits.extend(job::edits(self, job)?);
        }
        if edits.is_empty() {
            return Err(Refusal::of_file(RefusalCode::NothingToChange));
        }
        if self.answer.is_new {
            edits.push(pick_job::insert(self));
        }
        Ok(edits)
    }

    fn options(&self) -> Vec<JobOption> {
        let is_pick = |job: &&Job| self.placement(job) == Some(Placement::Pick);
        let option = |job: &Job| JobOption {
            id: job.id.to_owned(),
            choice: match job::edits(self, job) {
                Ok(edits) if edits.is_empty() => JobChoice::AlreadySetUp,
                Ok(_) => JobChoice::Available,
                Err(refusal) => JobChoice::Refused(refusal),
            },
        };
        let jobs = self.jobs.iter().filter(|job| !is_pick(job));
        jobs.map(option).collect()
    }

    fn has_job(&self, id: &str) -> bool {
        self.jobs.iter().any(|job| job.id == id)
    }

    fn check_of(&self, job: &Job) -> Option<&JobCheck> {
        self.check.jobs.iter().find(|check| check.id == job.id)
    }

    fn placement(&self, job: &Job) -> Option<Placement> {
        self.check_of(job).map(|check| check.placement)
    }

    fn can_run_here(&self, job: &Job) -> bool {
        self.check_of(job)
            .is_some_and(|check| check.blockers.is_empty())
    }

    /// Whether the job already goes where `pick` says, with nothing left to fix.
    fn is_set_up(&self, job: &Job) -> bool {
        self.placement(job) == Some(Placement::FollowsPick)
            && problems_of(&self.check, job.id).is_empty()
    }
}

fn is_listed(ids: &[String], job: &Job) -> bool {
    ids.iter().any(|id| id == job.id)
}

/// YAML also takes a carriage return alone for the end of a line. Editors and Git don't.
fn has_old_line_endings(text: &str) -> bool {
    text.replace("\r\n", "").contains('\r')
}
