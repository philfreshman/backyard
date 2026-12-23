//! What a change means for the workflow besides where the jobs run.

use super::super::jobs::Job;
use super::super::yaml::Node;
use super::{is_listed, File};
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

pub(super) fn notes(file: &File, ticked: &[String]) -> Vec<Note> {
    let changed: Vec<&Job> = file
        .jobs
        .iter()
        .filter(|job| is_listed(ticked, job) && !file.is_set_up(job))
        .collect();
    let lost_versions = changed.iter().filter_map(|job| lost_version(job));
    let unaware = file
        .jobs
        .iter()
        .filter_map(|job| missed_pick(file, job, &changed));
    lost_versions.chain(unaware).collect()
}

fn lost_version(job: &Job) -> Option<Note> {
    let runs_on = job.body.get("runs-on")?;
    let label = runs_on.items().first().and_then(Node::text)?;
    let is_version = !label.contains("${{") && !label.eq_ignore_ascii_case(GITHUB_RUNNER);
    is_version.then(|| Note {
        code: NoteCode::LosesVersion,
        job: job.id.to_owned(),
        detail: label.to_owned(),
    })
}

fn missed_pick(file: &File, job: &Job, changed: &[&Job]) -> Option<Note> {
    let collects = job.runs_whatever_happened() && !job.waits_for(&file.answer.job);
    let missed = changed
        .iter()
        .find(|changed| collects && depends_on(&file.jobs, job, changed.id))?;
    Some(Note {
        code: NoteCode::MissesPick,
        job: job.id.to_owned(),
        detail: missed.id.to_owned(),
    })
}

/// Whether the job waits for the other one, directly or through jobs in between.
fn depends_on(jobs: &[Job], job: &Job, other: &str) -> bool {
    let mut seen: Vec<&str> = vec![];
    let mut waiting: Vec<&str> = job.needs().collect();
    while let Some(id) = waiting.pop() {
        if id.eq_ignore_ascii_case(other) {
            return true;
        }
        if seen.contains(&id) {
            continue;
        }
        seen.push(id);
        let needed = jobs.iter().filter(|job| job.id.eq_ignore_ascii_case(id));
        waiting.extend(needed.flat_map(Job::needs));
    }
    false
}
