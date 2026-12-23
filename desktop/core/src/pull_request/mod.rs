//! Opens the pull request with a changed workflow for the user (docs/pull-request.md).
//!
//! The user signs in to a second, small GitHub App. Its tokens stay on this machine: Backyard's
//! server never sees them, and neither does the window.

mod github;
mod open;
mod sign_in;
mod token;

use crate::workflow_edit::WorkflowChoice;
use github::RepositoryApi;
use serde::Serialize;
use std::sync::Arc;

pub use github::Endpoints;
pub use open::{PullRequestAnswer, PullRequestRefusal, RefusalReason};
pub use sign_in::{SignIn, SignInEnd, SignInError, SignedInUser};
pub use token::{Token, TokenStore};

/// What the window may know about the sign-in.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "state", rename_all = "camelCase")]
pub enum PullRequestAccess {
    /// Backyard has no App for pull requests yet, so the window doesn't offer them.
    Unavailable,
    SignedOut,
    SignedIn {
        login: Option<String>,
    },
    /// The keychain is locked or the user didn't allow it, so nobody knows.
    Unreadable {
        error: String,
    },
}

pub struct PullRequests {
    /// None as long as there is no App to sign in to.
    sign_in: Option<SignIn>,
    endpoints: Endpoints,
    http: reqwest::Client,
    /// A second click waits for the first, and then finds its pull request.
    busy: tokio::sync::Mutex<()>,
}

impl PullRequests {
    pub fn new(client_id: &str, endpoints: Endpoints, store: Arc<dyn TokenStore>) -> Self {
        let has_app = !client_id.is_empty();
        Self {
            sign_in: has_app.then(|| SignIn::new(client_id, endpoints.clone(), store)),
            endpoints,
            http: github::http_client(),
            busy: tokio::sync::Mutex::default(),
        }
    }

    pub fn sign_in(&self) -> Result<&SignIn, SignInError> {
        self.sign_in.as_ref().ok_or(SignInError::NoApp)
    }

    pub async fn access(&self) -> PullRequestAccess {
        let Some(sign_in) = &self.sign_in else {
            return PullRequestAccess::Unavailable;
        };
        match sign_in.user().await {
            Ok(Some(user)) => PullRequestAccess::SignedIn { login: user.login },
            Ok(None) => PullRequestAccess::SignedOut,
            Err(error) => PullRequestAccess::Unreadable {
                error: error.to_string(),
            },
        }
    }

    /// Opens the pull request with the change that was shown for `version`.
    pub async fn open(
        &self,
        choice: &WorkflowChoice,
        version: &str,
        now_ms: u64,
    ) -> Result<PullRequestAnswer, SignInError> {
        let sign_in = self.sign_in()?;
        let _turn = self.busy.lock().await;
        let Some(token) = sign_in.token(now_ms).await? else {
            return Ok(PullRequestAnswer::SignInNeeded);
        };
        let github = RepositoryApi {
            http: &self.http,
            api: &self.endpoints.api,
            token,
            name: &choice.repository,
        };
        let answer = open::open(&github, choice, version).await;
        if answer == PullRequestAnswer::SignInNeeded {
            sign_in.forget().await?;
        }
        Ok(answer)
    }
}
