//! Works out the image that fits a repository, the way the app does.

use backyard_core::image_catalogue;
use backyard_core::workflow::{
    suggest_image, suggest_starter, FileContent, Language, ProjectFiles, SkipReason, WorkflowFile,
};

fn project(files: &[&str]) -> ProjectFiles {
    ProjectFiles {
        files: files.iter().map(|name| name.to_string()).collect(),
        package_json: None,
    }
}

fn file(content: FileContent) -> WorkflowFile {
    WorkflowFile {
        name: "ci.yml".into(),
        content,
    }
}

/// A workflow whose only job has these steps, written the short way.
fn workflow(steps: &str) -> WorkflowFile {
    file(FileContent::Text(format!(
        "on: push\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps: [{steps}]\n"
    )))
}

/// The image for a repository with these files in its main folder and these workflows.
fn image_for(names: &[&str], workflows: &[WorkflowFile]) -> Option<&'static str> {
    suggest_image(Some(&project(names)), workflows, None).map(|image| image.reference)
}

/// Says nothing against any image.
fn plain() -> WorkflowFile {
    workflow("{ run: make }")
}

#[test]
fn knows_an_image_of_the_list_for_each_language() {
    for (name, language, reference) in [
        ("package.json", Language::Node, "node:lts"),
        ("pyproject.toml", Language::Python, "python:3"),
        ("Gemfile", Language::Ruby, "ruby:4"),
        ("go.mod", Language::Go, "golang:1"),
        ("Cargo.toml", Language::Rust, "rust:1"),
    ] {
        let image = suggest_image(Some(&project(&[name])), &[plain()], None).unwrap();

        assert_eq!((image.language, image.reference), (language, reference));
        assert!(image_catalogue::find(reference).is_some(), "{reference}");
    }
}

#[test]
fn suggests_nothing_unless_there_is_exactly_one_language() {
    assert_eq!(image_for(&["go.mod", "package.json"], &[plain()]), None);
    assert_eq!(image_for(&["yarn.lock"], &[plain()]), None);
    // Python counts, although its own image is held back here.
    let with_python = workflow("{ uses: actions/setup-python@v7 }");
    assert_eq!(image_for(&["go.mod", "setup.py"], &[with_python]), None);
}

#[test]
fn suggests_nothing_when_the_worker_does_not_name_the_files() {
    assert_eq!(suggest_image(None, &[plain()], None), None);
    let starter = suggest_starter(None, Some("main"));
    assert_eq!(suggest_image(None, &[], Some(&starter)), None);
}

#[test]
fn leaves_a_repository_alone_whose_pick_step_names_an_image() {
    for step in [
        "{ uses: philfreshman/backyard-ci@v1, with: { image: 'node:22' } }",
        "{ uses: Philfreshman/Backyard-CI@v1, with: { Image: 'node:22' } }",
        "{ uses: philfreshman/backyard-ci@v1, with: { image: '${{ vars.IMAGE }}' } }",
        "{ uses: philfreshman/backyard-ci@v1 }, { uses: philfreshman/backyard-ci@v1, with: { image: 'node:22' } }",
    ] {
        let files = [plain(), workflow(step)];
        assert_eq!(image_for(&["go.mod"], &files), None, "{step}");
    }
    for step in [
        "{ uses: philfreshman/backyard-ci@v1 }",
        "{ uses: philfreshman/backyard-ci@v1, with: { image: '', timeout-seconds: 5 } }",
        "{ uses: octo/scan@v1, with: { image: 'node:22' } }",
    ] {
        let files = [workflow(step)];
        assert_eq!(image_for(&["go.mod"], &files), Some("golang:1"), "{step}");
    }
}

#[test]
fn suggests_nothing_when_a_workflow_could_not_be_read() {
    let skipped = file(FileContent::Skipped(SkipReason::TooLarge));
    let broken = file(FileContent::Text("jobs: [".into()));

    for unread in [skipped, broken] {
        assert_eq!(image_for(&["go.mod"], &[plain(), unread]), None);
    }
}

#[test]
fn holds_back_an_image_next_to_the_action_that_may_not_work_in_it() {
    let python = [
        plain(),
        workflow("{ run: make }, { uses: Actions/Setup-Python@v7 }"),
    ];
    let ruby = [plain(), workflow("{ uses: ruby/setup-ruby@v1 }")];

    assert_eq!(image_for(&["setup.py"], &python), None);
    assert_eq!(image_for(&["Gemfile"], &ruby), None);
    // Each action only speaks against the image of its own language.
    assert_eq!(image_for(&["Gemfile"], &python), Some("ruby:4"));
    assert_eq!(image_for(&["setup.py"], &ruby), Some("python:3"));
    assert_eq!(image_for(&["go.mod"], &python), Some("golang:1"));
}

/// The user may well take the suggested workflow too, so both have to fit together.
#[test]
fn looks_at_the_suggested_workflow_where_there_is_none() {
    let image_next_to_starter = |name: &str| {
        let project = project(&[name]);
        let starter = suggest_starter(Some(&project), Some("main"));
        suggest_image(Some(&project), &[], Some(&starter)).map(|image| image.reference)
    };

    assert_eq!(image_next_to_starter("go.mod"), Some("golang:1"));
    assert_eq!(image_next_to_starter("setup.py"), None);
    assert_eq!(image_next_to_starter("Gemfile"), None);
}
