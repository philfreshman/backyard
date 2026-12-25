//! The exact strings a device signs, as the worker checks them (docs/linking.md,
//! docs/device-connection.md).

use crate::github_log::RunAttempt;

/// Confirms a pending link.
pub fn link(nonce: &str) -> String {
    format!("backyard-ci:link:{nonce}")
}

/// Removes a link.
pub fn unlink(installation_id: u64, timestamp_ms: u64) -> String {
    format!("backyard-ci:unlink:{installation_id}:{timestamp_ms}")
}

/// Lists a linked installation's repositories.
pub fn repositories(installation_id: u64, timestamp_ms: u64) -> String {
    format!("backyard-ci:repositories:{installation_id}:{timestamp_ms}")
}

/// Reads the workflow files of one repository.
pub fn workflows(installation_id: u64, repository: &str, timestamp_ms: u64) -> String {
    format!("backyard-ci:workflows:{installation_id}:{repository}:{timestamp_ms}")
}

/// Lists the jobs of a run on GitHub.
pub fn run_jobs(installation_id: u64, run: &RunAttempt, timestamp_ms: u64) -> String {
    let RunAttempt {
        repository, run_id, ..
    } = run;
    let attempt = match run.attempt {
        Some(attempt) => attempt.to_string(),
        None => "latest".into(),
    };
    format!("backyard-ci:run-jobs:{installation_id}:{repository}:{run_id}:{attempt}:{timestamp_ms}")
}

/// Asks where the log of a job on GitHub is.
pub fn job_log(installation_id: u64, repository: &str, job_id: u64, timestamp_ms: u64) -> String {
    format!("backyard-ci:job-log:{installation_id}:{repository}:{job_id}:{timestamp_ms}")
}

/// Answers the worker's WebSocket challenge.
pub fn connect(device_id: &str, nonce: &str) -> String {
    format!("backyard-ci:connect:{device_id}:{nonce}")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn match_the_worker() {
        assert_eq!(link("n1"), "backyard-ci:link:n1");
        assert_eq!(
            unlink(555, 1_800_000_000_000),
            "backyard-ci:unlink:555:1800000000000"
        );
        assert_eq!(
            repositories(555, 1_800_000_000_000),
            "backyard-ci:repositories:555:1800000000000"
        );
        assert_eq!(
            workflows(555, "octo/one", 1_800_000_000_000),
            "backyard-ci:workflows:555:octo/one:1800000000000"
        );
        let run = |attempt| RunAttempt {
            repository: "octo/one".into(),
            run_id: 42,
            attempt,
        };
        assert_eq!(
            run_jobs(555, &run(Some(2)), 1_800_000_000_000),
            "backyard-ci:run-jobs:555:octo/one:42:2:1800000000000"
        );
        assert_eq!(
            run_jobs(555, &run(None), 1_800_000_000_000),
            "backyard-ci:run-jobs:555:octo/one:42:latest:1800000000000"
        );
        assert_eq!(
            job_log(555, "octo/one", 7, 1_800_000_000_000),
            "backyard-ci:job-log:555:octo/one:7:1800000000000"
        );
        assert_eq!(connect("dev", "n2"), "backyard-ci:connect:dev:n2");
    }
}
