//! The stored document and the portable representation share one definition.
#![forbid(unsafe_code)]
use ring::{digest, hmac};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use std::sync::{Arc, Mutex};
use subtle::ConstantTimeEq;

pub mod catalog;

#[derive(Serialize, Deserialize, JsonSchema, Clone, Copy)]
#[serde(rename_all = "lowercase")]
pub enum Theme {
    Light,
    Dark,
    System,
}

#[derive(Serialize, Deserialize, JsonSchema, Clone, Copy)]
#[serde(tag = "schema", deny_unknown_fields)]
pub enum Document {
    #[serde(rename = "preferences/v1")]
    Preferences { theme: Theme, reduced_motion: bool },
}

#[derive(Serialize, Deserialize, JsonSchema, Clone)]
#[serde(deny_unknown_fields)]
pub struct Snapshot {
    pub owner: String,
    pub revision: u64,
    pub document: Document,
}

#[derive(Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct Backup {
    schema: BackupVersion,
    pub snapshot: Snapshot,
    mac: String,
}

#[derive(Serialize, Deserialize, JsonSchema)]
enum BackupVersion {
    #[serde(rename = "backup/v1")]
    V1,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Account {
    pub owner: String,
    token_sha256: String,
    recovery_key: String,
    #[serde(skip)]
    pub slot: Mutex<Option<Snapshot>>,
}

pub struct Store {
    accounts: Vec<Arc<Account>>,
}

fn authentication_bytes(snapshot: &Snapshot) -> Vec<u8> {
    let mut bytes = b"minimal-cloud/backup/v1\0".to_vec();
    serde_json::to_writer(&mut bytes, snapshot).expect("fixed JSON types");
    bytes
}

impl Account {
    fn key(&self) -> hmac::Key {
        hmac::Key::new(
            hmac::HMAC_SHA256,
            &hex::decode(&self.recovery_key).expect("validated configuration"),
        )
    }

    pub fn export(&self, snapshot: Snapshot) -> Backup {
        let mac = hex::encode(hmac::sign(&self.key(), &authentication_bytes(&snapshot)));
        Backup {
            schema: BackupVersion::V1,
            snapshot,
            mac,
        }
    }

    pub fn verify(&self, backup: &Backup) -> bool {
        let s = &backup.snapshot;
        s.owner == self.owner
            && s.revision > 0
            && s.revision < u64::MAX
            && hex::decode(&backup.mac)
                .is_ok_and(|mac| hmac::verify(&self.key(), &authentication_bytes(s), &mac).is_ok())
    }
}

impl Store {
    pub fn new(accounts: Vec<Account>) -> Option<Self> {
        let mut owners = std::collections::HashSet::new();
        let mut keys = std::collections::HashSet::new();
        if accounts.is_empty()
            || accounts.iter().any(|a| {
                !catalog::component(&a.owner)
                    || !owners.insert(&a.owner)
                    || [&a.token_sha256, &a.recovery_key]
                        .into_iter()
                        .any(|k| !catalog::hash(k) || !keys.insert(k))
            })
        {
            return None;
        }
        Some(Self {
            accounts: accounts.into_iter().map(Arc::new).collect(),
        })
    }

    pub fn authenticate(&self, token: &str) -> Option<Arc<Account>> {
        if !catalog::hash(token) {
            return None;
        }
        let hash = hex::encode(digest::digest(&digest::SHA256, token.as_bytes()));
        self.accounts
            .iter()
            .find(|a| bool::from(a.token_sha256.as_bytes().ct_eq(hash.as_bytes())))
            .cloned()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn documents_and_portable_collections_validate() {
        let doc = r#"{"schema":"preferences/v1","theme":"dark","reduced_motion":false}"#;
        assert!(serde_json::from_str::<Document>(doc).is_ok());
        for bad in [
            doc.replace("dark", "pink"),
            doc.replace("v1", "v2"),
            doc.replace("false", "1"),
            doc.replace("false", "false,\"token\":true"),
        ] {
            assert!(serde_json::from_str::<Document>(&bad).is_err());
        }
    }
}
