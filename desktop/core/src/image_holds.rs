//! Which images the jobs on this machine need, from the moment a job knows its image until its
//! container is gone. The engine can't tell this: while a job is made ready, it has no container yet.

use crate::engine::EngineId;
use std::sync::Mutex;
use tokio::sync::MutexGuard;

#[derive(Default)]
pub struct ImageHolds {
    held: Mutex<Vec<Held>>,
    /// Locked while the app finds out whether one image is needed, and removes it.
    removing: tokio::sync::Mutex<()>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct Held {
    /// `None` if the engine didn't say who it is. It may be any then.
    engine: Option<EngineId>,
    reference: String,
    job_id: u64,
}

impl ImageHolds {
    /// Keeps the image for the job until the returned value is dropped. Waits for a removal that is
    /// under way, so that the job doesn't count on an image that is about to go.
    pub async fn hold(
        &self,
        engine: Option<EngineId>,
        reference: String,
        job_id: u64,
    ) -> ImageHold<'_> {
        let held = Held {
            engine,
            reference,
            job_id,
        };
        // Before the wait: a removal that begins from now on has to see it.
        self.held.lock().unwrap().push(held.clone());
        let hold = ImageHold { holds: self, held };
        drop(self.removing.lock().await);
        hold
    }

    /// Lets nobody hold or remove an image until the returned value is dropped.
    pub async fn lock_for_removal(&self) -> MutexGuard<'_, ()> {
        self.removing.lock().await
    }

    /// Each job that may need an image on `engine`, and the name by which it asked for it.
    pub fn on(&self, engine: &EngineId) -> Vec<(u64, String)> {
        let held = self.held.lock().unwrap();
        held.iter()
            .filter(|held| held.engine.as_ref().is_none_or(|on| on == engine))
            .map(|held| (held.job_id, held.reference.clone()))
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
        let mut held = self.holds.held.lock().unwrap();
        if let Some(position) = held.iter().position(|held| *held == self.held) {
            held.swap_remove(position);
        }
    }
}
