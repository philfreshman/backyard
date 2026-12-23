//! What may change in a job that the user ticked, whoever changed it: it may wait for `pick` as
//! well, and it may run where `pick` says or where it could run before.

use super::super::jobs::{Job, Picks};
use super::super::yaml::{Node, Value};
use super::moves::moved_labels;

/// `picks` are the `pick` jobs of the new file.
pub fn waits_only_for_pick_as_well(old: &Job, new: &Job, picks: &Picks) -> bool {
    let is_map = |node: &Node| matches!(node.value, Value::Map(_));
    if new.body.get("needs").is_some_and(is_map) {
        return false;
    }
    let (old, new) = (needed_jobs(old), needed_jobs(new));
    let keeps_all = new.len() >= old.len()
        && old
            .iter()
            .zip(new)
            .all(|(old, new)| old.means_the_same_as(new));
    let is_known = |id: &str| old.iter().any(|old| old.text() == Some(id));
    let is_pick = |need: &Node| {
        !need.source.is_marked
            && picks
                .ids()
                .any(|id| need.text() == Some(id) && !is_known(id))
    };
    keeps_all
        && match &new[old.len()..] {
            [] => true,
            [added] => is_pick(added),
            _ => false,
        }
}

fn needed_jobs<'a>(job: &Job<'a>) -> &'a [Node] {
    job.body.get("needs").map(Node::items).unwrap_or_default()
}

/// `picks` are the `pick` jobs of the new file.
pub fn runs_where_it_may(old: &Job, new: &Job, picks: &Picks) -> bool {
    let is_same = match (old.body.get("runs-on"), new.body.get("runs-on")) {
        (Some(old), Some(new)) => old.means_the_same_as(new),
        (old, new) => old.is_none() && new.is_none(),
    };
    let moves = || moved_labels(old, new, picks).is_ok_and(|moved| !moved.is_empty());
    is_same || moves() && !picks.are_asked_too_early_by(new)
}
