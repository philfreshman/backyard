//! The `pick` job that a change adds, as in docs/getting-started.md.

use super::super::jobs::{Job, DEFAULT_PICK_ID};
use super::super::yaml::{self, Node};
use super::text::{self, Edit};
use super::File;

pub const RUNNER_OUTPUT: &str = "runner";
/// The only comment in the job.
const COMMENT: &str = "# lets the action prove which run is asking";
/// Its name if the file has another job with the usual one.
pub const OTHER_ID: &str = "pick-runner";
const DEFAULT_INDENT: usize = 2;

/// The name of an added job. None if both names are taken.
pub fn free_id(jobs: &[Job]) -> Option<&'static str> {
    let is_free = |id: &&str| !jobs.iter().any(|job| job.id.eq_ignore_ascii_case(id));
    [DEFAULT_PICK_ID, OTHER_ID].into_iter().find(is_free)
}

/// How deep the file indents what is inside something else.
struct Style {
    map: usize,
    /// Before the dash of a list; many files don't indent lists at all.
    list: usize,
}

impl Style {
    fn of(source: &str, jobs: &[Job]) -> Self {
        let width = |node: &Node| text::indent(source, node.source.range.start).len();
        let depth = |outer: usize, inner: &Node| width(inner).checked_sub(outer);
        let bodies = jobs.iter().filter(|job| !job.body.source.is_marked);
        let map = bodies.clone().find_map(|job| {
            let (key, _) = job.body.entries().first()?;
            depth(text::indent(source, job.start).len(), key).filter(|depth| *depth > 0)
        });
        let list = bodies.clone().find_map(|job| {
            let (key, steps) = job.body.entry("steps")?;
            let is_block = !steps.source.is_flow && !steps.source.is_marked;
            let first = steps.items().first().filter(|_| is_block)?;
            depth(width(key), first)
        });
        let map = map.unwrap_or(DEFAULT_INDENT);
        Self {
            map,
            list: list.unwrap_or(map),
        }
    }
}

/// Backyard's job, written for the given file. No line ending after the last line.
fn lines(source: &str, jobs: &[Job]) -> Vec<String> {
    let style = Style::of(source, jobs);
    let job = jobs
        .first()
        .map_or(DEFAULT_INDENT, |job| text::indent(source, job.start).len());
    let key = job + style.map;
    let value = key + style.map;
    let step = key + style.list;
    [
        (job, format!("{DEFAULT_PICK_ID}:")),
        (key, "runs-on: ubuntu-latest".into()),
        (key, "permissions:".into()),
        (value, format!("id-token: write {COMMENT}")),
        (key, "outputs:".into()),
        (
            value,
            format!("{RUNNER_OUTPUT}: ${{{{ steps.pick.outputs.runner }}}}"),
        ),
        (key, "steps:".into()),
        (step, "- id: pick".into()),
        (step, "  uses: philfreshman/backyard-ci@v1".into()),
    ]
    .into_iter()
    .map(|(indent, line)| " ".repeat(indent) + &line)
    .collect()
}

/// Whether an added job is exactly the one written here, word for word. Only its indentation and its
/// name can differ. `text` is the job in the file, from the line below its name on.
pub fn is_unchanged(body: &Node, text: &str) -> bool {
    let words = |line: &str| line.trim().to_owned();
    let is_text = |line: &String| !line.is_empty();
    let own_words: Vec<String> = lines("", &[])
        .iter()
        .skip(1)
        .map(|line| words(line))
        .collect();
    if has_mark(body) || !text.lines().map(words).filter(is_text).eq(own_words) {
        return false;
    }
    let own = format!("jobs:\n{}", lines("", &[]).join("\n"));
    let own = yaml::parse(&own).ok().flatten();
    own.as_ref()
        .and_then(|own| own.get("jobs")?.get(DEFAULT_PICK_ID))
        .is_some_and(|own| own.means_the_same_as(body))
}

/// Whether an anchor, an alias or a tag is anywhere in it.
fn has_mark(node: &Node) -> bool {
    node.source.is_marked || node.children().into_iter().any(has_mark)
}

/// Puts Backyard's job in front of the others. Directly below `jobs:`, so that a comment above the
/// first job stays with that job.
pub fn insert(file: &File) -> Edit {
    let end = text::line_end(file.text, file.jobs_key.source.range.end);
    let mut added: String = lines(file.text, &file.jobs)
        .iter()
        .flat_map(|line| [file.line_ending, line])
        .collect();
    let next_line = file.text[end..].lines().nth(1);
    if next_line.is_some_and(|line| !line.trim().is_empty()) {
        added.push_str(file.line_ending);
    }
    Edit::insert(end, added)
}
