//! The text that goes to the worker with a finished job. A worker that is older than this app closes
//! the connection over a text that is too long, and then the whole report is lost.

use crate::redact;
use serde::Serialize;

/// What the worker accepts, in the UTF-16 units that JavaScript counts: an emoji is two.
const MAX_LENGTH: usize = 1000;
/// Stands where the rest of a text was.
const CUT: char = '…';

/// How a job ended, in words. It has no secrets in it, and every worker accepts it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ReportDetail(String);

impl ReportDetail {
    pub fn new(text: &str) -> Self {
        // The secrets first: half of one would no longer be recognised.
        Self(shortened(redact::without_secrets(text)))
    }
}

fn shortened(text: String) -> String {
    if text.encode_utf16().count() <= MAX_LENGTH {
        return text;
    }
    let mut room = MAX_LENGTH - CUT.len_utf16();
    let kept = text.chars().take_while(|character| {
        let fits = character.len_utf16() <= room;
        room = room.saturating_sub(character.len_utf16());
        fits
    });
    kept.chain([CUT]).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn written(text: &str) -> String {
        let detail = serde_json::to_value(ReportDetail::new(text)).unwrap();
        detail.as_str().unwrap().to_string()
    }

    /// As the worker counts, in JavaScript: an emoji is two.
    fn length(text: &str) -> usize {
        text.encode_utf16().count()
    }

    #[test]
    fn leaves_a_text_that_fits_as_it_is() {
        for text in [
            "runner exited with 1".to_string(),
            "x".repeat(1000),
            "🚀".repeat(500),
        ] {
            assert_eq!(written(&text), text);
        }
    }

    #[test]
    fn shortens_a_text_that_the_worker_would_refuse() {
        let text = written(&"x".repeat(1001));

        assert_eq!(text, format!("{}…", "x".repeat(999)));
        assert_eq!(length(&text), 1000);
    }

    #[test]
    fn counts_like_the_worker_and_cuts_no_character_in_half() {
        // 501 characters for Rust, and 1002 for the worker.
        let text = written(&"🚀".repeat(501));

        assert_eq!(text, format!("{}…", "🚀".repeat(499)));
        assert_eq!(length(&text), 999);
    }

    #[test]
    fn hides_a_secret() {
        redact::remember("plain words of a credential");

        assert_eq!(
            written("bad value: plain words of a credential"),
            "bad value: [hidden]"
        );
    }

    #[test]
    fn hides_a_secret_that_the_cut_would_go_through() {
        redact::remember("another credential in words");
        let before = "x ".repeat(490);

        let text = written(&format!("{before}another credential in words {before}"));

        assert!(text.starts_with(&format!("{before}[hidden] x")), "{text}");
        assert!(!text.contains("another"), "{text}");
    }
}
