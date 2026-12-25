//! A job in a real container with the real worker of actions/runner. Only the listener is left out:
//! it gets its jobs from GitHub, so `real_runner/job.mjs` hands the worker a made-up one instead.

use backyard_core::executor::ContainerSpec;
use std::time::Duration;

/// The runner's own Node.js. On Intel and AMD it brings another one for Alpine, `node24_alpine`.
const NODE: &str = "externals/node[0-9][0-9]/bin/node";

/// How long the container stays after the job. The script in it is behind the runner, and more so on a
/// busy machine. If the container ended together with the job, the end of the log would be missing now
/// and then. That is so in the app as well: these tests don't show how much of a log is lost there.
const TIME_TO_CATCH_UP: Duration = Duration::from_secs(5);

/// The repository in the job of `job.mjs`. The app's check before the first step wants the same one.
pub const REPOSITORY: &str = "octo/live-log-test";
pub const RUN_ID: u64 = 42;
pub const ACTOR: &str = "octocat";

/// Lets the container of a job run `steps`. It does all that the app has it do up to the last command,
/// then `before_job`, and then starts the worker where the listener would start.
pub fn replace_listener(
    spec: &mut ContainerSpec,
    before_job: &str,
    steps: &serde_json::Value,
    secret: &str,
) {
    let job = serde_json::json!({
        "secret": secret,
        "steps": steps,
        "staysForMs": TIME_TO_CATCH_UP.as_millis() as u64,
    });
    spec.env.push(format!("JOB={job}"));
    let job_script = include_str!("../real_runner/job.mjs");
    spec.env.push(format!("JOB_SCRIPT={job_script}"));
    let (setup, _listener) = spec.command[2].split_once("jit=").unwrap();
    spec.command[2] = format!(
        "{setup}{before_job}echo \"$JOB_SCRIPT\" >/tmp/job.mjs\n\
         set -- {NODE}\n\
         exec \"$1\" /tmp/job.mjs \"$work\" \"$JOB\"\n"
    );
}
