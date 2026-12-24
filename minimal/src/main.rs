#![forbid(unsafe_code)]
mod storage;
use axum::{
    Json, Router,
    extract::{DefaultBodyLimit, Extension, Path, Request, State},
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
use std::{
    collections::BTreeMap,
    io::Read,
    sync::{Arc, Mutex},
};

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
    db: Arc<Mutex<rusqlite::Connection>>,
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
    State(app): State<App>,
    Extension(account): Extension<Arc<Account>>,
    Path(id): Path<String>,
    Json(write): Json<Write>,
) -> Result<Json<Record>, Code> {
    if !catalog::component(&id) || !write.document.valid() {
        return Err(Code::UNPROCESSABLE_ENTITY);
    }
    let mut db = app.db.lock().unwrap();
    storage::update(&mut db, &account, |snapshot| {
        let current = snapshot.records.iter_mut().find(|r| r.id == id);
        let revision = current.as_ref().map_or(0, |r| r.revision);
        if revision != write.expected_revision || revision == MAX_REVISION {
            return Err(Code::CONFLICT);
        }
        let record = Record {
            id,
            revision: revision + 1,
            document: write.document,
        };
        if let Some(old) = current {
            if std::mem::discriminant(&old.document) != std::mem::discriminant(&record.document) {
                return Err(Code::CONFLICT);
            }
            *old = record.clone();
        } else {
            snapshot.records.push(record.clone());
        }
        Ok(Json(record))
    })
}

async fn list(
    State(app): State<App>,
    Extension(account): Extension<Arc<Account>>,
) -> Result<Json<Vec<Record>>, Code> {
    Ok(Json(
        storage::read(&app.db.lock().unwrap(), &account)?
            .map(|b| b.snapshot.records)
            .unwrap_or_default(),
    ))
}

async fn export(
    State(app): State<App>,
    Extension(account): Extension<Arc<Account>>,
) -> Result<Json<Backup>, Code> {
    Ok(Json(
        storage::read(&app.db.lock().unwrap(), &account)?.ok_or(Code::NOT_FOUND)?,
    ))
}

async fn import(
    State(app): State<App>,
    Extension(account): Extension<Arc<Account>>,
    Json(backup): Json<Backup>,
) -> Result<Code, Code> {
    if !account.verify(&backup) {
        return Err(Code::UNPROCESSABLE_ENTITY);
    }
    storage::update(&mut app.db.lock().unwrap(), &account, |snapshot| {
        if !snapshot.records.is_empty() {
            return Err(Code::CONFLICT);
        }
        *snapshot = backup.snapshot;
        Ok(Code::CREATED)
    })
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
                "document":schemars::schema_for!(Document), "write":schemars::schema_for!(Write), "record":schemars::schema_for!(Record)
            }))
            .unwrap()
        );
        return;
    }
    if command == "init" {
        let dir = args.next().expect("init NEW_DIRECTORY");
        storage::init(std::path::Path::new(&dir)).expect("cannot create new store");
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
    let dir = args.next().expect("serve DIRECTORY");
    let db = storage::open(std::path::Path::new(&dir)).expect("cannot open local store");
    let state = App {
        db: Arc::new(Mutex::new(db)),
        store: Arc::new(Store::new(config.accounts).expect("invalid accounts")),
        catalog: Arc::new(catalog),
    };
    let router = Router::new()
        .route(
            "/v1/documents/{id}",
            axum::routing::put(put).layer(DefaultBodyLimit::max(8192)),
        )
        .route("/v1/documents", get(list))
        .route("/v1/backup", get(export).post(import))
        .route(
            "/v1/catalog",
            get(async |State(app): State<App>| Json((*app.catalog).clone())),
        )
        .layer(DefaultBodyLimit::max(512 * 1024))
        .layer(middleware::from_fn_with_state(state.clone(), authenticate))
        .with_state(state);
    let socket = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .unwrap();
    println!("{}", socket.local_addr().unwrap());
    axum::serve(socket, router).await.unwrap();
}
