//! Only the operator may supply the reviewed list and trusted keys.
//! These references are display metadata. No URL is dereferenced.
use ring::{digest, signature};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

pub fn component(s: &str) -> bool {
    (1..=64).contains(&s.len())
        && s.starts_with(|c: char| c.is_ascii_lowercase())
        && s.bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}
pub fn hash(s: &str) -> bool {
    s.len() == 64
        && s.bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
}

#[derive(Serialize, Deserialize, JsonSchema, Clone)]
#[serde(deny_unknown_fields)]
pub struct Release {
    pub publisher: String,
    pub plugin: String,
    pub version: [u32; 3],
    pub commit: String,
    pub sha256: String,
}

#[derive(Deserialize, Serialize, JsonSchema, Clone)]
#[serde(deny_unknown_fields)]
pub struct Review {
    pub release: Release,
    pub signature: String,
    pub approved: bool,
}

#[derive(Serialize, JsonSchema, Clone)]
pub struct Listing {
    pub source: String,
    pub artifact: String,
    pub review: Review,
}

impl Review {
    pub fn signed_bytes(&self) -> Vec<u8> {
        let mut bytes = b"minimal-cloud/release/v1\0".to_vec();
        serde_json::to_writer(&mut bytes, &self.release).expect("fixed JSON types");
        bytes
    }

    pub fn listing(&self, pinned_key: &[u8]) -> Option<Listing> {
        let r = &self.release;
        if !self.approved
            || !component(&r.publisher)
            || !component(&r.plugin)
            || !hash(&r.sha256)
            || r.commit.len() != 40
            || !r
                .commit
                .bytes()
                .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
        {
            return None;
        }
        signature::UnparsedPublicKey::new(&signature::ED25519, pinned_key)
            .verify(&self.signed_bytes(), &hex::decode(&self.signature).ok()?)
            .ok()?;
        let repo = format!("https://github.com/{}/{}", r.publisher, r.plugin);
        let [a, b, c] = r.version;
        Some(Listing {
            source: format!("{repo}/tree/{}", r.commit),
            artifact: format!("{repo}/releases/download/v{a}.{b}.{c}/{}.plugin", r.plugin),
            review: self.clone(),
        })
    }
}

impl Listing {
    pub fn matches(&self, bytes: &[u8]) -> bool {
        hex::encode(digest::digest(&digest::SHA256, bytes)) == self.review.release.sha256
    }
}
