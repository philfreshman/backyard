//! The jobs that a matrix stands for, as GitHub works them out.

use super::expression::expressions;
use super::yaml::{Node, Value};

/// GitHub allows at most this many jobs per matrix.
const MAX_VARIANTS: usize = 256;

/// The matrix values of one job.
#[derive(Debug, Clone, Default)]
pub struct Variant<'a> {
    values: Vec<(&'a str, &'a Node)>,
}

impl<'a> Variant<'a> {
    pub fn get(&self, key: &str) -> Option<&'a Node> {
        let mut values = self.values.iter();
        values
            .find(|(name, _)| name.eq_ignore_ascii_case(key))
            .map(|(_, value)| *value)
    }

    fn set(&mut self, key: &'a str, value: &'a Node) {
        self.values.retain(|(name, _)| *name != key);
        self.values.push((key, value));
    }

    fn with(&self, key: &'a str, value: &'a Node) -> Self {
        let mut variant = self.clone();
        variant.set(key, value);
        variant
    }

    fn has(&self, key: &str, value: &Node) -> bool {
        self.get(key)
            .is_some_and(|own| own.means_the_same_as(value))
    }
}

/// Every variant of a job; a single one without values if it has no matrix. None if the file doesn't
/// say what they are.
pub fn variants(job: &Node) -> Option<Vec<Variant<'_>>> {
    let strategy = job.get("strategy");
    if strategy.is_some_and(|strategy| strategy.text().is_some()) {
        return None;
    }
    let Some(matrix) = strategy.and_then(|strategy| strategy.get("matrix")) else {
        return Some(vec![Variant::default()]);
    };
    if matrix.entries().is_empty() || has_expression(matrix) {
        return None;
    }
    let is_axis = |key: &str| key != "include" && key != "exclude";
    let mut axes = vec![];
    for (key, values) in matrix.entries() {
        let key = key.text()?;
        if is_axis(key) {
            axes.push((key, list(values)?));
        }
    }
    let mut variants = if axes.is_empty() {
        vec![]
    } else {
        vec![Variant::default()]
    };
    for (key, values) in &axes {
        if variants.len() * values.len() > MAX_VARIANTS {
            return None;
        }
        variants = variants
            .iter()
            .flat_map(|variant| values.iter().map(move |value| variant.with(key, value)))
            .collect();
    }
    if let Some(excluded) = matrix.get("exclude") {
        for entry in list(excluded)? {
            let values = pairs(entry)?;
            variants.retain(|variant| !values.iter().all(|(key, value)| variant.has(key, value)));
        }
    }
    if let Some(included) = matrix.get("include") {
        include(&mut variants, &axes, list(included)?)?;
    }
    (!variants.is_empty() && variants.len() <= MAX_VARIANTS).then_some(variants)
}

/// An entry adds its values to every variant whose own values it doesn't change. If there is none,
/// it becomes a variant itself.
fn include<'a>(
    variants: &mut Vec<Variant<'a>>,
    axes: &[(&str, &[Node])],
    entries: &'a [Node],
) -> Option<()> {
    let from_axes = variants.len();
    for entry in entries {
        let values = pairs(entry)?;
        let is_axis = |key: &str| axes.iter().any(|(axis, _)| axis.eq_ignore_ascii_case(key));
        let mut is_added = false;
        for variant in &mut variants[..from_axes] {
            let mut own = values.iter().filter(|(key, _)| is_axis(key));
            if own.all(|(key, value)| variant.has(key, value)) {
                values
                    .iter()
                    .for_each(|(key, value)| variant.set(key, value));
                is_added = true;
            }
        }
        if !is_added {
            variants.push(Variant { values });
        }
    }
    Some(())
}

fn list(node: &Node) -> Option<&[Node]> {
    match &node.value {
        Value::List(items) => Some(items),
        _ => None,
    }
}

fn pairs(entry: &Node) -> Option<Vec<(&str, &Node)>> {
    let entries = entry.entries();
    let pairs: Option<Vec<_>> = entries
        .iter()
        .map(|(key, value)| Some((key.text()?, value)))
        .collect();
    pairs.filter(|pairs| !pairs.is_empty())
}

fn has_expression(node: &Node) -> bool {
    node.text()
        .is_some_and(|text| !expressions(text).is_empty())
        || node.children().into_iter().any(has_expression)
}

#[cfg(test)]
mod tests {
    use super::super::yaml::parse;
    use super::*;

    /// Each variant as `key=value key=value`, in the order of the keys.
    fn variants_of(matrix: &str) -> Option<Vec<String>> {
        let job = parse(&format!("strategy:\n  matrix: {matrix}\n")).unwrap();
        let shown = |variant: &Variant| {
            let mut values: Vec<String> = variant
                .values
                .iter()
                .map(|(key, value)| format!("{key}={}", value.text().unwrap_or("?")))
                .collect();
            values.sort();
            values.join(" ")
        };
        Some(variants(&job.unwrap())?.iter().map(shown).collect())
    }

    #[test]
    fn combines_every_value_without_the_excluded_ones() {
        assert_eq!(
            variants_of("{ os: [a, b], v: [1, 2], exclude: [{ os: b, v: 1 }] }").unwrap(),
            ["os=a v=1", "os=a v=2", "os=b v=2"]
        );
    }

    /// The example in GitHub's documentation.
    #[test]
    fn includes_what_github_includes() {
        let matrix = "{ fruit: [apple, pear], animal: [cat, dog], include: [{ color: green }, { color: pink, animal: cat }, { fruit: apple, shape: circle }, { fruit: banana }, { fruit: banana, animal: cat }] }";
        assert_eq!(
            variants_of(matrix).unwrap(),
            [
                "animal=cat color=pink fruit=apple shape=circle",
                "animal=dog color=green fruit=apple shape=circle",
                "animal=cat color=pink fruit=pear",
                "animal=dog color=green fruit=pear",
                "fruit=banana",
                "animal=cat fruit=banana",
            ]
        );
        assert_eq!(
            variants_of("{ include: [{ os: a }, { os: b }] }").unwrap(),
            ["os=a", "os=b"]
        );
    }

    #[test]
    fn does_not_guess() {
        for matrix in [
            "${{ fromJSON(needs.a.outputs.matrix) }}",
            "{ os: \"${{ fromJSON(inputs.os) }}\" }",
            "{ os: [a], include: \"${{ fromJSON(inputs.os) }}\" }",
            "{ os: [a, \"${{ inputs.os }}\"] }",
            "{ os: a }",
            "{ os: [] }",
            "{}",
        ] {
            assert_eq!(variants_of(matrix), None, "{matrix}");
        }
    }
}
