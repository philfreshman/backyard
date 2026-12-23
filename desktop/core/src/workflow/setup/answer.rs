//! The answer that ticked jobs ask for: from the `pick` job in the file, or from a new one.

use super::super::expression::{only_reference, whole_expression};
use super::super::jobs::{Job, DEFAULT_PICK_ID};
use super::super::pick;
use super::super::verdict::{Placement, Problem, WorkflowCheck};
use super::super::yaml::Node;
use super::{pick_job, Refusal, RefusalCode};

/// The event of a workflow that other workflows call.
const CALLED: &str = "workflow_call";

/// The job and the output that name the runner.
pub struct Answer {
    pub job: String,
    pub output: String,
    /// The job isn't in the file yet.
    pub is_new: bool,
}

impl Answer {
    pub fn of(workflow: &Node, jobs: &[Job], check: &WorkflowCheck) -> Result<Self, Refusal> {
        let is_pick = |job: &&Job| {
            let mut checks = check.jobs.iter();
            checks.any(|check| check.id == job.id && check.placement == Placement::Pick)
        };
        let picks: Vec<&Job> = jobs.iter().filter(is_pick).collect();
        match picks.as_slice() {
            [] => Self::of_new_job(workflow, jobs),
            [pick] => Self::of_existing_job(pick, check),
            [_, second, ..] => Err(Refusal::of_job(RefusalCode::SeveralPicks, second)),
        }
    }

    fn of_new_job(workflow: &Node, jobs: &[Job]) -> Result<Self, Refusal> {
        if is_called_by_others(workflow) {
            return Err(Refusal::of_file(RefusalCode::CalledByOthers));
        }
        let Some(id) = pick_job::free_id(jobs) else {
            return Err(name_taken(jobs).expect("a job has the name"));
        };
        Ok(Self {
            job: id.to_owned(),
            output: pick_job::RUNNER_OUTPUT.to_owned(),
            is_new: true,
        })
    }

    fn of_existing_job(job: &Job, check: &WorkflowCheck) -> Result<Self, Refusal> {
        let mut outputs = pick::runner_outputs(job.body).into_iter();
        let output = outputs.find(|output| is_plain_answer(job, output));
        let problems = problems_of(check, job.id);
        let Some(output) = output.filter(|_| problems.is_empty()) else {
            let refusal = Refusal::of_job(RefusalCode::PickNeedsFix, job);
            return Err(refusal.with_problems(problems));
        };
        if can_lack_an_answer(job) {
            return Err(Refusal::of_job(RefusalCode::PickCanBeSkipped, job));
        }
        Ok(Self {
            job: job.id.to_owned(),
            output: output.to_owned(),
            is_new: false,
        })
    }

    pub fn expression(&self) -> String {
        format!("${{{{ needs.{}.outputs.{} }}}}", self.job, self.output)
    }

    /// Whether `runs-on` is nothing but this answer.
    pub fn is_asked_by(&self, runs_on: &Node) -> bool {
        let path = runs_on
            .text()
            .and_then(whole_expression)
            .and_then(|expression| only_reference(expression, "needs"));
        path.is_some_and(|path| {
            let expected = [self.job.as_str(), "outputs", self.output.as_str()];
            path.len() == expected.len()
                && path
                    .iter()
                    .zip(expected)
                    .all(|(part, expected)| part.eq_ignore_ascii_case(expected))
        })
    }
}

/// Says which job has the name that the docs give Backyard's.
pub fn name_taken(jobs: &[Job]) -> Option<Refusal> {
    let namesake = |job: &&Job| job.id.eq_ignore_ascii_case(DEFAULT_PICK_ID);
    let job = jobs.iter().find(namesake)?;
    Some(Refusal::of_job(RefusalCode::NameTaken, job))
}

/// Whether the output is the runner's name and nothing else. The workflow check also accepts
/// something made of it, as only GitHub can tell what that results in.
fn is_plain_answer(pick: &Job, output: &str) -> bool {
    let value = pick.body.get("outputs").and_then(|all| all.get(output));
    value
        .and_then(Node::text)
        .and_then(whole_expression)
        .is_some_and(|expression| only_reference(expression, "steps").is_some())
}

/// Whether jobs that wait for `pick` may be skipped with it, or go on although it has no answer.
fn can_lack_an_answer(pick: &Job) -> bool {
    let has = |node: &Node, keys: &[&str]| keys.iter().any(|key| node.get(key).is_some());
    has(pick.body, &["if", "needs", "continue-on-error"])
        || pick::pick_step(pick.body).is_some_and(|step| has(step, &["if", "continue-on-error"]))
}

pub fn problems_of(check: &WorkflowCheck, job: &str) -> Vec<Problem> {
    let problems = check.problems.iter();
    problems
        .filter(|problem| problem.job.as_deref() == Some(job))
        .cloned()
        .collect()
}

fn is_called_by_others(workflow: &Node) -> bool {
    let events = workflow.get("on");
    events.is_some_and(|events| {
        let names = events.items().iter().filter_map(Node::text);
        let keys = events.entries().iter().filter_map(|(key, _)| key.text());
        names.chain(keys).any(|event| event == CALLED)
    })
}
