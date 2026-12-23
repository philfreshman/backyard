//! Compares a workflow before and after its setup, and makes sure that only what may change did.
//!
//! Knows nothing about how the change was made, so it can judge one from anywhere. It says nothing
//! about whether the new file works: that is what `check_workflow` is for.

use super::super::jobs::{Job, Picks};
use super::super::read;
use super::super::yaml::{self, Node};
use super::rule::{BrokenRule, RuleCode};
use super::{pick_job, text, ticked_job};
use serde::Serialize;
use std::ops::RangeInclusive;

/// The parts of a ticked job that may change.
const CHANGEABLE_KEYS: [&str; 2] = [NEEDS, "runs-on"];
const NEEDS: &str = "needs";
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

/// Both files side by side, if `after` only adds Backyard's `pick` job and changes `needs` and
/// `runs-on` of the ticked `jobs`. Those may only get a `pick` job as another job to wait for, and
/// run where it says or where they ran before. Everything else must be the same to the letter,
/// comments and order included.
pub fn compare_setup(before: &str, after: &str, jobs: &[String]) -> Result<Vec<Row>, BrokenRule> {
    let of_file = |code| BrokenRule::of_file(code);
    if text::has_unseen_line_breaks(before) || text::has_unseen_line_breaks(after) {
        return Err(of_file(RuleCode::HiddenLineBreak));
    }
    let old_tree = read(before).map_err(|_| of_file(RuleCode::NotAWorkflow))?;
    let new_tree = read(after).map_err(|_| of_file(RuleCode::NotAWorkflow))?;
    let old_jobs = Job::all_of(&old_tree);
    let new_jobs = Job::all_of(&new_tree);
    let added = added_job(after, &old_jobs, &new_jobs)?;

    means_the_same_outside_jobs(&old_tree, &new_tree)?;
    let picks = Picks::of(&new_jobs);
    for old in &old_jobs {
        let same_job = new_jobs.iter().find(|new| new.id == old.id);
        let new = same_job.ok_or(of_file(RuleCode::JobsChanged))?;
        may_become(old, new, &picks, super::is_listed(jobs, old))?;
    }
    let old = Side::new(before, &old_jobs, jobs)?;
    let mut new = Side::new(after, &new_jobs, jobs)?;
    if old.comments != new.comments {
        return Err(of_file(RuleCode::CommentsChanged));
    }
    if before.ends_with('\n') != after.ends_with('\n') {
        return Err(BrokenRule::at_line(new.lines.len()));
    }
    if let Some(job) = added {
        new.free_job(job, old.fixed_lines());
    }
    rows(&old, &new)
}

/// The job that is only in the new file. It must be the one Backyard adds, and there can't be
/// another one yet. All others must be the same, in the same order.
fn added_job<'a, 'b>(
    text: &str,
    old: &[Job],
    new: &'b [Job<'a>],
) -> Result<Option<&'b Job<'a>>, BrokenRule> {
    let is_new = |job: &&Job| !old.iter().any(|old| old.id == job.id);
    let (added, kept): (Vec<&Job>, Vec<&Job>) = new.iter().partition(is_new);
    let is_same_order = old
        .iter()
        .map(|job| job.id)
        .eq(kept.iter().map(|job| job.id));
    let refuse = |code| Err(BrokenRule::of_file(code));
    match added.as_slice() {
        _ if !is_same_order => refuse(RuleCode::JobsChanged),
        [] => Ok(None),
        [job] if Picks::of(old).is_empty() => {
            let has_name = pick_job::free_id(old) == Some(job.id);
            if !has_name || !pick_job::is_unchanged(job, text_of(text, job)) {
                refuse(RuleCode::PickJobChanged)
            } else if new.first().is_none_or(|first| first.id != job.id) {
                refuse(RuleCode::PickNotFirst)
            } else {
                Ok(Some(job))
            }
        }
        _ => refuse(RuleCode::JobsChanged),
    }
}

/// The lines of the job, from its name on.
fn text_of<'a>(text: &'a str, job: &Job) -> &'a str {
    let start = text::line_start(text, job.start);
    &text[start..text::line_end(text, job.body.source.range.end)]
}

fn means_the_same_outside_jobs(old: &Node, new: &Node) -> Result<(), BrokenRule> {
    let is_same = same_entries(old.entries(), new.entries(), |key, old, new| {
        key == "jobs" || old.means_the_same_as(new)
    });
    let changed = BrokenRule::of_file(RuleCode::OutsideJobsChanged);
    is_same.then_some(()).ok_or(changed)
}

/// Compares what a job means before and after. Only a ticked one may change.
fn may_become(old: &Job, new: &Job, picks: &Picks, is_ticked: bool) -> Result<(), BrokenRule> {
    let broken = |code| Err(BrokenRule::of_job(code, old.id));
    if !is_ticked {
        return match old.body.means_the_same_as(new.body) {
            true => Ok(()),
            false => broken(RuleCode::OtherJobChanged),
        };
    }
    if !job_means_the_same(old.body, new.body) {
        return broken(RuleCode::TooMuchChanged);
    }
    if !ticked_job::waits_only_for_pick_as_well(old, new, picks) {
        return broken(RuleCode::NeedsChanged);
    }
    if !ticked_job::runs_where_it_may(old, new, picks) {
        return broken(RuleCode::RunnerChanged);
    }
    Ok(())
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

/// Compares a ticked job without the parts that [`ticked_job`] judges. Only `needs` can be new.
fn job_means_the_same(old: &Node, new: &Node) -> bool {
    let waits = old.get(NEEDS).is_some();
    let kept: Vec<(Node, Node)> = new
        .entries()
        .iter()
        .filter(|(key, _)| waits || key.text() != Some(NEEDS))
        .cloned()
        .collect();
    same_entries(old.entries(), &kept, |key, old, new| {
        CHANGEABLE_KEYS.contains(&key) || old.means_the_same_as(new)
    })
}

/// One of the two files, with the lines that may differ from the other one.
struct Side<'a> {
    /// With their line endings.
    lines: Vec<&'a str>,
    /// Whether each line may differ.
    is_free: Vec<bool>,
    /// The comments in those lines, with the job and the key they belong to. They must stay.
    comments: Vec<(&'a str, &'static str, &'a str)>,
}

impl<'a> Side<'a> {
    /// Refuses a ticked job that shares text or lines with other parts of the file.
    fn new(text: &'a str, jobs: &[Job<'a>], ticked: &[String]) -> Result<Self, BrokenRule> {
        let lines: Vec<&str> = text.split_inclusive('\n').collect();
        let mut side = Self {
            is_free: vec![false; lines.len()],
            lines,
            comments: vec![],
        };
        for job in jobs.iter().filter(|job| super::is_listed(ticked, job)) {
            let shared = || Err(BrokenRule::of_job(RuleCode::SharedText, job.id));
            if job.body.source.is_marked || job.body.source.is_flow {
                return shared();
            }
            for name in CHANGEABLE_KEYS {
                let Some((key, value)) = job.body.entry(name) else {
                    continue;
                };
                let start = key.source.range.start;
                if value.source.is_marked || !text::starts_its_line(text, start) {
                    return shared();
                }
                let end = text::line_end(text, value.source.range.end.max(key.source.range.end));
                side.free(lines_of(text, start, end));
                let comments = comments(text, start, end, value).into_iter();
                side.comments
                    .extend(comments.map(|comment| (job.id, name, comment)));
            }
        }
        Ok(side)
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
        if let Some(value) = value_around(text, node, hash) {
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
fn value_around(text: &str, node: &Node, position: usize) -> Option<usize> {
    match &node.value {
        yaml::Value::Text(_) => {
            let mut range = node.source.range.clone();
            // A text over several lines starts below its sign, which can have a comment behind it.
            if text[range.start..].starts_with(['|', '>']) {
                range.start = text::line_end(text, range.start);
            }
            range.contains(&position).then_some(range.end)
        }
        _ => {
            let mut children = node.children().into_iter();
            children.find_map(|child| value_around(text, child, position))
        }
    }
}

/// Goes through both files at once. Lines that may not differ must match one by one.
fn rows(old: &Side, new: &Side) -> Result<Vec<Row>, BrokenRule> {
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
            return Err(BrokenRule::at_line(after + 1));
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
