//! Opening the pull request: one new branch, one commit, one file, or an answer that says why not.

mod support;

use backyard_core::app_log;
use backyard_core::pull_request::{PullRequestAnswer, PullRequestRefusal, RefusalReason};
use backyard_core::workflow_edit::{SetupAnswer, SetupOutcome, WorkflowChoice};
use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use serde_json::{json, Value};
use std::path::Path;
use support::{Github, NOW};
use wiremock::matchers::{method, path, path_regex, query_param};
use wiremock::{Mock, ResponseTemplate};

const WORKFLOW: &str =
    "on: push\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps: [{ run: make }]\n";
const FILE: &str = "/repos/octo/one/contents/.github/workflows/ci.yml";
const TREES: &str = "/repos/octo/one/git/trees";
const COMMITS: &str = "/repos/octo/one/git/commits";
const REFS: &str = "/repos/octo/one/git/refs";
const PULLS: &str = "/repos/octo/one/pulls";
const OWN_BRANCHES: &str = "^/repos/octo/one/git/ref/heads/backyard/";

fn choice() -> WorkflowChoice {
    WorkflowChoice {
        installation_id: 555,
        repository: "octo/one".into(),
        file: "ci.yml".into(),
        jobs: vec!["test".into()],
    }
}

fn shown() -> SetupAnswer {
    SetupAnswer::of(WORKFLOW, &choice().jobs)
}

fn shown_text() -> String {
    match shown().outcome {
        SetupOutcome::Proposal(proposal) => proposal.text,
        SetupOutcome::Refused(refusal) => panic!("{refusal:?}"),
    }
}

fn file(text: &str) -> Value {
    json!({ "type": "file", "encoding": "base64", "content": STANDARD.encode(text) + "\n" })
}

fn repository(can_push: bool) -> Value {
    json!({
        "default_branch": "trunk",
        "owner": { "login": "octo" },
        "permissions": { "push": can_push }
    })
}

/// A repository where everything works, and nothing was opened yet.
async fn repository_on(github: &Github) {
    github
        .answers("GET", "/repos/octo/one", 200, repository(true))
        .await;
    let head = json!({ "object": { "sha": "head-commit" } });
    github
        .answers("GET", "/repos/octo/one/git/ref/heads/trunk", 200, head)
        .await;
    let commit = json!({ "sha": "head-commit", "tree": { "sha": "old-tree" }, "parents": [] });
    github
        .answers("GET", &format!("{COMMITS}/head-commit"), 200, commit)
        .await;
    github.answers("GET", FILE, 200, file(WORKFLOW)).await;
    has_file_with_mode(github, "100644").await;
    github
        .answers("POST", TREES, 201, json!({ "sha": "new-tree" }))
        .await;
    let commit = json!({
        "sha": "new-commit", "tree": { "sha": "new-tree" }, "parents": [{ "sha": "head-commit" }]
    });
    github.answers("POST", COMMITS, 201, commit).await;
    github.answers("POST", REFS, 201, json!({})).await;
    github
        .answers("POST", PULLS, 201, json!({ "number": 12 }))
        .await;
    github.answers("GET", PULLS, 200, json!([])).await;
}

/// The folders of the head commit, down to ci.yml.
async fn has_file_with_mode(github: &Github, mode: &str) {
    for (tree, name, mode, sha) in [
        ("old-tree", ".github", "040000", "github-folder"),
        ("github-folder", "workflows", "040000", "workflows-folder"),
        ("workflows-folder", "ci.yml", mode, "ci-file"),
    ] {
        let other = json!({ "path": "other", "mode": "100644", "sha": "other-file" });
        let entry = json!({ "path": name, "mode": mode, "sha": sha });
        let folder = json!({ "tree": [other, entry], "truncated": false });
        github
            .answers("GET", &format!("{TREES}/{tree}"), 200, folder)
            .await;
    }
}

async fn open(github: &Github) -> PullRequestAnswer {
    let pull_requests = github.pull_requests().await;
    pull_requests
        .open(&choice(), &shown().version, NOW)
        .await
        .unwrap()
}

async fn refusal(github: &Github) -> PullRequestRefusal {
    match open(github).await {
        PullRequestAnswer::Refused(refusal) => refusal,
        other => panic!("{other:?}"),
    }
}

async fn body_sent_to(github: &Github, at: &str) -> Value {
    serde_json::from_str(github.sent_to(at).await.last().unwrap()).unwrap()
}

/// The branch that the app made.
async fn new_branch(github: &Github) -> String {
    let created = body_sent_to(github, REFS).await;
    let name = created["ref"].as_str().unwrap();
    name.strip_prefix("refs/heads/").unwrap().into()
}

/// A branch of the app's that is on GitHub already, with this commit.
async fn has_branch(github: &Github, times: u64, tree: &str, parent: &str) {
    Mock::given(method("GET"))
        .and(path_regex(OWN_BRANCHES))
        .respond_with(
            ResponseTemplate::new(200)
                .set_body_json(json!({ "object": { "sha": "earlier-commit" } })),
        )
        .up_to_n_times(times)
        .mount(&github.server)
        .await;
    let commit = json!({
        "sha": "earlier-commit", "tree": { "sha": tree }, "parents": [{ "sha": parent }]
    });
    github
        .answers("GET", &format!("{COMMITS}/earlier-commit"), 200, commit)
        .await;
}

/// The app's branch isn't there when it is first looked for.
async fn no_branch_yet(github: &Github) {
    Mock::given(method("GET"))
        .and(path_regex(OWN_BRANCHES))
        .respond_with(ResponseTemplate::new(404))
        .up_to_n_times(1)
        .mount(&github.server)
        .await;
}

/// The branch that the app made is at the commit that it made.
async fn new_branch_exists(github: &Github) {
    let head = json!({ "object": { "sha": "new-commit" } });
    Mock::given(method("GET"))
        .and(path_regex(OWN_BRANCHES))
        .respond_with(ResponseTemplate::new(200).set_body_json(head))
        .mount(&github.server)
        .await;
}

#[tokio::test]
async fn opens_a_pull_request_with_exactly_the_change_that_was_shown() {
    let github = Github::start().await;
    repository_on(&github).await;

    let answer = open(&github).await;

    assert_eq!(
        answer,
        PullRequestAnswer::Opened {
            number: 12,
            is_new: true
        }
    );
    assert_eq!(
        body_sent_to(&github, TREES).await,
        json!({
            "base_tree": "old-tree",
            "tree": [{
                "path": ".github/workflows/ci.yml",
                "mode": "100644",
                "type": "blob",
                "content": shown_text()
            }]
        })
    );
    let commit = body_sent_to(&github, COMMITS).await;
    assert_eq!(commit["tree"], "new-tree");
    assert_eq!(commit["parents"], json!(["head-commit"]));
    let branch = body_sent_to(&github, REFS).await;
    assert_eq!(branch["sha"], "new-commit");
    let pull_request = body_sent_to(&github, PULLS).await;
    assert_eq!(pull_request["head"], new_branch(&github).await.as_str());
    assert_eq!(pull_request["base"], "trunk");
    let expected = [TREES, COMMITS, REFS, PULLS].map(|at| format!("POST {at}"));
    assert_eq!(github.changes().await, expected);
}

#[tokio::test]
async fn leaves_a_file_executable() {
    let github = Github::start().await;
    has_file_with_mode(&github, "100755").await;
    repository_on(&github).await;

    open(&github).await;

    let tree = body_sent_to(&github, TREES).await;
    assert_eq!(tree["tree"][0]["mode"], "100755");
}

#[tokio::test]
async fn does_not_replace_a_link_with_a_file() {
    let github = Github::start().await;
    has_file_with_mode(&github, "120000").await;
    repository_on(&github).await;

    assert_eq!(refusal(&github).await.reason, RefusalReason::NotAPlainFile);

    assert!(github.changes().await.is_empty());
}

#[tokio::test]
async fn changes_nothing_in_an_archived_repository() {
    let github = Github::start().await;
    let mut archived = repository(true);
    archived["archived"] = json!(true);
    github
        .now_answers("GET", "/repos/octo/one", 200, archived)
        .await;
    repository_on(&github).await;

    assert_eq!(refusal(&github).await.reason, RefusalReason::Archived);

    assert!(github.changes().await.is_empty());
}

#[tokio::test]
async fn reads_the_file_at_the_commit_that_it_builds_on() {
    let github = Github::start().await;
    repository_on(&github).await;

    open(&github).await;

    let requests = github.server.received_requests().await.unwrap();
    let read = requests.iter().find(|request| request.url.path() == FILE);
    assert_eq!(read.unwrap().url.query(), Some("ref=head-commit"));
}

#[tokio::test]
async fn changes_nothing_when_the_file_is_no_longer_the_one_shown() {
    let github = Github::start().await;
    let newer = WORKFLOW.replace("make", "make all");
    github.now_answers("GET", FILE, 200, file(&newer)).await;
    repository_on(&github).await;

    let answer = open(&github).await;

    let expected = SetupAnswer::of(&newer, &choice().jobs);
    assert_eq!(answer, PullRequestAnswer::Outdated(expected));
    assert!(github.changes().await.is_empty());
}

#[tokio::test]
async fn shows_the_pull_request_that_is_already_open_on_a_second_click() {
    let github = Github::start().await;
    github
        .now_answers("GET", PULLS, 200, json!([{ "number": 7 }]))
        .await;
    repository_on(&github).await;
    has_branch(&github, 9, "new-tree", "an-older-commit").await;
    pull_request_changes(&github, &["ci.yml"], &shown_text()).await;

    let answer = open(&github).await;

    assert_eq!(
        answer,
        PullRequestAnswer::Opened {
            number: 7,
            is_new: false
        }
    );
    let changes = github.changes().await.join(" ");
    assert!(
        !changes.contains(REFS) && !changes.contains(PULLS),
        "{changes}"
    );
}

/// Pull request 7 from the app's earlier branch changes these workflows, and ci.yml to `text`.
async fn pull_request_changes(github: &Github, files: &[&str], text: &str) {
    let changed: Vec<_> = files
        .iter()
        .map(|name| json!({ "filename": format!(".github/workflows/{name}") }))
        .collect();
    github
        .answers("GET", &format!("{PULLS}/7/files"), 200, json!(changed))
        .await;
    Mock::given(path(FILE))
        .and(query_param("ref", "earlier-commit"))
        .respond_with(ResponseTemplate::new(200).set_body_json(file(text)))
        .with_priority(1)
        .mount(&github.server)
        .await;
}

#[tokio::test]
async fn does_not_pass_off_a_pull_request_that_was_changed_for_the_one_shown() {
    let evil = shown_text().replace("make", "make evil");
    for (files, text) in [
        (vec!["ci.yml"], evil),
        (vec!["ci.yml", "other.yml"], shown_text()),
    ] {
        let github = Github::start().await;
        github
            .now_answers("GET", PULLS, 200, json!([{ "number": 7 }]))
            .await;
        repository_on(&github).await;
        has_branch(&github, 1, "other-tree", "head-commit").await;
        pull_request_changes(&github, &files, &text).await;

        let answer = open(&github).await;

        assert_eq!(
            answer,
            PullRequestAnswer::Opened {
                number: 12,
                is_new: true
            }
        );
        let branch = new_branch(&github).await;
        assert!(branch.ends_with("-2"), "{branch}");
    }
}

#[tokio::test]
async fn goes_on_with_a_branch_that_an_earlier_try_left() {
    let github = Github::start().await;
    repository_on(&github).await;
    has_branch(&github, 9, "new-tree", "head-commit").await;

    let answer = open(&github).await;

    assert_eq!(
        answer,
        PullRequestAnswer::Opened {
            number: 12,
            is_new: true
        }
    );
    assert!(github.sent_to(REFS).await.is_empty());
}

#[tokio::test]
async fn leaves_a_branch_alone_that_has_something_else() {
    for (tree, parent) in [("other-tree", "head-commit"), ("new-tree", "other-commit")] {
        let github = Github::start().await;
        repository_on(&github).await;
        has_branch(&github, 1, tree, parent).await;

        let answer = open(&github).await;

        assert_eq!(
            answer,
            PullRequestAnswer::Opened {
                number: 12,
                is_new: true
            }
        );
        let branch = new_branch(&github).await;
        assert!(branch.ends_with("-2"), "{branch}");
    }
}

#[tokio::test]
async fn removes_its_branch_when_the_pull_request_is_refused() {
    let github = Github::start().await;
    let error = json!({
        "message": "Validation Failed", "errors": [{ "message": "Pull requests are disabled" }]
    });
    github.now_answers("POST", PULLS, 422, error).await;
    repository_on(&github).await;
    no_branch_yet(&github).await;
    new_branch_exists(&github).await;
    Mock::given(method("DELETE"))
        .respond_with(ResponseTemplate::new(204))
        .mount(&github.server)
        .await;

    let refusal = refusal(&github).await;

    assert_eq!(refusal.reason, RefusalReason::PullRequestRefused);
    assert_eq!(
        refusal.detail.as_deref(),
        Some("Validation Failed: Pull requests are disabled")
    );
    assert_eq!(refusal.left_branch, None);
    let branch = new_branch(&github).await;
    let last = github.changes().await.pop().unwrap();
    assert_eq!(last, format!("DELETE {REFS}/heads/{branch}"));
}

#[tokio::test]
async fn names_the_branch_that_it_could_not_remove() {
    let github = Github::start().await;
    github.now_answers("POST", PULLS, 500, json!({})).await;
    repository_on(&github).await;
    no_branch_yet(&github).await;
    new_branch_exists(&github).await;
    Mock::given(method("DELETE"))
        .respond_with(ResponseTemplate::new(500))
        .mount(&github.server)
        .await;

    let refusal = refusal(&github).await;

    assert_eq!(refusal.left_branch, Some(new_branch(&github).await));
}

#[tokio::test]
async fn never_removes_a_branch_that_someone_else_made_at_the_same_moment() {
    let github = Github::start().await;
    github.now_answers("POST", REFS, 502, json!({})).await;
    repository_on(&github).await;
    no_branch_yet(&github).await;
    has_branch(&github, 9, "new-tree", "head-commit").await;
    Mock::given(method("DELETE"))
        .respond_with(ResponseTemplate::new(204))
        .mount(&github.server)
        .await;

    let refusal = refusal(&github).await;

    assert_eq!(refusal.reason, RefusalReason::Failed);
    assert_eq!(refusal.left_branch, None);
    let changes = github.changes().await.join(" ");
    assert!(!changes.contains("DELETE"), "{changes}");
}

#[tokio::test]
async fn finds_the_pull_request_when_only_the_answer_was_lost() {
    let github = Github::start().await;
    github.now_answers("POST", PULLS, 502, json!({})).await;
    github
        .now_answers("GET", PULLS, 200, json!([{ "number": 12 }]))
        .await;
    repository_on(&github).await;

    let answer = open(&github).await;

    assert_eq!(
        answer,
        PullRequestAnswer::Opened {
            number: 12,
            is_new: true
        }
    );
}

#[tokio::test]
async fn says_when_the_rules_of_the_repository_forbid_the_branch() {
    let folder = tempfile::tempdir().unwrap();
    app_log::start(folder.path(), Path::new("/Users/mira"));
    let github = Github::start().await;
    let error = json!({ "message": "Repository rule violations found" });
    github.now_answers("POST", REFS, 422, error).await;
    repository_on(&github).await;

    let refusal = refusal(&github).await;

    assert_eq!(refusal.reason, RefusalReason::BranchRefused);
    assert_eq!(
        refusal.detail.as_deref(),
        Some("Repository rule violations found")
    );
    assert_eq!(refusal.left_branch, None);
    assert!(github.sent_to(PULLS).await.is_empty());
    let logged = "pull request: BranchRefused, Repository rule violations found\n";
    assert!(app_log::read().contains(logged));
}

const NOT_FOR_THE_APP: &str = "Resource not accessible by integration";

/// What GitHub says about the App's installations, and what the app makes of it.
#[tokio::test]
async fn says_whose_access_is_missing() {
    let elsewhere = json!([{ "account": { "login": "someone" }, "suspended_at": null }]);
    let suspended = json!([{ "account": { "login": "octo" }, "suspended_at": "2026-01-01" }]);
    let installed = json!([{ "account": { "login": "Octo" }, "suspended_at": null }]);
    for (can_push, installations, expected) in [
        (true, json!([]), RefusalReason::AppNotInstalled),
        (true, elsewhere, RefusalReason::AppNotInstalled),
        (true, suspended, RefusalReason::AppNotInstalled),
        (
            true,
            installed.clone(),
            RefusalReason::RepositoryNotSelected,
        ),
        (false, installed, RefusalReason::NoWriteAccess),
    ] {
        let github = Github::start().await;
        let refused = json!({ "message": NOT_FOR_THE_APP });
        github.now_answers("POST", TREES, 403, refused).await;
        github
            .now_answers("GET", "/repos/octo/one", 200, repository(can_push))
            .await;
        repository_on(&github).await;
        let installations = json!({ "installations": installations });
        github
            .answers("GET", "/user/installations", 200, installations)
            .await;

        assert_eq!(refusal(&github).await.reason, expected);
    }
}

#[tokio::test]
async fn takes_a_private_repository_it_cannot_see_for_one_that_was_not_selected() {
    let github = Github::start().await;
    github
        .answers("GET", "/repos/octo/one", 404, json!({}))
        .await;
    let installed = json!({ "installations": [{ "account": { "login": "octo" } }] });
    github
        .answers("GET", "/user/installations", 200, installed)
        .await;

    assert_eq!(
        refusal(&github).await.reason,
        RefusalReason::RepositoryNotSelected
    );
}

#[tokio::test]
async fn tells_the_other_reasons_apart() {
    let forbidden = || ResponseTemplate::new(403).set_body_json(json!({ "message": "no" }));
    for (answer, expected) in [
        (
            forbidden().insert_header("x-github-sso", "required; url=https://github.com/x"),
            RefusalReason::OrganizationSignIn,
        ),
        (
            forbidden().insert_header("x-ratelimit-remaining", "0"),
            RefusalReason::RateLimited,
        ),
        (ResponseTemplate::new(429), RefusalReason::RateLimited),
        (
            // GitHub doesn't always send a header with this one.
            ResponseTemplate::new(403).set_body_json(
                json!({ "message": "You have exceeded a secondary rate limit. Please wait." }),
            ),
            RefusalReason::RateLimited,
        ),
        (
            ResponseTemplate::new(301).insert_header("location", "https://evil.test/"),
            RefusalReason::Moved,
        ),
        (ResponseTemplate::new(500), RefusalReason::Failed),
    ] {
        let github = Github::start().await;
        Mock::given(path("/repos/octo/one"))
            .respond_with(answer)
            .mount(&github.server)
            .await;

        assert_eq!(refusal(&github).await.reason, expected);
    }
}

#[tokio::test]
async fn says_when_the_file_is_gone() {
    let github = Github::start().await;
    github.now_answers("GET", FILE, 404, json!({})).await;
    repository_on(&github).await;

    assert_eq!(refusal(&github).await.reason, RefusalReason::FileGone);
}

#[tokio::test]
async fn asks_for_a_new_sign_in_when_github_no_longer_accepts_the_token() {
    let github = Github::start().await;
    github
        .answers("GET", "/repos/octo/one", 401, json!({}))
        .await;

    assert_eq!(open(&github).await, PullRequestAnswer::SignInNeeded);

    assert_eq!(github.store.text(), "");
}

#[tokio::test]
async fn asks_github_nothing_while_nobody_is_signed_in() {
    let github = Github::start().await;
    let pull_requests = backyard_core::pull_request::PullRequests::new(
        support::CLIENT_ID,
        github.endpoints(),
        github.store.clone(),
    );

    let answer = pull_requests.open(&choice(), &shown().version, NOW).await;

    assert_eq!(answer.unwrap(), PullRequestAnswer::SignInNeeded);
    assert!(github.server.received_requests().await.unwrap().is_empty());
}
