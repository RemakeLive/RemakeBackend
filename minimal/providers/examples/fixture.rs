//! Synthetic SDK test process. No outbound requests, credentials or live data.
use tiktools_provider_sdk::{
    api::{ProviderError, live::*},
    serve,
};
#[tokio::main(flavor = "current_thread")]
async fn main() -> std::io::Result<()> {
    serve("fixture", async |session, request| {
        session
            .subscribe(request, async |out, stream, channel| {
                out.ingest(vec![
                    PlatformIngestMessage::SessionStart {
                        stream: stream.clone(),
                        channel: ChannelInput {
                            id: channel.clone(),
                            handle: channel,
                            room_id: String::new(),
                        },
                        capabilities: Capabilities {
                            follows: true,
                            ..Default::default()
                        },
                    },
                    PlatformIngestMessage::Event {
                        stream,
                        event: Box::new(LiveEventInput {
                            source_event_id: Some("sample-follow".into()),
                            occurred_at: None,
                            is_history: false,
                            user: None,
                            payload: LivePayload::Follow,
                            extensions: Default::default(),
                        }),
                    },
                ])
                .await
                .map_err(|_| ProviderError::Task("fixture output failed".into()))?;
                std::future::pending().await
            })
            .await?;
        // The handler never finishes by itself. Reaching here demonstrates EOF.
        let data = std::path::PathBuf::from(std::env::var_os("TIKTOOLS_PROVIDER_DATA").unwrap());
        std::fs::create_dir_all(&data)?;
        std::fs::write(data.join("closed"), [])
    })
    .await
}
