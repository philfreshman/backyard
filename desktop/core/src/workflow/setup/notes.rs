//! What a change means for the workflow besides where the jobs run.

use super::super::jobs::{depends_on, Job};
use serde::Serialize;

/// What `pick` answers whenever the user's machine isn't used.
const GITHUB_RUNNER: &str = "ubuntu-latest";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum NoteCode {
    /// The job asks for the Ubuntu version in `detail`, and will get `ubuntu-latest` or the image
    /// on the user's machine.
    LosesVersion,
    /// The job collects the results of others, also if they failed. If `pick` fails, the job in
    /// `detail` is skipped instead, and this one may not notice.
    MissesPick,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Note {
    pub code: NoteCode,
    pub job: String,
    pub detail: String,
}

/// `changed` are the jobs that now go where `pick` says, as they were before.
pub(super) fn notes(jobs: &[Job], changed: &[Moved], pick: &str) -> Vec<Note> {
    let lost_versions = changed.iter().flat_map(lost_versions);
    let unaware = jobs
        .iter()
        .filter_map(|job| missed_pick(jobs, job, changed, pick));
    lost_versions.chain(unaware).collect()
}

/// A job that now goes where `pick` says.
pub(super) struct Moved<'a> {
    pub job: &'a Job<'a>,
    /// The runners it no longer asks for.
    pub labels: Vec<String>,
}

fn lost_versions<'a>(moved: &'a Moved) -> impl Iterator<Item = Note> + 'a {
    let is_version = |label: &&String| !label.eq_ignore_ascii_case(GITHUB_RUNNER);
    moved.labels.iter().filter(is_version).map(|label| Note {
        code: NoteCode::LosesVersion,
        job: moved.job.id.to_owned(),
        detail: label.clone(),
    })
}

fn missed_pick(jobs: &[Job], job: &Job, changed: &[Moved], pick: &str) -> Option<Note> {
    let collects = job.runs_whatever_happened() && !job.waits_for(pick);
    let missed = changed
        .iter()
        .find(|changed| collects && depends_on(jobs, job, changed.job.id))?;
    Some(Note {
        code: NoteCode::MissesPick,
        job: job.id.to_owned(),
        detail: missed.job.id.to_owned(),
    })
}
