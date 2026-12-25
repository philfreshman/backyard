//! Logs of jobs that are over: reading, searching, writing out and keeping them (docs/live-log.md).

mod archive;
mod failure;
mod plain;
mod saved;
mod search;
mod text;
mod transcript;

pub use archive::{GithubLogRequest, LogArchive, LogError, SavedSize};
pub use failure::FailureSummary;
pub use saved::{SavedFile, SavedLogError, SavedLogs, MAX_TOTAL_BYTES};
pub use search::{Place, StepHits};
pub use transcript::{LogPart, Transcript, TranscriptStep};
