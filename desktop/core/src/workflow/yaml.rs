//! Reads YAML into a small tree that keeps every value as text, with line numbers.
//!
//! Text only, because a workflow's meaning must not depend on YAML's types: older YAML rules
//! read the key `on` as `true`, and a version such as `22.10` would become `22.1`.
//!
//! Refuses what GitHub refuses, even if it is valid YAML: a file that GitHub doesn't run must
//! never look fine.

use saphyr_parser::{Event, Parser, ScalarStyle, ScanError, Span};
use std::collections::{HashMap, HashSet};
use std::ops::Range;

/// Deeper than any workflow GitHub accepts; keeps hostile files from exhausting the stack.
const MAX_DEPTH: usize = 100;
/// Counts aliases at their full size, so a few lines can't expand to gigabytes.
const MAX_NODES: usize = 100_000;
/// Copies the keys of another map in some YAML tools. GitHub takes it for an unknown key.
const MERGE_KEY: &str = "<<";
/// What the parser numbers a node without an anchor.
const NO_ANCHOR: usize = 0;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Node {
    /// Counted from 1.
    pub line: usize,
    pub value: Value,
    pub source: Source,
}

/// Where a node stands in the text, for those who want to change it there.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Source {
    /// In bytes. An indented list or map starts at its first entry and ends with its last one.
    pub range: Range<usize>,
    /// Written with brackets or braces.
    pub is_flow: bool,
    /// A single value that is a text for sure. Without quotes, `22` is a number and `true` isn't a text.
    pub is_quoted: bool,
    /// Has an anchor or a tag, or is an alias. Other parts of the file can then depend on this
    /// text, and the nodes inside an alias stand where its anchor is.
    pub is_marked: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Value {
    /// Any single value; empty for null.
    Text(String),
    List(Vec<Node>),
    Map(Vec<(Node, Node)>),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct YamlError {
    pub line: usize,
    pub message: String,
}

impl Node {
    /// The text of a single value; none for lists, maps and null.
    pub fn text(&self) -> Option<&str> {
        match &self.value {
            Value::Text(text) if !text.is_empty() => Some(text),
            _ => None,
        }
    }

    /// The value of `key`, if this is a map that has it.
    pub fn get(&self, key: &str) -> Option<&Node> {
        self.entry(key).map(|(_, value)| value)
    }

    /// Like [`Node::get`], with the key itself.
    pub fn entry(&self, key: &str) -> Option<(&Node, &Node)> {
        self.entries()
            .iter()
            .find(|(name, _)| name.text() == Some(key))
            .map(|(name, value)| (name, value))
    }

    /// The keys and values of a map; none for anything else.
    pub fn entries(&self) -> &[(Node, Node)] {
        match &self.value {
            Value::Map(entries) => entries,
            _ => &[],
        }
    }

    /// The items of a list. GitHub accepts a single value wherever it accepts a list of values.
    pub fn items(&self) -> &[Node] {
        match &self.value {
            Value::List(items) => items,
            Value::Text(text) if !text.is_empty() => std::slice::from_ref(self),
            _ => &[],
        }
    }

    pub fn is_empty(&self) -> bool {
        match &self.value {
            Value::Text(text) => text.is_empty(),
            Value::List(items) => items.is_empty(),
            Value::Map(entries) => entries.is_empty(),
        }
    }

    /// Whether both mean the same, wherever they stand in their files.
    pub fn means_the_same_as(&self, other: &Node) -> bool {
        match (&self.value, &other.value) {
            (Value::Text(one), Value::Text(two)) => one == two,
            (Value::List(one), Value::List(two)) => {
                one.len() == two.len() && one.iter().zip(two).all(|(a, b)| a.means_the_same_as(b))
            }
            (Value::Map(one), Value::Map(two)) => {
                one.len() == two.len()
                    && one.iter().zip(two).all(|((key_a, a), (key_b, b))| {
                        key_a.means_the_same_as(key_b) && a.means_the_same_as(b)
                    })
            }
            _ => false,
        }
    }

    pub fn children(&self) -> Vec<&Node> {
        match &self.value {
            Value::Text(_) => vec![],
            Value::List(items) => items.iter().collect(),
            Value::Map(entries) => entries.iter().flat_map(|(k, v)| [k, v]).collect(),
        }
    }

    /// How many nodes this tree has, and how deep it is.
    fn measure(&self) -> (usize, usize) {
        let (mut nodes, mut depth) = (1, 0);
        for child in self.children() {
            let (child_nodes, child_depth) = child.measure();
            nodes += child_nodes;
            depth = depth.max(child_depth);
        }
        (nodes, depth + 1)
    }
}

/// The file's only document; none if the file is empty.
pub fn parse(text: &str) -> Result<Option<Node>, YamlError> {
    let mut tree = TreeBuilder::default();
    let positions = Positions::of(text);
    for event in Parser::new_from_str(text) {
        let (event, span) = event.map_err(scan_error)?;
        let place = Place {
            line: span.start.line(),
            range: positions.byte_range(&span),
            opens_flow: positions.source(&span).trim_end().ends_with(['[', '{']),
        };
        tree.handle(event, place)?;
    }
    Ok(tree.root)
}

fn scan_error(error: ScanError) -> YamlError {
    YamlError {
        line: error.marker().line(),
        message: error.info().to_owned(),
    }
}

/// Turns the parser's positions, which count characters, into positions in the text.
struct Positions<'a> {
    text: &'a str,
    /// Where each character starts, and where the text ends.
    starts: Vec<usize>,
}

impl<'a> Positions<'a> {
    fn of(text: &'a str) -> Self {
        let starts = text.char_indices().map(|(start, _)| start);
        Self {
            text,
            starts: starts.chain([text.len()]).collect(),
        }
    }

    fn byte_range(&self, span: &Span) -> Range<usize> {
        let start = self.byte(span.start.index());
        // The parser counts spaces and comments behind quoted text and brackets as part of them.
        let end = closing_character(&self.text[start..]).map(|end| start + end);
        start..end.unwrap_or(start + self.source(span).trim_end().len())
    }

    fn source(&self, span: &Span) -> &'a str {
        let range = self.byte(span.start.index())..self.byte(span.end.index());
        self.text.get(range).unwrap_or_default()
    }

    fn byte(&self, character: usize) -> usize {
        self.starts
            .get(character)
            .copied()
            .unwrap_or(self.text.len())
    }
}

/// The length of quoted text or of a closing bracket, if `text` starts with one.
fn closing_character(text: &str) -> Option<usize> {
    let quote = match text.chars().next()? {
        ']' | '}' => return Some(1),
        quote @ ('\'' | '"') => quote,
        _ => return None,
    };
    let mut is_escaped = false;
    let mut rest = text.char_indices().skip(1).peekable();
    while let Some((index, c)) = rest.next() {
        if is_escaped {
            is_escaped = false;
        } else if quote == '"' && c == '\\' {
            is_escaped = true;
        } else if c == quote {
            // Two single quotes in a row stand for one.
            let is_doubled = quote == '\'' && rest.next_if(|(_, next)| *next == quote).is_some();
            if !is_doubled {
                return Some(index + 1);
            }
        }
    }
    None
}

/// Where an event of the parser stands.
struct Place {
    line: usize,
    range: Range<usize>,
    opens_flow: bool,
}

/// A list or map whose end hasn't been read yet.
struct Open {
    node: Node,
    anchor: usize,
    /// A map's key that is waiting for its value.
    key: Option<Node>,
    /// The keys of a map so far, in lower case.
    known_keys: HashSet<String>,
}

impl Open {
    /// Takes a map's next key, if GitHub accepts it there.
    fn set_key(&mut self, key: Node) -> Result<(), YamlError> {
        let refuse = |message: String| {
            Err(YamlError {
                line: key.line,
                message,
            })
        };
        let Value::Text(name) = &key.value else {
            return refuse("a key must be a single value".into());
        };
        if name == MERGE_KEY {
            return refuse(format!("GitHub doesn't support \"{MERGE_KEY}\""));
        }
        if !self.known_keys.insert(name.to_ascii_lowercase()) {
            return refuse(format!("\"{name}\" appears twice"));
        }
        self.key = Some(key);
        Ok(())
    }
}

fn scalar(text: &str, style: ScalarStyle, is_marked: bool, place: Place) -> Node {
    let is_plain = style == ScalarStyle::Plain;
    let is_null = is_plain && matches!(text, "~" | "null" | "Null" | "NULL");
    let text = if is_null { "" } else { text };
    Node {
        line: place.line,
        value: Value::Text(text.into()),
        source: Source {
            range: place.range,
            is_flow: false,
            is_quoted: !is_plain,
            is_marked,
        },
    }
}

#[derive(Default)]
struct TreeBuilder {
    open: Vec<Open>,
    anchors: HashMap<usize, Node>,
    nodes: usize,
    has_document: bool,
    root: Option<Node>,
}

impl TreeBuilder {
    fn handle(&mut self, event: Event, place: Place) -> Result<(), YamlError> {
        let line = place.line;
        match event {
            Event::DocumentStart(_) if self.has_document => Err(YamlError {
                line,
                message: "a second document starts here".into(),
            }),
            Event::DocumentStart(_) => {
                self.has_document = true;
                Ok(())
            }
            Event::Scalar(text, style, anchor, tag) => {
                let is_marked = anchor != NO_ANCHOR || tag.is_some();
                self.count(1, 1, line)?;
                self.finish(scalar(&text, style, is_marked, place), anchor)
            }
            Event::SequenceStart(anchor, tag) => {
                self.start(Value::List(vec![]), anchor, tag.is_some(), place)
            }
            Event::MappingStart(anchor, tag) => {
                self.start(Value::Map(vec![]), anchor, tag.is_some(), place)
            }
            Event::SequenceEnd | Event::MappingEnd => self.end(place),
            Event::Alias(anchor) => self.repeat(anchor, place),
            _ => Ok(()),
        }
    }

    fn start(
        &mut self,
        value: Value,
        anchor: usize,
        has_tag: bool,
        place: Place,
    ) -> Result<(), YamlError> {
        self.count(1, 1, place.line)?;
        self.open.push(Open {
            node: Node {
                line: place.line,
                value,
                source: Source {
                    range: place.range,
                    is_flow: place.opens_flow,
                    is_quoted: false,
                    is_marked: anchor != NO_ANCHOR || has_tag,
                },
            },
            anchor,
            key: None,
            known_keys: HashSet::new(),
        });
        Ok(())
    }

    /// Closes the list or map that was opened last.
    fn end(&mut self, place: Place) -> Result<(), YamlError> {
        let mut done = self.open.pop().expect("the parser balances its events");
        done.node.source.range.end = if done.node.source.is_flow {
            place.range.end
        } else {
            // The parser ends these where the next thing starts.
            let last = done
                .node
                .children()
                .last()
                .map(|last| last.source.range.end);
            last.unwrap_or(place.range.end)
        };
        self.finish(done.node, done.anchor)
    }

    /// Adds a copy of the node that an alias stands for.
    fn repeat(&mut self, anchor: usize, place: Place) -> Result<(), YamlError> {
        let node = self.anchors.get(&anchor).ok_or_else(|| YamlError {
            line: place.line,
            message: "an alias refers to itself".into(),
        })?;
        let (nodes, depth) = node.measure();
        let node = Node {
            source: Source {
                range: place.range,
                is_flow: false,
                is_quoted: node.source.is_quoted,
                is_marked: true,
            },
            ..node.clone()
        };
        self.count(nodes, depth, place.line)?;
        self.add(node)
    }

    fn count(&mut self, nodes: usize, depth: usize, line: usize) -> Result<(), YamlError> {
        self.nodes += nodes;
        if self.nodes > MAX_NODES || self.open.len() + depth > MAX_DEPTH {
            return Err(YamlError {
                line,
                message: "the file is nested too deeply or too large".into(),
            });
        }
        Ok(())
    }

    fn finish(&mut self, node: Node, anchor: usize) -> Result<(), YamlError> {
        if anchor != NO_ANCHOR {
            let (nodes, depth) = node.measure();
            self.count(nodes, depth, node.line)?;
            self.anchors.insert(anchor, node.clone());
        }
        self.add(node)
    }

    /// Puts a finished node into the list or map around it.
    fn add(&mut self, node: Node) -> Result<(), YamlError> {
        let Some(parent) = self.open.last_mut() else {
            self.root = Some(node);
            return Ok(());
        };
        match (&mut parent.node.value, parent.key.take()) {
            (Value::List(items), _) => items.push(node),
            (Value::Map(entries), Some(key)) => entries.push((key, node)),
            (Value::Map(_), None) => return parent.set_key(node),
            (Value::Text(_), _) => unreachable!("only lists and maps are opened"),
        }
        Ok(())
    }
}
