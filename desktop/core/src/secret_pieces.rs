//! Finds a secret that the app knows when only a part of it is in a text, or when it is written in
//! another way: cut off, broken into lines, or with some characters escaped.

use std::collections::HashMap;
use std::ops::Range;

/// Long enough that other text doesn't have it by chance.
const LENGTH: usize = 12;
/// Only every fourth piece of a secret is kept, as a runner's credential has thousands of
/// characters. So any fifteen in a row are found, and at most three stay at each end.
const STEP: usize = 4;

type Piece = [u8; LENGTH];

/// The pieces of the known secrets, made of letters and digits only: what stands between those
/// depends on how a secret is written.
#[derive(Default)]
pub struct SecretPieces {
    /// In how many places each one is, because two credentials can begin the same way.
    counts: HashMap<Piece, usize>,
}

impl SecretPieces {
    pub fn add(&mut self, secret: &str) {
        for piece in pieces_of(secret) {
            *self.counts.entry(piece).or_default() += 1;
        }
    }

    pub fn forget(&mut self, secret: &str) {
        for piece in pieces_of(secret) {
            if let Some(count) = self.counts.get_mut(&piece) {
                *count -= 1;
                if *count == 0 {
                    self.counts.remove(&piece);
                }
            }
        }
    }

    /// Writes what `replacement` makes of it for each part of `text` that is a part of a secret.
    pub fn hide(&self, text: &str, replacement: impl Fn(&str) -> String) -> String {
        let mut shown = String::with_capacity(text.len());
        let mut shown_until = 0;
        for hidden in self.found_in(text) {
            shown.push_str(&text[shown_until..hidden.start]);
            shown.push_str(&replacement(&text[hidden.clone()]));
            shown_until = hidden.end;
        }
        shown.push_str(&text[shown_until..]);
        shown
    }

    /// Where parts of secrets are. Those that touch or overlap are one.
    fn found_in(&self, text: &str) -> Vec<Range<usize>> {
        let mut found: Vec<Range<usize>> = Vec::new();
        for_each_piece(text, |piece, place| {
            if !self.counts.contains_key(piece) {
                return;
            }
            match found.last_mut().filter(|last| place.start < last.end) {
                Some(last) => last.end = place.end,
                None => found.push(place),
            }
        });
        found
    }
}

fn pieces_of(secret: &str) -> Vec<Piece> {
    let mut pieces = Vec::new();
    for_each_piece(secret, |piece, _| pieces.push(*piece));
    pieces.into_iter().step_by(STEP).collect()
}

/// Goes through every piece of `text` and where it is: its ASCII letters and digits, without those of an
/// escaped character such as `%2B` or `\n`. It holds only one piece at a time, since a log of a job can have 24 MB.
fn for_each_piece(text: &str, mut on_piece: impl FnMut(&Piece, Range<usize>)) {
    let bytes = text.as_bytes();
    let (mut piece, mut places) = ([0; LENGTH], [0; LENGTH]);
    let mut count = 0;
    let mut at = 0;
    while at < bytes.len() {
        let escaped = length_of_escape(&bytes[at..]);
        if escaped == 0 && bytes[at].is_ascii_alphanumeric() {
            piece.copy_within(1.., 0);
            places.copy_within(1.., 0);
            (piece[LENGTH - 1], places[LENGTH - 1]) = (bytes[at], at);
            count += 1;
            if count >= LENGTH {
                on_piece(&piece, places[0]..at + 1);
            }
        }
        at += escaped.max(1);
    }
}

/// Zero if `text` doesn't begin with an escaped character.
fn length_of_escape(text: &[u8]) -> usize {
    match text {
        [b'%', code @ ..] if begins_with_hex(code, 2) => 3,
        [b'\\', b'u', code @ ..] if begins_with_hex(code, 4) => 6,
        [b'\\', letter, ..] if letter.is_ascii_alphabetic() => 2,
        _ => 0,
    }
}

fn begins_with_hex(text: &[u8], digits: usize) -> bool {
    text.get(..digits)
        .is_some_and(|code| code.iter().all(u8::is_ascii_hexdigit))
}

#[cfg(test)]
mod tests {
    use super::*;

    const SECRET: &str = "correct-horse/batteries+pin";

    fn hide(pieces: &SecretPieces, text: &str) -> String {
        pieces.hide(text, |_| "[hidden]".into())
    }

    #[test]
    fn keeps_what_two_secrets_share_until_both_are_forgotten() {
        let mut pieces = SecretPieces::default();
        pieces.add(SECRET);
        pieces.add(SECRET);

        pieces.forget(SECRET);
        assert_eq!(hide(&pieces, SECRET), "[hidden]");

        pieces.forget(SECRET);
        assert_eq!(hide(&pieces, SECRET), SECRET);
    }

    #[test]
    fn keeps_the_text_around_a_piece() {
        let mut pieces = SecretPieces::default();
        pieces.add(SECRET);

        for (text, expected) in [
            ("ü correct\\u002Fhorse ü", "ü [hidden] ü"),
            // One that begins or ends elsewhere keeps a few characters.
            ("orrect-horse/batteries+", "orr[hidden]s+"),
            ("correct/horse, correct horse", "[hidden], [hidden]"),
            (
                "only correct-hors is too short",
                "only correct-hors is too short",
            ),
            ("", ""),
        ] {
            assert_eq!(hide(&pieces, text), expected);
        }
    }
}
