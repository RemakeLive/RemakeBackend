//! Opt-in local bridge. The caller supplies an operator-owned registry root.
//! The registry and native host jointly validate the selection through spawn.
#![forbid(unsafe_code)]
use std::{path::Path, time::Duration};
use tiktools_provider_api::{
    ProviderError,
    frame::{Frame, Request},
    live::{self, PlatformIngestMessage},
};
use tiktools_provider_host::{ProviderConfig, ProviderProcess};
use tiktools_provider_registry::ProviderSource;

pub async fn subscribe_once(
    root: &Path,
    id: &str,
    channel: &str,
) -> Result<live::LiveIngestBatch, ProviderError> {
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
        Request::Subscribe {
            stream: "preview".into(),
            channel: channel.into(),
        },
        provider,
    )
    .await?;
    let result = tokio::time::timeout(Duration::from_secs(5), process.receive()).await;
    process.stop().await;
    if let Ok(Ok(Frame::Ingest { batch })) = result {
        if batch.schema_version == live::SCHEMA_VERSION
            && batch.messages.len() <= live::MAX_BATCH_MESSAGES
            && let [
                PlatformIngestMessage::SessionStart {
                    stream,
                    channel: started,
                    ..
                },
                tail @ ..,
            ] = batch.messages.as_slice()
            && stream == "preview"
            && started.id == channel
            && tail
                .iter()
                .all(|m| matches!(m,PlatformIngestMessage::Event{stream:s,..} if s==stream))
        {
            return Ok(batch);
        }
    }
    Err(ProviderError::Task("invalid preview batch".into()))
}
