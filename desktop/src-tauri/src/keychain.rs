//! Keeps secrets in the OS keychain (Keychain, Credential Manager, Secret Service).

use backyard_core::device_key::{KeyError, SecretStore};
use backyard_core::pull_request::TokenStore;

const SERVICE: &str = "dev.backyard-ci.desktop";
const DEVICE_KEY: &str = "device-key";
const PULL_REQUEST_TOKENS: &str = "pull-request-tokens";

/// One entry of the keychain.
pub struct Keychain(keyring::Entry);

impl Keychain {
    pub fn device_key() -> Result<Self, KeyError> {
        Self::open(DEVICE_KEY)
    }

    /// The tokens of the GitHub App for pull requests.
    pub fn pull_request_tokens() -> Result<Self, KeyError> {
        Self::open(PULL_REQUEST_TOKENS)
    }

    fn open(account: &str) -> Result<Self, KeyError> {
        keyring::Entry::new(SERVICE, account)
            .map(Self)
            .map_err(store_error)
    }
}

fn store_error(error: keyring::Error) -> KeyError {
    KeyError::Store(error.to_string())
}

impl SecretStore for Keychain {
    fn load(&self) -> Result<Option<Vec<u8>>, KeyError> {
        match self.0.get_secret() {
            Ok(secret) => Ok(Some(secret)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(error) => Err(store_error(error)),
        }
    }

    fn save(&self, secret: &[u8]) -> Result<(), KeyError> {
        self.0.set_secret(secret).map_err(store_error)
    }
}

impl TokenStore for Keychain {
    fn delete(&self) -> Result<(), KeyError> {
        match self.0.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(error) => Err(store_error(error)),
        }
    }
}
