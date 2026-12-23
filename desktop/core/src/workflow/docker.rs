//! Finds steps that need Docker. Only what the workflow file shows: an action or a script that
//! uses Docker internally can't be seen from here.

use super::expression::{job_outputs, references};
use super::jobs::Picks;
use super::yaml::Node;

const PROGRAMS: [&str; 3] = ["docker", "docker-compose", "podman"];
const IMAGE_AS_STEP: &str = "docker://";
/// Docker's own actions need Docker, except this one, which only works out names.
const DOCKER_ACTIONS: &str = "docker/";
const HARMLESS_DOCKER_ACTION: &str = "docker/metadata-action";
/// Words that can stand before a command without changing which program runs.
const PREFIXES: [&str; 11] = [
    "sudo", "time", "exec", "env", "if", "then", "else", "while", "until", "do", "!",
];
const COMMAND_ENDS: [&str; 7] = ["&&", "||", ";", "|", "$(", "(", "`"];
/// Keeps what the app shows short.
const MAX_CAUSE_LENGTH: usize = 60;

/// The first action or command of the job that needs Docker.
pub fn first_use(job: &Node, picks: &Picks) -> Option<String> {
    let steps = job.get("steps")?.items();
    steps
        .iter()
        .filter(|step| !skips_own_machine(step, picks))
        .find_map(|step| {
            let action = step.get("uses").and_then(Node::text);
            let script = step.get("run").and_then(Node::text);
            action
                .filter(|action| needs_docker(action))
                .map(str::to_owned)
                .or_else(|| script.and_then(docker_command))
                .map(shorten)
        })
}

/// Whether the step's `if` looks at where the job runs, so its author has thought of that.
fn skips_own_machine(step: &Node, picks: &Picks) -> bool {
    let condition = step.get("if").and_then(Node::text).unwrap_or_default();
    let asks_runner = references(condition, "runner")
        .iter()
        .any(|path| path.first().is_some_and(|field| field == "environment"));
    let asks_pick = job_outputs(condition)
        .iter()
        .any(|(id, _)| picks.contains(id));
    asks_runner || asks_pick
}

fn needs_docker(action: &str) -> bool {
    let action = action.to_ascii_lowercase();
    action.starts_with(IMAGE_AS_STEP)
        || action.starts_with(DOCKER_ACTIONS) && !action.starts_with(HARMLESS_DOCKER_ACTION)
}

fn docker_command(script: &str) -> Option<String> {
    // A line that ends in a backslash goes on in the next one.
    let script = script.replace("\\\n", " ");
    script
        .lines()
        .map(str::trim)
        .filter(|line| !line.starts_with('#'))
        .flat_map(commands)
        .find(|command| program(command).is_some_and(|program| PROGRAMS.contains(&program)))
        .map(str::to_owned)
}

fn commands(line: &str) -> Vec<&str> {
    COMMAND_ENDS
        .iter()
        .fold(vec![line], |parts, end| {
            parts.iter().flat_map(|part| part.split(end)).collect()
        })
        .into_iter()
        .map(str::trim)
        .collect()
}

/// The program a command starts, without prefixes such as `sudo -E` and `NAME=value`.
fn program(command: &str) -> Option<&str> {
    let mut has_prefix = false;
    command.split_whitespace().find(|word| {
        let is_prefix = PREFIXES.contains(word);
        has_prefix |= is_prefix;
        let is_option_of_prefix = has_prefix && word.starts_with('-');
        !is_prefix && !is_option_of_prefix && !word.contains('=')
    })
}

fn shorten(cause: String) -> String {
    if cause.chars().count() <= MAX_CAUSE_LENGTH {
        return cause;
    }
    let start: String = cause.chars().take(MAX_CAUSE_LENGTH - 1).collect();
    format!("{}…", start.trim_end())
}
