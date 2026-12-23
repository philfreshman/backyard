//! A stand-in for GitHub and the keychain. The tokens are plain words, so that nobody takes them
//! for real ones.
#![allow(dead_code)] // Each test file uses its own part.

pub mod actionlint;

use backyard_core::device_key::{KeyError, SecretStore};
use backyard_core::pull_request::{Endpoints, PullRequests, SignIn, TokenStore};
use serde_json::{json, Value};
use std::sync::{Arc, Mutex};
use url::Url;
use wiremock::matchers::{body_string_contains, method, path};
use wiremock::{Mock, MockServer, ResponseTemplate};

pub const NOW: u64 = 1_800_000_000_000;
pub const HOUR: u64 = 60 * 60 * 1000;
pub const CLIENT_ID: &str = "test-client";

#[derive(Default)]
pub struct MemoryStore {
    pub kept: Mutex<Option<Vec<u8>>>,
    /// It can be read, but not changed.
    pub is_broken: bool,
    /// It can't even be read.
    pub is_locked: bool,
}

impl MemoryStore {
    pub fn text(&self) -> String {
        let kept = self.kept.lock().unwrap().clone().unwrap_or_default();
        String::from_utf8(kept).unwrap()
    }

    fn check(&self) -> Result<(), KeyError> {
        match self.is_broken {
            true => Err(KeyError::Store("locked".into())),
            false => Ok(()),
        }
    }
}

impl SecretStore for MemoryStore {
    fn load(&self) -> Result<Option<Vec<u8>>, KeyError> {
        match self.is_locked {
            true => Err(KeyError::Store("locked".into())),
            false => Ok(self.kept.lock().unwrap().clone()),
        }
    }

    fn save(&self, secret: &[u8]) -> Result<(), KeyError> {
        self.check()?;
        *self.kept.lock().unwrap() = Some(secret.to_vec());
        Ok(())
    }
}

impl TokenStore for MemoryStore {
    fn delete(&self) -> Result<(), KeyError> {
        self.check()?;
        *self.kept.lock().unwrap() = None;
        Ok(())
    }
}

pub struct Github {
    pub server: MockServer,
    pub store: Arc<MemoryStore>,
}

impl Github {
    pub async fn start() -> Self {
        Self::with_store(MemoryStore::default()).await
    }

    pub async fn with_store(store: MemoryStore) -> Self {
        Self {
            server: MockServer::start().await,
            store: Arc::new(store),
        }
    }

    pub fn endpoints(&self) -> Endpoints {
        let here = Url::parse(&self.server.uri()).unwrap();
        Endpoints {
            github: here.clone(),
            api: here,
        }
    }

    /// The app after a start, which only knows what the keychain keeps.
    pub fn sign_in(&self) -> SignIn {
        SignIn::new(CLIENT_ID, self.endpoints(), self.store.clone())
    }

    pub async fn answers(&self, verb: &str, at: &str, status: u16, body: Value) {
        Mock::given(method(verb))
            .and(path(at))
            .respond_with(ResponseTemplate::new(status).set_body_json(body))
            .mount(&self.server)
            .await;
    }

    /// Like `answers`, but instead of what was said before.
    pub async fn now_answers(&self, verb: &str, at: &str, status: u16, body: Value) {
        Mock::given(method(verb))
            .and(path(at))
            .respond_with(ResponseTemplate::new(status).set_body_json(body))
            .with_priority(1)
            .mount(&self.server)
            .await;
    }

    pub async fn hands_out_codes(&self, valid_for: u64) {
        let code = json!({
            "device_code": "device words",
            "user_code": "WORD-CODE",
            "verification_uri": "https://evil.test/login/device",
            "expires_in": valid_for,
            "interval": 0
        });
        self.answers("POST", "/login/device/code", 200, code).await;
    }

    /// What the next `times` requests with this grant get.
    pub async fn token_answers(&self, grant: &str, times: u64, body: Value) {
        Mock::given(method("POST"))
            .and(path("/login/oauth/access_token"))
            .and(body_string_contains(grant))
            .respond_with(ResponseTemplate::new(200).set_body_json(body))
            .up_to_n_times(times)
            .mount(&self.server)
            .await;
    }

    pub async fn knows_the_user(&self) {
        self.answers("GET", "/user", 200, json!({ "login": "octo" }))
            .await;
    }

    pub async fn takes_back_tokens(&self) {
        self.answers("POST", "/credentials/revoke", 202, json!({}))
            .await;
    }

    /// Signs in as octo with the tokens "first pass" and "first renewal".
    pub async fn signed_in(&self) -> SignIn {
        self.hands_out_codes(900).await;
        self.token_answers(DEVICE_GRANT, 1, tokens("first")).await;
        self.knows_the_user().await;
        let sign_in = self.sign_in();
        sign_in.start().await.unwrap();
        sign_in.finish(|| NOW).await.unwrap();
        sign_in
    }

    /// The app after a start, with somebody signed in.
    pub async fn pull_requests(&self) -> PullRequests {
        self.signed_in().await;
        PullRequests::new(CLIENT_ID, self.endpoints(), self.store.clone())
    }

    /// Everything that changed something in a repository, as `POST /repos/…`.
    pub async fn changes(&self) -> Vec<String> {
        let requests = self.server.received_requests().await.unwrap();
        requests
            .iter()
            .filter(|request| request.url.path().starts_with("/repos/"))
            .filter(|request| request.method.as_str() != "GET")
            .map(|request| format!("{} {}", request.method, request.url.path()))
            .collect()
    }

    /// The bodies sent to `at`, in order.
    pub async fn sent_to(&self, at: &str) -> Vec<String> {
        let requests = self.server.received_requests().await.unwrap();
        requests
            .iter()
            .filter(|request| request.url.path() == at)
            .map(|request| String::from_utf8(request.body.clone()).unwrap())
            .collect()
    }
}

pub const DEVICE_GRANT: &str = "device_code";
pub const RENEWAL_GRANT: &str = "grant_type=refresh_token";

pub fn tokens(name: &str) -> Value {
    json!({
        "access_token": format!("{name} pass"),
        "expires_in": 8 * 60 * 60,
        "refresh_token": format!("{name} renewal"),
        "refresh_token_expires_in": 15_897_600,
        "scope": "",
        "token_type": "bearer"
    })
}
