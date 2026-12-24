//! The setup guide (docs/setup-guide.md): whether it is shown, which repository it is about, and
//! what the worker said about the first run. Which step is next isn't saved. The app works that
//! out from what it finds, so it can't be wrong after a restart.

use crate::app_log;
use crate::connection::{JobOutcome, WorkerEvent};
use crate::image_download::{DefaultImage, ImageDownload};
use crate::json_file::{self, JsonFileError};
use crate::links::LinkedInstallation;
use crate::runs::{RunTracker, RunView};
use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use std::sync::Mutex;

/// What a worker names in `ready` once it can tell these things (docs/device-connection.md).
const REFUSALS_FEATURE: &str = "run_refused";
const RESULTS_FEATURE: &str = "job_conclusion";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum GuideView {
    /// The app starts with the guide.
    Open,
    /// "Finish later": the app starts with the dashboard, which offers to continue.
    SetAside,
    /// Finished or dismissed. The user can still open it.
    Closed,
}

/// The repository whose first run the guide is about.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChosenRepository {
    pub installation_id: u64,
    pub name: String,
}

impl ChosenRepository {
    fn is_linked(&self, links: &[LinkedInstallation]) -> bool {
        links.iter().any(|link| {
            link.installation_id == self.installation_id && link.repositories.contains(&self.name)
        })
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SavedGuide {
    view: GuideView,
    #[serde(default)]
    repository: Option<ChosenRepository>,
    #[serde(default)]
    first_job_ran: bool,
}

impl SavedGuide {
    fn new(view: GuideView) -> Self {
        Self {
            view,
            repository: None,
            first_job_ran: false,
        }
    }
}

/// What the connected worker can tell about a run.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkerAbilities {
    /// Why `pick` sent a run to GitHub.
    pub tells_refusals: bool,
    /// How a job ended.
    pub tells_results: bool,
}

/// Everything the window needs to show the guide, except the engine and the workflow files,
/// which it asks for when their step needs them.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GuideSnapshot {
    /// Higher is newer.
    pub revision: u64,
    pub view: GuideView,
    /// The chosen repository, or the only linked one.
    pub repository: Option<ChosenRepository>,
    pub first_job_ran: bool,
    /// The run of `repository` to show, since the app started.
    pub run: Option<RunView>,
    /// Unknown until the device has been online.
    pub worker: Option<WorkerAbilities>,
    pub image: ImageDownload,
}

struct State {
    saved: SavedGuide,
    runs: RunTracker,
    worker: Option<WorkerAbilities>,
    revision: u64,
}

pub struct Guide {
    path: PathBuf,
    state: Mutex<State>,
    pub image: DefaultImage,
}

impl Guide {
    /// Reads `guide.json`. Without one this is the app's first start, or its first with a guide:
    /// someone who `has_links` already knows their way.
    pub fn load(path: impl Into<PathBuf>, has_links: bool) -> Self {
        let path = path.into();
        let saved = match json_file::read::<SavedGuide>(&path) {
            Ok(Some(saved)) => after_restart(saved),
            Ok(None) => first_guide(&path, has_links),
            Err(error) => {
                app_log::error(format_args!("the setup guide stays closed: {error}"));
                SavedGuide::new(GuideView::Closed)
            }
        };
        Self {
            path,
            state: Mutex::new(State {
                saved,
                runs: RunTracker::default(),
                worker: None,
                revision: 0,
            }),
            image: DefaultImage::default(),
        }
    }

    pub fn show(&self, view: GuideView) -> Result<(), JsonFileError> {
        self.save(|saved| saved.view = view)
    }

    pub fn choose(&self, repository: ChosenRepository) -> Result<(), JsonFileError> {
        self.save(|saved| saved.repository = Some(repository))
    }

    /// Takes in what the worker says.
    pub fn on_event(&self, event: &WorkerEvent) {
        self.follow(|state| match event {
            WorkerEvent::Ready { features } => state.worker = Some(abilities(features)),
            WorkerEvent::Prepare(approval) => state.runs.approved(approval),
            WorkerEvent::RunRefused(refusal) => state.runs.refused(refusal),
            WorkerEvent::Job(job) => state.runs.job_arrived(job),
            WorkerEvent::JobStatus(status) => state.runs.job_status(status),
            WorkerEvent::PauseState(_) => {}
        });
    }

    /// Takes in how a job's container ended.
    pub fn job_ended(&self, run_id: u64, job_id: u64, outcome: JobOutcome, detail: &str) {
        self.follow(|state| state.runs.job_ended(run_id, job_id, outcome, detail));
    }

    pub fn snapshot(&self, links: &[LinkedInstallation]) -> GuideSnapshot {
        self.settle_on_only_repository(links);
        let mut state = self.state.lock().unwrap();
        state.revision += 1;
        let repository = state
            .saved
            .repository
            .clone()
            .filter(|chosen| chosen.is_linked(links))
            .or_else(|| only_repository(links));
        GuideSnapshot {
            revision: state.revision,
            view: state.saved.view,
            run: repository
                .as_ref()
                .and_then(|repository| state.runs.latest(&repository.name)),
            repository,
            first_job_ran: state.saved.first_job_ran,
            worker: state.worker,
            image: self.image.state(),
        }
    }

    /// The only repository counts as chosen from then on. Otherwise linking a second one would
    /// take the user back to the choice.
    fn settle_on_only_repository(&self, links: &[LinkedInstallation]) {
        if self.state.lock().unwrap().saved.repository.is_some() {
            return;
        }
        let Some(repository) = only_repository(links) else {
            return;
        };
        if let Err(error) = self.choose(repository) {
            app_log::error(format_args!(
                "could not remember the guide's repository: {error}"
            ));
        }
    }

    /// Applies something that happened to a run, and remembers the first job that ran here.
    fn follow(&self, change: impl FnOnce(&mut State)) {
        let is_first = {
            let mut state = self.state.lock().unwrap();
            change(&mut state);
            !state.saved.first_job_ran && state.runs.any_ran_here()
        };
        if is_first {
            if let Err(error) = self.save(|saved| saved.first_job_ran = true) {
                app_log::error(format_args!("could not remember the first job: {error}"));
            }
        }
    }

    /// Changes what is kept. It counts until the app quits even if it can't be written.
    fn save(&self, change: impl FnOnce(&mut SavedGuide)) -> Result<(), JsonFileError> {
        let mut state = self.state.lock().unwrap();
        change(&mut state.saved);
        json_file::write(&self.path, &state.saved)
    }
}

/// A guide that was left open at its end has nothing more to show.
fn after_restart(mut saved: SavedGuide) -> SavedGuide {
    if saved.first_job_ran {
        saved.view = GuideView::Closed;
    }
    saved
}

fn first_guide(path: &std::path::Path, has_links: bool) -> SavedGuide {
    let saved = SavedGuide::new(if has_links {
        GuideView::Closed
    } else {
        GuideView::Open
    });
    // Right away: after the first link, a new user would look like one from before the guide.
    if let Err(error) = json_file::write(path, &saved) {
        app_log::error(format_args!("could not save the setup guide: {error}"));
    }
    saved
}

fn only_repository(links: &[LinkedInstallation]) -> Option<ChosenRepository> {
    let mut repositories = links.iter().flat_map(|link| {
        link.repositories.iter().map(|name| ChosenRepository {
            installation_id: link.installation_id,
            name: name.clone(),
        })
    });
    let first = repositories.next();
    match repositories.next() {
        None => first,
        Some(_) => None,
    }
}

fn abilities(features: &[String]) -> WorkerAbilities {
    let has = |name: &str| features.iter().any(|feature| feature == name);
    WorkerAbilities {
        tells_refusals: has(REFUSALS_FEATURE),
        tells_results: has(RESULTS_FEATURE),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::connection::{JobAction, JobAssignment, JobDetails, JobStatus, RunRefusal};
    use std::path::Path;

    const REPOSITORY: &str = "octo/one";

    fn link(installation_id: u64, repositories: &[&str]) -> LinkedInstallation {
        LinkedInstallation {
            installation_id,
            repositories: repositories.iter().map(|r| r.to_string()).collect(),
        }
    }

    fn one_repository() -> Vec<LinkedInstallation> {
        vec![link(5, &[REPOSITORY])]
    }

    fn two_repositories() -> Vec<LinkedInstallation> {
        vec![link(5, &[REPOSITORY]), link(9, &["acme/two"])]
    }

    fn start(folder: &Path, links: &[LinkedInstallation]) -> Guide {
        Guide::load(folder.join("guide.json"), !links.is_empty())
    }

    fn view(guide: &Guide) -> GuideView {
        guide.snapshot(&[]).view
    }

    fn chosen(installation_id: u64, name: &str) -> ChosenRepository {
        ChosenRepository {
            installation_id,
            name: name.into(),
        }
    }

    fn job_arrives(guide: &Guide, run_id: u64) {
        guide.on_event(&WorkerEvent::Job(JobAssignment {
            run_id,
            job_id: 10,
            repository: REPOSITORY.into(),
            triggering_actor: None,
            labels: vec![],
            image: None,
            jit_config: None,
            details: JobDetails::default(),
        }));
    }

    fn job_runs(guide: &Guide, run_id: u64) {
        job_arrives(guide, run_id);
        guide.on_event(&WorkerEvent::JobStatus(JobStatus {
            run_id,
            job_id: 10,
            action: JobAction::InProgress,
            conclusion: None,
            started_at: None,
            completed_at: None,
            delivery: None,
            details: JobDetails::default(),
        }));
    }

    #[test]
    fn opens_on_the_first_start() {
        let dir = tempfile::tempdir().unwrap();

        assert_eq!(view(&start(dir.path(), &[])), GuideView::Open);
    }

    #[test]
    fn stays_open_after_a_restart_halfway() {
        let dir = tempfile::tempdir().unwrap();
        start(dir.path(), &[]);

        // A repository was linked before the app quit. That doesn't make this an old user.
        let guide = start(dir.path(), &one_repository());

        assert_eq!(view(&guide), GuideView::Open);
    }

    #[test]
    fn leaves_someone_alone_who_linked_a_repository_before_there_was_a_guide() {
        let dir = tempfile::tempdir().unwrap();

        assert_eq!(
            view(&start(dir.path(), &one_repository())),
            GuideView::Closed
        );
        // Unlinking later doesn't bring it up either.
        assert_eq!(view(&start(dir.path(), &[])), GuideView::Closed);
    }

    #[test]
    fn remembers_that_the_user_finishes_later() {
        let dir = tempfile::tempdir().unwrap();
        start(dir.path(), &[]).show(GuideView::SetAside).unwrap();

        assert_eq!(view(&start(dir.path(), &[])), GuideView::SetAside);
    }

    #[test]
    fn stays_out_of_the_way_when_its_file_is_unreadable() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("guide.json"), "{").unwrap();

        assert_eq!(view(&start(dir.path(), &[])), GuideView::Closed);
    }

    #[test]
    fn reads_a_file_from_another_version() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(
            dir.path().join("guide.json"),
            r#"{"view":"setAside","addedLater":1}"#,
        )
        .unwrap();

        assert_eq!(view(&start(dir.path(), &[])), GuideView::SetAside);
    }

    #[test]
    fn takes_the_only_repository_and_waits_for_a_choice_between_several() {
        let dir = tempfile::tempdir().unwrap();
        let guide = start(dir.path(), &[]);
        let repository = |links: &[LinkedInstallation]| guide.snapshot(links).repository;

        assert_eq!(repository(&[]), None);
        assert_eq!(repository(&[link(5, &[])]), None);
        assert_eq!(repository(&two_repositories()), None);
        assert_eq!(repository(&one_repository()), Some(chosen(5, REPOSITORY)));
    }

    #[test]
    fn keeps_the_only_repository_when_more_are_linked_later() {
        let dir = tempfile::tempdir().unwrap();
        let guide = start(dir.path(), &[]);
        guide.snapshot(&one_repository());

        // Else the user would be back at the third step, just for giving access to another one.
        assert_eq!(
            guide.snapshot(&two_repositories()).repository,
            Some(chosen(5, REPOSITORY))
        );
        assert_eq!(
            start(dir.path(), &two_repositories())
                .snapshot(&two_repositories())
                .repository,
            Some(chosen(5, REPOSITORY))
        );
    }

    #[test]
    fn keeps_the_chosen_repository_while_it_is_linked() {
        let dir = tempfile::tempdir().unwrap();
        start(dir.path(), &[])
            .choose(chosen(9, "acme/two"))
            .unwrap();

        let guide = start(dir.path(), &two_repositories());

        assert_eq!(
            guide.snapshot(&two_repositories()).repository,
            Some(chosen(9, "acme/two"))
        );
        // Access was taken away: what is left is the only one.
        assert_eq!(
            guide.snapshot(&one_repository()).repository,
            Some(chosen(5, REPOSITORY))
        );
        // It was only out of reach for a moment. The user's own choice still counts.
        assert_eq!(
            guide.snapshot(&two_repositories()).repository,
            Some(chosen(9, "acme/two"))
        );
    }

    #[test]
    fn shows_the_run_of_its_repository() {
        let dir = tempfile::tempdir().unwrap();
        let guide = start(dir.path(), &[]);
        guide.on_event(&WorkerEvent::RunRefused(RunRefusal {
            run_id: 1,
            repository: REPOSITORY.into(),
            reason: "actor_not_owner".into(),
            ..RunRefusal::default()
        }));

        let run = guide.snapshot(&one_repository()).run.unwrap();
        assert_eq!(run.run_id, 1);
        guide.choose(chosen(9, "acme/two")).unwrap();
        assert_eq!(guide.snapshot(&two_repositories()).run, None);
    }

    #[test]
    fn remembers_the_first_job_that_ran_here() {
        let dir = tempfile::tempdir().unwrap();
        let guide = start(dir.path(), &[]);

        job_arrives(&guide, 1);
        assert!(!guide.snapshot(&[]).first_job_ran);
        job_runs(&guide, 1);
        assert!(guide.snapshot(&[]).first_job_ran);
        // The user reads the last step before they leave the guide.
        assert_eq!(view(&guide), GuideView::Open);

        // There is nothing left to do after a restart.
        let restarted = start(dir.path(), &one_repository());
        assert!(restarted.snapshot(&[]).first_job_ran);
        assert_eq!(view(&restarted), GuideView::Closed);
    }

    #[test]
    fn notices_a_first_job_that_only_its_container_reports() {
        let dir = tempfile::tempdir().unwrap();
        let guide = start(dir.path(), &[]);
        job_arrives(&guide, 1);

        guide.job_ended(1, 10, JobOutcome::Succeeded, "runner exited with 0");

        assert!(guide.snapshot(&[]).first_job_ran);
    }

    #[test]
    fn can_be_opened_again_after_the_first_job() {
        let dir = tempfile::tempdir().unwrap();
        let guide = start(dir.path(), &one_repository());
        job_runs(&guide, 1);

        guide.show(GuideView::Open).unwrap();

        assert_eq!(view(&guide), GuideView::Open);
    }

    #[test]
    fn knows_what_the_worker_can_tell() {
        let dir = tempfile::tempdir().unwrap();
        let guide = start(dir.path(), &[]);
        assert_eq!(guide.snapshot(&[]).worker, None);

        guide.on_event(&WorkerEvent::Ready { features: vec![] });
        assert_eq!(
            guide.snapshot(&[]).worker,
            Some(WorkerAbilities {
                tells_refusals: false,
                tells_results: false
            })
        );

        guide.on_event(&WorkerEvent::Ready {
            features: vec!["run_refused".into(), "job_conclusion".into(), "x".into()],
        });
        assert_eq!(
            guide.snapshot(&[]).worker,
            Some(WorkerAbilities {
                tells_refusals: true,
                tells_results: true
            })
        );
    }

    #[test]
    fn numbers_its_snapshots() {
        // An answer and an announcement can overtake each other on their way to the window.
        let dir = tempfile::tempdir().unwrap();
        let guide = start(dir.path(), &[]);

        let first = guide.snapshot(&[]).revision;

        assert!(guide.snapshot(&[]).revision > first);
    }

    #[test]
    fn serializes_for_the_window() {
        let dir = tempfile::tempdir().unwrap();
        let guide = start(dir.path(), &[]);

        assert_eq!(
            serde_json::to_value(guide.snapshot(&one_repository())).unwrap(),
            serde_json::json!({
                "revision": 1,
                "view": "open",
                "repository": { "installationId": 5, "name": "octo/one" },
                "firstJobRan": false,
                "run": null,
                "worker": null,
                "image": { "name": "notStarted" }
            })
        );
    }
}
