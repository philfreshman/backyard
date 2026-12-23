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

/// On a Mac this would ask the developer for their password.
#[cfg(all(test, not(target_os = "macos")))]
mod tests {
    use super::*;

    /// Not the app's own entry, which would unlink the computer it runs on.
    const TEST_SERVICE: &str = "dev.backyard-ci.desktop-test";
    /// About as long as the longest entry, the tokens for pull requests.
    const LENGTH: usize = 600;

    /// CI runs it on Windows. On Linux, check-linux-start.sh looks for the app's own key.
    #[test]
    #[ignore = "needs a password store"]
    fn keeps_replaces_and_forgets_a_secret() {
        let account = format!("test-{}", std::process::id());
        let open = || Keychain(keyring::Entry::new(TEST_SERVICE, &account).unwrap());
        let (first, second) = (vec![1; LENGTH], vec![2; LENGTH]);
        assert_eq!(open().load().unwrap(), None);

        open().save(&first).unwrap();
        assert_eq!(open().load().unwrap(), Some(first));
        open().save(&second).unwrap();
        assert_eq!(open().load().unwrap(), Some(second));

        open().delete().unwrap();
        assert_eq!(open().load().unwrap(), None);
        open().delete().unwrap();
    }
}
