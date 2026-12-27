//! Explicit OS credential storage; never falls back to a file or mock store.
use crate::{parse_origin, Session};
use remakelive_keyring::Entry;
use secrecy::{ExposeSecret, SecretString};
use sha2::{Digest, Sha256};
use thiserror::Error;

const SERVICE: &str = "TikTools Cloud v1";
#[derive(Debug, Error)]
pub enum KeychainError {
    #[error("invalid account or cloud origin")]
    Configuration,
    #[error("the keychain entry belongs to a different account or origin")]
    WrongIdentity,
    #[error("the operating system credential store is unavailable")]
    Unavailable,
}

/// Blocking operations: call off the UI thread. No secret is kept in this struct.
pub struct Keychain {
    entry: Entry,
    origin: String,
    account_id: String,
}
impl Keychain {
    pub fn new(origin: &str, account_id: &str) -> Result<Self, KeychainError> {
        let url = parse_origin(origin).map_err(|_| KeychainError::Configuration)?;
        if account_id.is_empty() || account_id.len() > 256 {
            return Err(KeychainError::Configuration);
        }
        let origin = url.origin().ascii_serialization();
        let key = identity_key(&origin, account_id);
        let entry = Entry::new(SERVICE, &key).map_err(|_| KeychainError::Configuration)?;
        Ok(Self {
            entry,
            origin,
            account_id: account_id.to_owned(),
        })
    }
    pub fn store(&self, session: &Session) -> Result<(), KeychainError> {
        if session.origin.origin().ascii_serialization() != self.origin
            || session.account_id != self.account_id
        {
            return Err(KeychainError::WrongIdentity);
        }
        self.entry
            .set_password(session.token.expose_secret())
            .map_err(|_| KeychainError::Unavailable)
    }
    pub fn load(&self) -> Result<Option<SecretString>, KeychainError> {
        self.entry
            .get_password()
            .map(|value| value.map(|text| SecretString::from(text.as_str().to_owned())))
            .map_err(|_| KeychainError::Unavailable)
    }
    pub fn delete(&self) -> Result<(), KeychainError> {
        self.entry.delete().map_err(|_| KeychainError::Unavailable)
    }
}
fn identity_key(origin: &str, account_id: &str) -> String {
    let mut hash = Sha256::new();
    hash.update(origin.as_bytes());
    hash.update([0]);
    hash.update(account_id.as_bytes());
    hash.finalize().iter().map(|b| format!("{b:02x}")).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn namespaces_are_separate() {
        assert_ne!(
            identity_key("https://a.example", "one"),
            identity_key("https://b.example", "one")
        );
        assert_ne!(
            identity_key("https://a.example", "one"),
            identity_key("https://a.example", "two")
        );
    }
    #[test]
    #[ignore = "requires disposable native OS credential store"]
    fn storage_uses_the_credential_backend() {
        let account_id = format!(
            "synthetic-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        );
        let store = Keychain::new("https://cloud.example", &account_id).unwrap();
        struct Cleanup<'a>(&'a Keychain);
        impl Drop for Cleanup<'_> {
            fn drop(&mut self) {
                let _ = self.0.delete();
            }
        }
        let _cleanup = Cleanup(&store);
        assert!(store.load().unwrap().is_none());
        let session = Session {
            origin: url::Url::parse("https://cloud.example").unwrap(),
            client: reqwest::Client::new(),
            token: SecretString::from("test-secret".to_string()),
            account_id: account_id.clone(),
        };
        store.store(&session).unwrap();
        assert_eq!(
            store.load().unwrap().unwrap().expose_secret(),
            "test-secret"
        );
        let wrong = Keychain::new("https://other.example", &account_id).unwrap();
        assert!(matches!(
            wrong.store(&session),
            Err(KeychainError::WrongIdentity)
        ));
        store.delete().unwrap();
        assert!(store.load().unwrap().is_none());
    }
    #[test]
    fn rejects_wrong_identity_before_touching_native_store() {
        let store = Keychain::new("https://cloud.example", "synthetic-user").unwrap();
        let session = Session {
            origin: url::Url::parse("https://other.example").unwrap(),
            client: reqwest::Client::new(),
            token: SecretString::from("test-secret".to_string()),
            account_id: "synthetic-user".into(),
        };
        assert!(matches!(
            store.store(&session),
            Err(KeychainError::WrongIdentity)
        ));
    }
}
