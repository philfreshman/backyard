//! Asks the Claude Code that the user installed and signed in to for a change that the fixed rules
//! can't make (docs/claude-proposals.md).
//!
//! Backyard has no login of its own and never looks at the user's. Claude gets no tools, and its
//! answer is only shown if it passes the same rules as Backyard's own change.

mod accepted;
mod output;
mod program;
mod proposal;
mod request;

pub use accepted::{Accepted, AcceptedProposals};
pub use output::Failure;
pub use program::find_program;
pub use proposal::{ask, preview, AskOutcome, Preview, PreviewOutcome, Proposed};
pub use request::{Computer, Processor, Request};

use crate::process::{self, Limits};
use crate::workflow::{review_setup, BrokenRule, Reviewed, RuleCode};
use output::Output;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

/// Real answers take well under this.
const TIME_LIMIT: Duration = Duration::from_secs(5 * 60);
/// A workflow file has at most 256 KB, and JSON can write each byte with a few characters.
const OUTPUT_LIMIT: usize = 4 * 1024 * 1024;
const LIMITS: Limits = Limits {
    time: TIME_LIMIT,
    output: OUTPUT_LIMIT,
};
/// The first answer, and one more if it breaks a rule.
const ATTEMPTS: usize = 2;

/// Finds Claude Code each time, as the user may install it while the app runs.
type FindProgram = Box<dyn Fn() -> Option<PathBuf> + Send + Sync>;

/// The Claude Code on this computer. Runs it once at a time, and never without being asked.
pub struct Claude {
    find: FindProgram,
    limits: Limits,
    current: Mutex<Option<Arc<process::Stop>>>,
}

impl Default for Claude {
    fn default() -> Self {
        Self::found_by(Box::new(program::find_installed), LIMITS)
    }
}

impl Claude {
    fn found_by(find: FindProgram, limits: Limits) -> Self {
        Self {
            find,
            limits,
            current: Mutex::default(),
        }
    }

    /// Runs `program` in the place of Claude Code.
    #[cfg(all(test, unix))]
    pub(crate) fn at(program: PathBuf) -> Self {
        Self::found_by(Box::new(move || Some(program.clone())), LIMITS)
    }

    /// Only looks for the program, and doesn't start it.
    pub fn is_installed(&self) -> bool {
        (self.find)().is_some()
    }

    /// Gets ready for one question. Ends the one before, if it is still waiting for its answer.
    pub fn begin(&self) -> Question<'_> {
        let stop = Arc::new(process::Stop::default());
        if let Some(before) = self.replace_current(Some(stop.clone())) {
            before.stop();
        }
        Question { claude: self, stop }
    }

    /// Ends the question that is waiting for its answer, if there is one, with every process that
    /// was started for it.
    pub fn cancel(&self) {
        if let Some(stop) = self.replace_current(None) {
            stop.stop();
        }
    }

    fn replace_current(&self, next: Option<Arc<process::Stop>>) -> Option<Arc<process::Stop>> {
        std::mem::replace(&mut *self.current.lock().unwrap(), next)
    }
}

/// One question to Claude.
pub struct Question<'a> {
    claude: &'a Claude,
    stop: Arc<process::Stop>,
}

impl Question<'_> {
    /// An answer that breaks no rule. If the first one does, Claude hears which and gets one more
    /// try.
    pub async fn ask(&self, request: &Request) -> Result<Reviewed, Failure> {
        let program = (self.claude.find)().ok_or(Failure::NotInstalled)?;
        let instructions = request.instructions();
        let mut broken: Option<BrokenRule> = None;
        for _ in 0..ATTEMPTS {
            let message = request.message(broken.as_ref());
            let limits = &self.claude.limits;
            let output = program::run(&program, &instructions, &message, limits, &self.stop);
            let answer = match Output::read(output.await?)? {
                Output::Answer(answer) => answer,
                Output::Unusable => {
                    broken = Some(BrokenRule::of_file(RuleCode::UnusableAnswer));
                    continue;
                }
            };
            match review_setup(&request.file, &request.jobs, answer) {
                Ok(reviewed) => return Ok(reviewed),
                Err(rule) => broken = Some(rule),
            }
        }
        Err(Failure::BrokeRules)
    }
}

impl Drop for Question<'_> {
    fn drop(&mut self) {
        self.stop.stop();
    }
}

#[cfg(all(test, unix))]
mod tests;
