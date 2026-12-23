//! One job of a workflow, and the jobs around it that matter for `pick`.

use super::pick;
use super::runs_on::{self, outputs_in, Choice};
use super::verdict::{Problem, ProblemCode};
use super::yaml::Node;

/// The name the docs give Backyard's job.
const DEFAULT_PICK_ID: &str = "pick";
/// With one of these in its `if`, a job also runs after other jobs failed.
const STATUS_FUNCTIONS: [&str; 3] = ["always()", "cancelled()", "failure()"];

pub struct Job<'a> {
    pub id: &'a str,
    pub line: usize,
    pub body: &'a Node,
}

impl<'a> Job<'a> {
    pub fn all_of(workflow: &'a Node) -> Vec<Self> {
        let jobs = workflow.get("jobs").map(Node::entries).unwrap_or_default();
        jobs.iter()
            .filter_map(|(id, body)| {
                Some(Self {
                    id: id.text()?,
                    line: id.line,
                    body,
                })
            })
            .collect()
    }

    pub fn problem(&self, code: ProblemCode) -> Problem {
        Problem {
            job: Some(self.id.to_owned()),
            line: Some(self.line),
            ..Problem::with_file(code)
        }
    }

    /// Whether GitHub knows where to run it.
    pub fn has_runner(&self) -> bool {
        ["runs-on", "uses"]
            .iter()
            .filter_map(|key| self.body.get(key))
            .any(|value| !value.is_empty())
    }

    /// The jobs it waits for.
    pub fn needs(&self) -> impl Iterator<Item = &'a str> {
        let needs = self.body.get("needs").map(Node::items).unwrap_or_default();
        needs.iter().filter_map(Node::text)
    }

    fn waits_for(&self, id: &str) -> bool {
        self.needs().any(|need| need.eq_ignore_ascii_case(id))
    }

    /// Whether it also runs after the jobs it waits for failed.
    fn runs_after_failures(&self) -> bool {
        let condition = self.body.get("if").and_then(Node::text).unwrap_or_default();
        let condition: String = condition.split_whitespace().collect();
        STATUS_FUNCTIONS
            .iter()
            .any(|function| condition.contains(function))
    }

    pub fn runner_choices(&self) -> Vec<Choice> {
        runs_on::choices(self.body)
    }

    /// The outputs of other jobs that decide where it runs. A called workflow can only be told
    /// through its inputs.
    fn asked_outputs(&self) -> Vec<(String, String)> {
        let inputs = self.body.get("with").map(Node::entries).unwrap_or_default();
        let from_inputs = inputs
            .iter()
            .filter_map(|(_, value)| value.text())
            .flat_map(outputs_in);
        self.runner_choices()
            .iter()
            .flat_map(Choice::asked_outputs)
            .chain(from_inputs)
            .collect()
    }
}

/// Backyard's own jobs in a workflow. Usually one; a workflow may have more.
pub struct Picks<'a> {
    picks: Vec<Pick<'a>>,
}

struct Pick<'a> {
    id: &'a str,
    runner_outputs: Vec<&'a str>,
}

impl<'a> Picks<'a> {
    pub fn of(jobs: &[Job<'a>]) -> Self {
        let picks = jobs
            .iter()
            .filter(|job| pick::is_pick_job(job.body))
            .map(|job| Pick {
                id: job.id,
                runner_outputs: pick::runner_outputs(job.body),
            })
            .collect();
        Self { picks }
    }

    pub fn is_empty(&self) -> bool {
        self.picks.is_empty()
    }

    pub fn contains(&self, id: &str) -> bool {
        self.find(id).is_some()
    }

    fn find(&self, id: &str) -> Option<&Pick<'a>> {
        self.picks
            .iter()
            .find(|pick| pick.id.eq_ignore_ascii_case(id))
    }

    /// Whether the job asks one of these jobs where to run.
    pub fn are_asked_by(&self, job: &Job) -> bool {
        job.asked_outputs().iter().any(|(id, _)| self.contains(id))
    }

    pub fn are_asked_for(&self, choice: &Choice) -> bool {
        let asked = choice.asked_outputs();
        asked.iter().any(|(id, _)| self.contains(id))
    }

    /// Whether the job asks one of these jobs, but doesn't wait for it. GitHub then gives it no answer.
    pub fn are_asked_too_early_by(&self, job: &Job) -> bool {
        job.asked_outputs()
            .iter()
            .any(|(id, _)| self.contains(id) && !job.waits_for(id))
    }

    /// Whether the job asks for an output that doesn't name the runner. One that asks a `pick` job
    /// without any such output isn't to blame.
    pub fn are_asked_wrongly_by(&self, job: &Job) -> bool {
        job.asked_outputs().iter().any(|(id, output)| {
            self.find(id).is_some_and(|pick| {
                let mut names = pick.runner_outputs.iter();
                !pick.runner_outputs.is_empty()
                    && !names.any(|name| name.eq_ignore_ascii_case(output))
            })
        })
    }

    pub fn are_needed_by(&self, job: &Job) -> bool {
        self.picks.iter().any(|pick| job.waits_for(pick.id))
    }

    /// Whether the job names an answer of these jobs without a complete `${{ … }}` around it.
    pub fn are_named_outside_braces_by(&self, job: &Job) -> bool {
        job.runner_choices()
            .iter()
            .flat_map(Choice::outputs_outside_braces)
            .any(|(id, _)| self.contains(&id))
    }

    /// Whether the job collects the results of others, and so waits for these jobs like for any.
    pub fn are_only_reported_by(&self, job: &Job) -> bool {
        job.runs_after_failures() && job.needs().any(|need| !self.contains(need))
    }
}

/// Whether some job relies on a `pick` job that isn't there.
pub fn rely_on_missing_pick(jobs: &[Job]) -> bool {
    let is_missing = !jobs.iter().any(|job| job.id == DEFAULT_PICK_ID);
    is_missing
        && jobs.iter().any(|job| {
            job.waits_for(DEFAULT_PICK_ID)
                || job
                    .asked_outputs()
                    .iter()
                    .any(|(id, _)| id == DEFAULT_PICK_ID)
        })
}
