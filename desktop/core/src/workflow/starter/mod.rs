//! Suggests a workflow for a repository that has none (docs/starter-workflow.md). It only looks at
//! what it is given, and says so where it couldn't tell how the tests run.

mod language;
mod node;
mod step;

use super::setup::propose_setup;
pub use language::Language;
use serde::{Deserialize, Serialize};

/// What the worker says about the root folder of a repository.
#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectFiles {
    /// Only the names that say something about the language.
    pub files: Vec<String>,
    /// Only for a repository without a workflow.
    pub package_json: Option<String>,
}

impl ProjectFiles {
    fn has(&self, name: &str) -> bool {
        self.files.iter().any(|file| file == name)
    }

    fn has_any(&self, names: &[&str]) -> bool {
        names.iter().any(|name| self.has(name))
    }
}

/// A workflow file to add to a repository.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Starter {
    /// Its name in `.github/workflows/`.
    pub file: String,
    pub text: String,
    /// The default branch, unless the worker doesn't name it.
    pub branch: Option<String>,
    /// The languages that were found, or None if the worker is too old to tell.
    pub languages: Option<Vec<Language>>,
    /// The languages where the user has to fill in how the tests run.
    pub without_tests: Vec<Language>,
}

const FILE_NAME: &str = "ci.yml";
/// The name of the job if there is just one.
const ONLY_JOB: &str = "test";
/// Stands where the command goes that only the user knows.
const NO_TESTS: &str = r#"echo "Replace this line with the command that runs your tests""#;

/// The steps that test a project in one language.
#[derive(Default)]
struct Tests {
    set_up: Vec<String>,
    /// None if nothing says how the tests run.
    command: Option<&'static str>,
}

/// `project` is None if the worker is too old to tell, and `branch` is the default branch.
pub fn suggest_starter(project: Option<&ProjectFiles>, branch: Option<&str>) -> Starter {
    let languages = project.map(Language::all_in);
    let tests: Vec<(Language, Tests)> = project
        .zip(languages.as_ref())
        .into_iter()
        .flat_map(|(project, found)| found.iter().map(|it| (*it, it.tests(project))))
        .collect();
    let jobs = match tests.as_slice() {
        [] => vec![(ONLY_JOB, job(ONLY_JOB, &Tests::default()))],
        [(_, tests)] => vec![(ONLY_JOB, job(ONLY_JOB, tests))],
        several => several
            .iter()
            .map(|(language, tests)| (language.job_id(), job(language.job_id(), tests)))
            .collect(),
    };
    Starter {
        file: FILE_NAME.into(),
        text: with_pick_job(&workflow(&jobs, branch), &jobs),
        without_tests: tests
            .iter()
            .filter(|(_, tests)| tests.command.is_none())
            .map(|(language, _)| *language)
            .collect(),
        languages,
        branch: branch.map(str::to_owned),
    }
}

type NamedJob = (&'static str, String);

fn workflow(jobs: &[NamedJob], branch: Option<&str>) -> String {
    let jobs: Vec<&str> = jobs.iter().map(|(_, text)| text.as_str()).collect();
    format!(
        "name: CI\n\non:\n  push:\n{}  pull_request:\n\npermissions:\n  contents: read\n\njobs:\n{}",
        branch.map(only_on).unwrap_or_default(),
        jobs.join("\n")
    )
}

/// The characters that can be in a branch's name and have a meaning in a pattern.
const PATTERN_CHARACTERS: [char; 2] = ['+', '!'];

/// Limits pushes to this branch, so that a push to a pull request starts one run and not two.
fn only_on(branch: &str) -> String {
    // Others could be line breaks that editors hide, and then no change to the file is safe.
    let is_visible = |c: char| c.is_alphanumeric() || c.is_ascii_graphic();
    if !branch.chars().all(is_visible) {
        return String::new();
    }
    let mut pattern = String::new();
    for character in branch.chars() {
        if PATTERN_CHARACTERS.contains(&character) {
            pattern.push('\\');
        }
        pattern.push(character);
    }
    // Text in JSON is also text in YAML, with every quote and backslash escaped.
    let quoted = serde_json::Value::from(pattern);
    format!("    branches: [{quoted}]\n")
}

/// Makes the same change as for a file that exists, so that both get the same `pick` job.
fn with_pick_job(text: &str, jobs: &[NamedJob]) -> String {
    let ids: Vec<String> = jobs.iter().map(|(id, _)| id.to_string()).collect();
    propose_setup(text, &ids)
        .expect("a file written here can be set up")
        .text
}

fn job(id: &str, tests: &Tests) -> String {
    let checkout = step::uses("actions/checkout@v7", &[]);
    let set_up = tests.set_up.concat();
    let test = step::run(tests.command.unwrap_or(NO_TESTS));
    format!("  {id}:\n    runs-on: ubuntu-latest\n    steps:\n{checkout}{set_up}{test}")
}
