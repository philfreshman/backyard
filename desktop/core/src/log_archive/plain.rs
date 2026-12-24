//! What a line of a log says without colors and marks. The window shows the same text
//! (`src/log-text.ts`), so a search finds what the user sees. `test/support/log-lines.json` holds
//! both to it.

use regex::Regex;
use std::borrow::Cow;
use std::sync::LazyLock;

/// How the runner marks an error, wherever it comes from.
const ERROR_MARK: &str = "##[error]";
/// It ends a group and has nothing to show.
const GROUP_END_MARK: &str = "##[endgroup]";

/// The runner's marks, and the words that say the same.
const MARKS: [(&str, &str); 7] = [
    (ERROR_MARK, "Error: "),
    ("##[warning]", "Warning: "),
    ("##[notice]", "Notice: "),
    ("##[debug]", "Debug: "),
    ("##[command]", ""),
    ("##[group]", ""),
    ("##[section]", ""),
];

/// What only a terminal understands: colors, titles, links and movements.
static ESCAPES: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"\x1b\[[0-?]*[ -/]*[@-~]?|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?|\x1b[ -/]*[0-~]?")
        .expect("the pattern is part of the program")
});

pub fn is_error(line: &str) -> bool {
    line.starts_with(ERROR_MARK)
}

/// The text of a line, or `None` if the window doesn't show the line at all.
pub fn plain_text(line: &str) -> Option<Cow<'_, str>> {
    if line.starts_with(GROUP_END_MARK) {
        return None;
    }
    let marked = MARKS
        .iter()
        .find_map(|(mark, word)| Some((*word, line.strip_prefix(mark)?)));
    let (word, rest) = marked.unwrap_or(("", line));
    let text = without_controls(last_state(rest));
    Some(if word.is_empty() {
        text
    } else {
        Cow::Owned(format!("{word}{text}"))
    })
}

/// Progress is often printed over and over in the same line.
fn last_state(line: &str) -> &str {
    let mut states = line.rsplit('\r');
    states.find(|state| !state.is_empty()).unwrap_or_default()
}

fn without_controls(text: &str) -> Cow<'_, str> {
    let is_control = |byte: u8| byte.is_ascii_control() && byte != b'\t';
    if !text.bytes().any(is_control) {
        return Cow::Borrowed(text);
    }
    let text = ESCAPES.replace_all(text, "");
    let shown = text.chars().filter(|c| !c.is_ascii_control() || *c == '\t');
    Cow::Owned(shown.collect())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde::Deserialize;

    #[derive(Deserialize)]
    struct Example {
        line: String,
        plain: Option<String>,
    }

    #[test]
    fn reads_a_line_like_the_window_does() {
        let examples = include_str!("../../../test/support/log-lines.json");
        let examples: Vec<Example> = serde_json::from_str(examples).unwrap();

        for Example { line, plain } in examples {
            assert_eq!(plain_text(&line).as_deref(), plain.as_deref(), "{line:?}");
        }
    }
}
