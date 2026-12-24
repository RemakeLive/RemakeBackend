//! The stored document and the portable representation share one definition.
#![forbid(unsafe_code)]
use ring::{digest, hmac};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use std::sync::Arc;
use subtle::ConstantTimeEq;

pub mod catalog;

const MAX_TEXT: usize = 512;
pub const MAX_RECORDS: usize = 64;
pub const MAX_REVISION: u64 = 9_007_199_254_740_991;

#[derive(Serialize, Deserialize, JsonSchema, Clone, Copy)]
#[serde(rename_all = "lowercase")]
pub enum Theme {
    Light,
    Dark,
    System,
}

/// The complete document registry. IDs retain their document type across edits.
#[derive(Serialize, Deserialize, JsonSchema, Clone)]
#[serde(tag = "schema", deny_unknown_fields)]
pub enum Document {
    #[serde(rename = "preferences/v1")]
    Preferences { theme: Theme, reduced_motion: bool },
    #[serde(rename = "note/v1")]
    Note {
        #[schemars(length(min = 1, max = MAX_TEXT))]
        text: String,
    },
    #[serde(rename = "task/v1")]
    Task {
        #[schemars(length(min = 1, max = MAX_TEXT))]
        title: String,
        done: bool,
    },
}

impl Document {
    pub fn valid(&self) -> bool {
        match self {
            Self::Preferences { .. } => true,
            Self::Note { text } | Self::Task { title: text, .. } => {
                !text.trim().is_empty() && text.chars().count() <= MAX_TEXT && !text.contains('\0')
            }
        }
    }
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct Write {
    /// Zero creates a new ID. Updates require the last observed revision.
    #[schemars(range(max = 9007199254740990u64))]
    pub expected_revision: u64,
    pub document: Document,
}

#[derive(Serialize, Deserialize, JsonSchema, Clone)]
#[serde(deny_unknown_fields)]
pub struct Record {
    #[schemars(regex(pattern = r"^[a-z][a-z0-9-]{0,63}$"))]
    pub id: String,
    #[schemars(range(min = 1, max = MAX_REVISION))]
    pub revision: u64,
    pub document: Document,
}

#[derive(Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct Snapshot {
    pub owner: String,
    #[schemars(length(min = 1, max = MAX_RECORDS))]
    pub records: Vec<Record>,
}

impl Snapshot {
    pub fn valid(&self) -> bool {
        let mut ids = std::collections::HashSet::new();
        (1..=MAX_RECORDS).contains(&self.records.len())
            && self.records.iter().all(|r| {
                catalog::component(&r.id)
                    && ids.insert(&r.id)
                    && (1..=MAX_REVISION).contains(&r.revision)
                    && r.document.valid()
            })
    }
}

#[derive(Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct Backup {
    schema: BackupVersion,
    pub snapshot: Snapshot,
    #[schemars(regex(pattern = r"^[a-f0-9]{64}$"))]
    mac: String,
}

#[derive(Serialize, Deserialize, JsonSchema)]
enum BackupVersion {
    #[serde(rename = "backup/v2")]
    V2,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Account {
    pub owner: String,
    token_sha256: String,
    recovery_key: String,
}

pub struct Store {
    accounts: Vec<Arc<Account>>,
}

fn authentication_bytes(snapshot: &Snapshot) -> Vec<u8> {
    let mut bytes = b"minimal-cloud/backup/v2\0".to_vec();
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
            schema: BackupVersion::V2,
            snapshot,
            mac,
        }
    }

    pub fn verify(&self, backup: &Backup) -> bool {
        let s = &backup.snapshot;
        s.owner == self.owner
            && s.valid()
            && catalog::hash(&backup.mac)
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
    fn preferences_v1_accepts_only_typed_fields() {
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
