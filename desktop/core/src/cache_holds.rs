//! Which cache volumes the jobs on this machine need, from before a job starts until its container is
//! gone. The engine can't tell this: while a job is made ready, it has no container yet.
//!
//! Volumes are known by their name, whichever engine they are on. So a volume can count as needed
//! although the job runs on another engine, but never the other way round.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, Weak};
use tokio::sync::{MutexGuard, OwnedRwLockReadGuard, OwnedRwLockWriteGuard, RwLock};

/// Jobs share it, and a removal has it for itself.
type VolumeLock = RwLock<()>;

#[derive(Default)]
pub struct CacheHolds {
    /// Of the volumes that somebody holds or waits for.
    locks: Mutex<HashMap<String, Weak<VolumeLock>>>,
    /// Locked during a removal, so that there is only one at a time. Whoever wants to remove the same
    /// volume finds it gone afterwards, instead of taking the other removal for a job.
    removing: tokio::sync::Mutex<()>,
}

/// Gives the volumes back when dropped.
pub struct CacheHold {
    _volumes: Vec<OwnedRwLockReadGuard<()>>,
}

/// Ends the removal when dropped, however it went.
pub struct RemovingVolume<'a> {
    _volume: OwnedRwLockWriteGuard<()>,
    _only_one: MutexGuard<'a, ()>,
}

impl CacheHolds {
    /// Keeps the volumes with these names until the returned value is dropped. If one is being removed,
    /// that ends first, so that the job doesn't count on a volume that is about to go.
    pub async fn hold(&self, names: impl IntoIterator<Item = String>) -> CacheHold {
        let mut volumes = Vec::new();
        for name in names {
            volumes.push(self.lock_of(&name).read_owned().await);
        }
        CacheHold { _volumes: volumes }
    }

    /// Whether a job holds the volume. One that is just being removed counts too.
    pub fn is_held(&self, name: &str) -> bool {
        self.lock_of(name).try_write_owned().is_err()
    }

    /// The volume counts as being removed until the returned value is dropped. `None` if a job holds
    /// it. Waits for the removal of another one.
    pub async fn begin_removal(&self, name: &str) -> Option<RemovingVolume<'_>> {
        let only_one = self.removing.lock().await;
        let volume = self.lock_of(name).try_write_owned().ok()?;
        Some(RemovingVolume {
            _volume: volume,
            _only_one: only_one,
        })
    }

    fn lock_of(&self, name: &str) -> Arc<VolumeLock> {
        let mut locks = self.locks.lock().unwrap();
        locks.retain(|_, lock| lock.strong_count() > 0);
        if let Some(lock) = locks.get(name).and_then(Weak::upgrade) {
            return lock;
        }
        let lock = Arc::<VolumeLock>::default();
        locks.insert(name.to_string(), Arc::downgrade(&lock));
        lock
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use futures_util::FutureExt;

    const TOOLS: &str = "octo-tools";
    const PACKAGES: &str = "octo-packages";

    async fn is_removable(holds: &CacheHolds, name: &str) -> bool {
        holds.begin_removal(name).await.is_some()
    }

    #[tokio::test]
    async fn a_volume_can_go_once_no_job_holds_it() {
        let holds = CacheHolds::default();
        let first = holds.hold([TOOLS.to_string()]).await;
        let second = holds.hold([TOOLS.to_string()]).await;

        assert!(!is_removable(&holds, TOOLS).await);
        assert!(is_removable(&holds, PACKAGES).await);
        assert!(holds.is_held(TOOLS) && !holds.is_held(PACKAGES));
        drop(first);
        assert!(!is_removable(&holds, TOOLS).await);
        drop(second);
        assert!(is_removable(&holds, TOOLS).await);
    }

    #[tokio::test]
    async fn a_job_waits_only_for_the_removal_of_its_own_volume() {
        let holds = CacheHolds::default();
        let removal = holds.begin_removal(TOOLS).await;

        let mut waiting = Box::pin(holds.hold([PACKAGES.to_string(), TOOLS.to_string()]));
        assert!(futures_util::poll!(&mut waiting).is_pending());
        let other = holds.hold([PACKAGES.to_string()]);
        assert!(other.now_or_never().is_some());

        drop(removal);
        assert!(waiting.now_or_never().is_some());
    }

    #[tokio::test]
    async fn only_one_volume_is_removed_at_a_time() {
        let holds = CacheHolds::default();
        let first = holds.begin_removal(TOOLS).await;

        for name in [TOOLS, PACKAGES] {
            assert!(holds.begin_removal(name).now_or_never().is_none(), "{name}");
        }

        drop(first);
        assert!(is_removable(&holds, TOOLS).await);
    }

    #[tokio::test]
    async fn keeps_no_lock_that_nobody_needs() {
        let holds = CacheHolds::default();
        drop(holds.hold([TOOLS.to_string()]).await);

        let _held = holds.hold([PACKAGES.to_string()]).await;

        assert_eq!(holds.locks.lock().unwrap().len(), 1);
    }
}
