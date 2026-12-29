#![forbid(unsafe_code)]
mod storage;
use axum::{
    Json, Router,
    extract::{DefaultBodyLimit, Extension, Path, RawQuery, Request, State},
    http::{StatusCode as Code, header},
    middleware::{self, Next},
    response::Response,
    routing::get,
};
use minimal_cloud::{
    catalog::{Listing, Review},
    *,
};
use ring::digest;
use serde::Deserialize;
use std::{collections::BTreeMap, io::Read, sync::Arc};

mod access;
mod cli;
#[cfg(feature = "hosted")]
mod hosted;
#[cfg(feature = "hosted")]
mod kick;
#[cfg(feature = "hosted")]
mod live;
#[cfg(feature = "hosted")]
mod plan;
mod relay;
#[cfg(feature = "hosted")]
mod remote;
use access::*;
use tokio::sync::Mutex;
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ReviewSet {
    publishers: BTreeMap<String, String>,
    reviews: Vec<Review>,
}

fn approved(
    reviews: &[Review],
    pins: &BTreeMap<String, String>,
) -> Result<Vec<Listing>, &'static str> {
    let mut listings = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for review in reviews {
        let r = &review.release;
        if !seen.insert((&r.publisher, &r.plugin, r.version)) {
            return Err("duplicate review");
        }
        if review.approved {
            let key = pins
                .get(&r.publisher)
                .and_then(|k| hex::decode(k).ok())
                .ok_or("missing publisher pin")?;
            listings.push(review.listing(&key).ok_or("invalid review")?);
        }
    }
    Ok(listings)
}

fn checksum(bytes: &[u8]) -> String {
    hex::encode(digest::digest(&digest::SHA256, bytes))
}

async fn load_catalog(
    db: &mut storage::Db,
    pin: Option<&str>,
    publishers: &BTreeMap<String, String>,
) -> Result<Vec<Listing>, &'static str> {
    let Some(pin) = pin else {
        return Ok(vec![]);
    };
    let bytes = storage::catalog(db).await.map_err(|_| "missing catalog")?;
    if checksum(&bytes) != pin {
        return Err("catalog changed");
    }
    let reviews: Vec<Review> = serde_json::from_slice(&bytes).map_err(|_| "corrupt catalog")?;
    approved(&reviews, publishers)
}

#[derive(Clone)]
struct App {
    store: Arc<Identity>,
    db: Arc<Mutex<storage::Db>>,
    catalog: Arc<Vec<Listing>>,
    pin: Option<String>,
    relay: relay::Relay,
    live_relay_origin: String,
}

fn unix_seconds() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

async fn authenticate(
    State(app): State<App>,
    mut req: Request,
    next: Next,
) -> Result<Response, Code> {
    let (account, history) = app.store.account(req.headers()).await?;
    req.extensions_mut().insert(history);
    req.extensions_mut().insert(account);
    Ok(next.run(req).await)
}
async fn put(
    State(app): State<App>,
    Extension(account): Extension<Arc<Account>>,
    Path(id): Path<String>,
    Json(write): Json<Write>,
) -> Result<Json<Record>, Code> {
    if !catalog::component(&id) || !write.document.valid_for_write() {
        return Err(Code::UNPROCESSABLE_ENTITY);
    }
    storage::update(&mut *app.db.lock().await, &account, |snapshot, floor| {
        if let Some(current) = snapshot.records.iter_mut().find(|r| r.id == id) {
            if current.revision != write.expected_revision || !current.replace(write.document) {
                return Err(Code::CONFLICT);
            }
            return Ok(Json(current.clone()));
        }
        if write.expected_revision != 0 || *floor == MAX_REVISION {
            return Err(Code::CONFLICT);
        }
        let record = Record {
            id,
            revision: *floor + 1,
            document: write.document,
        };
        snapshot.records.push(record.clone());
        Ok(Json(record))
    })
    .await
}

async fn restore(
    State(app): State<App>,
    Extension(account): Extension<Arc<Account>>,
    Path(id): Path<String>,
    Json(request): Json<Restore>,
) -> Result<Json<Record>, Code> {
    if !catalog::component(&id)
        || !(1..=MAX_REVISION).contains(&request.source_revision)
        || !(1..MAX_REVISION).contains(&request.expected_revision)
    {
        return Err(Code::UNPROCESSABLE_ENTITY);
    }
    let saved = account
        .verified_backup(request.backup)
        .ok_or(Code::UNPROCESSABLE_ENTITY)?
        .snapshot
        .records
        .into_iter()
        .find(|r| r.id == id && r.revision == request.source_revision)
        .ok_or(Code::NOT_FOUND)?;
    storage::update(&mut *app.db.lock().await, &account, |snapshot, _| {
        let current = snapshot
            .records
            .iter_mut()
            .find(|r| r.id == id)
            .ok_or(Code::NOT_FOUND)?;
        if current.revision != request.expected_revision
            || saved.revision > current.revision
            || !current.restore_verified(saved.document)
        {
            return Err(Code::CONFLICT);
        }
        Ok(Json(current.clone()))
    })
    .await
}

async fn fetch(
    State(app): State<App>,
    Extension(account): Extension<Arc<Account>>,
    Path(id): Path<String>,
) -> Result<Json<Record>, Code> {
    if !catalog::component(&id) {
        return Err(Code::UNPROCESSABLE_ENTITY);
    }
    storage::read(&mut *app.db.lock().await, &account)
        .await?
        .and_then(|b| b.snapshot.records.into_iter().find(|r| r.id == id))
        .map(Json)
        .ok_or(Code::NOT_FOUND)
}

async fn remove(
    State(app): State<App>,
    Extension(account): Extension<Arc<Account>>,
    Path(id): Path<String>,
    RawQuery(query): RawQuery,
) -> Result<Code, Code> {
    if !catalog::component(&id) {
        return Err(Code::UNPROCESSABLE_ENTITY);
    }
    let expected = query
        .as_deref()
        .and_then(|q| q.strip_prefix("expected_revision="))
        .filter(|s| s.bytes().all(|b| b.is_ascii_digit()))
        .and_then(|s| s.parse::<u64>().ok())
        .filter(|n| (1..=MAX_REVISION).contains(n))
        .ok_or(Code::BAD_REQUEST)?;
    storage::update(&mut *app.db.lock().await, &account, |snapshot, floor| {
        let index = snapshot
            .records
            .iter()
            .position(|r| r.id == id)
            .ok_or(Code::NOT_FOUND)?;
        if snapshot.records[index].revision != expected {
            return Err(Code::CONFLICT);
        }
        *floor = (*floor).max(expected);
        snapshot.records.remove(index);
        Ok(Code::NO_CONTENT)
    })
    .await
}

async fn list(
    State(app): State<App>,
    Extension(account): Extension<Arc<Account>>,
) -> Result<Json<Vec<Record>>, Code> {
    Ok(Json(
        storage::read(&mut *app.db.lock().await, &account)
            .await?
            .map(|b| b.snapshot.records)
            .unwrap_or_default(),
    ))
}

async fn export(
    State(app): State<App>,
    Extension(account): Extension<Arc<Account>>,
) -> Result<Json<Backup>, Code> {
    Ok(Json(
        storage::read(&mut *app.db.lock().await, &account)
            .await?
            .ok_or(Code::NOT_FOUND)?,
    ))
}

async fn import(
    State(app): State<App>,
    Extension(account): Extension<Arc<Account>>,
    Json(backup): Json<Backup>,
) -> Result<Code, Code> {
    let backup = account
        .verified_backup(backup)
        .ok_or(Code::UNPROCESSABLE_ENTITY)?;
    storage::update(&mut *app.db.lock().await, &account, |snapshot, floor| {
        if *floor != 0 || !snapshot.records.is_empty() {
            return Err(Code::CONFLICT);
        }
        *snapshot = backup.snapshot;
        Ok(Code::CREATED)
    })
    .await
}

async fn catalog_list(State(app): State<App>, req: Request) -> Result<Json<Vec<Listing>>, Code> {
    // A withdrawal must also invalidate already running processes.
    if let Some(pin) = app.pin {
        let bytes = storage::catalog(&mut *app.db.lock().await)
            .await
            .map_err(|_| Code::SERVICE_UNAVAILABLE)?;
        if checksum(&bytes) != pin {
            return Err(Code::SERVICE_UNAVAILABLE);
        }
    }
    let web = req.headers().contains_key(header::ORIGIN);
    let target = req.uri().query().and_then(|query| {
        query
            .split('&')
            .find_map(|pair| pair.strip_prefix("target="))
    });
    if target.is_some_and(|value| !matches!(value, "web" | "desktop")) {
        return Err(Code::BAD_REQUEST);
    }
    Ok(Json(
        app.catalog
            .iter()
            .filter(|listing| match target {
                Some("web") => listing.web,
                Some("desktop") => listing.targets.iter().any(|value| value == "desktop"),
                _ => true,
            })
            .map(|listing| listing.for_client(web))
            .collect(),
    ))
}

async fn capabilities(req: Request) -> Json<serde_json::Value> {
    let web = req.headers().contains_key(header::ORIGIN);
    Json(serde_json::json!({
        "client": if web { "web" } else { "native" },
        "plugin_execution": false,
        "plugin_distribution": false,
        "plugin_selection": "intent",
        "targets": ["web", "desktop"],
    }))
}

async fn live_config(State(app): State<App>) -> Json<serde_json::Value> {
    Json(serde_json::json!({
        "origin": app.live_relay_origin,
        "health": format!("{}/healthz", app.live_relay_origin),
        "transport": "external",
        "overlay_relay": {
            "transport": "sse",
            "player": "/overlay/{token}",
            "document": "/v1/overlay-access/{token}",
            "events": "/v1/overlay-access/{token}/events",
        }
    }))
}

type ResultBox<T> = Result<T, Box<dyn std::error::Error>>;

// Non-ASCII code points can triple the size of the compact UTF-8 envelope
// when escaped. Allow that expansion plus the restore wrapper and whitespace.
const RECOVERY_BODY_LIMIT: usize = 1024 * 1024;

fn read_bounded(reader: impl Read, limit: u64) -> ResultBox<Vec<u8>> {
    let mut bytes = vec![];
    reader.take(limit + 1).read_to_end(&mut bytes)?;
    if bytes.len() as u64 > limit {
        return Err("oversize input".into());
    }
    Ok(bytes)
}

async fn serve(state: App, port: u16, host: Option<String>, state_web: WebPolicy) -> ResultBox<()> {
    let router = Router::new()
        .route(
            "/v1/documents/{id}",
            get(fetch)
                .put(put)
                .delete(remove)
                .layer(DefaultBodyLimit::max(8192)),
        )
        .route("/v1/documents/{id}", axum::routing::post(restore))
        .route("/v1/documents", get(list))
        .route("/v1/backup", get(export).post(import))
        .route("/v1/catalog", get(catalog_list))
        .route("/v1/capabilities", get(capabilities))
        .route("/v1/live", get(live_config))
        .route(
            "/v1/overlays/{id}/tokens",
            get(relay::list_tokens).post(relay::issue),
        )
        .route(
            "/v1/overlays/{id}/tokens/{token_id}/rotate",
            axum::routing::post(relay::rotate),
        )
        .route(
            "/v1/overlays/{id}/tokens/{token_id}",
            axum::routing::delete(relay::revoke),
        )
        .route(
            "/v1/overlays/{id}/events",
            axum::routing::post(relay::publish),
        )
        .layer(DefaultBodyLimit::max(RECOVERY_BODY_LIMIT))
        .layer(middleware::from_fn_with_state(state.clone(), authenticate))
        .with_state(state.clone());
    let public_overlay = Router::new()
        .route("/overlay/{token}", get(relay::player))
        .route("/v1/overlay-access/{token}", get(relay::document))
        .route("/v1/overlay-access/{token}/events", get(relay::events))
        .with_state(state.clone());
    let router = router.merge(public_overlay);
    #[cfg(feature = "hosted")]
    let router = match &*state.store {
        Identity::Hosted(h) => {
            let router = router.merge(hosted::routes(h.clone()).layer(Extension(state.db.clone())));
            if let Some(key) = &h.binding {
                router.layer(middleware::from_fn_with_state(
                    (state.db.clone(), key.clone()),
                    remote::guard,
                ))
            } else {
                router
            }
        }
        _ => router,
    };
    let socket = tokio::net::TcpListener::bind(("127.0.0.1", port)).await?;
    let addr = socket.local_addr()?;
    let public = host.is_some();
    let router = router.layer(middleware::from_fn_with_state(
        Gate {
            host: host.unwrap_or_else(|| addr.to_string()),
            public,
            web: state_web.clone(),
        },
        boundary,
    ));
    println!("{addr}");
    axum::serve(socket, router).await?;
    Ok(())
}
#[tokio::main(flavor = "current_thread")]
async fn main() -> std::process::ExitCode {
    if let Err(_error) = cli::run().await {
        #[cfg(feature = "hosted")]
        if let Some(partial) = _error.downcast_ref::<hosted::ProvisioningIncomplete>() {
            eprintln!("{partial}");
            return std::process::ExitCode::from(2);
        }
        eprintln!("operation failed, check command, profile, credentials and storage. See --help");
        return std::process::ExitCode::FAILURE;
    }
    std::process::ExitCode::SUCCESS
}
