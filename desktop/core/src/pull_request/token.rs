//! The user's GitHub tokens: how they are kept, and that they don't leak.

use crate::device_key::{KeyError, SecretStore};
use crate::redact;
use serde::{Deserialize, Serialize, Serializer};
use std::fmt;

/// A token is renewed this long before it expires, so that it lasts for the whole pull request.
const RENEW_BEFORE_MS: u64 = 5 * 60 * 1000;
const MS_PER_SECOND: u64 = 1000;

/// Where the tokens live (the OS keychain in the app).
pub trait TokenStore: SecretStore + Send + Sync {
    /// Succeeds if there is nothing to delete.
    fn delete(&self) -> Result<(), KeyError>;
}

/// A secret text. It can't be printed or sent to the window by accident.
#[derive(Clone, PartialEq, Eq, Deserialize)]
#[serde(transparent)]
pub struct Token(#[serde(deserialize_with = "redact::remembered")] String);

impl Token {
    pub fn expose(&self) -> &str {
        &self.0
    }
}

impl fmt::Debug for Token {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("Token(hidden)")
    }
}

/// `Token` can't be serialized by itself; only what goes to the keychain names this.
fn exposed<S: Serializer>(token: &Token, serializer: S) -> Result<S::Ok, S::Error> {
    serializer.serialize_str(token.expose())
}

/// GitHub's answer to a sign-in or a renewal.
#[derive(Deserialize)]
pub struct GrantedTokens {
    access_token: Token,
    expires_in: Option<u64>,
    refresh_token: Option<Token>,
}

/// What the keychain keeps.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct StoredTokens {
    #[serde(serialize_with = "exposed")]
    pub access: Token,
    /// None if it never expires.
    expires_at_ms: Option<u64>,
    pub refresh: Option<RefreshToken>,
    /// Who signed in, if GitHub said it.
    pub login: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(transparent)]
pub struct RefreshToken(#[serde(serialize_with = "exposed")] pub Token);

impl StoredTokens {
    pub fn new(granted: GrantedTokens, login: Option<String>, now_ms: u64) -> Self {
        Self {
            access: granted.access_token,
            expires_at_ms: granted
                .expires_in
                .map(|seconds| now_ms + seconds * MS_PER_SECOND),
            refresh: granted.refresh_token.map(RefreshToken),
            login,
        }
    }

    pub fn needs_renewal(&self, now_ms: u64) -> bool {
        self.expires_at_ms
            .is_some_and(|expiry| expiry <= now_ms + RENEW_BEFORE_MS)
    }

    /// Every token that still opens something.
    pub fn all(&self) -> Vec<&str> {
        std::iter::once(&self.access)
            .chain(self.refresh.iter().map(|refresh| &refresh.0))
            .map(Token::expose)
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn never_prints_a_token() {
        let granted = serde_json::json!({
            "access_token": "blue ticket", "expires_in": 60, "refresh_token": "green ticket"
        });
        let tokens = StoredTokens::new(serde_json::from_value(granted).unwrap(), None, 0);

        let printed = format!("{tokens:?} {:?}", Some(&tokens.access));

        assert!(!printed.contains("ticket"), "{printed}");
    }

    #[test]
    fn a_token_can_be_told_from_other_text_once_the_app_has_it() {
        serde_json::from_value::<GrantedTokens>(serde_json::json!({
            "access_token": "red ticket", "refresh_token": "white ticket"
        }))
        .unwrap();

        assert_eq!(
            crate::redact::without_secrets("sent red ticket, then white ticket"),
            "sent [hidden], then [hidden]"
        );
    }
}
