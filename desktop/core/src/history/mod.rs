//! The jobs that came to this machine and the runs that went to GitHub instead, kept in `jobs.json`
//! in the app's data folder. Written here and not by the window, so that jobs count that run while
//! the window is closed.

mod github_run;
mod record;
#[cfg(test)]
mod tests;

pub use github_run::GithubRun;
pub use record::{JobRecord, JobState, FAILURE, STARTUP_FAILURE, TIMED_OUT};

use crate::app_log;
use crate::connection::{DeviceMessage, JobOutcome, WorkerEvent};
use crate::json_file;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeSet, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

/// How long a job or run stays in the history.
pub const KEPT_DAYS: u64 = 90;
const KEPT_MS: u64 = KEPT_DAYS * 24 * 60 * 60 * 1000;
/// The whole file is written on every change, so it mustn't grow without end.
pub const MAX_JOBS: usize = 1000;
/// Apart from the jobs, because other people's runs can come in any number.
pub const MAX_GITHUB_RUNS: usize = 500;

#[derive(Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SavedHistory {
    /// Oldest first.
    jobs: Vec<JobRecord>,
    /// Oldest first.
    #[serde(default)]
    github_runs: Vec<GithubRun>,
}

/// What the window shows.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryView {
    /// Newest first.
    pub jobs: Vec<JobRecord>,
    /// Newest first.
    pub github_runs: Vec<GithubRun>,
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
        let (saved, was_unreadable) = match json_file::read::<SavedHistory>(&path) {
            Ok(saved) => (saved.unwrap_or_default(), false),
            Err(error) => {
                app_log::error(format_args!("the job history starts over: {error}"));
                set_aside(&path);
                (SavedHistory::default(), true)
            }
        };
        let history = Self {
            path,
            state: Mutex::new(State {
                saved,
                is_unsaved: false,
                was_unreadable,
                new_results: Vec::new(),
            }),
        };
        history.change(now, |saved| {
            saved
                .jobs
                .iter_mut()
                .filter(|job| job.is_under_way())
                .for_each(JobRecord::interrupt);
        });
        history
    }

    /// Takes in what the worker says. Returns the answer to a message that the worker keeps until
    /// it is saved here.
    pub fn on_event(&self, event: &WorkerEvent, now: u64) -> Option<DeviceMessage> {
        let is_saved = self.change(now, |saved| match event {
            WorkerEvent::Job(job) => {
                saved.jobs.retain(|known| known.job_id != job.job_id);
                saved.jobs.push(JobRecord::new(job, now));
            }
            WorkerEvent::JobStatus(status) => {
                if let Some(job) = find(&mut saved.jobs, status.job_id) {
                    job.follow(status, now);
                }
            }
            WorkerEvent::RunRefused(refusal) => saved.went_to_github(refusal, now),
            WorkerEvent::Ready { .. } | WorkerEvent::Prepare(_) | WorkerEvent::PauseState(_) => {}
        });
        if is_saved {
            receipt(event)
        } else {
            None
        }
    }

    /// Takes in that a job's container has started in `image`.
    pub fn job_started(&self, job_id: u64, image: &str, now: u64) {
        self.change(now, |saved| {
            if let Some(job) = find(&mut saved.jobs, job_id) {
                job.image = Some(image.to_string());
            }
        });
    }

    /// Takes in how a job's container ended.
    pub fn job_ended(&self, job_id: u64, outcome: JobOutcome, detail: &str, now: u64) {
        self.change(now, |saved| {
            if let Some(job) = find(&mut saved.jobs, job_id) {
                job.container_ended(outcome, detail, now);
            }
        });
    }

    /// The jobs whose result came since the last call. Each result is in here once, however often
    /// the worker sends it, also across restarts.
    pub fn take_new_results(&self) -> Vec<JobRecord> {
        std::mem::take(&mut self.state.lock().unwrap().new_results)
    }

    /// Each repository once, also one that was unlinked since or that no job here is from. A
    /// problem report hides the names it finds here.
    pub fn repositories(&self) -> Vec<String> {
        let state = self.state.lock().unwrap();
        let of_jobs = state.saved.jobs.iter().map(|job| &job.repository);
        let of_runs = state.saved.github_runs.iter().map(|run| &run.repository);
        let names: BTreeSet<_> = of_jobs.chain(of_runs).cloned().collect();
        names.into_iter().collect()
    }

    pub fn job(&self, job_id: u64) -> Option<JobRecord> {
        let state = self.state.lock().unwrap();
        let mut jobs = state.saved.jobs.iter();
        jobs.find(|job| job.job_id == job_id).cloned()
    }

    /// When each job ended, or arrived if nobody saw its end. Its log is as old as that.
    pub fn job_times(&self) -> HashMap<u64, u64> {
        let state = self.state.lock().unwrap();
        let jobs = state.saved.jobs.iter();
        jobs.map(|job| (job.job_id, job.ended_at.unwrap_or(job.arrived_at)))
            .collect()
    }

    pub fn view(&self, now: u64) -> HistoryView {
        self.change(now, |_| {});
        let state = self.state.lock().unwrap();
        HistoryView {
            jobs: state.saved.jobs.iter().rev().cloned().collect(),
            github_runs: state.saved.github_runs.iter().rev().cloned().collect(),
            kept_days: KEPT_DAYS,
            was_unreadable: state.was_unreadable,
        }
    }

    /// Changes the history, drops what is old and saves what is new. Returns whether the file is
    /// up to date.
    fn change(&self, now: u64, edit: impl FnOnce(&mut SavedHistory)) -> bool {
        let mut state = self.state.lock().unwrap();
        let before = state.saved.clone();
        edit(&mut state.saved);
        let new_results = new_results(&before.jobs, &state.saved.jobs);
        state.new_results.extend(new_results);
        forget_old_jobs(&mut state.saved.jobs, now);
        forget_old_runs(&mut state.saved.github_runs, now);
        if state.saved != before || state.is_unsaved {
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

fn receipt(event: &WorkerEvent) -> Option<DeviceMessage> {
    let delivery = match event {
        WorkerEvent::JobStatus(status) => status.delivery.clone(),
        WorkerEvent::RunRefused(refusal) => refusal.delivery.clone(),
        _ => None,
    }?;
    Some(DeviceMessage::Received { delivery })
}

/// A job that is still under way always stays.
fn forget_old_jobs(jobs: &mut Vec<JobRecord>, now: u64) {
    jobs.retain(|job| job.is_under_way() || now.saturating_sub(job.arrived_at) < KEPT_MS);
    while jobs.len() > MAX_JOBS {
        let Some(oldest) = jobs.iter().position(|job| !job.is_under_way()) else {
            return;
        };
        jobs.remove(oldest);
    }
}

/// Other people's runs make room first, because a busy repository has many of them.
fn forget_old_runs(runs: &mut Vec<GithubRun>, now: u64) {
    runs.retain(|run| now.saturating_sub(run.refused_at) < KEPT_MS);
    while runs.len() > MAX_GITHUB_RUNS {
        let oldest = runs.iter().position(GithubRun::is_someone_elses);
        runs.remove(oldest.unwrap_or(0));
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
