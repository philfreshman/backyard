//! Lines and changes in a text, by position. Leaves everything else as it is.

use std::ops::Range;

/// YAML's older rules, which GitHub's reader follows, also end a line at each of these. Editors, Git
/// and this app's parser don't, or not at all of them, so a key can hide in what looks like a comment.
const UNSEEN_LINE_BREAKS: [char; 4] = ['\r', '\u{85}', '\u{2028}', '\u{2029}'];

/// Whether the text has other line breaks than the usual ones of Unix and Windows.
pub fn has_unseen_line_breaks(text: &str) -> bool {
    text.replace("\r\n", "").contains(UNSEEN_LINE_BREAKS)
}

/// Text to put in place of a part of the file. An empty part only adds text.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Edit {
    pub range: Range<usize>,
    pub text: String,
}

impl Edit {
    pub fn insert(at: usize, text: impl Into<String>) -> Self {
        Self::replace(at..at, text)
    }

    pub fn replace(range: Range<usize>, text: impl Into<String>) -> Self {
        Self {
            range,
            text: text.into(),
        }
    }
}

/// The text with all edits made. They must not overlap.
pub fn apply(text: &str, mut edits: Vec<Edit>) -> String {
    edits.sort_by_key(|edit| edit.range.start);
    let mut result = String::new();
    let mut done = 0;
    for edit in edits {
        result.push_str(&text[done..edit.range.start]);
        result.push_str(&edit.text);
        done = edit.range.end;
    }
    result.push_str(&text[done..]);
    result
}

/// Where the line around `position` starts.
pub fn line_start(text: &str, position: usize) -> usize {
    text[..position].rfind('\n').map_or(0, |end| end + 1)
}

/// Where the line around `position` ends, before its line ending.
pub fn line_end(text: &str, position: usize) -> usize {
    let end = text[position..]
        .find('\n')
        .map_or(text.len(), |end| position + end);
    let has_carriage_return = end > position && text[..end].ends_with('\r');
    end - usize::from(has_carriage_return)
}

/// The white space at the start of the line around `position`.
pub fn indent(text: &str, position: usize) -> &str {
    let line = &text[line_start(text, position)..];
    let end = line.find(|c| c != ' ').unwrap_or(line.len());
    &line[..end]
}

/// Whether only white space stands before `position` in its line.
pub fn starts_its_line(text: &str, position: usize) -> bool {
    line_start(text, position) + indent(text, position).len() == position
}

pub fn is_on_one_line(text: &str, range: &Range<usize>) -> bool {
    !text[range.clone()].contains('\n')
}
