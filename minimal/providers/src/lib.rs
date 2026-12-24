//! Opt-in local bridge. The caller supplies an operator-owned registry root.
//! The registry and native host jointly validate the selection through spawn.
#![forbid(unsafe_code)]
use std::{path::Path, time::Duration};
use tiktools_provider_api::{
    ProviderError,
    frame::{Frame, Request},
};
use tiktools_provider_host::{ProviderConfig, ProviderProcess};
use tiktools_provider_registry::ProviderSource;

pub async fn lookup(root: &Path, id: &str, creator: &str) -> Result<Option<String>, ProviderError> {
    let config = ProviderConfig {
        state_root: root.into(),
        provider_id: id.into(),
        ..Default::default()
    };
    let provider = config.resolve().await?;
    if provider.source != ProviderSource::Installed {
        return Err(ProviderError::Task("signed installation required".into()));
    }
    let mut process = ProviderProcess::start_resolved(
        &config,
        Request::Lookup {
            creator: creator.into(),
        },
        provider,
    )
    .await?;
    let result = tokio::time::timeout(Duration::from_secs(5), process.receive()).await;
    process.stop().await;
    match result {
        Ok(Ok(Frame::Room { room_id })) => Ok(room_id),
        _ => Err(ProviderError::Task("lookup failed".into())),
    }
}
