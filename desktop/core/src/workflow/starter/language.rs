//! The languages a starter workflow knows, and how their projects are tested.

use super::{node, step, ProjectFiles, Tests};
use serde::{Deserialize, Serialize};

/// Java isn't here: which Java version a project takes is only in its build file, in many ways.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Language {
    Node,
    Python,
    Ruby,
    Go,
    Rust,
}

impl Language {
    const ALL: [Self; 5] = [Self::Node, Self::Python, Self::Ruby, Self::Go, Self::Rust];

    pub(in crate::workflow) fn all_in(project: &ProjectFiles) -> Vec<Self> {
        let is_there = |language: &Self| language.is_in(project);
        Self::ALL.into_iter().filter(is_there).collect()
    }

    pub(super) fn job_id(self) -> &'static str {
        match self {
            Self::Node => "node",
            Self::Python => "python",
            Self::Ruby => "ruby",
            Self::Go => "go",
            Self::Rust => "rust",
        }
    }

    fn is_in(self, project: &ProjectFiles) -> bool {
        project.has_any(match self {
            Self::Node => &["package.json"],
            Self::Python => &["pyproject.toml", "setup.py", REQUIREMENTS],
            Self::Ruby => &["Gemfile"],
            Self::Go => &["go.mod"],
            Self::Rust => &["Cargo.toml"],
        })
    }

    pub(super) fn tests(self, project: &ProjectFiles) -> Tests {
        match self {
            Self::Node => node::tests(project),
            Self::Python => python(project),
            Self::Ruby => ruby(project),
            Self::Go => go(),
            Self::Rust => rust(),
        }
    }
}

const REQUIREMENTS: &str = "requirements.txt";

fn python(project: &ProjectFiles) -> Tests {
    let install = if project.has(REQUIREMENTS) {
        "pip install -r requirements.txt pytest"
    } else {
        "pip install . pytest"
    };
    let version = if project.has(".python-version") {
        ("python-version-file", ".python-version")
    } else {
        ("python-version", "\"3.x\"")
    };
    Tests {
        set_up: vec![
            step::uses("actions/setup-python@v7", &[version]),
            step::run(install),
        ],
        // Unlike `pytest` alone, this also finds modules in the root folder.
        command: Some("python -m pytest"),
    }
}

fn ruby(project: &ProjectFiles) -> Tests {
    let command = if project.has(".rspec") {
        Some("bundle exec rspec")
    } else {
        project.has("Rakefile").then_some("bundle exec rake")
    };
    let mut inputs = vec![("bundler-cache", "true")];
    // The action reads this file by itself, and refuses to work without any version.
    if !project.has(".ruby-version") {
        inputs.insert(0, ("ruby-version", "ruby"));
    }
    Tests {
        set_up: vec![step::uses("ruby/setup-ruby@v1", &inputs)],
        command,
    }
}

fn go() -> Tests {
    let inputs = [("go-version-file", "go.mod")];
    Tests {
        set_up: vec![step::uses("actions/setup-go@v7", &inputs)],
        command: Some("go test ./..."),
    }
}

fn rust() -> Tests {
    Tests {
        // The image for jobs on this machine comes without Rust.
        set_up: vec![step::uses("dtolnay/rust-toolchain@stable", &[])],
        command: Some("cargo test --workspace"),
    }
}
