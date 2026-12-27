//! Which images the jobs on this machine need, from the moment a job knows its image until its
//! container is gone. The engine can't tell this: while a job is made ready, it has no container yet.

use crate::engine::EngineId;
use crate::images::{short_name, short_names};
use std::collections::BTreeSet;
use std::sync::Mutex;
use tokio::sync::{watch, MutexGuard};

#[derive(Default)]
pub struct ImageHolds {
    state: Mutex<State>,
    /// Locked during a removal, so that there is only one at a time.
    removing: tokio::sync::Mutex<()>,
}

/// Behind one lock: a removal and a job that begin at the same time must not both miss the other.
#[derive(Default)]
struct State {
    held: Vec<Held>,
    removal: Option<ImageRemoval>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct Held {
    /// `None` if the engine didn't say who it is. It may be any then.
    engine: Option<EngineId>,
    reference: String,
    job_id: u64,
}

impl Held {
    fn may_be_on(&self, engine: &EngineId) -> bool {
        self.engine.as_ref().is_none_or(|on| on == engine)
    }
}

/// An image that the app is removing: it finds out whether the image is needed, and takes away its
/// names one after the other.
#[derive(Clone)]
pub struct ImageRemoval {
    engine: EngineId,
    pub id: String,
    short_names: BTreeSet<String>,
    ends: watch::Receiver<()>,
}

impl ImageRemoval {
    /// Whether `reference` is one of the names that the app takes away.
    pub fn takes(&self, reference: &str) -> bool {
        self.short_names.contains(&short_name(reference))
    }

    pub async fn ended(mut self) {
        // Nothing is ever sent. The other side is dropped at the end.
        while self.ends.changed().await.is_ok() {}
    }
}

impl ImageHolds {
    /// Keeps the image for the job until the first returned value is dropped. The second one is a
    /// removal on this engine that is under way and may not have noticed the job.
    pub fn hold(
        &self,
        engine: Option<EngineId>,
        reference: String,
        job_id: u64,
    ) -> (ImageHold<'_>, Option<ImageRemoval>) {
        let held = Held {
            engine,
            reference,
            job_id,
        };
        let mut state = self.state.lock().unwrap();
        state.held.push(held.clone());
        let removal = state.removal.clone();
        let removal = removal.filter(|removal| held.may_be_on(&removal.engine));
        (ImageHold { holds: self, held }, removal)
    }

    /// The image with this ID and these `names` counts as being removed until the returned value is
    /// dropped. Waits for the removal of another one.
    pub async fn begin_removal(
        &self,
        engine: &EngineId,
        id: &str,
        names: &BTreeSet<String>,
    ) -> Removing<'_> {
        let only_one = self.removing.lock().await;
        let (end, ends) = watch::channel(());
        self.state.lock().unwrap().removal = Some(ImageRemoval {
            engine: engine.clone(),
            id: id.to_string(),
            short_names: short_names(names),
            ends,
        });
        Removing {
            holds: self,
            _end: end,
            _only_one: only_one,
        }
    }

    /// Each job that may need an image on `engine`, and the name by which it asked for it.
    pub fn on(&self, engine: &EngineId) -> Vec<(u64, String)> {
        let state = self.state.lock().unwrap();
        let held = state.held.iter().filter(|held| held.may_be_on(engine));
        held.map(|held| (held.job_id, held.reference.clone()))
            .collect()
    }
}

/// Gives the image back when dropped.
pub struct ImageHold<'a> {
    holds: &'a ImageHolds,
    held: Held,
}

impl Drop for ImageHold<'_> {
    fn drop(&mut self) {
        let held = &mut self.holds.state.lock().unwrap().held;
        if let Some(position) = held.iter().position(|held| *held == self.held) {
            held.swap_remove(position);
        }
    }
}

/// Ends the removal when dropped, however it went.
pub struct Removing<'a> {
    holds: &'a ImageHolds,
    _end: watch::Sender<()>,
    _only_one: MutexGuard<'a, ()>,
}

impl Drop for Removing<'_> {
    fn drop(&mut self) {
        self.holds.state.lock().unwrap().removal = None;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use futures_util::FutureExt;

    #[test]
    fn only_one_image_is_removed_at_a_time() {
        let holds = ImageHolds::default();
        let engine = EngineId("orbstack".into());
        let names = BTreeSet::from(["python:3".to_string()]);
        let begin = |id| holds.begin_removal(&engine, id, &names).now_or_never();
        let removal_that_a_job_meets = || {
            let (_, removal) = holds.hold(None, "python:3".into(), 7);
            removal.map(|removal| removal.id)
        };

        let first = begin("sha256:a");
        assert!(first.is_some());
        assert!(begin("sha256:b").is_none());
        assert_eq!(removal_that_a_job_meets().as_deref(), Some("sha256:a"));

        drop(first);
        assert_eq!(removal_that_a_job_meets(), None);
        assert!(begin("sha256:b").is_some());
    }
}
