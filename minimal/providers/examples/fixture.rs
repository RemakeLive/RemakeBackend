//! Inert test process. Built explicitly, never registered by the host.
use tiktools_provider_sdk::{Frame, Request, serve};
#[tokio::main(flavor = "current_thread")]
async fn main() -> std::io::Result<()> {
    serve("fixture", async |mut session, request| match request {
        Request::Lookup { creator } if creator == "sample" => {
            session
                .send(Frame::Room {
                    room_id: Some("synthetic".into()),
                })
                .await
        }
        _ => Err(std::io::ErrorKind::InvalidInput.into()),
    })
    .await
}
