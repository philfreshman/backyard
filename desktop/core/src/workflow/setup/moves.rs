//! Which runners a job gives up when it goes where `pick` says instead, for each variant of its
//! matrix.

use super::super::evaluate::{evaluate, Unsure, Value};
use super::super::expression::{expressions, only_reference, whole_expression};
use super::super::jobs::{Job, Picks};
use super::super::matrix::{variants, Variant};
use super::super::runs_on::is_standard_linux_label;
use super::super::yaml;

#[derive(Debug, PartialEq, Eq)]
enum Runner {
    /// Where `pick` says.
    Picked,
    /// One that has all of these labels.
    Labels(Vec<String>),
}

impl Runner {
    /// The label, if the user's machine can stand in for this runner.
    fn standard_linux(&self) -> Option<&str> {
        match self {
            Self::Labels(labels) => match labels.as_slice() {
                [label] if is_standard_linux_label(label) => Some(label),
                _ => None,
            },
            Self::Picked => None,
        }
    }
}

/// The labels of the variants that go where `pick` says after the change. The others must run where
/// they ran before, and only a standard Linux runner may be given up.
pub fn moved_labels(old: &Job, new: &Job, picks: &Picks) -> Result<Vec<String>, Unsure> {
    let mut moved: Vec<String> = vec![];
    for variant in known_variants(old) {
        let variant = variant.as_ref();
        let (before, after) = (runner(old, variant, picks)?, runner(new, variant, picks)?);
        match before.standard_linux() {
            _ if before == after => {}
            Some(label) if after == Runner::Picked => {
                if !moved.iter().any(|known| known == label) {
                    moved.push(label.to_owned());
                }
            }
            _ => return Err(Unsure),
        }
    }
    Ok(moved)
}

/// Whether some variant could go where `pick` says, and it is clear where all of them run now.
pub fn can_move(job: &Job, picks: &Picks) -> bool {
    let variants = known_variants(job);
    let runners = variants
        .iter()
        .map(|variant| runner(job, variant.as_ref(), picks));
    let runners: Result<Vec<Runner>, Unsure> = runners.collect();
    runners.is_ok_and(|all| all.iter().any(|runner| runner.standard_linux().is_some()))
}

/// One that is None stands for all of them, if the file doesn't say what they are. That only matters
/// for a runner that depends on them.
fn known_variants<'a>(job: &Job<'a>) -> Vec<Option<Variant<'a>>> {
    let known = variants(job.body);
    known.map_or(vec![None], |known| known.into_iter().map(Some).collect())
}

fn runner(job: &Job, variant: Option<&Variant>, picks: &Picks) -> Result<Runner, Unsure> {
    let runs_on = job.body.get("runs-on").ok_or(Unsure)?;
    let runs_on = match &runs_on.value {
        yaml::Value::Map(entries) => match (entries.len(), runs_on.get("labels")) {
            (1, Some(labels)) => labels,
            _ => return Err(Unsure),
        },
        _ => runs_on,
    };
    let look_up = |path: &str| look_up(path, variant, picks);
    let mut labels = vec![];
    for item in runs_on.items() {
        match value(item.text().ok_or(Unsure)?, &look_up)? {
            Value::Answer if runs_on.items().len() == 1 => return Ok(Runner::Picked),
            Value::Text(label) | Value::FromFile(label) if !label.is_empty() => labels.push(label),
            // A list in a list is nothing that GitHub knows.
            Value::Labels(several) if !matches!(runs_on.value, yaml::Value::List(_)) => {
                labels.extend(several)
            }
            _ => return Err(Unsure),
        }
    }
    (!labels.is_empty())
        .then_some(Runner::Labels(labels))
        .ok_or(Unsure)
}

/// The value of a text with expressions in it.
fn value(text: &str, look_up: &dyn Fn(&str) -> Result<Value, Unsure>) -> Result<Value, Unsure> {
    if text != text.trim() {
        return Err(Unsure);
    }
    if let Some(expression) = whole_expression(text) {
        return evaluate(expression, look_up);
    }
    let mut filled = text.to_owned();
    for expression in expressions(text) {
        let (Value::Text(value) | Value::FromFile(value)) = evaluate(expression, look_up)? else {
            return Err(Unsure);
        };
        filled = filled.replacen(&format!("${{{{{expression}}}}}"), &value, 1);
    }
    Ok(Value::Text(filled))
}

fn look_up(path: &str, variant: Option<&Variant>, picks: &Picks) -> Result<Value, Unsure> {
    if picks.answer_at(path) {
        return Ok(Value::Answer);
    }
    let path = only_reference(path, "matrix").ok_or(Unsure)?;
    let (key, rest) = path.split_first().ok_or(Unsure)?;
    let value = variant.ok_or(Unsure)?.get(key);
    let value = value.and_then(|value| rest.iter().try_fold(value, |value, key| value.get(key)));
    let Some(value) = value else {
        // GitHub takes a missing value for an empty text.
        return Ok(Value::FromFile(String::new()));
    };
    match &value.value {
        yaml::Value::Text(text) => Ok(Value::FromFile(text.clone())),
        yaml::Value::List(items) => {
            let labels = items.iter().map(|item| item.text().map(str::to_owned));
            Ok(Value::Labels(labels.collect::<Option<_>>().ok_or(Unsure)?))
        }
        yaml::Value::Map(_) => Err(Unsure),
    }
}
