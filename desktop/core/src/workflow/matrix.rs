//! The jobs that a matrix stands for, as GitHub works them out.

use super::evaluate::{is_ambiguous, number};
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
        self.values
            .retain(|(name, _)| !name.eq_ignore_ascii_case(key));
        self.values.push((key, value));
    }

    fn with(&self, key: &'a str, value: &'a Node) -> Self {
        let mut variant = self.clone();
        variant.set(key, value);
        variant
    }

    /// Whether it has all of these values. None if GitHub could see that differently.
    fn has<'b>(&self, values: impl Iterator<Item = &'b (&'b str, &'b Node)>) -> Option<bool> {
        let mut has_all = Some(true);
        for (key, value) in values {
            match self.get(key).and_then(|own| is_same(own, value)) {
                Some(true) => {}
                Some(false) => return Some(false),
                None => has_all = None,
            }
        }
        has_all
    }
}

/// For GitHub the number 22 isn't the text `'22'`, but it is the number 22.0.
fn is_same(one: &Node, two: &Node) -> Option<bool> {
    let (one_text, two_text) = match (&one.value, &two.value) {
        (Value::Text(one), Value::Text(two)) => (one, two),
        (Value::Text(_), _) | (_, Value::Text(_)) => return Some(false),
        _ => return None,
    };
    if one_text == two_text {
        let is_same_kind = one.source.is_quoted == two.source.is_quoted || !is_ambiguous(one_text);
        return is_same_kind.then_some(true);
    }
    let numbers = number(one_text).zip(number(two_text));
    let could_be_same = one_text.eq_ignore_ascii_case(two_text)
        || !(one_text.is_ascii() && two_text.is_ascii())
        || numbers.is_some_and(|(one, two)| one == two);
    (!could_be_same).then_some(false)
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
    let axes = axes(matrix)?;
    let mut variants = combinations(&axes)?;
    if let Some(excluded) = matrix.get("exclude") {
        for entry in list(excluded)? {
            variants = without(variants, entry)?;
        }
    }
    if let Some(included) = matrix.get("include") {
        include(&mut variants, &axes, list(included)?)?;
    }
    (!variants.is_empty() && variants.len() <= MAX_VARIANTS).then_some(variants)
}

/// A key of a matrix with all of its values, such as `os`.
type Axis<'a> = (&'a str, &'a [Node]);

fn axes(matrix: &Node) -> Option<Vec<Axis<'_>>> {
    let is_axis = |key: &str| key != "include" && key != "exclude";
    let mut axes = vec![];
    for (key, values) in matrix.entries() {
        let key = key.text()?;
        if is_axis(key) {
            axes.push((key, list(values)?));
        }
    }
    Some(axes)
}

/// Every value of each axis with every value of the others. None if these are too many.
fn combinations<'a>(axes: &[Axis<'a>]) -> Option<Vec<Variant<'a>>> {
    if axes.is_empty() {
        return Some(vec![]);
    }
    let mut variants = vec![Variant::default()];
    for (key, values) in axes {
        if variants.len() * values.len() > MAX_VARIANTS {
            return None;
        }
        variants = variants
            .iter()
            .flat_map(|variant| values.iter().map(move |value| variant.with(key, value)))
            .collect();
    }
    Some(variants)
}

/// The variants that don't have all values of the `excluded` entry.
fn without<'a>(variants: Vec<Variant<'a>>, excluded: &Node) -> Option<Vec<Variant<'a>>> {
    let values = pairs(excluded)?;
    let mut kept = vec![];
    for variant in variants {
        if !variant.has(values.iter())? {
            kept.push(variant);
        }
    }
    Some(kept)
}

/// An entry adds its values to every variant whose own values it doesn't change. If there is none,
/// it becomes a variant itself.
fn include<'a>(
    variants: &mut Vec<Variant<'a>>,
    axes: &[Axis<'_>],
    entries: &'a [Node],
) -> Option<()> {
    let from_axes = variants.len();
    for entry in entries {
        let values = pairs(entry)?;
        let is_axis = |key: &str| axes.iter().any(|(axis, _)| axis.eq_ignore_ascii_case(key));
        let mut is_added = false;
        for variant in &mut variants[..from_axes] {
            if variant.has(values.iter().filter(|(key, _)| is_axis(key)))? {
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

    #[test]
    fn an_included_variant_does_not_stand_for_a_matrix_that_is_unknown() {
        let values = ["1"; 17].join(", ");
        let too_many = format!("a: [{values}], b: [{values}]");
        for axes in ["os: a", &too_many] {
            let matrix = format!("{{ {axes}, include: [{{ os: b }}] }}");
            assert_eq!(variants_of(&matrix), None, "{matrix}");
        }
    }
}
