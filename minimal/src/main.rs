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
use std::{
    collections::BTreeMap,
    io::Read,
    sync::{Arc, Mutex},
};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Config {
    #[serde(default)]
    accounts: Vec<Account>,
    #[serde(default)]
    publishers: BTreeMap<String, String>,
    catalog_sha256: Option<String>,
}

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

fn load_catalog(db: &rusqlite::Connection, config: &Config) -> Result<Vec<Listing>, &'static str> {
    let Some(pin) = &config.catalog_sha256 else {
        return Ok(vec![]);
    };
    let bytes = storage::catalog(db).map_err(|_| "missing catalog")?;
    if checksum(&bytes) != *pin {
        return Err("catalog changed");
    }
    let reviews: Vec<Review> = serde_json::from_slice(&bytes).map_err(|_| "corrupt catalog")?;
    approved(&reviews, &config.publishers)
}

#[derive(Clone)]
struct App {
    store: Arc<Store>,
    db: Arc<Mutex<rusqlite::Connection>>,
    catalog: Arc<Vec<Listing>>,
    pin: Option<String>,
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
    storage::update(&mut db, &account, |snapshot, floor| {
        let current = snapshot.records.iter_mut().find(|r| r.id == id);
        let revision = current.as_ref().map_or(0, |r| r.revision);
        if revision != write.expected_revision {
            return Err(Code::CONFLICT);
        }
        let revision = if current.is_none() { *floor } else { revision };
        if revision == MAX_REVISION {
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

async fn fetch(
    State(app): State<App>,
    Extension(account): Extension<Arc<Account>>,
    Path(id): Path<String>,
) -> Result<Json<Record>, Code> {
    if !catalog::component(&id) {
        return Err(Code::UNPROCESSABLE_ENTITY);
    }
    storage::read(&app.db.lock().unwrap(), &account)?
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
    storage::update(&mut app.db.lock().unwrap(), &account, |snapshot, floor| {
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
    storage::update(&mut app.db.lock().unwrap(), &account, |snapshot, floor| {
        if *floor != 0 || !snapshot.records.is_empty() {
            return Err(Code::CONFLICT);
        }
        *snapshot = backup.snapshot;
        Ok(Code::CREATED)
    })
}

async fn catalog_list(State(app): State<App>) -> Result<Json<Vec<Listing>>, Code> {
    // A withdrawal must also invalidate already running processes.
    if let Some(pin) = app.pin {
        let bytes =
            storage::catalog(&app.db.lock().unwrap()).map_err(|_| Code::SERVICE_UNAVAILABLE)?;
        if checksum(&bytes) != pin {
            return Err(Code::SERVICE_UNAVAILABLE);
        }
    }
    Ok(Json((*app.catalog).clone()))
}

type ResultBox<T> = Result<T, Box<dyn std::error::Error>>;

fn read_bounded(reader: impl Read, limit: u64) -> ResultBox<Vec<u8>> {
    let mut bytes = vec![];
    reader.take(limit + 1).read_to_end(&mut bytes)?;
    if bytes.len() as u64 > limit {
        return Err("oversize input".into());
    }
    Ok(bytes)
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> ResultBox<()> {
    let mut args = std::env::args().skip(1);
    let command = args.next().unwrap_or_default();
    if command == "schema" {
        println!(
            "{}",
            serde_json::to_string_pretty(&serde_json::json!({
                "backup":schemars::schema_for!(Backup),
                "catalog":schemars::schema_for!(Listing),
                "document":schemars::schema_for!(Document),
                "write":schemars::schema_for!(Write),
                "record":schemars::schema_for!(Record)
            }))?
        );
        return Ok(());
    }
    let dir = args.next().ok_or("expected store directory")?;
    let root = std::path::Path::new(&dir);
    if command == "init" {
        return storage::init(root);
    }
    if !matches!(command.as_str(), "serve" | "verify" | "review") {
        return Err("unknown command".into());
    }
    let db = storage::open(root)?;
    let input = read_bounded(std::io::stdin(), 1024 * 1024)?;
    if command == "review" {
        let mut set: ReviewSet =
            serde_json::from_slice(&input).map_err(|_| "invalid review set")?;
        approved(&set.reviews, &set.publishers)?;
        set.reviews.retain(|r| r.approved);
        let bytes = serde_json::to_vec(&set.reviews)?;
        storage::replace_catalog(&db, &bytes)?;
        println!("{}", checksum(&bytes));
        return Ok(());
    }
    let config: Config =
        serde_json::from_slice(&input).map_err(|_| "invalid operator configuration")?;
    let catalog = load_catalog(&db, &config)?;
    if command == "verify" {
        let hash = args.next().ok_or("expected digest")?;
        let listing = catalog
            .iter()
            .find(|l| l.review.release.sha256 == hash)
            .ok_or("unapproved digest")?;
        let file = std::fs::File::open(args.next().ok_or("expected local file")?)?;
        if !file.metadata()?.is_file() || !listing.matches(&read_bounded(file, 64 * 1024 * 1024)?) {
            return Err("invalid artifact".into());
        }
        println!("verified local bytes");
        return Ok(());
    }
    let state = App {
        db: Arc::new(Mutex::new(db)),
        store: Arc::new(Store::new(config.accounts).ok_or("invalid accounts")?),
        catalog: Arc::new(catalog),
        pin: config.catalog_sha256,
    };
    let router = Router::new()
        .route(
            "/v1/documents/{id}",
            get(fetch)
                .put(put)
                .delete(remove)
                .layer(DefaultBodyLimit::max(8192)),
        )
        .route("/v1/documents", get(list))
        .route("/v1/backup", get(export).post(import))
        .route("/v1/catalog", get(catalog_list))
        .layer(DefaultBodyLimit::max(512 * 1024))
        .layer(middleware::from_fn_with_state(state.clone(), authenticate))
        .with_state(state);
    let socket = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .unwrap();
    println!("{}", socket.local_addr().unwrap());
    axum::serve(socket, router).await?;
    Ok(())
}
