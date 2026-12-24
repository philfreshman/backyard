//! The device's Ed25519 identity. The private key never leaves the device; the worker knows the
//! device by the SHA-256 of its public key.

use crate::redact;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use ed25519_dalek::{Signer, SigningKey};
use sha2::{Digest, Sha256};

/// Size of an Ed25519 secret key (seed) in bytes.
pub const SECRET_LEN: usize = 32;

pub struct DeviceKey {
    signing: SigningKey,
}

impl DeviceKey {
    /// A new random key.
    pub fn generate() -> Self {
        Self {
            signing: SigningKey::generate(&mut rand::rngs::OsRng),
        }
    }

    pub fn from_secret(secret: [u8; SECRET_LEN]) -> Self {
        Self {
            signing: SigningKey::from_bytes(&secret),
        }
    }

    /// The seed to keep in the keychain.
    pub fn secret(&self) -> [u8; SECRET_LEN] {
        self.signing.to_bytes()
    }

    /// The raw public key, base64url without padding, as the worker expects it.
    pub fn public_key_text(&self) -> String {
        URL_SAFE_NO_PAD.encode(self.signing.verifying_key().as_bytes())
    }

    /// base64url(SHA-256(raw public key)).
    pub fn device_id(&self) -> String {
        URL_SAFE_NO_PAD.encode(Sha256::digest(self.signing.verifying_key().as_bytes()))
    }

    /// The base64url signature over `message`.
    pub fn sign(&self, message: &str) -> String {
        URL_SAFE_NO_PAD.encode(self.signing.sign(message.as_bytes()).to_bytes())
    }
}

#[derive(Debug, thiserror::Error)]
pub enum KeyError {
    #[error("could not access the key store: {0}")]
    Store(String),
    #[error("the stored device key is corrupt")]
    Corrupt,
}

/// Where the secret lives (the OS keychain in the app).
pub trait SecretStore {
    fn load(&self) -> Result<Option<Vec<u8>>, KeyError>;
    fn save(&self, secret: &[u8]) -> Result<(), KeyError>;
}

/// Loads the device key, creating and saving one on first start.
pub fn load_or_create(store: &dyn SecretStore) -> Result<DeviceKey, KeyError> {
    if let Some(secret) = store.load()? {
        redact::remember_key(&secret);
        let secret: [u8; SECRET_LEN] = secret.try_into().map_err(|_| KeyError::Corrupt)?;
        return Ok(DeviceKey::from_secret(secret));
    }
    let key = DeviceKey::generate();
    redact::remember_key(&key.secret());
    store.save(&key.secret())?;
    Ok(key)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;

    // Computed with Node's crypto from the same seed, so the worker agrees.
    const SEED: [u8; SECRET_LEN] = [7; SECRET_LEN];
    const PUBLIC_KEY: &str = "6kpsY-KcUgq-9VB7Ey7F-ZVHdq6-vnuSQh7qaRRG0iw";
    const DEVICE_ID: &str = "_oEsEvOrTOasXbaaw1L5BssbEe9D-zPiUu9_9VImOIk";
    const LINK_SIGNATURE: &str =
        "t1FeoBKBqne6VMjaC7KYBVrJwh_wTuPVF0_juiQ5pdwZu6BfhmC5KQ6mzvlySlQ9kiaCYrznd5dWJmquUtByAw";

    #[derive(Default)]
    struct MemoryStore(RefCell<Option<Vec<u8>>>);

    impl SecretStore for MemoryStore {
        fn load(&self) -> Result<Option<Vec<u8>>, KeyError> {
            Ok(self.0.borrow().clone())
        }
        fn save(&self, secret: &[u8]) -> Result<(), KeyError> {
            *self.0.borrow_mut() = Some(secret.to_vec());
            Ok(())
        }
    }

    #[test]
    fn encodes_the_public_key_and_device_id_like_the_worker() {
        let key = DeviceKey::from_secret(SEED);

        assert_eq!(key.public_key_text(), PUBLIC_KEY);
        assert_eq!(key.device_id(), DEVICE_ID);
    }

    #[test]
    fn signs_like_the_worker_verifies() {
        let key = DeviceKey::from_secret(SEED);

        assert_eq!(key.sign("backyard-ci:link:abc"), LINK_SIGNATURE);
    }

    #[test]
    fn creates_and_saves_a_key_on_first_start() {
        let store = MemoryStore::default();

        let key = load_or_create(&store).unwrap();

        assert_eq!(store.0.borrow().as_deref(), Some(&key.secret()[..]));
    }

    #[test]
    fn reuses_the_saved_key() {
        let store = MemoryStore::default();
        let first = load_or_create(&store).unwrap();

        let second = load_or_create(&store).unwrap();

        assert_eq!(first.device_id(), second.device_id());
    }

    #[test]
    fn a_key_can_be_told_from_other_text_once_the_app_has_it() {
        let written = |secret: &[u8]| format!("no room for {secret:?}");
        let (new, saved) = (MemoryStore::default(), MemoryStore::default());
        *saved.0.borrow_mut() = Some(vec![9; SECRET_LEN]);

        for store in [new, saved] {
            let key = load_or_create(&store).unwrap();

            let text = crate::redact::without_secrets(&written(&key.secret()));
            assert_eq!(text, "no room for [hidden]");
        }
    }

    #[test]
    fn refuses_a_corrupt_saved_key() {
        let store = MemoryStore(RefCell::new(Some(vec![1, 2, 3])));

        assert!(matches!(load_or_create(&store), Err(KeyError::Corrupt)));
    }

    #[test]
    fn generates_distinct_keys() {
        assert_ne!(
            DeviceKey::generate().device_id(),
            DeviceKey::generate().device_id()
        );
    }
}
