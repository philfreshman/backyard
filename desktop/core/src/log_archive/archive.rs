//! Every log the window can show: those of the running jobs, and the saved ones of jobs that are
//! over. The window doesn't need to know which is which.

use super::failure::FailureSummary;
use super::saved::{without_known_secrets, SavedLogError, SavedLogs};
use super::search::{Place, StepHits};
use super::transcript::{LogPart, Transcript};
use crate::app_log;
use crate::github_log::GithubLog;
use crate::history::{JobHistory, JobRecord};
use crate::job_log::{EarlierLines, JobLogView, JobLogs, WantedLines};
use crate::redact;
use serde::Serialize;
use std::collections::BTreeSet;
use std::future::Future;
use std::io;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use tokio::sync::watch;

const DAY_MS: u64 = 24 * 60 * 60 * 1000;

/// What the window says when there is no log. The page always has the one on GitHub next to it.
#[derive(Debug, thiserror::Error)]
pub enum LogError {
    #[error("The log of this job isn't on this machine any more. GitHub may still have it.")]
    NotKept,
    #[error("The saved log of this job can't be read: {0}. GitHub may still have the job's log.")]
    Unreadable(#[from] SavedLogError),
}

/// How much is saved.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize)]
pub struct SavedSize {
    pub logs: usize,
    pub bytes: u64,
}

pub struct LogArchive {
    live: Arc<JobLogs>,
    saved: SavedLogs,
    /// Held while logs are written or deleted, or one that is being written could outlive a
    /// deletion.
    changing: Mutex<()>,
    /// The saved log that was read last, because the window asks for it piece by piece.
    opened: Mutex<Option<(u64, Arc<Transcript>)>>,
    /// The log from GitHub that was asked for last. It is nowhere else, so it stays until the next.
    from_github: Mutex<FromGithub>,
}

#[derive(Default)]
struct FromGithub {
    /// The number of the last request. Downloads watch it, to stop once they are outdated.
    requests: watch::Sender<u64>,
    opened: Option<(GithubLog, Arc<Transcript>)>,
}

impl FromGithub {
    /// Whatever was asked for before is outdated from now on.
    fn next_request(&mut self) -> u64 {
        self.requests.send_modify(|request| *request += 1);
        *self.requests.borrow()
    }

    /// Lets go of the log, and of one that is still on its way.
    fn forget(&mut self) {
        self.opened = None;
        self.next_request();
    }
}

/// Says which request for a log from GitHub is the newest.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct GithubLogRequest(u64);

impl LogArchive {
    pub fn new(live: Arc<JobLogs>, folder: impl Into<PathBuf>) -> Self {
        Self {
            live,
            saved: SavedLogs::new(folder),
            changing: Mutex::default(),
            opened: Mutex::default(),
            from_github: Mutex::default(),
        }
    }

    /// The logs of the running jobs, which this archive shows and saves.
    pub fn live(&self) -> &Arc<JobLogs> {
        &self.live
    }

    /// The jobs whose log can be shown.
    pub fn job_ids(&self) -> Vec<u64> {
        let saved = self.saved.files().unwrap_or_default();
        let saved = saved.iter().map(|file| file.job_id);
        let ids: BTreeSet<_> = self.live.job_ids().into_iter().chain(saved).collect();
        ids.into_iter().collect()
    }

    pub fn view(&self, job_id: u64, wanted: WantedLines) -> Result<JobLogView, LogError> {
        match self.live.view(job_id, wanted) {
            Some(view) => Ok(view),
            None => Ok(self.read(job_id)?.view(wanted)),
        }
    }

    pub fn earlier(&self, job_id: u64, step: usize, before: u64) -> Result<EarlierLines, LogError> {
        match self.live.earlier(job_id, step, before) {
            Some(lines) => Ok(lines),
            None => {
                let lines = self.read(job_id)?.earlier(step, before);
                lines.ok_or(LogError::NotKept)
            }
        }
    }

    pub fn lines_from(&self, job_id: u64, step: usize, from: u64) -> Result<LogPart, LogError> {
        match self.live.lines_from(job_id, step, from) {
            Some(part) => Ok(part),
            None => {
                let part = self.read(job_id)?.lines_from(step, from);
                part.ok_or(LogError::NotKept)
            }
        }
    }

    pub fn search(&self, job_id: u64, text: &str) -> Result<Vec<StepHits>, LogError> {
        Ok(self.transcript(job_id)?.search(text))
    }

    pub fn first_error(&self, job_id: u64) -> Result<Option<Place>, LogError> {
        Ok(self.transcript(job_id)?.first_error())
    }

    /// What went wrong, or `None` if the job isn't known to have failed.
    pub fn failure_summary(&self, job: &JobRecord) -> Result<Option<FailureSummary>, LogError> {
        if job.has_result() && !job.has_failed() {
            return Ok(None);
        }
        let log = self.transcript(job.job_id)?;
        // GitHub says some seconds after the end how it went, or never. Until then the log counts.
        if !job.has_failed() && log.failed_step().is_none() {
            return Ok(None);
        }
        let summary = log.failure_summary(&job.repository, &job.shown_name());
        Ok(Some(summary))
    }

    /// Call it before a log is downloaded from GitHub, and [`Self::show_from_github`] after.
    pub fn begin_github_log(&self) -> GithubLogRequest {
        GithubLogRequest(lock(&self.from_github).next_request())
    }

    /// Waits for `download`, but stops it as soon as its log would be dropped: each one that goes on
    /// takes as much memory as a whole log.
    pub async fn while_wanted<T>(
        &self,
        request: GithubLogRequest,
        download: impl Future<Output = T>,
    ) -> Option<T> {
        let mut requests = lock(&self.from_github).requests.subscribe();
        let outdated = async {
            // It only fails without an archive, and then nobody wants the log either.
            let _ = requests.wait_for(|newest| *newest != request.0).await;
        };
        tokio::select! {
            result = download => Some(result),
            () = outdated => None,
        }
    }

    /// From now on, the log can be shown like any other. It is never saved. A log that arrives
    /// after a newer one was asked for is dropped, or it would replace what the user reads. So is
    /// one that arrives after a deletion, or it would outlive that.
    pub fn show_from_github(&self, request: GithubLogRequest, mut log: GithubLog) {
        let transcript = Arc::new(without_known_secrets(std::mem::take(&mut log.log)));
        let mut from_github = lock(&self.from_github);
        if GithubLogRequest(*from_github.requests.borrow()) == request {
            from_github.opened = Some((log, transcript));
        }
    }

    /// Like [`Self::failure_summary`], for the log from GitHub that is shown.
    pub fn github_failure_summary(&self, job_id: u64) -> Option<FailureSummary> {
        let (about, log) = lock(&self.from_github).opened.clone()?;
        let is_wanted = about.job.job_id == job_id && about.job.has_failed();
        is_wanted.then(|| log.failure_summary(&about.repository, &about.job.shown_name()))
    }

    /// The whole log as plain text.
    pub fn text(&self, job_id: u64) -> Result<String, LogError> {
        let text = self.transcript(job_id)?.text();
        // The log of a running job may still have them.
        Ok(redact::lines_without_known_secrets(&text))
    }

    /// One step as plain text.
    pub fn step_text(&self, job_id: u64, step: usize) -> Result<String, LogError> {
        let text = self.transcript(job_id)?.step_text(step);
        let text = text.ok_or(LogError::NotKept)?;
        Ok(redact::lines_without_known_secrets(&text))
    }

    fn transcript(&self, job_id: u64) -> Result<Arc<Transcript>, LogError> {
        match self.live.transcript(job_id) {
            Some(log) => Ok(Arc::new(log)),
            None => self.read(job_id),
        }
    }

    fn read(&self, job_id: u64) -> Result<Arc<Transcript>, LogError> {
        if let Some((about, log)) = &lock(&self.from_github).opened {
            if about.job.job_id == job_id {
                return Ok(log.clone());
            }
        }
        let mut opened = lock(&self.opened);
        if let Some((_, log)) = opened.as_ref().filter(|(opened, _)| *opened == job_id) {
            return Ok(log.clone());
        }
        let log = Arc::new(self.saved.read(job_id)?.ok_or(LogError::NotKept)?);
        *opened = Some((job_id, log.clone()));
        Ok(log)
    }

    /// Saves the log of a job, as far as there is one. The job itself is over or goes on without
    /// this, so an error only goes to the app's log. The log then stays in memory for a while.
    pub fn keep(&self, job_id: u64) {
        let _changing = lock(&self.changing);
        self.save(job_id);
    }

    /// Saves the logs of all jobs that aren't saved yet, because the app is about to end.
    pub fn keep_all(&self) {
        let _changing = lock(&self.changing);
        for job_id in self.live.job_ids() {
            self.save(job_id);
        }
    }

    fn save(&self, job_id: u64) {
        let log = self.live.transcript(job_id);
        let Some(log) = log.filter(|log| !log.steps.is_empty()) else {
            return self.live.stay_unsaved(job_id);
        };
        match self.saved.save(job_id, log) {
            Ok(()) => self.live.forget(job_id),
            Err(error) => {
                app_log::error(format_args!(
                    "job {job_id}: its log can't be saved, {error}"
                ));
                self.live.stay_unsaved(job_id);
            }
        }
    }

    /// Deletes logs that are older than `days` or have no job in `history`, and the oldest ones if
    /// all of them take too much space. Without `days`, age doesn't matter.
    pub fn tidy(&self, history: &JobHistory, days: Option<u32>, now: u64) {
        let _changing = lock(&self.changing);
        for job_id in self.live.ended() {
            self.save(job_id);
        }
        let mut opened = lock(&self.opened);
        // Only what is younger than so many days may stay.
        let oldest = days.map(|days| (now + 1).saturating_sub(u64::from(days) * DAY_MS));
        if let Err(error) = self.saved.tidy(&history.job_times(), oldest) {
            app_log::error(format_args!("old logs of jobs can't be deleted, {error}"));
        }
        *opened = None;
    }

    /// Deletes every log of a job that is over. The running ones go on.
    pub fn delete_saved(&self) -> io::Result<()> {
        let _changing = lock(&self.changing);
        let mut opened = lock(&self.opened);
        *opened = None;
        lock(&self.from_github).forget();
        for job_id in self.live.ended() {
            self.live.forget(job_id);
        }
        self.saved.delete_all()
    }

    pub fn saved_size(&self) -> io::Result<SavedSize> {
        let files = self.saved.files()?;
        Ok(SavedSize {
            logs: files.len(),
            bytes: files.iter().map(|file| file.bytes).sum(),
        })
    }
}

fn lock<T>(value: &Mutex<T>) -> MutexGuard<'_, T> {
    value.lock().unwrap_or_else(PoisonError::into_inner)
}
