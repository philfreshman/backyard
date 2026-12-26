//! Judges a change that Claude made, with the same rules as Backyard's own change. A change that
//! breaks one is never shown.

use super::super::jobs::Job;
use super::super::verdict::{Placement, SetupState};
use super::rule::{BrokenRule, RuleCode};
use super::{check_workflow, compare_setup, job, notes_on, read_file, File, Proposal, RefusalCode};
use serde::{Deserialize, Serialize};

/// Real answers have a few short sentences. More would only bury what matters.
const MAX_SENTENCE: usize = 300;
const MAX_POINTS: usize = 3;
const MAX_ENTRIES: usize = 50;

/// What Claude answers. Its sentences are only ever shown, and nothing relies on them.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct ChangedFile {
    /// The whole new file.
    pub file: String,
    /// Includes the added `pick` job.
    pub changes: Vec<Change>,
    pub unchanged: Vec<LeftAlone>,
    pub unsure: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Change {
    pub job: String,
    pub what: String,
    pub why: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LeftAlone {
    pub job: String,
    pub why: String,
}

/// An answer that breaks no rule.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Reviewed {
    /// None if every ticked job stays as it was.
    pub proposal: Option<Proposal>,
    pub changes: Vec<Change>,
    pub left_alone: Vec<LeftAlone>,
    pub unsure: Vec<String>,
}

/// Accepts the new file only if the ticked jobs that changed go where `pick` says, nothing else
/// changed, the file works, and what the answer says about each job is what happened.
pub fn review_setup(
    before: &str,
    ticked: &[String],
    answer: ChangedFile,
) -> Result<Reviewed, BrokenRule> {
    let after = laid_out_like(before, answer.file);
    let rows = compare_setup(before, &after, ticked)?;

    let unreadable = |_| BrokenRule::of_file(RuleCode::NotAWorkflow);
    let (old_tree, new_tree) = (
        read_file(before).map_err(unreadable)?,
        read_file(&after).map_err(unreadable)?,
    );
    let (old_jobs, new_jobs) = (Job::all_of(&old_tree), Job::all_of(&new_tree));
    let is_changed = |new: &&Job| {
        let mut old = old_jobs.iter();
        !old.any(|old| old.id == new.id && old.body.means_the_same_as(new.body))
    };
    let changed: Vec<&Job> = new_jobs.iter().filter(is_changed).collect();
    let is_old = |job: &&&Job| old_jobs.iter().any(|old| old.id == job.id);
    let moved: Vec<&Job> = changed.iter().filter(is_old).copied().collect();
    let moved_ids: Vec<String> = moved.iter().map(|job| job.id.to_owned()).collect();

    let report = Report {
        changed: &changed,
        jobs: &new_jobs,
    };
    let proposal = if after == before {
        None
    } else {
        // A ticked job that stays may not even be written differently.
        compare_setup(before, &after, &moved_ids)?;
        let old_file = File::new(before, &old_tree)
            .map_err(|_| BrokenRule::of_file(RuleCode::StillHasProblems))?;
        works(&after, &old_file, &new_jobs, &moved)?;
        Some(Proposal {
            notes: notes_on(&old_file, &new_jobs, &moved_ids),
            rows,
            text: after,
        })
    };
    report.is_true(&answer.changes, &answer.unchanged)?;
    let check = check_workflow(before);
    let follows = |id: &String| {
        let mut jobs = check.jobs.iter();
        jobs.any(|job| job.id == *id && job.placement == Placement::FollowsPick)
    };
    let stays = ticked
        .iter()
        .filter(|id| !moved_ids.contains(id) && !follows(id));
    report.explains(stays, &answer.unchanged)?;

    Ok(Reviewed {
        proposal,
        changes: shown(answer.changes, plain_change),
        left_alone: shown(answer.unchanged, plain_reason),
        unsure: shown_points(&answer.unsure),
    })
}

/// As much of what the answer says about jobs as the window shows.
fn shown<T>(entries: Vec<T>, plain: impl Fn(T) -> T) -> Vec<T> {
    entries.into_iter().take(MAX_ENTRIES).map(plain).collect()
}

fn shown_points(points: &[String]) -> Vec<String> {
    points
        .iter()
        .map(|point| plain_sentence(point))
        .filter(|point| !point.is_empty())
        .take(MAX_POINTS)
        .collect()
}

/// Whether the new file is Ready, and every changed job goes where `pick` says and always gets an
/// answer.
fn works(after: &str, old: &File, new_jobs: &[Job], moved: &[&Job]) -> Result<(), BrokenRule> {
    let has_problems = || BrokenRule::of_file(RuleCode::StillHasProblems);
    let new_tree = read_file(after).map_err(|_| has_problems())?;
    let new = File::new(after, &new_tree).map_err(|_| has_problems())?;
    let is_added = |job: &Job| !old.has_job(job.id);
    if let Some(job) = moved.iter().find(|job| !new.is_set_up(job)) {
        return Err(BrokenRule::of_job(RuleCode::NotMoved, job.id));
    }
    if new.check.state != SetupState::Ready || new.answer.is_new {
        return Err(has_problems());
    }
    if new_jobs.iter().any(is_added) != old.answer.is_new || moved.is_empty() {
        return Err(BrokenRule::of_file(RuleCode::JobsChanged));
    }
    // Judged as they were: that is what waiting for `pick` could change.
    for job in old
        .jobs
        .iter()
        .filter(|old| moved.iter().any(|job| job.id == old.id))
    {
        let code = match job::condition_obstacle(old, job) {
            None => continue,
            Some(RefusalCode::LooksAtAllNeeds) => RuleCode::LooksAtAllNeeds,
            Some(_) => RuleCode::RunsAfterFailures,
        };
        return Err(BrokenRule::of_job(code, job.id));
    }
    Ok(())
}

/// What really happened to the jobs.
struct Report<'a> {
    changed: &'a [&'a Job<'a>],
    jobs: &'a [Job<'a>],
}

impl Report<'_> {
    /// Every changed job must be named as one, and no other.
    fn is_true(&self, changes: &[Change], unchanged: &[LeftAlone]) -> Result<(), BrokenRule> {
        let is_changed = |id: &str| self.changed.iter().any(|job| job.id == id);
        let exists = |id: &str| self.jobs.iter().any(|job| job.id == id);
        let untold = self.changed.iter().map(|job| job.id);
        let mut untold = untold.filter(|id| !changes.iter().any(|change| change.job == *id));
        let told = changes.iter().map(|change| change.job.as_str());
        let unchanged = unchanged.iter().map(|job| job.job.as_str());
        let wrong = told
            .filter(|id| !is_changed(id))
            .chain(unchanged.filter(|id| is_changed(id) || !exists(id)))
            .next()
            .or_else(|| untold.next());
        if let Some(id) = wrong {
            return Err(BrokenRule::of_job(RuleCode::WrongReport, id));
        }
        let is_empty = |text: &str| plain_sentence(text).is_empty();
        let unexplained = changes
            .iter()
            .find(|change| is_empty(&change.what) || is_empty(&change.why));
        match unexplained {
            Some(change) => Err(BrokenRule::of_job(RuleCode::MissingReason, &change.job)),
            None => Ok(()),
        }
    }

    /// Every ticked job that stays needs a reason.
    fn explains<'a>(
        &self,
        mut stays: impl Iterator<Item = &'a String>,
        unchanged: &[LeftAlone],
    ) -> Result<(), BrokenRule> {
        let has_reason = |id: &String| {
            let mut reasons = unchanged.iter();
            reasons.any(|job| job.job == *id && !plain_sentence(&job.why).is_empty())
        };
        match stays.find(|id| !has_reason(id)) {
            Some(id) => Err(BrokenRule::of_job(RuleCode::MissingReason, id)),
            None => Ok(()),
        }
    }
}

/// Gives the answer the byte order mark, the line endings and the end of the original. They get lost
/// on the way there and back, and nobody means anything by them.
fn laid_out_like(before: &str, mut after: String) -> String {
    const MARK: char = '\u{feff}';
    let (old, old_mark) = match before.strip_prefix(MARK) {
        Some(rest) => (rest, true),
        None => (before, false),
    };
    if let Some(rest) = after.strip_prefix(MARK) {
        after = rest.to_owned();
    }
    let has_only = |text: &str| text.matches('\n').count() == text.matches("\r\n").count();
    if old.contains('\n') && has_only(old) && !after.contains('\r') {
        after = after.replace('\n', "\r\n");
    }
    if !old.ends_with('\n') {
        after.truncate(after.trim_end_matches(['\r', '\n']).len());
    } else if !after.ends_with('\n') {
        after.push_str(if old.ends_with("\r\n") { "\r\n" } else { "\n" });
    }
    match old_mark {
        true => format!("{MARK}{after}"),
        false => after,
    }
}

fn plain_change(change: Change) -> Change {
    Change {
        what: plain_sentence(&change.what),
        why: plain_sentence(&change.why),
        ..change
    }
}

fn plain_reason(left: LeftAlone) -> LeftAlone {
    LeftAlone {
        why: plain_sentence(&left.why),
        ..left
    }
}

/// One line of limited length, without characters that nobody sees or that turn text around.
pub fn plain_sentence(sentence: &str) -> String {
    let is_unseen = |c: char| {
        matches!(c, '\u{ad}' | '\u{61c}' | '\u{200b}'..='\u{200f}' | '\u{202a}'..='\u{202e}'
            | '\u{2060}'..='\u{206f}' | '\u{feff}' | '\u{e0000}'..='\u{e007f}')
    };
    let seen: String = sentence
        .chars()
        .filter(|c| !is_unseen(*c))
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect();
    let words: Vec<&str> = seen.split_whitespace().collect();
    let line = words.join(" ");
    if line.chars().count() <= MAX_SENTENCE {
        return line;
    }
    let start: String = line.chars().take(MAX_SENTENCE - 1).collect();
    format!("{}…", start.trim_end())
}
