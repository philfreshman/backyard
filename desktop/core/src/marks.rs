//! What will be needed soon, by a run that was approved, a job that arrived or an image that is being
//! checked. A mark keeps the disk space limit from removing it until a job holds it
//! ([`crate::image_holds`], [`crate::cache_holds`]).
//!
//! A mark says nothing about an engine, so it counts for each of them: which one a job will run on is
//! only known once that engine has answered.

use crate::cache::volumes_of_job;
use crate::connection::{JobAssignment, RunApproval};
use crate::jobs::choose_image;
use crate::settings::Settings;
use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::time::Instant;

/// For a run without a job. The worker expects the first job within 10 minutes.
pub const RUN_MARK_LASTS: Duration = Duration::from_secs(15 * 60);
const MAX_RUNS: usize = 200;

#[derive(Clone, Default)]
pub struct Marks(Arc<Mutex<State>>);

#[derive(Default)]
struct State {
    /// The oldest first.
    runs: VecDeque<RunMark>,
    last_id: u64,
    others: BTreeMap<u64, Need>,
}

struct RunMark {
    run_id: u64,
    need: Need,
    set_at: Instant,
}

enum Need {
    Job {
        repository: String,
        /// The one that the workflow names. The user can choose another default meanwhile, so the image
        /// is only looked up when somebody asks.
        image: Option<String>,
    },
    Image(String),
}

/// Lasts until it is dropped.
pub struct Mark {
    marks: Marks,
    id: u64,
}

impl Drop for Mark {
    fn drop(&mut self) {
        self.marks.0.lock().unwrap().others.remove(&self.id);
    }
}

impl Marks {
    /// Lasts until [`Self::end_run`], or for [`RUN_MARK_LASTS`] if no job comes.
    pub fn mark_run(&self, run: &RunApproval) {
        self.end_run(run.run_id);
        let runs = &mut self.0.lock().unwrap().runs;
        if runs.len() == MAX_RUNS {
            runs.pop_front();
        }
        runs.push_back(RunMark {
            run_id: run.run_id,
            need: Need::Job {
                repository: run.repository.clone(),
                image: run.image.clone(),
            },
            set_at: Instant::now(),
        });
    }

    pub fn end_run(&self, run_id: u64) {
        let runs = &mut self.0.lock().unwrap().runs;
        runs.retain(|mark| mark.run_id != run_id);
    }

    pub fn mark_job(&self, job: &JobAssignment) -> Mark {
        self.mark(Need::Job {
            repository: job.repository.clone(),
            image: job.image.clone(),
        })
    }

    pub fn mark_image(&self, reference: &str) -> Mark {
        self.mark(Need::Image(reference.into()))
    }

    fn mark(&self, need: Need) -> Mark {
        let mut state = self.0.lock().unwrap();
        state.last_id += 1;
        let id = state.last_id;
        state.others.insert(id, need);
        Mark {
            marks: self.clone(),
            id,
        }
    }

    /// The images with a mark, by the names with which a job would ask for them now.
    pub fn images(&self, settings: &Settings) -> BTreeSet<String> {
        self.collect(|need| {
            let image = match need {
                Need::Job { repository, image } => {
                    choose_image(settings, repository, image.as_deref())
                }
                Need::Image(reference) => reference.clone(),
            };
            vec![image]
        })
    }

    /// The names of the cache volumes with a mark.
    pub fn volumes(&self) -> BTreeSet<String> {
        self.collect(|need| match need {
            Need::Job { repository, .. } => volumes_of_job(repository),
            Need::Image(_) => Vec::new(),
        })
    }

    fn collect(&self, names: impl Fn(&Need) -> Vec<String>) -> BTreeSet<String> {
        let mut state = self.0.lock().unwrap();
        state
            .runs
            .retain(|mark| mark.set_at.elapsed() < RUN_MARK_LASTS);
        let runs = state.runs.iter().map(|mark| &mark.need);
        runs.chain(state.others.values()).flat_map(names).collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::images::DEFAULT_IMAGE;

    fn run(run_id: u64, image: Option<&str>) -> RunApproval {
        RunApproval {
            run_id,
            repository: "octo/repo".into(),
            image: image.map(Into::into),
        }
    }

    fn images(marks: &Marks, settings: &Settings) -> Vec<String> {
        marks.images(settings).into_iter().collect()
    }

    #[tokio::test(start_paused = true)]
    async fn a_mark_ends_after_its_time() {
        let marks = Marks::default();
        marks.mark_run(&run(1, Some("node:22")));
        let checked = marks.mark_image("octo/ci:1");

        tokio::time::advance(RUN_MARK_LASTS - Duration::from_secs(1)).await;
        assert_eq!(marks.volumes().len(), 4);
        let settings = Settings::default();
        assert_eq!(images(&marks, &settings), ["node:22", "octo/ci:1"]);

        tokio::time::advance(Duration::from_secs(1)).await;
        assert!(marks.volumes().is_empty());
        assert_eq!(images(&marks, &settings), ["octo/ci:1"]);

        drop(checked);
        assert!(images(&marks, &settings).is_empty());
    }

    #[tokio::test]
    async fn a_run_needs_the_image_that_is_chosen_now() {
        let marks = Marks::default();
        marks.mark_run(&run(1, None));
        let mut settings = Settings::default();
        assert_eq!(images(&marks, &settings), [DEFAULT_IMAGE]);

        let chosen = ("octo/repo".into(), "ruby:4".into());
        settings.repository_images.extend([chosen]);

        assert_eq!(images(&marks, &settings), ["ruby:4"]);
    }

    #[tokio::test]
    async fn forgets_the_oldest_of_too_many_runs() {
        let marks = Marks::default();
        for run_id in 0..=MAX_RUNS as u64 {
            marks.mark_run(&run(run_id, Some(&format!("octo/ci:{run_id}"))));
        }

        let marked = images(&marks, &Settings::default());

        assert_eq!(marked.len(), MAX_RUNS);
        assert!(!marked.contains(&"octo/ci:0".to_string()));
    }
}
