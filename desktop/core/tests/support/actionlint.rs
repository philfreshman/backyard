//! Checks workflows by GitHub's own rules, as far as a tool outside GitHub knows them.

use std::io::Write;
use std::process::{Command, Stdio};

/// What actionlint says about a workflow. None if it isn't installed on a developer's machine; on
/// CI it must be there.
#[allow(
    clippy::print_stderr,
    reason = "only tests use it, but clippy doesn't see that in a helper"
)]
pub fn actionlint(workflow: &str) -> Option<String> {
    // Scripts in `run` aren't what this is about, and shellcheck isn't installed everywhere.
    let command = Command::new("actionlint")
        .args(["-no-color", "-shellcheck=", "-pyflakes=", "-"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn();
    let mut child = match command {
        Ok(child) => child,
        Err(error) => {
            assert!(
                std::env::var_os("CI").is_none(),
                "actionlint must run on CI: {error}"
            );
            eprintln!("skipped, as actionlint can't be started: {error}");
            return None;
        }
    };
    let mut stdin = child.stdin.take().unwrap();
    stdin.write_all(workflow.as_bytes()).unwrap();
    drop(stdin);
    let output = child.wait_with_output().unwrap();
    let complaints = String::from_utf8_lossy(&output.stdout).into_owned();
    // Fails without a complaint when it was started the wrong way.
    assert_eq!(output.status.success(), complaints.is_empty(), "{output:?}");
    Some(complaints)
}
