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
    /// Keeps the image for the job until the returned value is dropped. A removal that is under way may
    /// not have noticed the job; see [`Self::removal_on`].
    pub fn hold(&self, engine: Option<EngineId>, reference: String, job_id: u64) -> ImageHold<'_> {
        let held = Held {
            engine,
            reference,
            job_id,
        };
        self.state.lock().unwrap().held.push(held.clone());
        ImageHold { holds: self, held }
    }

    /// The removal that is under way on this engine. Whoever needs an image says so first and asks for
    /// this afterwards, and a removal looks at the needs once it has begun. So one of them sees the
    /// other.
    pub fn removal_on(&self, engine: Option<&EngineId>) -> Option<ImageRemoval> {
        let removal = self.state.lock().unwrap().removal.clone();
        // An engine that didn't say who it is may be any.
        removal.filter(|removal| engine.is_none_or(|on| *on == removal.engine))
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
        let removal_that_a_job_meets = || holds.removal_on(None).map(|removal| removal.id);

        let first = begin("sha256:a");
        assert!(first.is_some());
        assert!(begin("sha256:b").is_none());
        assert_eq!(removal_that_a_job_meets().as_deref(), Some("sha256:a"));

        drop(first);
        assert_eq!(removal_that_a_job_meets(), None);
        assert!(begin("sha256:b").is_some());
    }
}
