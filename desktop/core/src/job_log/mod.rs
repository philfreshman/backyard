//! The log of a job, step by step, while it runs (docs/live-log.md).
//!
//! GitHub's runner writes what a step prints to page files in its `_diag` folder, with the secrets
//! already hidden. A small script in the job's container (`follow.sh`) sends what is new in them,
//! together with the runner's own trace, which says what steps there are ([`trace`]). [`JobLog`]
//! puts both together, and `JobLogs` keeps the logs in memory for the window.
//!
//! Nothing here is written to disk, sent anywhere, or put into the app's log.

mod downloaded;
mod follow;
mod frames;
mod job;
mod kept_lines;
mod lines;
mod page_progress;
mod step;
mod store;
mod trace;

pub use downloaded::{DownloadedLog, KnownStep};
pub use follow::{DockerLogs, Followed, LogOutputStream, LogSource, LogSourceError};
pub use frames::{Frame, FrameError, FrameReader};
pub use job::JobLog;
pub use kept_lines::KeptLines;
pub use step::StepLog;
pub use store::{
    EarlierLines, JobLogView, JobLogs, LogState, ShownLines, StepView, WantedLines,
    MAX_LINES_AT_ONCE,
};

use serde::{Deserialize, Serialize};

/// A job can't have more steps than this on GitHub, so more of them are made up.
pub const MAX_STEPS: usize = 1000;

/// A line of a step, as text: it can hold anything a program prints.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LogLine {
    /// In ms since 1970. Only the first line of a message has a time.
    pub at: Option<u64>,
    pub text: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum StepState {
    Pending,
    Running,
    Succeeded,
    Failed,
    Cancelled,
    Skipped,
    /// It ran, but nobody saw how it ended.
    Unknown,
}

impl StepState {
    /// Reads the runner's word for a result, which is written in two ways.
    fn from_result(result: &str) -> Option<Self> {
        match result.to_ascii_lowercase().as_str() {
            "succeeded" | "succeededwithissues" => Some(Self::Succeeded),
            "failed" | "abandoned" => Some(Self::Failed),
            "canceled" => Some(Self::Cancelled),
            "skipped" => Some(Self::Skipped),
            _ => None,
        }
    }

    pub fn is_over(self) -> bool {
        !matches!(self, Self::Pending | Self::Running)
    }
}
