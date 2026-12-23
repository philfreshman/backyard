//! Why a job can't run on the user's machine.

use super::docker;
use super::jobs::Picks;
use super::yaml::Node;
use serde::Serialize;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum BlockerCode {
    Macos,
    Windows,
    /// The job has `services:`.
    Services,
    /// The job has `container:`.
    Container,
    /// A step needs Docker, which jobs on the user's machine can't reach.
    Docker,
    /// The job calls another workflow, which has its own `runs-on`.
    ReusableWorkflow,
    /// A self-hosted, larger, ARM or otherwise non-standard runner.
    SpecialRunner,
    /// `runs-on` is an expression whose result isn't in the file.
    UnknownRunner,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Blocker {
    pub code: BlockerCode,
    /// The label, action or command in the file that causes it.
    pub detail: Option<String>,
}

impl Blocker {
    pub fn new(code: BlockerCode, detail: impl Into<String>) -> Self {
        Self {
            code,
            detail: Some(detail.into()),
        }
    }
}

/// What the job itself needs that isn't there, whatever its runner.
pub fn job_blockers(job: &Node, picks: &Picks) -> Vec<Blocker> {
    let uses = |key: &str| job.get(key).is_some_and(|value| !value.is_empty());
    let mut blockers = vec![];
    if let Some(workflow) = job.get("uses").and_then(Node::text) {
        blockers.push(Blocker::new(BlockerCode::ReusableWorkflow, workflow));
    }
    for (key, code) in [
        ("services", BlockerCode::Services),
        ("container", BlockerCode::Container),
    ] {
        if uses(key) {
            blockers.push(Blocker { code, detail: None });
        }
    }
    if let Some(cause) = docker::first_use(job, picks) {
        blockers.push(Blocker::new(BlockerCode::Docker, cause));
    }
    blockers
}
