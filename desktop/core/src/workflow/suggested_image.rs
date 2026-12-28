//! The image of the list that fits a repository's language (docs/desktop.md, "Images"). Whether the
//! user has chosen an image or dismissed the suggestion is up to the window, which knows it right
//! when it shows one.

use super::jobs::Job;
use super::pick::{self, steps_that_use};
use super::repository::{FileContent, WorkflowFile};
use super::starter::{Language, ProjectFiles, Starter};
use super::yaml::{self, Node};
use serde::Serialize;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct SuggestedImage {
    pub language: Language,
    /// As in [`crate::image_catalogue::CATALOGUE`].
    pub reference: &'static str,
}

/// `project` is None if the worker doesn't say what is there, and `starter` is the workflow that
/// the app suggests if there are no `files`.
pub fn suggest_image(
    project: Option<&ProjectFiles>,
    files: &[WorkflowFile],
    starter: Option<&Starter>,
) -> Option<SuggestedImage> {
    let language = only_language(project?)?;
    let workflows = read_all(files, starter)?;
    let jobs: Vec<Job> = workflows.iter().flat_map(Job::all_of).collect();
    let is_unwanted = jobs
        .iter()
        .any(|job| pick::names_image(job.body) || needs_the_default_image(job.body, language));
    (!is_unwanted).then(|| SuggestedImage {
        language,
        reference: image_of(language),
    })
}

/// A repository has one default image for all its jobs, so with several languages none fits.
fn only_language(project: &ProjectFiles) -> Option<Language> {
    match Language::all_in(project).as_slice() {
        [language] => Some(*language),
        _ => None,
    }
}

/// None if one can't be read, as it may be the one that names an image.
fn read_all(files: &[WorkflowFile], starter: Option<&Starter>) -> Option<Vec<Node>> {
    let texts = files.iter().map(|file| match &file.content {
        FileContent::Text(text) => Some(text.as_str()),
        FileContent::Skipped(_) => None,
    });
    let suggested = starter.map(|starter| Some(starter.text.as_str()));
    let workflows: Option<Vec<Option<Node>>> = texts
        .chain(suggested)
        .map(|text| yaml::parse(text?).ok())
        .collect();
    Some(workflows?.into_iter().flatten().collect())
}

/// Whether the job sets up the language with an action that probably only works in an image like
/// GitHub's own.
fn needs_the_default_image(job: &Node, language: Language) -> bool {
    let action = match language {
        Language::Python => "actions/setup-python",
        Language::Ruby => "ruby/setup-ruby",
        Language::Node | Language::Go | Language::Rust => return false,
    };
    steps_that_use(job, action).next().is_some()
}

fn image_of(language: Language) -> &'static str {
    match language {
        Language::Node => "node:lts",
        Language::Python => "python:3",
        Language::Ruby => "ruby:4",
        Language::Go => "golang:1",
        Language::Rust => "rust:1",
    }
}
