//! The last lines of a log, within a limit for their number and their size.

use super::LogLine;
use std::collections::vec_deque::{Iter, VecDeque};

/// How many lines stay in memory. The oldest go first.
pub const MAX_KEPT_LINES: usize = 20_000;
pub const MAX_KEPT_BYTES: usize = 8 * 1024 * 1024;

#[derive(Default)]
pub struct KeptLines {
    lines: VecDeque<LogLine>,
    /// The number of the first line that is still here, counted from 0.
    first: u64,
    bytes: usize,
}

impl KeptLines {
    pub fn first(&self) -> u64 {
        self.first
    }

    pub fn len(&self) -> usize {
        self.lines.len()
    }

    pub fn is_empty(&self) -> bool {
        self.lines.is_empty()
    }

    pub fn bytes(&self) -> usize {
        self.bytes
    }

    pub fn iter(&self) -> Iter<'_, LogLine> {
        self.lines.iter()
    }

    /// Lines by their place among those that are here. `begin` and `end` may be too large.
    pub fn range(&self, begin: usize, end: usize) -> Iter<'_, LogLine> {
        let end = end.min(self.lines.len());
        self.lines.range(begin.min(end)..end)
    }

    pub(super) fn add(&mut self, line: LogLine) {
        self.bytes += line.text.len();
        self.lines.push_back(line);
        while self.lines.len() > MAX_KEPT_LINES || self.bytes > MAX_KEPT_BYTES {
            self.drop_oldest();
        }
    }

    pub(super) fn clear(&mut self) {
        *self = Self::default();
    }

    /// Leaves out the next `count` lines. The lines before them go as well, so that there is no gap.
    pub(super) fn skip(&mut self, count: u32) {
        *self = Self {
            first: self.first + self.lines.len() as u64 + u64::from(count),
            ..Self::default()
        };
    }

    pub(super) fn drop_oldest(&mut self) -> Option<LogLine> {
        let line = self.lines.pop_front()?;
        self.bytes -= line.text.len();
        self.first += 1;
        Some(line)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn add(lines: &mut KeptLines, text: String) {
        lines.add(LogLine { at: None, text });
    }

    #[test]
    fn forgets_the_oldest_of_too_many_lines() {
        let mut lines = KeptLines::default();
        for n in 0..MAX_KEPT_LINES + 10 {
            add(&mut lines, n.to_string());
        }

        assert_eq!((lines.first(), lines.len()), (10, MAX_KEPT_LINES));
        assert_eq!(lines.iter().next().unwrap().text, "10");
    }

    #[test]
    fn forgets_the_oldest_of_very_long_lines() {
        let mut lines = KeptLines::default();
        for _ in 0..10 {
            add(&mut lines, "x".repeat(MAX_KEPT_BYTES / 4));
        }

        assert_eq!((lines.first(), lines.len()), (6, 4));
    }
}
