//! Cuts what arrives of a file into lines, however the chunks fall.

/// A step can print megabytes without a line break. Nobody reads the rest of such a line.
pub const MAX_LINE_BYTES: usize = 8 * 1024;

const BYTE_ORDER_MARK: &str = "\u{feff}";

/// Holds back an unfinished line, so neither a line nor a character is ever torn apart.
#[derive(Default)]
pub struct LineSplitter {
    unfinished: Vec<u8>,
    /// How many bytes of the unfinished line were too many to keep.
    left_out: usize,
}

impl LineSplitter {
    pub fn push(&mut self, bytes: &[u8]) -> Vec<String> {
        let mut lines = Vec::new();
        for part in bytes.split_inclusive(|byte| *byte == b'\n') {
            let (text, is_whole) = match part.split_last() {
                Some((b'\n', text)) => (text, true),
                _ => (part, false),
            };
            let room = MAX_LINE_BYTES - self.unfinished.len();
            let (kept, rest) = text.split_at(text.len().min(room));
            self.unfinished.extend_from_slice(kept);
            self.left_out += rest.len();
            if is_whole {
                lines.push(self.take());
            }
        }
        lines
    }

    /// The last line of a file, if nothing ended it.
    pub fn finish(&mut self) -> Option<String> {
        (!self.unfinished.is_empty()).then(|| self.take())
    }

    fn take(&mut self) -> String {
        let bytes = std::mem::take(&mut self.unfinished);
        let left_out = std::mem::take(&mut self.left_out);
        let text = String::from_utf8_lossy(&bytes);
        let text = text.trim_start_matches(BYTE_ORDER_MARK);
        let text = text.strip_suffix('\r').unwrap_or(text);
        if left_out == 0 {
            text.to_string()
        } else {
            format!("{text}… ({left_out} more bytes)")
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_line_comes_once_it_is_whole() {
        let mut lines = LineSplitter::default();

        assert_eq!(lines.push(b"one\ntw"), ["one"]);
        assert_eq!(lines.push(b"o\r\n\nthree"), ["two", ""]);
        assert_eq!(lines.finish().as_deref(), Some("three"));
        assert_eq!(lines.finish(), None);
    }

    #[test]
    fn a_character_may_arrive_in_pieces() {
        let text = "Prüfung ✓ 🎉\n";
        let mut lines = LineSplitter::default();

        let whole: Vec<String> = text.bytes().flat_map(|byte| lines.push(&[byte])).collect();

        assert_eq!(whole, ["Prüfung ✓ 🎉"]);
    }

    #[test]
    fn drops_the_byte_order_mark_and_keeps_going_after_broken_text() {
        let mut lines = LineSplitter::default();

        assert_eq!(
            lines.push(b"\xef\xbb\xbffirst\nb\xffd\nnext\n"),
            ["first", "b\u{fffd}d", "next"]
        );
    }

    #[test]
    fn a_very_long_line_is_cut_and_says_so() {
        let mut lines = LineSplitter::default();
        for _ in 0..3 {
            assert!(lines.push(&[b'x'; MAX_LINE_BYTES]).is_empty());
        }

        let line = lines.push(b"\nshort\n");

        assert!(line[0].starts_with("xxx"));
        assert!(line[0].ends_with(&format!("x… ({} more bytes)", 2 * MAX_LINE_BYTES)));
        assert_eq!(line[1], "short");
    }
}
