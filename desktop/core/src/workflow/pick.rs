//! Backyard's `pick` job: which job it is, and whether it can answer.

use super::expression::{expressions, only_reference, references, whole_expression};
use super::yaml::Node;

/// The published action.
const PICK_ACTION: &str = "philfreshman/backyard-ci";
/// The action's output that names the runner.
const RUNNER_OUTPUT: &str = "runner";
/// The action's input that names the image for the run's jobs.
const IMAGE_INPUT: &str = "image";

/// Whether one of the job's steps runs Backyard's action, whatever the job is called.
pub fn is_pick_job(job: &Node) -> bool {
    pick_step(job).is_some()
}

/// The step that runs Backyard's action.
pub fn pick_step(job: &Node) -> Option<&Node> {
    steps_that_use(job, PICK_ACTION).next()
}

/// The steps that run an action in any version. GitHub doesn't tell upper and lower case apart in
/// its name.
pub fn steps_that_use<'a>(job: &'a Node, action: &'a str) -> impl Iterator<Item = &'a Node> {
    let steps = job.get("steps").map(Node::items).unwrap_or_default();
    steps.iter().filter(move |step| {
        step.get("uses")
            .and_then(Node::text)
            .and_then(|uses| uses.split_once('@'))
            .is_some_and(|(used, _version)| used.eq_ignore_ascii_case(action))
    })
}

/// Whether a step tells Backyard which image to use, also if only GitHub can tell which one that is.
pub fn names_image(job: &Node) -> bool {
    steps_that_use(job, PICK_ACTION)
        .filter_map(|step| step.get("with"))
        .flat_map(Node::entries)
        .any(|(name, value)| {
            // GitHub doesn't tell upper and lower case apart in the names of inputs either.
            let is_image = |name: &str| name.eq_ignore_ascii_case(IMAGE_INPUT);
            name.text().is_some_and(is_image) && !value.is_empty()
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

/// Those of [`runner_outputs`] that are the runner's name and nothing else. Only GitHub can tell what
/// something made of it results in.
pub fn plain_runner_outputs(job: &Node) -> Vec<&str> {
    let value = |output: &str| job.get("outputs")?.get(output)?.text();
    let is_plain = |output: &&str| {
        let expression = value(output).and_then(whole_expression);
        expression.is_some_and(|expression| only_reference(expression, "steps").is_some())
    };
    runner_outputs(job).into_iter().filter(is_plain).collect()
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
