//! What the app is doing right now that a restart would break off.

use std::sync::Arc;
use tokio::sync::watch;

/// Something that has to be finished before the app may restart.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Work {
    /// A job, from its arrival until its container is gone.
    Job,
    /// The result of a job that the worker hasn't been told yet.
    Report,
    ImageDownload,
    EngineStart,
    /// Something the user asked for, such as opening a pull request.
    Request,
}

/// How much of each kind of work is going on.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Running {
    pub jobs: usize,
    pub reports: usize,
    pub image_downloads: usize,
    pub engine_starts: usize,
    pub requests: usize,
}

impl Running {
    pub fn is_idle(&self) -> bool {
        *self == Self::default()
    }

    fn count(&mut self, work: Work) -> &mut usize {
        match work {
            Work::Job => &mut self.jobs,
            Work::Report => &mut self.reports,
            Work::ImageDownload => &mut self.image_downloads,
            Work::EngineStart => &mut self.engine_starts,
            Work::Request => &mut self.requests,
        }
    }
}

/// Counts the work in progress. Clones share the same counts.
#[derive(Debug, Clone)]
pub struct Activity {
    running: Arc<watch::Sender<Running>>,
}

impl Default for Activity {
    fn default() -> Self {
        Self {
            running: Arc::new(watch::Sender::new(Running::default())),
        }
    }
}

impl Activity {
    /// Counts `work` for as long as the returned value lives, however the work ends.
    #[must_use = "the work only counts while this value lives"]
    pub fn begin(&self, work: Work) -> InProgress {
        self.running
            .send_modify(|running| *running.count(work) += 1);
        InProgress {
            work,
            running: self.running.clone(),
        }
    }

    /// The counts, and every change to them.
    pub fn watch(&self) -> watch::Receiver<Running> {
        self.running.subscribe()
    }
}

#[derive(Debug)]
pub struct InProgress {
    work: Work,
    running: Arc<watch::Sender<Running>>,
}

impl Drop for InProgress {
    fn drop(&mut self) {
        self.running
            .send_modify(|running| *running.count(self.work) -= 1);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn counts_work_until_it_ends() {
        let activity = Activity::default();
        let running = activity.watch();
        assert!(running.borrow().is_idle());

        let first = activity.begin(Work::Job);
        let second = activity.begin(Work::Job);
        let report = activity.begin(Work::Report);
        drop(first);

        assert_eq!(
            *running.borrow(),
            Running {
                jobs: 1,
                reports: 1,
                ..Running::default()
            }
        );
        drop((second, report));
        assert!(running.borrow().is_idle());
    }

    #[tokio::test]
    async fn work_that_panics_ends_too() {
        let activity = Activity::default();
        let work = activity.begin(Work::ImageDownload);

        let task = tokio::spawn(async move {
            let _work = work;
            panic!("the engine is gone");
        });

        assert!(task.await.is_err());
        assert!(activity.watch().borrow().is_idle());
    }
}
