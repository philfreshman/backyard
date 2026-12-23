//! Reads YAML into a small tree that keeps every value as text, with line numbers.
//!
//! Text only, because a workflow's meaning must not depend on YAML's types: older YAML rules
//! read the key `on` as `true`, and a version such as `22.10` would become `22.1`.
//!
//! Refuses what GitHub refuses, even if it is valid YAML: a file that GitHub doesn't run must
//! never look fine.

use saphyr_parser::{Event, Parser, ScalarStyle, ScanError};
use std::collections::{HashMap, HashSet};

/// Deeper than any workflow GitHub accepts; keeps hostile files from exhausting the stack.
const MAX_DEPTH: usize = 100;
/// Counts aliases at their full size, so a few lines can't expand to gigabytes.
const MAX_NODES: usize = 100_000;
/// Copies the keys of another map in some YAML tools. GitHub takes it for an unknown key.
const MERGE_KEY: &str = "<<";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Node {
    /// Counted from 1.
    pub line: usize,
    pub value: Value,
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
        self.entries()
            .iter()
            .find(|(name, _)| name.text() == Some(key))
            .map(|(_, value)| value)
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

    fn children(&self) -> Vec<&Node> {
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
    for event in Parser::new_from_str(text) {
        let (event, span) = event.map_err(scan_error)?;
        tree.handle(event, span.start.line())?;
    }
    Ok(tree.root)
}

fn scan_error(error: ScanError) -> YamlError {
    YamlError {
        line: error.marker().line(),
        message: error.info().to_owned(),
    }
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

#[derive(Default)]
struct TreeBuilder {
    open: Vec<Open>,
    anchors: HashMap<usize, Node>,
    nodes: usize,
    has_document: bool,
    root: Option<Node>,
}

impl TreeBuilder {
    fn handle(&mut self, event: Event, line: usize) -> Result<(), YamlError> {
        match event {
            Event::DocumentStart(_) if self.has_document => Err(YamlError {
                line,
                message: "a second document starts here".into(),
            }),
            Event::DocumentStart(_) => {
                self.has_document = true;
                Ok(())
            }
            Event::Scalar(text, style, anchor, _) => {
                let is_null =
                    style == ScalarStyle::Plain && matches!(&*text, "~" | "null" | "Null" | "NULL");
                let text = if is_null { String::new() } else { text.into() };
                let node = Node {
                    line,
                    value: Value::Text(text),
                };
                self.count(1, 1, line)?;
                self.finish(node, anchor)
            }
            Event::SequenceStart(anchor, _) => self.start(Value::List(vec![]), anchor, line),
            Event::MappingStart(anchor, _) => self.start(Value::Map(vec![]), anchor, line),
            Event::SequenceEnd | Event::MappingEnd => {
                let done = self.open.pop().expect("the parser balances its events");
                self.finish(done.node, done.anchor)
            }
            Event::Alias(anchor) => {
                let node = self.anchors.get(&anchor).ok_or_else(|| YamlError {
                    line,
                    message: "an alias refers to itself".into(),
                })?;
                let (nodes, depth) = node.measure();
                let node = node.clone();
                self.count(nodes, depth, line)?;
                self.add(node)
            }
            _ => Ok(()),
        }
    }

    fn start(&mut self, value: Value, anchor: usize, line: usize) -> Result<(), YamlError> {
        self.count(1, 1, line)?;
        self.open.push(Open {
            node: Node { line, value },
            anchor,
            key: None,
            known_keys: HashSet::new(),
        });
        Ok(())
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
        const NO_ANCHOR: usize = 0;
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
