//! The changes in a single job.

use super::super::jobs::{Job, Picks};
use super::super::yaml::{Node, Value};
use super::moves::can_move;
use super::text::{self, Edit};
use super::{File, Refusal, RefusalCode};
use std::ops::Range;

/// What makes the job wait for `pick` and run where it says.
pub fn edits(file: &File, job: &Job) -> Result<Vec<Edit>, Refusal> {
    if file.is_set_up(job) {
        return Ok(vec![]);
    }
    if let Some(code) = obstacle(file, job) {
        return Err(Refusal::of_job(code, job));
    }
    let unusual = || Refusal::of_job(RefusalCode::UnusualLayout, job);
    let (runs_on_key, runs_on) = job.body.entry("runs-on").ok_or_else(unusual)?;
    let needs = match job.body.get("needs") {
        _ if job.waits_for(&file.answer.job) => None,
        Some(needs) => Some(wait_also(file, needs).ok_or_else(unusual)?),
        None => Some(wait_only(file, runs_on_key)),
    };
    let runs_on = if file.answer.is_asked_by(runs_on) {
        None
    } else {
        let label = label_source(file.text, runs_on).ok_or_else(unusual)?;
        Some(Edit::replace(label, file.answer.expression()))
    };
    Ok(needs.into_iter().chain(runs_on).collect())
}

/// Whether somebody who reads the file could still make the change that `edits` refuses. Only where
/// `compare_setup` could accept one.
pub fn claude_can_try(file: &File, job: &Job) -> bool {
    layout_obstacle(file, job).is_none()
        && condition_obstacle(file, job).is_none()
        && can_move(job, &Picks::of(&file.jobs))
}

/// Why the fixed rules don't fit this job.
fn obstacle(file: &File, job: &Job) -> Option<RefusalCode> {
    let runs_on = job.body.get("runs-on");
    let asks_already = runs_on.is_some_and(|runs_on| file.answer.is_asked_by(runs_on));
    let needs_expression = job.has_computed_runner() && !asks_already;
    layout_obstacle(file, job)
        .or(needs_expression.then_some(RefusalCode::ComputedRunner))
        .or_else(|| condition_obstacle(file, job))
}

/// What it runs, and how it is written.
fn layout_obstacle(file: &File, job: &Job) -> Option<RefusalCode> {
    let changed: Vec<(&Node, &Node)> = ["needs", "runs-on"]
        .iter()
        .filter_map(|key| job.body.entry(key))
        .collect();
    let is_shared = job.body.source.is_marked
        || changed
            .iter()
            .any(|(key, value)| key.source.is_marked || value.source.is_marked);
    let has_own_lines = !job.body.source.is_flow
        && changed
            .iter()
            .all(|(key, _)| text::starts_its_line(file.text, key.source.range.start));

    if !file.can_run_here(job) {
        Some(RefusalCode::CannotRunHere)
    } else if is_shared {
        Some(RefusalCode::SharedText)
    } else if !has_own_lines {
        Some(RefusalCode::UnusualLayout)
    } else {
        None
    }
}

/// Whether it could run without an answer, or means something else once it waits for `pick`.
pub fn condition_obstacle(file: &File, job: &Job) -> Option<RefusalCode> {
    let waits_anew = !job.waits_for(&file.answer.job);
    if job.may_run_without_success() {
        Some(RefusalCode::RunsAfterFailures)
    } else if waits_anew && job.looks_at_all_needs() {
        Some(RefusalCode::LooksAtAllNeeds)
    } else {
        None
    }
}

/// The part of `runs-on` that names the runner; none if it isn't a single label on one line.
fn label_source(text: &str, runs_on: &Node) -> Option<Range<usize>> {
    let is_block_list = matches!(runs_on.value, Value::List(_)) && !runs_on.source.is_flow;
    let label = match runs_on.items() {
        [label] if label.text().is_some() => label,
        _ => return None,
    };
    let source = if is_block_list { label } else { runs_on };
    is_plain(text, source).then(|| source.source.range.clone())
}

fn is_plain(text: &str, node: &Node) -> bool {
    !node.source.is_marked && text::is_on_one_line(text, &node.source.range)
}

/// `needs` for a job that waits for nothing yet, in front of `runs-on` as in the docs.
fn wait_only(file: &File, runs_on_key: &Node) -> Edit {
    let start = start_with_comments(file.text, runs_on_key.source.range.start);
    let indent = text::indent(file.text, start);
    Edit::insert(
        start,
        format!("{indent}needs: {}{}", file.answer.job, file.line_ending),
    )
}

/// Where the comment above a key starts, or its line if it has none.
fn start_with_comments(text: &str, key: usize) -> usize {
    let indent = text::indent(text, key);
    let mut start = text::line_start(text, key);
    while start > 0 {
        let above = text::line_start(text, start - 1);
        let line = text[above..].strip_prefix(indent);
        // Deeper ones can be text, such as in a script.
        if !line.is_some_and(|line| line.starts_with('#')) {
            break;
        }
        start = above;
    }
    start
}

/// Adds `pick` to the jobs in `needs`; none if they are written in an unusual way.
fn wait_also(file: &File, needs: &Node) -> Option<Edit> {
    let (text, pick) = (file.text, &file.answer.job);
    let range = needs.source.range.clone();
    if needs.source.is_marked {
        return None;
    }
    match &needs.value {
        Value::Text(id) if !id.is_empty() && is_plain(text, needs) => {
            let needed = &text[range.clone()];
            Some(Edit::replace(range, format!("[{needed}, {pick}]")))
        }
        Value::List(items) if needs.source.is_flow => Some(match items.last() {
            Some(last) if is_plain(text, last) => {
                Edit::insert(last.source.range.end, format!(", {pick}"))
            }
            Some(_) => return None,
            None => Edit::insert(range.start + "[".len(), pick),
        }),
        Value::List(items) => {
            let last = items.last().filter(|last| is_plain(text, last))?;
            let before = &text[text::line_start(text, last.source.range.start)..];
            let before = &before[..before.find(|c| c != ' ' && c != '-')?];
            (before.matches('-').count() == 1).then(|| {
                let end = text::line_end(text, last.source.range.end);
                Edit::insert(end, format!("{}{before}{pick}", file.line_ending))
            })
        }
        _ => None,
    }
}
