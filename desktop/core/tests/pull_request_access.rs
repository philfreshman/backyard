//! What the window learns about the sign-in for pull requests.

mod support;

use backyard_core::pull_request::{PullRequestAccess, PullRequests};
use support::{Github, MemoryStore, CLIENT_ID};

async fn with_locked_keychain() -> Github {
    Github::with_store(MemoryStore {
        is_locked: true,
        ..MemoryStore::default()
    })
    .await
}

#[tokio::test]
async fn touches_neither_the_keychain_nor_github_without_an_app() {
    // Reading this keychain would fail, so the answer shows that nobody tried.
    let github = with_locked_keychain().await;
    let pull_requests = PullRequests::new("", github.endpoints(), github.store.clone());

    assert_eq!(pull_requests.access().await, PullRequestAccess::Unavailable);
    assert!(pull_requests.sign_in().is_err());
    assert!(github.server.received_requests().await.unwrap().is_empty());
}

#[tokio::test]
async fn says_who_is_signed_in() {
    let github = Github::start().await;
    let pull_requests = PullRequests::new(CLIENT_ID, github.endpoints(), github.store.clone());
    assert_eq!(pull_requests.access().await, PullRequestAccess::SignedOut);

    let pull_requests = github.pull_requests().await;

    let login = Some("octo".into());
    assert_eq!(
        pull_requests.access().await,
        PullRequestAccess::SignedIn { login }
    );
}

#[tokio::test]
async fn does_not_take_a_locked_keychain_for_signed_out() {
    let github = with_locked_keychain().await;
    let pull_requests = PullRequests::new(CLIENT_ID, github.endpoints(), github.store.clone());

    let PullRequestAccess::Unreadable { error } = pull_requests.access().await else {
        panic!("the keychain can't be read");
    };

    assert!(error.contains("locked"), "{error}");
}
