//! Logs of jobs that are over: reading, searching, writing out and keeping them (docs/live-log.md).

mod archive;
mod plain;
mod saved;
mod search;
mod text;
mod transcript;

pub use archive::{LogArchive, LogError, SavedSize};
pub use saved::{SavedFile, SavedLogError, SavedLogs, MAX_TOTAL_BYTES};
pub use search::{Place, StepHits};
pub use transcript::{LogPart, Transcript, TranscriptStep};
