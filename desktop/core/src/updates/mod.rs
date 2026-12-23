//! Updates of the app itself (docs/updates.md): finds a new version, waits for a moment at which
//! no job is lost, installs it and restarts.

mod record;
mod service;
mod version;

pub use record::{LastUpdate, RecordFile};
pub use service::{
    Service, Setup, ANSWER_TIMEOUT, ASK_INTERVAL, CHECK_INTERVAL, FIRST_CHECK_DELAY, FIRST_RETRY,
    HANDED_OVER_AFTER, MAX_DRAIN, MAX_WAIT, QUIET_WITH_OLD_WORKER, WINDOW_UNUSED,
};
pub use version::is_update;

use crate::connection::{PauseState, WorkerEvent};
use serde::Serialize;
use std::future::Future;
use std::time::Duration;
use tokio::sync::{mpsc, watch};

/// A newer version of the app.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Offer {
    pub version: String,
    /// What changed, as plain text.
    pub notes: String,
}

/// Whether the app can be replaced where it is.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Place {
    Replaceable,
    /// The system asks for an administrator's password, so only on the user's click.
    NeedsPermission,
    /// It runs from the disk image, or macOS runs it from a hidden copy.
    ReadOnly,
    /// The user installs new versions, because the app can't do it reliably (docs/updates.md).
    ByHand,
}

/// How the user is using the window.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct WindowUse {
    pub open: bool,
    /// How long ago it was last in front.
    pub unused_for: Duration,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DownloadError {
    /// The download isn't what the project signed.
    Refused(String),
    Failed(String),
}

/// What the updates need from the updater plugin and the window.
pub trait Updater: Send + Sync + 'static {
    /// The newest version, if it is newer than this one.
    fn check(&self) -> impl Future<Output = Result<Option<Offer>, String>> + Send;
    /// Downloads the version that was found last, checks its signature and keeps it.
    fn download(&self) -> impl Future<Output = Result<(), DownloadError>> + Send;
    /// Replaces the app with the download. The running app stays as it is until the restart. On
    /// Windows this doesn't return: the installer ends the app and starts the new version.
    fn install(&self) -> impl Future<Output = Result<(), String>> + Send;
    fn place(&self) -> Place;
    fn window(&self) -> WindowUse;
    fn restart(&self);
}

/// What the window and the tray show about updates.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateView {
    pub current_version: String,
    /// Whether updates install by themselves.
    pub automatic: bool,
    /// The app can't replace itself, so the user installs new versions.
    pub by_hand: bool,
    /// The app was just updated to `current_version`.
    pub updated: bool,
    pub phase: Phase,
    pub offer: Option<Offer>,
    pub problem: Option<Problem>,
}

impl UpdateView {
    /// The line in the tray's menu, if there is something to say.
    pub fn tray_label(&self) -> Option<String> {
        if self.problem.as_ref().map(|problem| problem.kind) == Some(ProblemKind::Refused) {
            return Some("An update was refused".into());
        }
        let version = &self.offer.as_ref()?.version;
        match self.phase {
            Phase::Available { .. } => Some(format!("Backyard {version} is available")),
            Phase::Waiting { .. } => Some(format!("Backyard {version} installs after your jobs")),
            Phase::Finishing { .. } => Some("Finishing jobs before the update".into()),
            Phase::Installing => Some(format!("Installing Backyard {version}")),
            Phase::Off { .. }
            | Phase::NotChecked
            | Phase::Checking
            | Phase::UpToDate
            | Phase::Downloading => None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "state", rename_all = "camelCase")]
pub enum Phase {
    #[serde(rename_all = "camelCase")]
    Off {
        reason: OffReason,
    },
    NotChecked,
    Checking,
    UpToDate,
    /// Waits for the user's click.
    #[serde(rename_all = "camelCase")]
    Available {
        place: Place,
    },
    Downloading,
    /// Waits until nothing is running. New runs still come.
    #[serde(rename_all = "camelCase")]
    Waiting {
        /// The worker is too old to hold back new runs.
        old_worker: bool,
    },
    /// Takes no new runs, and waits for the ones it has.
    #[serde(rename_all = "camelCase")]
    Finishing {
        jobs: usize,
        /// Runs that may still send jobs, once the worker has said how many.
        open_runs: Option<usize>,
    },
    Installing,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum OffReason {
    /// The app was built without the public key that updates are checked with.
    NoKey,
    /// Runs from a build folder, which an update must not replace.
    NotInstalled,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Problem {
    pub kind: ProblemKind,
    pub detail: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ProblemKind {
    Check,
    Download,
    /// The download isn't what the project signed.
    Refused,
    Install,
    /// The new version was installed, but the old one started again.
    NotStarted,
}

/// What the user asks for.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Request {
    Check,
    /// Install as soon as the runs it has are done, and take no new ones until then.
    Install,
    /// Take new runs again and install later.
    KeepTakingRuns,
    SetAutomatic(bool),
}

/// What the service hears about.
enum Input {
    Request(Request),
    /// Online, with a worker that can or can't hold back new runs.
    Ready {
        can_pause: bool,
    },
    PauseState(PauseState),
    /// The worker said something about a run of this device.
    RunSeen,
}

/// Talks to the update service from the rest of the app.
pub struct Updates {
    /// `None` while updates are off.
    inputs: Option<mpsc::UnboundedSender<Input>>,
    view: watch::Receiver<UpdateView>,
}

impl Updates {
    /// Updates that are off for as long as the app runs.
    pub fn off(current_version: &str, automatic: bool, reason: OffReason) -> Self {
        let view = UpdateView {
            current_version: current_version.to_string(),
            automatic,
            by_hand: false,
            updated: false,
            phase: Phase::Off { reason },
            offer: None,
            problem: None,
        };
        Self {
            inputs: None,
            view: watch::channel(view).1,
        }
    }

    pub fn view(&self) -> UpdateView {
        self.view.borrow().clone()
    }

    pub fn watch(&self) -> watch::Receiver<UpdateView> {
        self.view.clone()
    }

    pub fn request(&self, request: Request) {
        self.send(Input::Request(request));
    }

    /// Takes in what the worker says. Work that follows from `event` must be counted before.
    pub fn on_event(&self, event: &WorkerEvent) {
        self.send(match event {
            WorkerEvent::Ready { features } => Input::Ready {
                can_pause: crate::connection::can_pause(features),
            },
            WorkerEvent::PauseState(state) => Input::PauseState(*state),
            WorkerEvent::Prepare(_) | WorkerEvent::Job(_) | WorkerEvent::JobStatus(_) => {
                Input::RunSeen
            }
            WorkerEvent::RunRefused(_) => return,
        });
    }

    fn send(&self, input: Input) {
        if let Some(inputs) = &self.inputs {
            // The service only ends with the app.
            let _ = inputs.send(input);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn view(phase: Phase) -> UpdateView {
        UpdateView {
            current_version: "0.1.0".into(),
            automatic: true,
            by_hand: false,
            updated: false,
            phase,
            offer: Some(Offer {
                version: "0.2.0".into(),
                notes: String::new(),
            }),
            problem: None,
        }
    }

    #[test]
    fn the_tray_says_what_an_update_waits_for() {
        let label = |phase| view(phase).tray_label();

        assert_eq!(
            label(Phase::Available {
                place: Place::Replaceable
            }),
            Some("Backyard 0.2.0 is available".into())
        );
        assert_eq!(
            label(Phase::Waiting { old_worker: false }),
            Some("Backyard 0.2.0 installs after your jobs".into())
        );
        assert_eq!(
            label(Phase::Finishing {
                jobs: 1,
                open_runs: None
            }),
            Some("Finishing jobs before the update".into())
        );
        assert_eq!(label(Phase::Downloading), None);
    }

    #[test]
    fn the_tray_says_when_an_update_was_refused_but_not_every_failed_check() {
        let with_problem = |kind| {
            UpdateView {
                offer: None,
                problem: Some(Problem {
                    kind,
                    detail: String::new(),
                }),
                ..view(Phase::NotChecked)
            }
            .tray_label()
        };

        assert_eq!(
            with_problem(ProblemKind::Refused),
            Some("An update was refused".into())
        );
        assert_eq!(with_problem(ProblemKind::Check), None);
    }
}
