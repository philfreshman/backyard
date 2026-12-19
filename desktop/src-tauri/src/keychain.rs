//! Keeps the device key's secret in the OS keychain (Keychain, Credential Manager, Secret Service).

use backyard_core::device_key::{KeyError, SecretStore};

const SERVICE: &str = "dev.backyard-ci.desktop";
const ACCOUNT: &str = "device-key";

pub struct Keychain(keyring::Entry);

impl Keychain {
    pub fn open() -> Result<Self, KeyError> {
        keyring::Entry::new(SERVICE, ACCOUNT)
            .map(Self)
            .map_err(|error| KeyError::Store(error.to_string()))
    }
}

impl SecretStore for Keychain {
    fn load(&self) -> Result<Option<Vec<u8>>, KeyError> {
        match self.0.get_secret() {
            Ok(secret) => Ok(Some(secret)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(error) => Err(KeyError::Store(error.to_string())),
        }
    }

    fn save(&self, secret: &[u8]) -> Result<(), KeyError> {
        self.0
            .set_secret(secret)
            .map_err(|error| KeyError::Store(error.to_string()))
    }
}
