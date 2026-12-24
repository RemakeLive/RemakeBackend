#![forbid(unsafe_code)]
use axum::{
    Json, Router,
    extract::{DefaultBodyLimit, Extension, Request, State},
    http::{StatusCode as Code, header},
    middleware::{self, Next},
    response::Response,
    routing::get,
};
use minimal_cloud::{
    catalog::{Listing, Review},
    *,
};
use serde::Deserialize;
use std::{collections::BTreeMap, io::Read, sync::Arc};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Config {
    accounts: Vec<Account>,
    #[serde(default)]
    publishers: BTreeMap<String, String>,
    #[serde(default)]
    reviews: Vec<Review>,
}

#[derive(Clone)]
struct App {
    store: Arc<Store>,
    catalog: Arc<Vec<Listing>>,
}

async fn authenticate(
    State(app): State<App>,
    mut req: Request,
    next: Next,
) -> Result<Response, Code> {
    let token = req
        .headers()
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|t| t.strip_prefix("Bearer "))
        .ok_or(Code::UNAUTHORIZED)?;
    let account = app.store.authenticate(token).ok_or(Code::UNAUTHORIZED)?;
    req.extensions_mut().insert(account);
    let mut res = next.run(req).await;
    res.headers_mut().insert(
        header::CACHE_CONTROL,
        header::HeaderValue::from_static("no-store"),
    );
    Ok(res)
}

async fn put(
    Extension(account): Extension<Arc<Account>>,
    Json(document): Json<Document>,
) -> Result<Json<Snapshot>, Code> {
    let mut slot = account.slot.lock().unwrap();
    let revision = slot.as_ref().map_or(1, |s| s.revision.saturating_add(1));
    if revision == u64::MAX {
        return Err(Code::CONFLICT);
    }
    let snapshot = Snapshot {
        owner: account.owner.clone(),
        revision,
        document,
    };
    *slot = Some(snapshot.clone());
    Ok(Json(snapshot))
}
async fn export(Extension(account): Extension<Arc<Account>>) -> Result<Json<Backup>, Code> {
    let slot = account.slot.lock().unwrap();
    Ok(Json(account.export(slot.clone().ok_or(Code::NOT_FOUND)?)))
}
async fn import(
    Extension(account): Extension<Arc<Account>>,
    Json(backup): Json<Backup>,
) -> Result<Code, Code> {
    let mut slot = account.slot.lock().unwrap();
    if !account.verify(&backup) {
        return Err(Code::UNPROCESSABLE_ENTITY);
    }
    if slot.is_some() {
        return Err(Code::CONFLICT);
    }
    *slot = Some(backup.snapshot);
    Ok(Code::CREATED)
}

fn read_bounded(reader: impl Read, limit: u64) -> Vec<u8> {
    let mut bytes = Vec::new();
    reader
        .take(limit + 1)
        .read_to_end(&mut bytes)
        .expect("input");
    assert!(bytes.len() as u64 <= limit, "oversize input");
    bytes
}

#[tokio::main(flavor = "current_thread")]
async fn main() {
    let mut args = std::env::args().skip(1);
    let command = args.next().unwrap_or_default();
    if command == "schema" {
        println!(
            "{}",
            serde_json::to_string_pretty(&serde_json::json!({
                "backup":schemars::schema_for!(Backup),"catalog":schemars::schema_for!(Listing),
                "document":schemars::schema_for!(Document)
            }))
            .unwrap()
        );
        return;
    }
    assert!(
        matches!(command.as_str(), "serve" | "verify"),
        "use schema, serve or verify SHA256 FILE"
    );
    let Ok(config) = serde_json::from_slice::<Config>(&read_bounded(std::io::stdin(), 1024 * 1024))
    else {
        panic!("invalid operator configuration")
    };
    let mut catalog = vec![];
    let mut seen = std::collections::HashSet::new();
    for review in config.reviews {
        let r = &review.release;
        assert!(
            seen.insert((r.publisher.clone(), r.plugin.clone(), r.version)),
            "duplicate review"
        );
        if !review.approved {
            continue;
        }
        let key = config
            .publishers
            .get(&r.publisher)
            .and_then(|k| hex::decode(k).ok())
            .expect("missing publisher pin");
        catalog.push(review.listing(&key).expect("invalid review"));
    }
    if command == "verify" {
        let hash = args.next().expect("digest");
        let listing = catalog
            .iter()
            .find(|l| l.review.release.sha256 == hash)
            .expect("unapproved digest");
        let bytes = read_bounded(
            std::fs::File::open(args.next().expect("local file")).expect("file"),
            64 * 1024 * 1024,
        );
        assert!(listing.matches(&bytes), "digest mismatch");
        println!("verified local bytes");
        return;
    }
    let state = App {
        store: Arc::new(Store::new(config.accounts).expect("invalid accounts")),
        catalog: Arc::new(catalog),
    };
    let router = Router::new()
        .route("/v1/document", axum::routing::put(put))
        .route("/v1/backup", get(export).post(import))
        .route(
            "/v1/catalog",
            get(async |State(app): State<App>| Json((*app.catalog).clone())),
        )
        .layer(DefaultBodyLimit::max(8192))
        .layer(middleware::from_fn_with_state(state.clone(), authenticate))
        .with_state(state);
    let socket = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .unwrap();
    println!("{}", socket.local_addr().unwrap());
    axum::serve(socket, router).await.unwrap();
}
