//! Signing in to the GitHub App for pull requests, and what becomes of its tokens.

mod support;

use backyard_core::pull_request::SignInEnd;
use backyard_core::redact;
use serde_json::json;
use std::time::Duration;
use support::{tokens, Github, MemoryStore, DEVICE_GRANT, HOUR, NOW, RENEWAL_GRANT};
use wiremock::matchers::path;
use wiremock::{Mock, ResponseTemplate};

#[tokio::test]
async fn signs_in_with_a_code_and_remembers_it_after_a_restart() {
    let github = Github::start().await;
    github.hands_out_codes(900).await;
    let pending = json!({ "error": "authorization_pending" });
    github.token_answers(DEVICE_GRANT, 2, pending).await;
    github.token_answers(DEVICE_GRANT, 1, tokens("first")).await;
    github.knows_the_user().await;
    let sign_in = github.sign_in();
    assert_eq!(sign_in.user().await.unwrap(), None);

    let code = sign_in.start().await.unwrap();
    let end = sign_in.finish(|| NOW).await.unwrap();

    assert_eq!(code, "WORD-CODE");
    assert_eq!(end, SignInEnd::SignedIn);
    let user = github.sign_in().user().await.unwrap().unwrap();
    assert_eq!(user.login.as_deref(), Some("octo"));
    let asked = github.sent_to("/login/device/code").await;
    assert_eq!(asked, ["client_id=test-client&scope=offline_access"]);
}

#[tokio::test]
async fn the_code_can_be_told_from_other_text_once_the_app_has_it() {
    let github = Github::start().await;
    github.hands_out_codes(900).await;

    github.sign_in().start().await.unwrap();

    let text = redact::without_secrets("typed word-code, not WORD-CODE");
    assert_eq!(text, "typed word-code, not [hidden]");
}

#[tokio::test]
async fn says_how_a_sign_in_ended_without_access() {
    for (error, expected) in [
        ("access_denied", SignInEnd::Denied),
        ("expired_token", SignInEnd::Expired),
    ] {
        let github = Github::start().await;
        github.hands_out_codes(900).await;
        github
            .token_answers(DEVICE_GRANT, 1, json!({ "error": error }))
            .await;
        let sign_in = github.sign_in();
        sign_in.start().await.unwrap();

        assert_eq!(sign_in.finish(|| NOW).await.unwrap(), expected);
        assert_eq!(sign_in.user().await.unwrap(), None);
    }
}

#[tokio::test]
async fn stops_asking_once_the_code_is_too_old() {
    let github = Github::start().await;
    github.hands_out_codes(0).await;
    let sign_in = github.sign_in();
    sign_in.start().await.unwrap();

    assert_eq!(sign_in.finish(|| NOW).await.unwrap(), SignInEnd::Expired);
}

#[tokio::test]
async fn keeps_waiting_through_a_short_failure() {
    let github = Github::start().await;
    github.hands_out_codes(900).await;
    let slower = json!({ "error": "slow_down", "interval": 0 });
    github.token_answers(DEVICE_GRANT, 1, slower).await;
    github
        .token_answers(DEVICE_GRANT, 1, json!("no answer"))
        .await;
    github.token_answers(DEVICE_GRANT, 1, tokens("first")).await;
    github.knows_the_user().await;
    let sign_in = github.sign_in();
    sign_in.start().await.unwrap();

    assert_eq!(sign_in.finish(|| NOW).await.unwrap(), SignInEnd::SignedIn);
}

#[tokio::test]
async fn names_what_is_wrong_with_the_app_itself() {
    let github = Github::start().await;
    let error = json!({ "error": "device_flow_disabled" });
    github
        .answers("POST", "/login/device/code", 200, error)
        .await;

    let error = github.sign_in().start().await.unwrap_err().to_string();

    assert!(error.contains("device_flow_disabled"), "{error}");
}

#[tokio::test]
async fn keeps_nothing_of_a_sign_in_that_was_cancelled() {
    let github = Github::start().await;
    github.hands_out_codes(900).await;
    github.token_answers(DEVICE_GRANT, 1, tokens("first")).await;
    let sign_in = github.sign_in();
    sign_in.start().await.unwrap();

    sign_in.cancel();

    assert_eq!(sign_in.finish(|| NOW).await.unwrap(), SignInEnd::Cancelled);
    assert_eq!(github.store.text(), "");
}

#[tokio::test]
async fn keeps_nothing_when_the_user_leaves_just_after_github_handed_out_the_tokens() {
    let github = Github::start().await;
    github.hands_out_codes(900).await;
    github.token_answers(DEVICE_GRANT, 1, tokens("first")).await;
    github.takes_back_tokens().await;
    let slow_user = ResponseTemplate::new(200)
        .set_body_json(json!({ "login": "octo" }))
        .set_delay(Duration::from_millis(500));
    Mock::given(path("/user"))
        .respond_with(slow_user)
        .mount(&github.server)
        .await;
    let sign_in = github.sign_in();
    sign_in.start().await.unwrap();

    let leave = async {
        while github.sent_to("/user").await.is_empty() {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        sign_in.sign_out().await.unwrap();
    };
    let (end, ()) = tokio::join!(sign_in.finish(|| NOW), leave);

    assert_eq!(end.unwrap(), SignInEnd::Cancelled);
    assert_eq!(github.store.text(), "");
    assert_eq!(github.sent_to("/credentials/revoke").await.len(), 1);
}

#[tokio::test]
async fn takes_the_tokens_back_when_the_keychain_refuses_them() {
    let github = Github::with_store(MemoryStore {
        is_broken: true,
        ..MemoryStore::default()
    })
    .await;
    github.hands_out_codes(900).await;
    github.token_answers(DEVICE_GRANT, 1, tokens("first")).await;
    github.knows_the_user().await;
    github.takes_back_tokens().await;
    let sign_in = github.sign_in();
    sign_in.start().await.unwrap();

    let error = sign_in.finish(|| NOW).await.unwrap_err().to_string();

    assert!(error.contains("locked"), "{error}");
    assert_eq!(sign_in.user().await.unwrap(), None);
    let revoked = github.sent_to("/credentials/revoke").await;
    assert_eq!(
        revoked,
        [r#"{"credentials":["first pass","first renewal"]}"#]
    );
}

#[tokio::test]
async fn uses_a_token_until_shortly_before_it_expires() {
    let github = Github::start().await;
    let sign_in = github.signed_in().await;
    github
        .token_answers(RENEWAL_GRANT, 1, tokens("second"))
        .await;

    let early = sign_in.token(NOW + 7 * HOUR).await.unwrap().unwrap();
    let late = sign_in.token(NOW + 8 * HOUR).await.unwrap().unwrap();

    assert_eq!(early.expose(), "first pass");
    assert_eq!(late.expose(), "second pass");
    let renewals = github.sent_to("/login/oauth/access_token").await;
    assert_eq!(
        renewals.last().unwrap(),
        "client_id=test-client&grant_type=refresh_token&refresh_token=first+renewal"
    );
    // A renewal works only once, so the next start needs the new one.
    let restarted = github.sign_in().token(NOW + 9 * HOUR).await.unwrap();
    assert_eq!(restarted.unwrap().expose(), "second pass");
    assert!(!github.store.text().contains("first"));
}

#[tokio::test]
async fn renews_only_once_when_two_ask_at_the_same_time() {
    let github = Github::start().await;
    let sign_in = github.signed_in().await;
    github
        .token_answers(RENEWAL_GRANT, 1, tokens("second"))
        .await;

    let later = NOW + 9 * HOUR;
    let (one, two) = tokio::join!(sign_in.token(later), sign_in.token(later));

    for token in [one, two] {
        assert_eq!(token.unwrap().unwrap().expose(), "second pass");
    }
}

#[tokio::test]
async fn is_signed_out_when_github_no_longer_renews() {
    let github = Github::start().await;
    let sign_in = github.signed_in().await;
    let revoked = json!({ "error": "bad_refresh_token" });
    github.token_answers(RENEWAL_GRANT, 1, revoked).await;

    assert_eq!(sign_in.token(NOW + 9 * HOUR).await.unwrap(), None);
    assert_eq!(sign_in.user().await.unwrap(), None);
    assert_eq!(github.store.text(), "");
}

#[tokio::test]
async fn stays_signed_in_when_github_cannot_be_reached() {
    let github = Github::start().await;
    let sign_in = github.signed_in().await;
    github
        .answers("POST", "/login/oauth/access_token", 503, json!({}))
        .await;

    assert!(sign_in.token(NOW + 9 * HOUR).await.is_err());
    assert!(sign_in.user().await.unwrap().is_some());
}

#[tokio::test]
async fn signing_out_revokes_and_forgets_the_tokens() {
    let github = Github::start().await;
    let sign_in = github.signed_in().await;
    github.takes_back_tokens().await;

    assert!(sign_in.sign_out().await.unwrap());

    assert_eq!(sign_in.user().await.unwrap(), None);
    assert_eq!(github.store.text(), "");
    let revoked = github.sent_to("/credentials/revoke").await;
    assert_eq!(
        revoked,
        [r#"{"credentials":["first pass","first renewal"]}"#]
    );
}

#[tokio::test]
async fn signing_out_works_offline_and_says_that_github_was_not_told() {
    let github = Github::start().await;
    let sign_in = github.signed_in().await;

    assert!(!sign_in.sign_out().await.unwrap());

    assert_eq!(github.store.text(), "");
}
