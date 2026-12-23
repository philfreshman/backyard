//! Backyard's `pick` job: which job it is, and whether it can answer.

use super::expression::{expressions, references};
use super::yaml::Node;

/// The published action. GitHub doesn't tell upper and lower case apart in it.
const PICK_ACTION: &str = "philfreshman/backyard-ci";
/// The action's output that names the runner.
const RUNNER_OUTPUT: &str = "runner";

/// Whether one of the job's steps runs Backyard's action, whatever the job is called.
pub fn is_pick_job(job: &Node) -> bool {
    pick_step(job).is_some()
}

/// The step that runs Backyard's action.
pub fn pick_step(job: &Node) -> Option<&Node> {
    job.get("steps")?.items().iter().find(|step| {
        step.get("uses")
            .and_then(Node::text)
            .and_then(|uses| uses.split_once('@'))
            .is_some_and(|(action, _version)| action.eq_ignore_ascii_case(PICK_ACTION))
    })
}

/// The names of the job's outputs that hand on the runner Backyard picked.
pub fn runner_outputs(job: &Node) -> Vec<&str> {
    let Some(step_id) = pick_step(job)
        .and_then(|step| step.get("id"))
        .and_then(Node::text)
    else {
        return vec![];
    };
    let Some(outputs) = job.get("outputs") else {
        return vec![];
    };
    outputs
        .entries()
        .iter()
        .filter(|(_, value)| hands_on_runner(value.text().unwrap_or_default(), step_id))
        .filter_map(|(name, _)| name.text())
        .collect()
}

fn hands_on_runner(value: &str, step_id: &str) -> bool {
    expressions(value)
        .into_iter()
        .flat_map(|expression| references(expression, "steps"))
        .any(|path| match path.as_slice() {
            [step, outputs, output] => {
                step.eq_ignore_ascii_case(step_id)
                    && outputs.eq_ignore_ascii_case("outputs")
                    && output.eq_ignore_ascii_case(RUNNER_OUTPUT)
            }
            _ => false,
        })
}

/// Whether the job may ask GitHub for the token that proves which run is asking.
/// A job's own `permissions` replace the workflow's; without either, GitHub never grants it.
pub fn may_request_id_token(workflow: &Node, job: &Node) -> bool {
    let permissions = job.get("permissions").or(workflow.get("permissions"));
    permissions.is_some_and(|permissions| {
        permissions.text() == Some("write-all")
            || permissions.get("id-token").and_then(Node::text) == Some("write")
    })
}
