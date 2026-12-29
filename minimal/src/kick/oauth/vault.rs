//! Server-only Kick grants. Use the account deletion namespace in Better Auth
//! secondary storage. Never store credentials in a portable Studio document.
use super::{Code, upstream::UserToken};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use better_auth::core::adapter::{SecondaryStorage, StorageValue};
use ring::{
    aead, hmac,
    rand::{SecureRandom, SystemRandom},
};
use serde_json::Value;
use std::{sync::Arc, time::Duration};

const UNAVAILABLE: Code = Code::SERVICE_UNAVAILABLE;
const RETENTION: Duration = Duration::from_secs(30 * 86400);

pub(super) struct Vault {
    storage: Arc<dyn SecondaryStorage>,
    key: aead::LessSafeKey,
}

fn storage_key(owner: &str) -> Result<String, Code> {
    let id = owner
        .strip_prefix("u-")
        .filter(|v| !v.is_empty())
        .ok_or(UNAVAILABLE)?;
    Ok(format!("minimal:kick:{}", crate::checksum(id.as_bytes())))
}

impl Vault {
    pub(super) fn new(storage: Arc<dyn SecondaryStorage>, secret: &str, client: &str) -> Self {
        let root = hmac::Key::new(hmac::HMAC_SHA256, secret.as_bytes());
        let key = hmac::sign(&root, format!("studio:kick:v1:{client}").as_bytes());
        Self {
            storage,
            key: aead::LessSafeKey::new(
                aead::UnboundKey::new(&aead::AES_256_GCM, key.as_ref()).expect("SHA256 key size"),
            ),
        }
    }

    pub(super) async fn save(&self, owner: &str, token: &UserToken) -> Result<(), Code> {
        let name = storage_key(owner)?;
        let mut nonce = [0; aead::NONCE_LEN];
        SystemRandom::new()
            .fill(&mut nonce)
            .map_err(|_| UNAVAILABLE)?;
        let mut data = serde_json::to_vec(token).map_err(|_| UNAVAILABLE)?;
        self.key
            .seal_in_place_append_tag(
                aead::Nonce::assume_unique_for_key(nonce),
                aead::Aad::from(name.as_bytes()),
                &mut data,
            )
            .map_err(|_| UNAVAILABLE)?;
        let encoded = URL_SAFE_NO_PAD.encode([nonce.as_slice(), &data].concat());
        self.storage
            .set(
                &name,
                StorageValue::with_ttl(Value::String(encoded), RETENTION),
            )
            .await
            .map_err(|_| UNAVAILABLE)
    }

    pub(super) async fn load(&self, owner: &str) -> Result<Option<UserToken>, Code> {
        let name = storage_key(owner)?;
        let Some(raw) = self.storage.get(&name).await.map_err(|_| UNAVAILABLE)? else {
            return Ok(None);
        };
        self.decode_grant(&name, raw).map(Some)
    }

    pub(super) async fn load_for_deletion(&self, owner: &str) -> Result<Option<UserToken>, Code> {
        let name = storage_key(owner)?;
        let Some(raw) = self.storage.get(&name).await.map_err(|_| UNAVAILABLE)? else {
            return Ok(None);
        };
        // Abort on a failed storage read, but a permanently unreadable record
        // (e.g. after key loss) must not prevent erasure of the Studio account.
        match self.decode_grant(&name, raw) {
            Ok(token) => Ok(Some(token)),
            Err(_) => {
                eprintln!("Cannot recover Kick grant for upstream cleanup during account deletion");
                Ok(None)
            }
        }
    }

    fn decode_grant(&self, name: &str, raw: StorageValue) -> Result<UserToken, Code> {
        let mut data = URL_SAFE_NO_PAD
            .decode(raw.value.as_str().ok_or(UNAVAILABLE)?)
            .map_err(|_| UNAVAILABLE)?;
        let (nonce, data) = data
            .split_at_mut_checked(aead::NONCE_LEN)
            .ok_or(UNAVAILABLE)?;
        let nonce = aead::Nonce::try_assume_unique_for_key(nonce).map_err(|_| UNAVAILABLE)?;
        let plaintext = self
            .key
            .open_in_place(nonce, aead::Aad::from(name.as_bytes()), data)
            .map_err(|_| UNAVAILABLE)?;
        serde_json::from_slice(plaintext).map_err(|_| UNAVAILABLE)
    }

    pub(super) async fn erase(&self, owner: &str) -> Result<(), Code> {
        self.storage
            .delete(&storage_key(owner)?)
            .await
            .map_err(|_| UNAVAILABLE)
    }
}
