//! Signs the user in to the GitHub App for pull requests with GitHub's device flow: the user types
//! a code on github.com. Neither this app nor Backyard's server needs a secret of the App for that.

use super::github::{http_client, join, Endpoints};
use super::token::{GrantedTokens, StoredTokens, Token, TokenStore};
use crate::device_key::KeyError;
use crate::redact;
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::time::Instant;

const DEVICE_GRANT: &str = "urn:ietf:params:oauth:grant-type:device_code";
const RENEWAL_GRANT: &str = "refresh_token";
/// Asks for a token that expires, whatever the App's settings say. It gives no access.
const EXPIRING: &str = "offline_access";
/// GitHub wants this much more time between two questions after `slow_down`.
const SLOW_DOWN: Duration = Duration::from_secs(5);

/// None of these may name a token: they end up in the window.
#[derive(Debug, thiserror::Error)]
pub enum SignInError {
    #[error("this version of Backyard can't open pull requests")]
    NoApp,
    #[error("GitHub could not be reached: {0}")]
    Unreachable(#[from] reqwest::Error),
    #[error("GitHub answered with status {0}")]
    Status(u16),
    #[error("GitHub refused the sign-in ({0})")]
    Refused(String),
    #[error("the keychain with the sign-in can't be used: {0}")]
    Store(#[from] KeyError),
    #[error("the keychain didn't answer")]
    StoreCrashed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum SignInEnd {
    SignedIn,
    /// The user chose Cancel on GitHub.
    Denied,
    Expired,
    /// The user went away from it here, or started again.
    Cancelled,
}

/// Whose access the app has.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SignedInUser {
    /// None if GitHub didn't say it.
    pub login: Option<String>,
}

/// A sign-in that waits for the user to type the code on GitHub.
#[derive(Clone)]
struct Pending {
    number: u64,
    device_code: Token,
    interval: Duration,
    expires_at: Instant,
}

#[derive(Default)]
struct PendingSlot {
    last_number: u64,
    pending: Option<Pending>,
}

enum Kept {
    NotRead,
    SignedOut,
    SignedIn(StoredTokens),
}

pub struct SignIn {
    client_id: String,
    endpoints: Endpoints,
    http: reqwest::Client,
    store: Arc<dyn TokenStore>,
    /// Locked during a renewal, because each renewal token works only once.
    kept: tokio::sync::Mutex<Kept>,
    slot: Mutex<PendingSlot>,
}

/// GitHub answers with status 200 also when it refuses.
#[derive(Deserialize)]
#[serde(untagged)]
enum OauthAnswer<T> {
    Refused {
        error: String,
        interval: Option<u64>,
    },
    Granted(T),
}

#[derive(Deserialize)]
struct DeviceCode {
    device_code: Token,
    user_code: String,
    expires_in: u64,
    interval: u64,
}

#[derive(Deserialize)]
struct User {
    login: String,
}

impl SignIn {
    pub fn new(client_id: &str, endpoints: Endpoints, store: Arc<dyn TokenStore>) -> Self {
        Self {
            client_id: client_id.into(),
            endpoints,
            http: http_client(),
            store,
            kept: tokio::sync::Mutex::new(Kept::NotRead),
            slot: Mutex::default(),
        }
    }

    /// Whose access the app has, or None if nobody is signed in.
    pub async fn user(&self) -> Result<Option<SignedInUser>, SignInError> {
        let mut kept = self.kept.lock().await;
        Ok(self.read(&mut kept).await?.map(|tokens| SignedInUser {
            login: tokens.login.clone(),
        }))
    }

    /// Begins a sign-in and returns the code that the user types on GitHub. An earlier one that
    /// still waits is cancelled.
    pub async fn start(&self) -> Result<String, SignInError> {
        let form = [("client_id", self.client_id.as_str()), ("scope", EXPIRING)];
        let code: DeviceCode = match self.ask("login/device/code", &form).await? {
            OauthAnswer::Granted(code) => code,
            OauthAnswer::Refused { error, .. } => return Err(SignInError::Refused(error)),
        };
        redact::remember(&code.user_code);
        self.wait_for(&code);
        Ok(code.user_code)
    }

    fn wait_for(&self, code: &DeviceCode) {
        let mut slot = self.slot.lock().unwrap();
        slot.last_number += 1;
        slot.pending = Some(Pending {
            number: slot.last_number,
            device_code: code.device_code.clone(),
            interval: Duration::from_secs(code.interval),
            expires_at: Instant::now() + Duration::from_secs(code.expires_in),
        });
    }

    /// Waits until the user has typed the code on GitHub, and keeps the tokens.
    pub async fn finish(&self, now_ms: impl Fn() -> u64) -> Result<SignInEnd, SignInError> {
        let Some(pending) = self.slot.lock().unwrap().pending.clone() else {
            return Ok(SignInEnd::Cancelled);
        };
        let granted = match self.poll(&pending).await {
            Ok(Ok(granted)) => granted,
            Ok(Err(end)) => {
                self.close(pending.number);
                return Ok(end);
            }
            Err(error) => {
                self.close(pending.number);
                return Err(error);
            }
        };
        let mut tokens = StoredTokens::new(granted, None, now_ms());
        tokens.login = self.login_of(&tokens.access).await;
        let mut kept = self.kept.lock().await;
        // Only now, so that signing out until the last moment wins over this sign-in.
        if !self.close(pending.number) {
            self.revoke(&tokens).await;
            return Ok(SignInEnd::Cancelled);
        }
        if let Err(error) = self.save(&tokens).await {
            // Nobody could sign out of these any more.
            self.revoke(&tokens).await;
            return Err(error);
        }
        *kept = Kept::SignedIn(tokens);
        Ok(SignInEnd::SignedIn)
    }

    /// Gives up the sign-in that waits, if there is one.
    pub fn cancel(&self) {
        self.slot.lock().unwrap().pending = None;
    }

    fn is_waiting(&self, number: u64) -> bool {
        let slot = self.slot.lock().unwrap();
        slot.pending.as_ref().map(|pending| pending.number) == Some(number)
    }

    /// Ends the sign-in `number`. False if it was cancelled before.
    fn close(&self, number: u64) -> bool {
        let is_current = self.is_waiting(number);
        if is_current {
            self.cancel();
        }
        is_current
    }

    /// Asks GitHub until the user has decided, or the code is of no use any more.
    async fn poll(
        &self,
        pending: &Pending,
    ) -> Result<Result<GrantedTokens, SignInEnd>, SignInError> {
        let mut interval = pending.interval;
        let form = [
            ("client_id", self.client_id.as_str()),
            ("device_code", pending.device_code.expose()),
            ("grant_type", DEVICE_GRANT),
        ];
        loop {
            tokio::time::sleep(interval).await;
            if !self.is_waiting(pending.number) {
                return Ok(Err(SignInEnd::Cancelled));
            }
            if Instant::now() >= pending.expires_at {
                return Ok(Err(SignInEnd::Expired));
            }
            let (error, new_interval) = match self.ask("login/oauth/access_token", &form).await {
                Ok(OauthAnswer::Granted(granted)) => return Ok(Ok(granted)),
                Ok(OauthAnswer::Refused { error, interval }) => (error, interval),
                // The machine may have been asleep. The code stays valid.
                Err(_) => continue,
            };
            match error.as_str() {
                "authorization_pending" => {}
                "slow_down" => {
                    interval = new_interval.map_or(interval + SLOW_DOWN, Duration::from_secs)
                }
                "access_denied" => return Ok(Err(SignInEnd::Denied)),
                "expired_token" => return Ok(Err(SignInEnd::Expired)),
                _ => return Err(SignInError::Refused(error)),
            }
        }
    }

    /// A token that works for a while, renewed if necessary. None if nobody is signed in any more.
    pub async fn token(&self, now_ms: u64) -> Result<Option<Token>, SignInError> {
        let mut kept = self.kept.lock().await;
        let Some(tokens) = self.read(&mut kept).await? else {
            return Ok(None);
        };
        if !tokens.needs_renewal(now_ms) {
            return Ok(Some(tokens.access.clone()));
        }
        let old = tokens.clone();
        let Some(renewed) = self.renew(&old, now_ms).await? else {
            *kept = Kept::SignedOut;
            // What is left in the keychain no longer opens anything.
            let _ = self.delete().await;
            return Ok(None);
        };
        // If this fails, the new tokens still work until the app quits.
        let _ = self.save(&renewed).await;
        let access = renewed.access.clone();
        *kept = Kept::SignedIn(renewed);
        Ok(Some(access))
    }

    /// None if GitHub refuses, for example because the user took the access away there.
    async fn renew(
        &self,
        old: &StoredTokens,
        now_ms: u64,
    ) -> Result<Option<StoredTokens>, SignInError> {
        let Some(refresh) = &old.refresh else {
            return Ok(None);
        };
        let form = [
            ("client_id", self.client_id.as_str()),
            ("grant_type", RENEWAL_GRANT),
            ("refresh_token", refresh.0.expose()),
        ];
        Ok(match self.ask("login/oauth/access_token", &form).await? {
            OauthAnswer::Granted(granted) => {
                Some(StoredTokens::new(granted, old.login.clone(), now_ms))
            }
            OauthAnswer::Refused { .. } => None,
        })
    }

    /// Forgets a sign-in whose token GitHub no longer accepts.
    pub async fn forget(&self) -> Result<(), SignInError> {
        let mut kept = self.kept.lock().await;
        *kept = Kept::SignedOut;
        self.delete().await
    }

    /// Forgets the tokens and has GitHub revoke them. Returns whether GitHub took that in.
    pub async fn sign_out(&self) -> Result<bool, SignInError> {
        self.cancel();
        let mut kept = self.kept.lock().await;
        let tokens = self.read(&mut kept).await?.cloned();
        let is_revoked = match &tokens {
            Some(tokens) => self.revoke(tokens).await,
            None => true,
        };
        self.delete().await?;
        *kept = Kept::SignedOut;
        Ok(is_revoked)
    }

    /// Needs no secret of the App: whoever has a token may have it revoked.
    async fn revoke(&self, tokens: &StoredTokens) -> bool {
        let url = join(&self.endpoints.api, "credentials/revoke");
        let body = json!({ "credentials": tokens.all() });
        let answer = self.http.post(url).json(&body).send().await;
        answer.is_ok_and(|response| response.status().is_success())
    }

    async fn login_of(&self, access: &Token) -> Option<String> {
        let url = join(&self.endpoints.api, "user");
        let request = self.http.get(url).bearer_auth(access.expose());
        let user: User = request.send().await.ok()?.json().await.ok()?;
        Some(user.login)
    }

    /// The tokens go into the body: an address may end up in a log.
    async fn ask<T: DeserializeOwned>(
        &self,
        path: &str,
        form: &[(&str, &str)],
    ) -> Result<OauthAnswer<T>, SignInError> {
        let request = self.http.post(join(&self.endpoints.github, path));
        let response = request
            .header(reqwest::header::ACCEPT, "application/json")
            .form(form)
            .send()
            .await?;
        if !response.status().is_success() {
            return Err(SignInError::Status(response.status().as_u16()));
        }
        Ok(response.json().await?)
    }

    /// The tokens, from the keychain if it wasn't asked yet.
    async fn read<'a>(&self, kept: &'a mut Kept) -> Result<Option<&'a StoredTokens>, SignInError> {
        if matches!(kept, Kept::NotRead) {
            let saved = self.with_store(|store| store.load()).await?;
            // Something unreadable is of no use, and a new sign-in replaces it.
            *kept = match saved.and_then(|bytes| serde_json::from_slice(&bytes).ok()) {
                Some(tokens) => Kept::SignedIn(tokens),
                None => Kept::SignedOut,
            };
        }
        Ok(match kept {
            Kept::SignedIn(tokens) => Some(tokens),
            Kept::NotRead | Kept::SignedOut => None,
        })
    }

    async fn save(&self, tokens: &StoredTokens) -> Result<(), SignInError> {
        let bytes = serde_json::to_vec(tokens).expect("plain text and numbers");
        self.with_store(move |store| store.save(&bytes)).await
    }

    async fn delete(&self) -> Result<(), SignInError> {
        self.with_store(|store| store.delete()).await
    }

    /// The keychain may wait for the user, and on Linux it can't be asked from async code.
    async fn with_store<T: Send + 'static>(
        &self,
        action: impl FnOnce(&dyn TokenStore) -> Result<T, KeyError> + Send + 'static,
    ) -> Result<T, SignInError> {
        let store = self.store.clone();
        let result = tokio::task::spawn_blocking(move || action(store.as_ref())).await;
        Ok(result.map_err(|_| SignInError::StoreCrashed)??)
    }
}
