//! Compares a workflow before and after its setup, and makes sure that only what may change did.
//!
//! Knows nothing about how the change was made, so it can judge one from anywhere. It says nothing
//! about whether the new file works: that is what `check_workflow` is for.

use super::super::jobs::{Job, Picks, DEFAULT_PICK_ID};
use super::super::read;
use super::super::yaml::{self, Node};
use super::{pick_job, text, ticked_job};
use serde::Serialize;
use std::ops::RangeInclusive;

/// The parts of a ticked job that may change.
const CHANGEABLE_KEYS: [&str; 2] = ["needs", "runs-on"];
/// Keeps comparing long lists fast. Real ones are far shorter.
const MAX_COMPARED_LINES: usize = 500;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum LineChange {
    Same,
    Changed,
    Added,
    Removed,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Line {
    /// Counted from 1.
    pub number: usize,
    /// Without its line ending.
    pub text: String,
}

/// What stands next to each other when both files are shown side by side.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Row {
    pub change: LineChange,
    pub before: Option<Line>,
    pub after: Option<Line>,
}

/// Something else changed than what may.
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
#[error("the change touches more than the pick job and the ticked jobs")]
pub struct ForbiddenChange;

/// Both files side by side, if `after` only adds Backyard's `pick` job and changes `needs` and
/// `runs-on` of the ticked `jobs`. Those may only get a `pick` job as another job to wait for, and
/// run where it says or where they could run before. Everything else must be the same to the letter,
/// comments and order included.
pub fn compare_setup(
    before: &str,
    after: &str,
    jobs: &[String],
) -> Result<Vec<Row>, ForbiddenChange> {
    if text::has_unseen_line_breaks(before) || text::has_unseen_line_breaks(after) {
        return Err(ForbiddenChange);
    }
    let old_tree = read(before).map_err(|_| ForbiddenChange)?;
    let new_tree = read(after).map_err(|_| ForbiddenChange)?;
    let old_jobs = Job::all_of(&old_tree);
    let new_jobs = Job::all_of(&new_tree);
    let added = added_job(after, &old_jobs, &new_jobs)?;

    if !means_the_same_elsewhere(&old_tree, &new_tree, jobs)
        || !ticked_jobs_may_change(&old_jobs, &new_jobs, jobs)
    {
        return Err(ForbiddenChange);
    }
    let old = Side::new(before, &old_jobs, jobs).ok_or(ForbiddenChange)?;
    let mut new = Side::new(after, &new_jobs, jobs).ok_or(ForbiddenChange)?;
    if old.comments != new.comments || before.ends_with('\n') != after.ends_with('\n') {
        return Err(ForbiddenChange);
    }
    if let Some(job) = added {
        new.free_job(job, old.fixed_lines());
    }
    rows(&old, &new)
}

/// The job that is only in the new file. It must be the one Backyard adds, and there can't be
/// another one yet.
fn added_job<'a, 'b>(
    text: &str,
    old: &[Job],
    new: &'b [Job<'a>],
) -> Result<Option<&'b Job<'a>>, ForbiddenChange> {
    let is_new = |job: &&Job| !old.iter().any(|old| old.id == job.id);
    let added: Vec<&Job> = new.iter().filter(is_new).collect();
    match added.as_slice() {
        [] => Ok(None),
        [job]
            if job.id == DEFAULT_PICK_ID
                && pick_job::is_unchanged(job.body)
                && comments_in(text, job) == [pick_job::COMMENT] =>
        {
            Ok(Some(job))
        }
        _ => Err(ForbiddenChange),
    }
}

fn comments_in<'a>(text: &'a str, job: &Job) -> Vec<&'a str> {
    let end = text::line_end(text, job.body.source.range.end);
    comments(text, job.start, end, job.body)
}

fn ticked_jobs_may_change(old: &[Job], new: &[Job], ticked: &[String]) -> bool {
    let picks = Picks::of(new);
    let is_ticked = |job: &&Job| super::is_listed(ticked, job);
    old.iter().filter(is_ticked).all(|old| {
        let same_job = new.iter().find(|new| new.id == old.id);
        same_job.is_some_and(|new| ticked_job::may_become(old, new, &picks))
    })
}

/// Compares what both files mean, without the parts that may change.
fn means_the_same_elsewhere(old: &Node, new: &Node, ticked: &[String]) -> bool {
    same_entries(old.entries(), new.entries(), |key, old, new| {
        if key != "jobs" {
            return old.means_the_same_as(new);
        }
        let old_jobs = old.entries();
        let new_jobs: Vec<_> = new
            .entries()
            .iter()
            .filter(|(id, _)| id.text().is_some_and(|id| old.get(id).is_some()))
            .cloned()
            .collect();
        same_entries(old_jobs, &new_jobs, |id, old, new| {
            if ticked.iter().any(|ticked| ticked == id) {
                job_means_the_same(old, new)
            } else {
                old.means_the_same_as(new)
            }
        })
    })
}

fn same_entries(
    old: &[(Node, Node)],
    new: &[(Node, Node)],
    is_same: impl Fn(&str, &Node, &Node) -> bool,
) -> bool {
    old.len() == new.len()
        && old.iter().zip(new).all(|((old_key, old), (new_key, new))| {
            let key = old_key.text().unwrap_or_default();
            old_key.means_the_same_as(new_key) && is_same(key, old, new)
        })
}

/// Compares a ticked job without the parts that [`ticked_job`] judges.
fn job_means_the_same(old: &Node, new: &Node) -> bool {
    let fixed = |job: &Node| -> Vec<(Node, Node)> {
        let is_fixed = |key: &Node| !CHANGEABLE_KEYS.iter().any(|name| key.text() == Some(name));
        let entries = job.entries().iter();
        entries.filter(|(key, _)| is_fixed(key)).cloned().collect()
    };
    same_entries(&fixed(old), &fixed(new), |_, old, new| {
        old.means_the_same_as(new)
    })
}

/// One of the two files, with the lines that may differ from the other one.
struct Side<'a> {
    /// With their line endings.
    lines: Vec<&'a str>,
    /// Whether each line may differ.
    is_free: Vec<bool>,
    /// The comments in those lines. They must stay.
    comments: Vec<&'a str>,
}

impl<'a> Side<'a> {
    /// None if a ticked job shares text with other parts of the file, or shares lines with them.
    fn new(text: &'a str, jobs: &[Job], ticked: &[String]) -> Option<Self> {
        let lines: Vec<&str> = text.split_inclusive('\n').collect();
        let mut side = Self {
            is_free: vec![false; lines.len()],
            lines,
            comments: vec![],
        };
        for job in jobs.iter().filter(|job| super::is_listed(ticked, job)) {
            if job.body.source.is_marked || job.body.source.is_flow {
                return None;
            }
            for (key, value) in CHANGEABLE_KEYS.iter().filter_map(|key| job.body.entry(key)) {
                let start = key.source.range.start;
                if value.source.is_marked || !text::starts_its_line(text, start) {
                    return None;
                }
                let end = text::line_end(text, value.source.range.end.max(key.source.range.end));
                side.free(lines_of(text, start, end));
                side.comments.extend(comments(text, start, end, value));
            }
        }
        Some(side)
    }

    fn free(&mut self, lines: RangeInclusive<usize>) {
        for line in lines {
            self.is_free[line] = true;
        }
    }

    fn fixed_lines(&self) -> usize {
        self.is_free.iter().filter(|is_free| !**is_free).count()
    }

    /// Frees the lines of an added job, and the empty line behind it if that was added too.
    fn free_job(&mut self, job: &Job, expected_fixed_lines: usize) {
        let first = job.line - 1;
        let last = last_line(job.body) - 1;
        self.free(first..=last);
        let next_is_empty = |line: &&str| line.trim().is_empty();
        if self.fixed_lines() == expected_fixed_lines + 1
            && self.lines.get(last + 1).is_some_and(next_is_empty)
        {
            self.is_free[last + 1] = true;
        }
    }

    fn line(&self, index: usize) -> Line {
        let text = self.lines[index];
        let text = text.strip_suffix('\n').unwrap_or(text);
        Line {
            number: index + 1,
            text: text.strip_suffix('\r').unwrap_or(text).to_owned(),
        }
    }

    /// Where the free lines from `start` on end.
    fn end_of_free(&self, start: usize) -> usize {
        let free = self.is_free[start..].iter();
        start + free.take_while(|is_free| **is_free).count()
    }
}

/// The line of the last value in the tree.
fn last_line(node: &Node) -> usize {
    let children = node.children().into_iter().map(last_line);
    children.fold(node.line, usize::max)
}

/// The indexes of the lines between two positions.
fn lines_of(text: &str, start: usize, end: usize) -> RangeInclusive<usize> {
    let index = |position: usize| text[..position].matches('\n').count();
    index(start)..=index(end)
}

/// The comments between two positions, around the values of a node.
fn comments<'a>(text: &'a str, start: usize, end: usize, node: &Node) -> Vec<&'a str> {
    let mut found = vec![];
    let mut position = start;
    while let Some(offset) = text[position..end].find('#') {
        let hash = position + offset;
        if let Some(value) = value_around(node, hash) {
            position = value;
            continue;
        }
        let comment_end = text::line_end(text, hash).min(end);
        if text[..hash].ends_with(char::is_whitespace) {
            found.push(text[hash..comment_end].trim_end());
        }
        position = comment_end;
    }
    found
}

/// Where the single value that contains `position` ends.
fn value_around(node: &Node, position: usize) -> Option<usize> {
    match &node.value {
        yaml::Value::Text(_) => {
            let range = &node.source.range;
            range.contains(&position).then_some(range.end)
        }
        _ => {
            let mut children = node.children().into_iter();
            children.find_map(|child| value_around(child, position))
        }
    }
}

/// Goes through both files at once. Lines that may not differ must match one by one.
fn rows(old: &Side, new: &Side) -> Result<Vec<Row>, ForbiddenChange> {
    let mut rows = vec![];
    let (mut before, mut after) = (0, 0);
    while before < old.lines.len() || after < new.lines.len() {
        let (free_before, free_after) = (old.end_of_free(before), new.end_of_free(after));
        if free_before > before || free_after > after {
            rows.extend(free_rows(old, before..free_before, new, after..free_after));
            (before, after) = (free_before, free_after);
            continue;
        }
        if old.lines.get(before) != new.lines.get(after) {
            return Err(ForbiddenChange);
        }
        rows.push(row(
            LineChange::Same,
            Some(old.line(before)),
            Some(new.line(after)),
        ));
        (before, after) = (before + 1, after + 1);
    }
    Ok(rows)
}

fn row(change: LineChange, before: Option<Line>, after: Option<Line>) -> Row {
    Row {
        change,
        before,
        after,
    }
}

/// Lines that may differ: equal ones side by side, and what is between them paired up.
fn free_rows(
    old: &Side,
    before: std::ops::Range<usize>,
    new: &Side,
    after: std::ops::Range<usize>,
) -> Vec<Row> {
    let mut rows = vec![];
    let (mut next_before, mut next_after) = (before.start, after.start);
    let equal = equal_lines(&old.lines[before.clone()], &new.lines[after.clone()]);
    let equal = equal
        .into_iter()
        .map(|(one, two)| (before.start + one, after.start + two));
    for (one, two) in equal.chain([(before.end, after.end)]) {
        rows.extend(paired_rows(old, next_before..one, new, next_after..two));
        if one < before.end {
            rows.push(row(
                LineChange::Same,
                Some(old.line(one)),
                Some(new.line(two)),
            ));
        }
        (next_before, next_after) = (one + 1, two + 1);
    }
    rows
}

/// Pairs the last lines first: a new `needs` stands above the `runs-on` that was there.
fn paired_rows(
    old: &Side,
    before: std::ops::Range<usize>,
    new: &Side,
    after: std::ops::Range<usize>,
) -> Vec<Row> {
    let pairs = before.len().min(after.len());
    let removed = before.start..before.end - pairs;
    let added = after.start..after.end - pairs;
    let changed = (removed.end..before.end).zip(added.end..after.end);
    let removed = removed.map(|line| row(LineChange::Removed, Some(old.line(line)), None));
    let added = added.map(|line| row(LineChange::Added, None, Some(new.line(line))));
    let changed = changed.map(|(one, two)| {
        row(
            LineChange::Changed,
            Some(old.line(one)),
            Some(new.line(two)),
        )
    });
    removed.chain(added).chain(changed).collect()
}

/// The longest series of lines that both have, as pairs of indexes.
fn equal_lines(old: &[&str], new: &[&str]) -> Vec<(usize, usize)> {
    if old.len() > MAX_COMPARED_LINES || new.len() > MAX_COMPARED_LINES {
        return vec![];
    }
    // `lengths[i][j]`: how many lines `old[i..]` and `new[j..]` can have in common.
    let mut lengths = vec![vec![0; new.len() + 1]; old.len() + 1];
    for i in (0..old.len()).rev() {
        for j in (0..new.len()).rev() {
            lengths[i][j] = if old[i] == new[j] {
                lengths[i + 1][j + 1] + 1
            } else {
                lengths[i + 1][j].max(lengths[i][j + 1])
            };
        }
    }
    let (mut i, mut j, mut pairs) = (0, 0, vec![]);
    while i < old.len() && j < new.len() {
        if old[i] == new[j] {
            pairs.push((i, j));
            (i, j) = (i + 1, j + 1);
        } else if lengths[i + 1][j] >= lengths[i][j + 1] {
            i += 1;
        } else {
            j += 1;
        }
    }
    pairs
}
