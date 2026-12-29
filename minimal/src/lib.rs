//! The stored document and the portable representation share one definition.
#![forbid(unsafe_code)]
use ring::{digest, hmac};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use std::sync::Arc;
use subtle::ConstantTimeEq;

mod automation;
pub mod catalog;
mod overlay;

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

/// Portable values only. Secret variables must never be submitted.
#[derive(Serialize, Deserialize, JsonSchema, Clone)]
#[serde(untagged)]
pub enum Variable {
    Boolean(bool),
    Integer(#[schemars(range(min=-9007199254740991i64,max=MAX_REVISION))] i64),
    Text(#[schemars(length(max=MAX_TEXT))] String),
    List(#[schemars(length(max = 16))] Vec<Item>),
}

#[derive(Serialize, Deserialize, JsonSchema, Clone)]
pub struct Item(#[schemars(length(max = 32))] String);

impl Variable {
    fn valid(&self) -> bool {
        match self {
            Self::Boolean(_) => true,
            Self::Integer(n) => n.unsigned_abs() <= MAX_REVISION,
            Self::Text(s) => s.chars().count() <= MAX_TEXT && !s.contains('\0'),
            Self::List(items) => {
                items.len() <= 16
                    && items
                        .iter()
                        .all(|i| i.0.chars().count() <= 32 && !i.0.contains('\0'))
            }
        }
    }
}

/// The complete document registry. IDs retain their document type across edits.
#[derive(Serialize, Deserialize, JsonSchema, Clone)]
#[serde(tag = "schema", deny_unknown_fields)]
pub enum Document {
    #[serde(rename = "automation/v1")]
    Automation {
        workspace: Box<automation::Workspace>,
    },
    #[serde(rename = "automation/v2")]
    AutomationV2 {
        #[schemars(extend("required" = ["profiles"]))]
        workspace: Box<automation::Workspace>,
    },
    #[serde(rename = "preferences/v1")]
    Preferences { theme: Theme, reduced_motion: bool },
    /// Desired state only. Does not grant installation or execution authority.
    #[serde(rename = "plugin-selection/v1")]
    PluginSelection {
        #[schemars(regex(pattern = r"^[a-z][a-z0-9._-]{1,127}$"))]
        plugin_id: String,
        #[schemars(length(min = 5, max = 128))]
        version: String,
        enabled: bool,
    },
    #[serde(rename = "variable/v1")]
    Variable {
        #[schemars(regex(pattern = r"^[A-Za-z_][A-Za-z0-9_.-]{0,63}$"))]
        name: String,
        value: Variable,
    },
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
    #[serde(rename = "overlay/v1")]
    Overlay {
        #[schemars(regex(pattern = r"^[A-Za-z0-9_-]{1,64}$"))]
        local_id: String,
        stage: overlay::Stage,
    },
}

impl Document {
    pub fn valid(&self) -> bool {
        match self {
            Self::Preferences { .. } => true,
            Self::Automation { workspace } => workspace.valid(),
            Self::AutomationV2 { workspace } => workspace.has_profiles() && workspace.valid(),
            Self::PluginSelection {
                plugin_id, version, ..
            } => {
                (2..=128).contains(&plugin_id.len())
                    && plugin_id.as_bytes()[0].is_ascii_lowercase()
                    && plugin_id.bytes().all(|b| {
                        b.is_ascii_lowercase() || b.is_ascii_digit() || b"._-".contains(&b)
                    })
                    && version.len() <= 128
                    && semver::Version::parse(version).is_ok()
            }
            Self::Variable { name, value } => {
                (1..=64).contains(&name.len())
                    && (name.as_bytes()[0].is_ascii_alphabetic() || name.starts_with('_'))
                    && name
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
                    && value.valid()
            }
            Self::Note { text } | Self::Task { title: text, .. } => {
                !text.trim().is_empty() && text.chars().count() <= MAX_TEXT && !text.contains('\0')
            }
            Self::Overlay { local_id, stage } => overlay::valid_local_id(local_id) && stage.valid(),
        }
    }

    pub fn overlay_scene_ids(&self) -> Vec<String> {
        match self {
            Self::Overlay { stage, .. } => stage.scene_ids(),
            _ => Vec::new(),
        }
    }

    fn same_identity(&self, other: &Self) -> bool {
        match (self, other) {
            (Self::Automation { .. }, Self::AutomationV2 { .. })
            | (Self::AutomationV2 { .. }, Self::Automation { .. }) => true,
            (
                Self::Overlay { local_id, .. },
                Self::Overlay {
                    local_id: other_id, ..
                },
            ) => local_id == other_id,
            _ => std::mem::discriminant(self) == std::mem::discriminant(other),
        }
    }

    // The short-lived v1 profile format is readable for recovery and migration
    // only. Older clients cannot distinguish it from an unscoped workspace.
    fn legacy_profiles(&self) -> bool {
        matches!(self, Self::Automation { workspace } if workspace.has_profiles())
    }

    pub fn valid_for_write(&self) -> bool {
        !self.legacy_profiles() && self.valid()
    }
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct Write {
    /// Zero creates a new ID. Updates require the last observed revision.
    #[schemars(range(max = 9007199254740990u64))]
    pub expected_revision: u64,
    #[schemars(extend("not" = {
        "properties": {"schema": {"const": "automation/v1"}, "workspace": {"required": ["profiles"]}}
    }))]
    pub document: Document,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct Restore {
    #[schemars(range(min = 1, max = MAX_REVISION))]
    pub source_revision: u64,
    #[schemars(range(min = 1, max = 9007199254740990u64))]
    pub expected_revision: u64,
    pub backup: Backup,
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

impl Record {
    pub fn replace(&mut self, document: Document) -> bool {
        if matches!(document, Document::Automation { .. })
            && (matches!(self.document, Document::AutomationV2 { .. })
                || self.document.legacy_profiles()
                || document.legacy_profiles())
        {
            return false;
        }
        self.restore_verified(document)
    }

    /// The caller has verified the account signature and the source and target
    /// revisions. A deliberate restore may predate the profile catalog.
    pub fn restore_verified(&mut self, document: Document) -> bool {
        if self.revision == MAX_REVISION || !self.document.same_identity(&document) {
            return false;
        }
        self.revision += 1;
        self.document = document;
        true
    }
}

#[derive(Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct Snapshot {
    #[schemars(regex(pattern = r"^[a-z][a-z0-9-]{0,63}$"))]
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
    // Distinct MAC domains prevent cross-profile restores, even for reused owner names.
    pub fn bound(owner: String, root: &str) -> Arc<Self> {
        let key = hmac::Key::new(hmac::HMAC_SHA256, root.as_bytes());
        let recovery_key = hex::encode(hmac::sign(
            &key,
            format!("minimal-cloud/owner/v1/{owner}").as_bytes(),
        ));
        Arc::new(Self {
            owner,
            token_sha256: String::new(),
            recovery_key,
        })
    }

    // Automation owners can also start with "u-". Only bound accounts
    // have no token hash, and the private profile is always named "local".
    #[cfg(feature = "hosted")]
    pub fn hosted_user_id(&self) -> Option<&str> {
        if self.token_sha256.is_empty() {
            return self.owner.strip_prefix("u-");
        }
        None
    }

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

    /// Authenticate the exact stored format first. Older readers would execute
    /// every profile if a transitional catalog were exposed under the v1 tag.
    pub fn verified_backup(&self, mut backup: Backup) -> Option<Backup> {
        if !self.verify(&backup) {
            return None;
        }
        let mut upgraded = false;
        for record in &mut backup.snapshot.records {
            if let Document::Automation { workspace } = &record.document
                && workspace.has_profiles()
            {
                record.document = Document::AutomationV2 {
                    workspace: workspace.clone(),
                };
                upgraded = true;
            }
        }
        if upgraded {
            return Some(self.export(backup.snapshot));
        }
        Some(backup)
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

    pub fn by_owner(&self, owner: &str) -> Option<Arc<Account>> {
        self.accounts.iter().find(|a| a.owner == owner).cloned()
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
