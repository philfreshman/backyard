//! Runner labels tie a self-hosted JIT runner to exactly one approved workflow run.

const LABEL_PREFIX: &str = "backyard-";

/// The runner label the worker hands out for an approved run, e.g. `backyard-42`.
pub fn runner_label(run_id: u64) -> String {
    format!("{LABEL_PREFIX}{run_id}")
}

/// Extracts the run ID from a label produced by [`runner_label`].
///
/// Only the canonical form is accepted, so `backyard-+1` or `backyard-01` are rejected.
pub fn run_id_from_label(label: &str) -> Option<u64> {
    let run_id = label.strip_prefix(LABEL_PREFIX)?.parse().ok()?;
    (runner_label(run_id) == label).then_some(run_id)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn label_is_prefixed_run_id() {
        assert_eq!(runner_label(42), "backyard-42");
    }

    #[test]
    fn parses_own_label_back_to_run_id() {
        assert_eq!(run_id_from_label("backyard-42"), Some(42));
    }

    #[test]
    fn rejects_foreign_or_malformed_labels() {
        for label in [
            "ubuntu-latest",
            "backyard-",
            "backyard-abc",
            "backyard--1",
            "backyard-+1",
            "backyard-01",
            "xbackyard-1",
        ] {
            assert_eq!(run_id_from_label(label), None, "{label}");
        }
    }
}
