//! The lines of a step in a job.

/// A step that runs an action, with its inputs as they are written in YAML.
pub fn uses(action: &str, inputs: &[(&str, &str)]) -> String {
    let mut step = format!("      - uses: {action}\n");
    if !inputs.is_empty() {
        step.push_str("        with:\n");
    }
    for (name, value) in inputs {
        step.push_str(&format!("          {name}: {value}\n"));
    }
    step
}

pub fn run(command: &str) -> String {
    format!("      - run: {command}\n")
}
