//! Suggests a workflow for repositories without one, the way the app does.

mod support;

use backyard_core::workflow::{
    check_workflow, suggest_starter, Language, ProjectFiles, SetupState, Starter,
};
use backyard_core::workflow_create::Creation;
use std::cell::RefCell;
use std::path::{Path, PathBuf};
use support::actionlint::actionlint;
use url::Url;

fn project(files: &[&str]) -> ProjectFiles {
    ProjectFiles {
        files: files.iter().map(|name| name.to_string()).collect(),
        package_json: None,
    }
}

/// The projects in `tests/starters/`. Each has the workflow it should get, and CI runs the steps of
/// that workflow on it (.github/workflows/starter-samples.yml).
fn samples() -> Vec<PathBuf> {
    let folder = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/starters");
    let entries = std::fs::read_dir(folder).unwrap();
    let mut samples: Vec<_> = entries
        .map(|entry| entry.unwrap().path())
        .filter(|path| path.is_dir())
        .collect();
    samples.sort();
    samples
}

/// The root folder of a sample, as the worker would describe it.
fn project_in(sample: &Path) -> ProjectFiles {
    let names = std::fs::read_dir(sample).unwrap();
    ProjectFiles {
        files: names
            .map(|entry| entry.unwrap().file_name().into_string().unwrap())
            .collect(),
        package_json: std::fs::read_to_string(sample.join("package.json")).ok(),
    }
}

#[test]
fn suggests_the_workflow_that_ci_runs_on_each_sample() {
    assert!(!samples().is_empty());
    for sample in samples() {
        let expected = std::fs::read_to_string(sample.join(".github/workflows/ci.yml")).unwrap();

        let starter = suggest_starter(Some(&project_in(&sample)), Some("main"));

        assert_eq!(starter.text, expected, "{}", sample.display());
    }
}

#[test]
fn suggested_workflows_are_ready_and_pass_actionlint() {
    let everything = [
        "package.json",
        "setup.py",
        "Gemfile",
        "go.mod",
        "Cargo.toml",
    ];
    let of_samples = samples().into_iter().map(|sample| project_in(&sample));
    for project in of_samples.chain([project(&everything)]) {
        let starter = suggest_starter(Some(&project), Some("main"));

        assert_eq!(check_workflow(&starter.text).state, SetupState::Ready);
        if let Some(complaints) = actionlint(&starter.text) {
            assert_eq!(complaints, "", "{project:?}");
        }
    }
}

/// The lines of the workflow from this one on.
fn text_from<'a>(starter: &'a Starter, start: &str) -> &'a str {
    let (_, rest) = starter.text.split_once(start).expect(&starter.text);
    rest
}

fn suggest(files: &[&str]) -> Starter {
    suggest_starter(Some(&project(files)), Some("main"))
}

/// The steps after the checkout, for a package.json with these fields.
fn node_steps(fields: &str, files: &[&str]) -> String {
    let project = ProjectFiles {
        package_json: Some(format!("{{{fields}}}")),
        ..project(&[&["package.json"], files].concat())
    };
    let starter = suggest_starter(Some(&project), Some("main"));
    text_from(&starter, "actions/checkout@v7\n").to_owned()
}

#[test]
fn gives_each_language_a_job_of_its_own() {
    let starter = suggest(&["Cargo.toml", "package.json", "go.mod"]);

    assert_eq!(
        starter.languages,
        Some(vec![Language::Node, Language::Go, Language::Rust])
    );
    let check = check_workflow(&starter.text);
    let jobs: Vec<_> = check.jobs.iter().map(|job| job.id.as_str()).collect();
    assert_eq!(jobs, ["pick", "node", "go", "rust"]);
    assert_eq!(check.state, SetupState::Ready);
    assert_eq!(
        text_from(&starter, "go test ./...\n"),
        r#"
  rust:
    needs: pick
    runs-on: ${{ needs.pick.outputs.runner }}
    steps:
      - uses: actions/checkout@v7
      - uses: dtolnay/rust-toolchain@stable
      - run: cargo test --workspace
"#
    );
}

#[test]
fn offers_a_general_file_instead_of_guessing() {
    let nothing_known = suggest(&["main.lua"]);
    let old_worker = suggest_starter(None, Some("main"));

    assert_eq!(nothing_known.languages, Some(vec![]));
    assert_eq!(old_worker.languages, None);
    assert_eq!(old_worker.text, nothing_known.text);
}

#[test]
fn says_for_which_languages_it_found_no_tests() {
    assert_eq!(
        suggest(&["package.json", "Gemfile", "go.mod"]).without_tests,
        [Language::Node, Language::Ruby]
    );
    assert_eq!(suggest(&["go.mod"]).without_tests, []);
}

#[test]
fn runs_for_pushes_to_the_default_branch() {
    let trigger = |branch| {
        let starter = suggest_starter(None, branch);
        assert_eq!(check_workflow(&starter.text).state, SetupState::Ready);
        let (trigger, _) = text_from(&starter, "on:\n").split_once("\n\n").unwrap();
        trigger.to_owned()
    };

    let only = |branch| format!("  push:\n    branches: [\"{branch}\"]\n  pull_request:");
    assert_eq!(trigger(Some("trunk")), only("trunk"));
    assert_eq!(trigger(Some("release/1.0")), only("release/1.0"));
    // GitHub reads a branch as a pattern, where a backslash makes a character stand for itself.
    assert_eq!(trigger(Some("c++")), only(r"c\\+\\+"));
    assert_eq!(trigger(Some("!main")), only(r"\\!main"));
    assert_eq!(trigger(Some("a\"b")), only(r#"a\"b"#));
    assert_eq!(trigger(Some("größe")), only("größe"));
    // Git allows line breaks that editors hide, and characters that stand for unreadable ones.
    for odd in [
        Some("a\u{2028}b"),
        Some("a\u{85}b"),
        Some("a\u{fffd}b"),
        None,
    ] {
        assert_eq!(trigger(odd), "  push:\n  pull_request:", "{odd:?}");
    }
}

#[test]
fn takes_the_version_that_the_project_names() {
    for (files, version) in [
        (["package.json", ".nvmrc"], "node-version-file: .nvmrc"),
        (
            ["setup.py", ".python-version"],
            "python-version-file: .python-version",
        ),
    ] {
        let starter = suggest(&files);
        assert!(starter.text.contains(version), "{}", starter.text);
    }
    // Without the input, the action reads the file itself.
    let ruby = suggest(&["Gemfile", ".ruby-version"]);
    assert!(!ruby.text.contains("ruby-version:"), "{}", ruby.text);
}

#[test]
fn believes_package_json_over_the_lock_file() {
    let steps = node_steps(
        r#""packageManager": "pnpm@10.28.0", "scripts": { "test": "vitest" }"#,
        &["package-lock.json"],
    );

    assert_eq!(
        steps,
        r#"      - uses: pnpm/action-setup@v6
      - uses: actions/setup-node@v7
        with:
          node-version: lts/*
      - run: pnpm install
      - run: pnpm test
"#
    );
}

#[test]
fn survives_a_package_json_it_cannot_read() {
    for broken in ["", "\"scripts\": 1", "\"packageManager\": \"yarn\"", "{"] {
        let steps = node_steps(broken, &[]);
        assert!(steps.contains("npm install"), "{steps}");
        assert!(steps.contains("Replace this line"), "{steps}");
    }
}

/// What happened when the user took a file: the result, what was copied, and what was opened.
fn hand_over(starter: &Starter) -> (Result<Creation, String>, Vec<String>, Url) {
    let copied = RefCell::new(vec![]);
    let opened = RefCell::new(None);
    let result = starter.hand_over(
        "octo/one",
        |text| {
            copied.borrow_mut().push(text);
            Ok(())
        },
        |url| {
            *opened.borrow_mut() = Some(Url::parse(url).unwrap());
            Ok(())
        },
    );
    (result, copied.into_inner(), opened.into_inner().unwrap())
}

fn query(url: &Url, name: &str) -> Option<String> {
    let mut pairs = url.query_pairs();
    let (_, value) = pairs.find(|(key, _)| key == name)?;
    Some(value.into_owned())
}

#[test]
fn opens_github_with_the_name_and_the_content_filled_in() {
    let starter = suggest_starter(Some(&project(&["go.mod"])), Some("release/1.0"));

    let (result, copied, url) = hand_over(&starter);

    assert_eq!(result, Ok(Creation::FilledIn));
    assert_eq!(url.host_str(), Some("github.com"));
    assert_eq!(url.path(), "/octo/one/new/release/1.0");
    assert_eq!(
        query(&url, "filename").as_deref(),
        Some(".github/workflows/ci.yml")
    );
    assert_eq!(query(&url, "value"), Some(starter.text));
    // Not every reader of an address takes a plus for a space.
    assert!(!url.as_str().contains('+'), "{url}");
    assert_eq!(copied, Vec::<String>::new());
}

#[test]
fn copies_a_file_that_is_too_long_for_an_address() {
    let starter = suggest(&[
        "package.json",
        "setup.py",
        "Gemfile",
        "go.mod",
        "Cargo.toml",
    ]);

    let (result, copied, url) = hand_over(&starter);

    assert_eq!(result, Ok(Creation::NameFilledIn));
    assert_eq!(url.path(), "/octo/one/new/main");
    assert_eq!(
        query(&url, "filename").as_deref(),
        Some(".github/workflows/ci.yml")
    );
    assert_eq!(query(&url, "value"), None);
    assert_eq!(copied, [starter.text]);
}

#[test]
fn copies_the_file_when_the_branch_is_unknown() {
    let starter = suggest_starter(None, None);

    let (result, copied, url) = hand_over(&starter);

    assert_eq!(result, Ok(Creation::WorkflowPage));
    assert_eq!(url.as_str(), "https://github.com/octo/one/actions/new");
    assert_eq!(copied, [starter.text]);
}

#[test]
fn opens_nothing_when_copying_failed() {
    let starter = suggest_starter(None, None);

    let result = starter.hand_over("octo/one", |_| Err("no clipboard".into()), |_| panic!());

    assert_eq!(result, Err("no clipboard".into()));
}

#[test]
fn the_app_gets_the_suggestion_with_stable_names() {
    let starter = suggest(&["package.json"]);

    let json = serde_json::to_value(&starter).unwrap();

    assert_eq!(
        json,
        serde_json::json!({
            "file": "ci.yml",
            "text": starter.text,
            "branch": "main",
            "languages": ["node"],
            "withoutTests": ["node"],
        })
    );
    assert_eq!(serde_json::from_value::<Starter>(json).unwrap(), starter);
    assert_eq!(
        serde_json::to_value(Creation::NameFilledIn).unwrap(),
        "name_filled_in"
    );
}
