//! What may change in a job that the user ticked, whoever changed it: it may wait for `pick` as
//! well, and it may run where `pick` says or where it could run before.

use super::super::expression::{expressions, job_outputs, names, quoted_texts};
use super::super::jobs::{Job, Picks};
use super::super::yaml::{Node, Value};

/// What a condition on a matrix value needs. None of them can make up the name of a runner.
const HARMLESS_NAMES: [&str; 5] = ["contains", "startsWith", "endsWith", "true", "false"];
const MATRIX_VALUE: &str = "matrix.";

/// `picks` are the `pick` jobs of the new file.
pub fn may_become(old: &Job, new: &Job, picks: &Picks) -> bool {
    waits_only_for_pick_as_well(old, new, picks) && runs_where_it_may(old, new, picks)
}

fn waits_only_for_pick_as_well(old: &Job, new: &Job, picks: &Picks) -> bool {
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
    let is_pick =
        |need: &Node| !need.source.is_marked && need.text().is_some_and(|id| picks.contains(id));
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

fn runs_where_it_may(old: &Job, new: &Job, picks: &Picks) -> bool {
    let (old_runner, new_runner) = match (old.body.get("runs-on"), new.body.get("runs-on")) {
        (Some(old), Some(new)) => (old, new),
        (old, new) => return old.is_none() && new.is_none(),
    };
    if old_runner.means_the_same_as(new_runner) {
        return true;
    }
    let asks_pick = picks.are_asked_by(new)
        && !picks.are_asked_too_early_by(new)
        && !picks.are_asked_wrongly_by(new);
    let matrix = old
        .body
        .get("strategy")
        .and_then(|strategy| strategy.get("matrix"));
    let known = Known {
        texts: matrix
            .into_iter()
            .chain([old_runner])
            .flat_map(texts)
            .collect(),
        names: texts(old_runner)
            .into_iter()
            .flat_map(expressions)
            .flat_map(names)
            .collect(),
        picks,
    };
    asks_pick && texts(new_runner).into_iter().all(|text| known.has(text))
}

/// Every single value in a tree. No keys, as those don't name a runner.
fn texts(node: &Node) -> Vec<&str> {
    match &node.value {
        Value::Text(text) => vec![text],
        Value::List(items) => items.iter().flat_map(texts).collect(),
        Value::Map(entries) => entries.iter().flat_map(|(_, value)| texts(value)).collect(),
    }
}

/// What the name of a runner may be made of.
struct Known<'a> {
    /// The runners the job could ask for before.
    texts: Vec<&'a str>,
    /// What the old `runs-on` referred to.
    names: Vec<String>,
    picks: &'a Picks<'a>,
}

impl Known<'_> {
    fn has(&self, text: &str) -> bool {
        let expressions = expressions(text);
        let around = expressions.iter().fold(text.to_owned(), |rest, inside| {
            rest.replacen(&format!("${{{{{inside}}}}}"), "", 1)
        });
        self.has_text(around.trim())
            && expressions.iter().all(|expression| {
                quoted_texts(expression)
                    .iter()
                    .all(|text| self.has_text(text))
                    && names(expression).iter().all(|name| self.has_name(name))
            })
    }

    /// Also parts of them, as in `startsWith(matrix.os, 'ubuntu')`.
    fn has_text(&self, text: &str) -> bool {
        text.is_empty() || self.texts.iter().any(|known| known.contains(text))
    }

    fn has_name(&self, name: &str) -> bool {
        let is_same = |known: &str| known.eq_ignore_ascii_case(name);
        let is_answer = || {
            let asked = job_outputs(name);
            asked.iter().any(|(job, _)| self.picks.contains(job))
        };
        HARMLESS_NAMES.iter().any(|known| is_same(known))
            || self.names.iter().any(|known| is_same(known))
            || name.to_ascii_lowercase().starts_with(MATRIX_VALUE)
            || is_answer()
    }
}
