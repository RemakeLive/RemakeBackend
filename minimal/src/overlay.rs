//! Portable stage data. The native host resolves reviewed components and assets.
use crate::catalog;
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use std::collections::HashSet;

const MAX_SCENES: usize = 16;
const MAX_LAYERS: usize = 32;
const MAX_DIMENSION: u16 = 16384;
const MAX_TEXT: usize = 512;

#[derive(Serialize, Deserialize, JsonSchema, Clone)]
#[serde(deny_unknown_fields)]
pub struct Stage {
    #[schemars(range(min = 1, max = 1))]
    version: u8,
    #[schemars(range(min = 1, max = MAX_DIMENSION))]
    width: u16,
    #[schemars(range(min = 1, max = MAX_DIMENSION))]
    height: u16,
    #[schemars(length(min = 1, max = MAX_SCENES))]
    scenes: Vec<Scene>,
}

#[derive(Serialize, Deserialize, JsonSchema, Clone)]
#[serde(deny_unknown_fields)]
struct Scene {
    #[schemars(regex(pattern = r"^[a-z][a-z0-9-]{0,63}$"))]
    id: String,
    #[schemars(length(min = 1, max = MAX_LAYERS))]
    layers: Vec<Layer>,
}

#[derive(Serialize, Deserialize, JsonSchema, Clone)]
#[serde(deny_unknown_fields)]
struct Layer {
    #[schemars(regex(pattern = r"^[a-z][a-z0-9-]{0,63}$"))]
    id: String,
    /// Key of a component already approved by the host.
    #[schemars(regex(pattern = r"^[a-z][a-z0-9-]{0,63}$"))]
    component: String,
    /// Plain text. A host must render this as text.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(length(max = MAX_TEXT))]
    text: Option<String>,
    /// Reference to an asset already available to the host.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(regex(pattern = r"^[a-f0-9]{64}$"))]
    asset_sha256: Option<String>,
}

pub(crate) fn valid_local_id(id: &str) -> bool {
    (1..=64).contains(&id.len())
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-_".contains(&b))
}

impl Stage {
    pub(crate) fn scene_ids(&self) -> Vec<String> {
        self.scenes.iter().map(|scene| scene.id.clone()).collect()
    }

    pub(crate) fn valid(&self) -> bool {
        let mut scene_ids = HashSet::new();
        self.version == 1
            && (1..=MAX_DIMENSION).contains(&self.width)
            && (1..=MAX_DIMENSION).contains(&self.height)
            && (1..=MAX_SCENES).contains(&self.scenes.len())
            && self.scenes.iter().all(|scene| {
                let mut layer_ids = HashSet::new();
                catalog::component(&scene.id)
                    && scene_ids.insert(&scene.id)
                    && (1..=MAX_LAYERS).contains(&scene.layers.len())
                    && scene.layers.iter().all(|layer| {
                        catalog::component(&layer.id)
                            && layer_ids.insert(&layer.id)
                            && catalog::component(&layer.component)
                            && layer.text.as_ref().is_none_or(|text| {
                                text.chars().count() <= MAX_TEXT && !text.contains('\0')
                            })
                            && layer.asset_sha256.as_deref().is_none_or(catalog::hash)
                    })
            })
    }
}
