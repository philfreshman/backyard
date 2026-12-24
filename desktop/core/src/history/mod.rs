//! The jobs that came to this machine, kept in `jobs.json` in the app's data folder. Written here
//! and not by the window, so that jobs count that run while the window is closed.

mod record;
#[cfg(test)]
mod tests;

pub use record::{JobRecord, JobState};

use crate::app_log;
use crate::connection::{DeviceMessage, JobOutcome, JobStatus, WorkerEvent};
use crate::json_file;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeSet, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

/// How long a job stays in the history.
pub const KEPT_DAYS: u64 = 90;
const KEPT_MS: u64 = KEPT_DAYS * 24 * 60 * 60 * 1000;
/// The whole file is written on every change, so it mustn't grow without end.
pub const MAX_JOBS: usize = 1000;

#[derive(Serialize, Deserialize)]
struct SavedHistory {
    /// Oldest first.
    jobs: Vec<JobRecord>,
}

/// What the window shows.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryView {
    /// Newest first.
    pub jobs: Vec<JobRecord>,
    pub kept_days: u64,
    /// The saved history couldn't be read when the app started, so it began a new one.
    pub was_unreadable: bool,
}

struct State {
    saved: SavedHistory,
    /// The last change isn't in the file.
    is_unsaved: bool,
    was_unreadable: bool,
    /// Jobs whose result came since `take_new_results` was last called.
    new_results: Vec<JobRecord>,
}

pub struct JobHistory {
    path: PathBuf,
    state: Mutex<State>,
}

impl JobHistory {
    /// Reads the history. A job that was under way when the app ended counts as interrupted.
    pub fn load(path: impl Into<PathBuf>, now: u64) -> Self {
        let path = path.into();
        let (jobs, was_unreadable) = match json_file::read::<SavedHistory>(&path) {
            Ok(saved) => (saved.map(|saved| saved.jobs).unwrap_or_default(), false),
            Err(error) => {
                app_log::error(format_args!("the job history starts over: {error}"));
                set_aside(&path);
                (Vec::new(), true)
            }
        };
        let history = Self {
            path,
            state: Mutex::new(State {
                saved: SavedHistory { jobs },
                is_unsaved: false,
                was_unreadable,
                new_results: Vec::new(),
            }),
        };
        history.change(now, |jobs| {
            jobs.iter_mut()
                .filter(|job| job.is_under_way())
                .for_each(JobRecord::interrupt);
        });
        history
    }

    /// Takes in what the worker says. Returns the answer to a message that the worker keeps until
    /// it is saved here.
    pub fn on_event(&self, event: &WorkerEvent, now: u64) -> Option<DeviceMessage> {
        let is_saved = self.change(now, |jobs| match event {
            WorkerEvent::Job(job) => {
                jobs.retain(|known| known.job_id != job.job_id);
                jobs.push(JobRecord::new(job, now));
            }
            WorkerEvent::JobStatus(status) => {
                if let Some(job) = find(jobs, status.job_id) {
                    job.follow(status, now);
                }
            }
            WorkerEvent::Ready { .. }
            | WorkerEvent::Prepare(_)
            | WorkerEvent::RunRefused(_)
            | WorkerEvent::PauseState(_) => {}
        });
        match event {
            WorkerEvent::JobStatus(status) if is_saved => receipt(status),
            _ => None,
        }
    }

    /// Takes in how a job's container ended.
    pub fn job_ended(&self, job_id: u64, outcome: JobOutcome, detail: &str, now: u64) {
        self.change(now, |jobs| {
            if let Some(job) = find(jobs, job_id) {
                job.container_ended(outcome, detail, now);
            }
        });
    }

    /// The jobs whose result came since the last call. Each result is in here once, however often
    /// the worker sends it, also across restarts.
    pub fn take_new_results(&self) -> Vec<JobRecord> {
        std::mem::take(&mut self.state.lock().unwrap().new_results)
    }

    /// Each repository once, also one that was unlinked since.
    pub fn repositories(&self) -> Vec<String> {
        let state = self.state.lock().unwrap();
        let names = state.saved.jobs.iter().map(|job| job.repository.clone());
        names.collect::<BTreeSet<_>>().into_iter().collect()
    }

    pub fn view(&self, now: u64) -> HistoryView {
        self.change(now, |_| {});
        let state = self.state.lock().unwrap();
        HistoryView {
            jobs: state.saved.jobs.iter().rev().cloned().collect(),
            kept_days: KEPT_DAYS,
            was_unreadable: state.was_unreadable,
        }
    }

    /// Changes the jobs, drops old ones and saves what is new. Returns whether the file is up to
    /// date.
    fn change(&self, now: u64, edit: impl FnOnce(&mut Vec<JobRecord>)) -> bool {
        let mut state = self.state.lock().unwrap();
        let before = state.saved.jobs.clone();
        edit(&mut state.saved.jobs);
        let new_results = new_results(&before, &state.saved.jobs);
        state.new_results.extend(new_results);
        forget_old(&mut state.saved.jobs, now);
        if state.saved.jobs != before || state.is_unsaved {
            let written = json_file::write(&self.path, &state.saved);
            if let Err(error) = &written {
                app_log::error(format_args!("could not save the job history: {error}"));
            }
            state.is_unsaved = written.is_err();
        }
        !state.is_unsaved
    }
}

fn find(jobs: &mut [JobRecord], job_id: u64) -> Option<&mut JobRecord> {
    jobs.iter_mut().find(|job| job.job_id == job_id)
}

fn new_results(before: &[JobRecord], after: &[JobRecord]) -> Vec<JobRecord> {
    let open: HashSet<u64> = before
        .iter()
        .filter(|job| !job.has_result())
        .map(|job| job.job_id)
        .collect();
    after
        .iter()
        .filter(|job| job.has_result() && open.contains(&job.job_id))
        .cloned()
        .collect()
}

fn receipt(status: &JobStatus) -> Option<DeviceMessage> {
    let delivery = status.delivery.clone()?;
    Some(DeviceMessage::Received { delivery })
}

/// A job that is still under way always stays.
fn forget_old(jobs: &mut Vec<JobRecord>, now: u64) {
    jobs.retain(|job| job.is_under_way() || now.saturating_sub(job.arrived_at) < KEPT_MS);
    while jobs.len() > MAX_JOBS {
        let Some(oldest) = jobs.iter().position(|job| !job.is_under_way()) else {
            return;
        };
        jobs.remove(oldest);
    }
}

/// Moves a file that can't be read out of the way, so that the next save doesn't destroy it.
fn set_aside(path: &Path) {
    let aside = path.with_extension("unreadable.json");
    match std::fs::rename(path, &aside) {
        Ok(()) => app_log::info(format_args!(
            "the old job history is in {}",
            aside.display()
        )),
        Err(error) => app_log::error(format_args!("could not keep the old job history: {error}")),
    }
}
