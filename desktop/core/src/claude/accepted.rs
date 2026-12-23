//! The proposals that passed the rules, kept here so that the window can't hand over another text.

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use sha2::{Digest, Sha256};
use std::sync::Mutex;

/// Only the last few can still be on the screen.
const MAX_KEPT: usize = 20;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Accepted {
    /// Stands for the file on GitHub that it was made for.
    pub version: String,
    pub repository: String,
    pub file: String,
    /// The whole new file.
    pub text: String,
}

#[derive(Default)]
pub struct AcceptedProposals {
    kept: Mutex<Vec<(String, Accepted)>>,
}

impl AcceptedProposals {
    /// Returns the name to ask for it by.
    pub fn keep(&self, accepted: Accepted) -> String {
        let fields = [
            &accepted.version,
            &accepted.repository,
            &accepted.file,
            &accepted.text,
        ];
        let id = URL_SAFE_NO_PAD.encode(Sha256::digest(format!("{fields:?}")));
        let mut kept = self.kept.lock().unwrap();
        kept.retain(|(known, _)| *known != id);
        kept.push((id.clone(), accepted));
        let surplus = kept.len().saturating_sub(MAX_KEPT);
        kept.drain(..surplus);
        id
    }

    pub fn get(&self, id: &str) -> Option<Accepted> {
        let kept = self.kept.lock().unwrap();
        let found = kept.iter().find(|(known, _)| known == id);
        found.map(|(_, accepted)| accepted.clone())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn accepted(text: &str) -> Accepted {
        Accepted {
            version: "v".into(),
            repository: "octo/one".into(),
            file: "ci.yml".into(),
            text: text.into(),
        }
    }

    #[test]
    fn keeps_the_last_ones() {
        let proposals = AcceptedProposals::default();
        let first = proposals.keep(accepted("first"));
        assert_eq!(proposals.get(&first), Some(accepted("first")));

        let last = (0..MAX_KEPT).map(|n| proposals.keep(accepted(&n.to_string())));
        let last = last.last().unwrap();

        assert_eq!(proposals.get(&first), None);
        assert!(proposals.get(&last).is_some());
    }

    #[test]
    fn the_same_text_for_another_file_is_another_proposal() {
        let proposals = AcceptedProposals::default();
        let other = Accepted {
            file: "other.yml".into(),
            ..accepted("a")
        };
        assert_ne!(proposals.keep(accepted("a")), proposals.keep(other));
    }
}
