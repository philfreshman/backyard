//! Finds what the `${{ … }}` parts of a value refer to, such as `needs.pick.outputs.runner`.

const OPEN: &str = "${{";
const CLOSE: &str = "}}";
/// After one of these, a value is only looked at.
const LOOKS_AT_NEXT: [&str; 5] = ["==", "!=", "<", ">", "!"];
/// Before one of these, a value is only looked at. `a && b` gives `b`, or something empty.
const LOOKS_AT_PREVIOUS: [&str; 5] = ["==", "!=", "<", ">", "&&"];

/// The expressions inside `${{ … }}`.
pub fn expressions(text: &str) -> Vec<&str> {
    let mut found = vec![];
    let mut rest = text;
    while let Some((_, after_open)) = rest.split_once(OPEN) {
        let Some(end) = find_close(after_open) else {
            break;
        };
        found.push(&after_open[..end]);
        rest = &after_open[end + CLOSE.len()..];
    }
    found
}

/// Where the expression ends. Quoted text can have braces of its own, such as JSON.
fn find_close(text: &str) -> Option<usize> {
    let mut is_quoted = false;
    text.char_indices().find_map(|(index, c)| {
        is_quoted ^= c == '\'';
        (!is_quoted && text[index..].starts_with(CLOSE)).then_some(index)
    })
}

/// The expression, if the text is nothing but one `${{ … }}`.
pub fn whole_expression(text: &str) -> Option<&str> {
    let expression = text.trim().strip_prefix(OPEN)?.strip_suffix(CLOSE)?;
    (!expression.contains(OPEN)).then_some(expression)
}

/// Every path in `expression` that starts with `context`, split at its dots:
/// `needs.pick.outputs.runner` and `needs['pick'].outputs.runner` both give
/// `["pick", "outputs", "runner"]` for `needs`.
pub fn references(expression: &str, context: &str) -> Vec<Vec<String>> {
    with_dots_only(expression)
        .split(|c| !is_path_character(c))
        .filter_map(|path| path_in(path, context))
        .collect()
}

/// The path, if the expression is nothing but one that starts with `context`.
pub fn only_reference(expression: &str, context: &str) -> Option<Vec<String>> {
    let expression = with_dots_only(expression);
    let path = expression.trim();
    path.chars()
        .all(is_path_character)
        .then(|| path_in(path, context))?
}

/// Everything the expression names: functions, words such as `true`, and paths such as `matrix.os`.
pub fn names(expression: &str) -> Vec<String> {
    with_dots_only(expression)
        .split(|c| !is_path_character(c))
        .filter(|name| !name.is_empty())
        .map(str::to_owned)
        .collect()
}

/// The quoted texts in the expression, without those that are part of a path, as in `a['b']`.
pub fn quoted_texts(expression: &str) -> Vec<&str> {
    let parts: Vec<&str> = expression.split('\'').collect();
    // Every second part is inside quotes.
    let pairs = parts.chunks(2);
    pairs
        .filter(|pair| !pair[0].trim_end().ends_with('['))
        .filter_map(|pair| pair.get(1).copied())
        .collect()
}

/// Whether the expression looks at every job in `needs` instead of naming one: `needs.*.result`,
/// `toJSON(needs)` or `needs[matrix.job]`.
pub fn uses_all_needs(expression: &str) -> bool {
    with_dots_only(expression)
        .split(|c| !is_path_character(c))
        .map(str::to_ascii_lowercase)
        .any(|path| path == "needs" || path.starts_with("needs.*"))
}

fn is_path_character(c: char) -> bool {
    c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.' | '*')
}

fn path_in(path: &str, context: &str) -> Option<Vec<String>> {
    let (start, rest) = path.split_once('.')?;
    start
        .eq_ignore_ascii_case(context)
        .then(|| rest.split('.').map(str::to_owned).collect())
}

/// The jobs and outputs (`needs.<job>.outputs.<output>`) an expression uses.
pub fn job_outputs(expression: &str) -> Vec<(String, String)> {
    let paths = references(expression, "needs");
    paths.iter().filter_map(|path| job_output(path)).collect()
}

/// Like [`job_outputs`], without those the expression only looks at: in `a && b || c`, the result
/// is never `a`.
pub fn resulting_job_outputs(expression: &str) -> Vec<(String, String)> {
    let expression = with_dots_only(expression);
    let mut outputs = vec![];
    let mut start = 0;
    for path in expression.split(|c| !is_path_character(c)) {
        let end = start + path.len();
        let (before, after) = (&expression[..start], &expression[end..]);
        if !is_only_looked_at(before, after) {
            outputs.extend(path_in(path, "needs").and_then(|path| job_output(&path)));
        }
        start = end + after.chars().next().map_or(0, char::len_utf8);
    }
    outputs
}

fn is_only_looked_at(before: &str, after: &str) -> bool {
    let (before, after) = (before.trim_end(), after.trim_start());
    LOOKS_AT_NEXT.iter().any(|sign| before.ends_with(sign))
        || LOOKS_AT_PREVIOUS.iter().any(|sign| after.starts_with(sign))
}

fn job_output(path: &[String]) -> Option<(String, String)> {
    match path {
        [job, outputs, output] if outputs.eq_ignore_ascii_case("outputs") => {
            Some((job.clone(), output.clone()))
        }
        _ => None,
    }
}

/// Rewrites `a['b']` as `a.b`, and drops the content of every other quoted text.
fn with_dots_only(expression: &str) -> String {
    let mut result = String::new();
    let mut is_in_brackets = false;
    // Every second part is inside quotes.
    for (index, part) in expression.split('\'').enumerate() {
        let is_quoted = index % 2 == 1;
        if !is_quoted {
            let after_bracket = part.trim_start().strip_prefix(']');
            result.push_str(after_bracket.filter(|_| is_in_brackets).unwrap_or(part));
            is_in_brackets = false;
        } else if result.trim_end().ends_with('[') {
            result.truncate(result.trim_end().len() - 1);
            result.push('.');
            result.push_str(part);
            is_in_brackets = true;
        } else {
            result.push(' ');
        }
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    fn outputs(expression: &str) -> Vec<(String, String)> {
        job_outputs(expression)
    }

    fn output(job: &str, name: &str) -> (String, String) {
        (job.into(), name.into())
    }

    #[test]
    fn finds_outputs_in_every_notation() {
        for expression in [
            " needs.pick.outputs.runner ",
            "needs['pick'].outputs['runner']",
            "needs[ 'pick' ].outputs.runner",
            "needs.pick.outputs.runner || 'ubuntu-latest'",
            "matrix.os == 'ubuntu-latest' && needs.pick.outputs.runner || matrix.os",
            "fromJSON(needs.pick.outputs.runner)",
        ] {
            assert_eq!(
                outputs(expression),
                vec![output("pick", "runner")],
                "{expression}"
            );
        }
    }

    #[test]
    fn ignores_other_contexts_and_quoted_text() {
        assert_eq!(outputs("my_needs.pick.outputs.runner"), vec![]);
        assert_eq!(outputs("'needs.pick.outputs.runner'"), vec![]);
        assert_eq!(outputs("needs.pick.result"), vec![]);
    }

    #[test]
    fn tells_a_single_reference_from_a_larger_expression() {
        let os = Some(vec!["os".to_owned()]);
        assert_eq!(only_reference(" matrix.os ", "matrix"), os);
        assert_eq!(only_reference("matrix['os']", "matrix"), os);
        assert_eq!(only_reference("matrix.os || 'x'", "matrix"), None);
        assert_eq!(only_reference("github.ref", "matrix"), None);
    }

    #[test]
    fn takes_expressions_out_of_a_text() {
        assert_eq!(expressions("a-${{ b }}-${{c}}"), vec![" b ", "c"]);
        assert_eq!(expressions("plain"), Vec::<&str>::new());
    }
}
