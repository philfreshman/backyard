//! Logs of jobs that are over: reading, searching and writing them out (docs/live-log.md).

mod plain;
mod search;
mod text;
mod transcript;

pub use search::{Place, StepHits};
pub use transcript::{LogPart, Transcript, TranscriptStep};
