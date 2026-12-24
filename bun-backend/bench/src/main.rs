mod media;
use axum::{body::Bytes, routing::post, Router, Json};
#[tokio::main]
async fn main() {
    let app = Router::new().route("/",post(|b:Bytes| async move {
        media::inspect(&b).map(|i| Json((i.format.mime(),i.width,i.height)))
            .map_err(|_| axum::http::StatusCode::BAD_REQUEST)
    }));
    let socket = tokio::net::TcpListener::bind("127.0.0.1:39418").await.unwrap();
    axum::serve(socket,app).await.unwrap();
}
