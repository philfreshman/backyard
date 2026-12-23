//! Which runners a job's `runs-on` can mean, with the values of its matrix filled in.

use super::blockers::{Blocker, BlockerCode};
use super::expression::{
    expressions, job_outputs, only_reference, references, resulting_job_outputs, whole_expression,
};
use super::yaml::{Node, Value};

/// GitHub allows at most this many jobs per matrix.
const MAX_VARIANTS: usize = 256;
/// More than any real label has; keeps hostile files from filling in forever.
const MAX_PLACEHOLDERS: usize = 8;

/// One runner a `runs-on` can ask for.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Choice {
    /// A runner that has all of these labels.
    Labels(Vec<String>),
    /// A runner of a group, optionally with labels.
    Group { name: String, labels: Vec<String> },
    /// A matrix value inside a larger expression: a runner, or just something it compares.
    Mentioned(String),
}

/// Every runner the job can ask for; none if it has no `runs-on`.
pub fn choices(job: &Node) -> Vec<Choice> {
    let matrix = job
        .get("strategy")
        .and_then(|strategy| strategy.get("matrix"));
    job.get("runs-on")
        .filter(|runs_on| !runs_on.is_empty())
        .map(|runs_on| resolve(runs_on, matrix))
        .unwrap_or_default()
}

fn resolve(runs_on: &Node, matrix: Option<&Node>) -> Vec<Choice> {
    match &runs_on.value {
        Value::Text(text) => resolve_text(text, matrix),
        Value::List(labels) => match labels.as_slice() {
            [label] => resolve(label, matrix),
            _ => vec![Choice::Labels(texts(runs_on))],
        },
        Value::Map(_) => match (runs_on.get("group"), runs_on.get("labels")) {
            (None, Some(labels)) => resolve(labels, matrix),
            (group, labels) => vec![Choice::Group {
                name: group.and_then(Node::text).unwrap_or_default().to_owned(),
                labels: labels.map(texts).unwrap_or_default(),
            }],
        },
    }
}

fn texts(list: &Node) -> Vec<String> {
    let items = list.items().iter();
    items.filter_map(Node::text).map(str::to_owned).collect()
}

fn resolve_text(text: &str, matrix: Option<&Node>) -> Vec<Choice> {
    let values = whole_expression(text).and_then(|expression| matrix_values(expression, matrix));
    if let Some(values) = values {
        // Without the matrix: GitHub doesn't let a matrix refer to itself.
        return values.into_iter().flat_map(|v| resolve(v, None)).collect();
    }
    let mut choices: Vec<Choice> = fill_in(text, matrix)
        .into_iter()
        .map(|label| Choice::Labels(vec![label]))
        .collect();
    choices.extend(mentioned_values(text, matrix));
    choices
}

/// The values of a matrix entry such as `matrix.os`; none if the expression is anything else or
/// the file doesn't say what the values are.
fn matrix_values<'a>(expression: &str, matrix: Option<&'a Node>) -> Option<Vec<&'a Node>> {
    values_at(&only_reference(expression, "matrix")?, matrix?)
}

fn values_at<'a>(path: &[String], matrix: &'a Node) -> Option<Vec<&'a Node>> {
    let (key, rest) = path.split_first()?;
    let listed = matrix.get(key).map(Node::items).unwrap_or_default().iter();
    let included = matrix.get("include").map(Node::items).unwrap_or_default();
    let included = included.iter().filter_map(|entry| entry.get(key));
    let values: Vec<&Node> = listed
        .chain(included)
        .filter_map(|value| rest.iter().try_fold(value, |value, key| value.get(key)))
        .take(MAX_VARIANTS)
        .collect();
    (!values.is_empty()).then_some(values)
}

/// `ubuntu-${{ matrix.version }}` with every version filled in.
fn fill_in(text: &str, matrix: Option<&Node>) -> Vec<String> {
    let placeholders = expressions(text);
    if placeholders.len() > MAX_PLACEHOLDERS {
        return vec![text.to_owned()];
    }
    let fillable = placeholders.into_iter().find_map(|expression| {
        let values = matrix_values(expression, matrix)?;
        let values: Vec<&str> = values
            .into_iter()
            .filter_map(Node::text)
            // Leaves nothing to fill in again, so this always comes to an end.
            .filter(|value| expressions(value).is_empty())
            .collect();
        (!values.is_empty()).then_some((expression, values))
    });
    let Some((expression, values)) = fillable else {
        return vec![text.to_owned()];
    };
    let placeholder = format!("${{{{{expression}}}}}");
    values
        .into_iter()
        .flat_map(|value| fill_in(&text.replacen(&placeholder, value, 1), matrix))
        .take(MAX_VARIANTS)
        .collect()
}

fn mentioned_values(text: &str, matrix: Option<&Node>) -> Vec<Choice> {
    let Some(matrix) = matrix else {
        return vec![];
    };
    expressions(text)
        .into_iter()
        .flat_map(|expression| references(expression, "matrix"))
        .filter_map(|path| values_at(&path, matrix))
        .flatten()
        .filter_map(Node::text)
        .map(|value| Choice::Mentioned(value.to_owned()))
        .collect()
}

impl Choice {
    fn labels(&self) -> &[String] {
        match self {
            Choice::Labels(labels) | Choice::Group { labels, .. } => labels,
            Choice::Mentioned(_) => &[],
        }
    }

    /// The outputs of other jobs that can be its label.
    pub fn asked_outputs(&self) -> Vec<(String, String)> {
        let labels = self.labels().iter();
        labels
            .flat_map(|label| expressions(label))
            .flat_map(resulting_job_outputs)
            .collect()
    }

    /// The outputs of other jobs it names without a complete `${{ … }}` around them.
    pub fn outputs_outside_braces(&self) -> Vec<(String, String)> {
        let labels = self.labels().iter();
        labels
            .filter(|label| expressions(label).is_empty())
            .flat_map(|label| job_outputs(label))
            .collect()
    }

    /// Whether it asks for something besides what the other job answers. Backyard's runners have
    /// one label and no group, so such a job would wait forever.
    pub fn asks_for_more_than_an_output(&self) -> bool {
        match self {
            Choice::Labels(labels) => match labels.as_slice() {
                [label] => whole_expression(label).is_none(),
                _ => true,
            },
            Choice::Group { .. } => true,
            Choice::Mentioned(_) => false,
        }
    }

    /// The kind of runner that the user's machine can stand in for.
    pub fn is_standard_linux(&self) -> bool {
        matches!(self, Choice::Labels(_)) && self.blocker().is_none()
    }

    /// Why a job on this runner can't move to the user's machine.
    pub fn blocker(&self) -> Option<Blocker> {
        let (code, detail) = match self {
            Choice::Labels(labels) => match labels.as_slice() {
                [label] => (label_blocker(label)?, label.clone()),
                _ => (BlockerCode::SpecialRunner, labels.join(", ")),
            },
            Choice::Group { name, .. } => (BlockerCode::SpecialRunner, name.clone()),
            Choice::Mentioned(value) => (other_system(value)?, value.clone()),
        };
        Some(Blocker::new(code, detail))
    }
}

pub fn outputs_in(text: &str) -> Vec<(String, String)> {
    expressions(text)
        .into_iter()
        .flat_map(job_outputs)
        .collect()
}

fn label_blocker(label: &str) -> Option<BlockerCode> {
    if !expressions(label).is_empty() {
        return Some(BlockerCode::UnknownRunner);
    }
    if is_standard_linux_label(label) {
        return None;
    }
    Some(other_system(label).unwrap_or(BlockerCode::SpecialRunner))
}

fn other_system(label: &str) -> Option<BlockerCode> {
    let label = label.to_ascii_lowercase();
    if label.starts_with("macos") {
        Some(BlockerCode::Macos)
    } else if label.starts_with("windows") {
        Some(BlockerCode::Windows)
    } else {
        None
    }
}

/// `ubuntu-latest` or `ubuntu-<version>`. Others, such as `ubuntu-24.04-arm`, are different
/// machines, and `pick` would send the job to `ubuntu-latest` whenever the user is offline.
pub fn is_standard_linux_label(label: &str) -> bool {
    let label = label.to_ascii_lowercase();
    let Some(version) = label.strip_prefix("ubuntu-") else {
        return false;
    };
    version == "latest"
        || version.split_once('.').is_some_and(|(year, month)| {
            [year, month]
                .iter()
                .all(|part| !part.is_empty() && part.bytes().all(|b| b.is_ascii_digit()))
        })
}
