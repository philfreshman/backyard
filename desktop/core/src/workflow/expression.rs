//! Finds what the `${{ … }}` parts of a value refer to, such as `needs.pick.outputs.runner`.

const OPEN: &str = "${{";
const CLOSE: &str = "}}";

/// The expressions inside `${{ … }}`.
pub fn expressions(text: &str) -> Vec<&str> {
    text.split(OPEN)
        .skip(1)
        .filter_map(|part| part.split_once(CLOSE))
        .map(|(expression, _)| expression)
        .collect()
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
    references(expression, "needs")
        .into_iter()
        .filter_map(|path| match path.as_slice() {
            [job, outputs, output] if outputs.eq_ignore_ascii_case("outputs") => {
                Some((job.clone(), output.clone()))
            }
            _ => None,
        })
        .collect()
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
