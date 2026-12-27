//! Owner-isolated overlay relay. Read-only tokens never grant account access.
use super::*;
use axum::{
    extract::Path,
    response::{
        Html, IntoResponse,
        sse::{Event, KeepAlive, Sse},
    },
};
use ring::{digest, rand::SystemRandom};
use serde::Serialize;
use std::{
    collections::{HashMap, VecDeque},
    convert::Infallible,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use tokio::sync::broadcast;
use tokio_stream::{StreamExt, wrappers::BroadcastStream};

const TOKEN_BYTES: usize = 32;
const REPLAY: usize = 32;
const PUBLISH_LIMIT: usize = 30;
const CONNECT_LIMIT: usize = 60;
const WINDOW: Duration = Duration::from_secs(60);

#[derive(Clone)]
pub struct Relay {
    inner: Arc<Mutex<Inner>>,
}

struct Inner {
    channels: HashMap<(String, String), broadcast::Sender<RelayEvent>>,
    history: HashMap<(String, String), VecDeque<RelayEvent>>,
    next_id: u64,
    publish: HashMap<String, Vec<Instant>>,
    connect: HashMap<String, Vec<Instant>>,
}

#[derive(Clone)]
struct RelayEvent {
    id: u64,
    kind: String,
    payload: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct TokenRequest {
    #[serde(default)]
    scene: String,
}

#[derive(Serialize)]
pub struct IssuedToken {
    id: String,
    token: String,
    overlay_id: String,
    scene: String,
    player_path: String,
    document_path: String,
    events_path: String,
}

#[derive(Serialize)]
pub struct TokenInfo {
    id: String,
    overlay_id: String,
    scene: String,
    revoked: bool,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct OverlayEvent {
    kind: String,
    #[serde(default)]
    text: String,
}

impl Relay {
    pub fn new() -> Self {
        Self {
            inner: Arc::new(Mutex::new(Inner {
                channels: HashMap::new(),
                history: HashMap::new(),
                next_id: 1,
                publish: HashMap::new(),
                connect: HashMap::new(),
            })),
        }
    }
}

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn random_hex() -> Result<String, Code> {
    let mut bytes = [0u8; TOKEN_BYTES];
    ring::rand::SecureRandom::fill(&SystemRandom::new(), &mut bytes)
        .map_err(|_| Code::INTERNAL_SERVER_ERROR)?;
    Ok(hex::encode(bytes))
}

fn token_hash(token: &str) -> Option<String> {
    catalog::hash(token).then(|| hex::encode(digest::digest(&digest::SHA256, token.as_bytes())))
}

fn limited(bucket: &mut HashMap<String, Vec<Instant>>, key: &str, limit: usize) -> bool {
    let now = Instant::now();
    let entries = bucket.entry(key.to_owned()).or_default();
    entries.retain(|stamp| now.duration_since(*stamp) < WINDOW);
    if entries.len() >= limit {
        return true;
    }
    entries.push(now);
    false
}

async fn overlay_record(app: &App, account: &Account, id: &str) -> Result<Record, Code> {
    if !catalog::component(id) {
        return Err(Code::UNPROCESSABLE_ENTITY);
    }
    storage::read(&mut *app.db.lock().await, account)
        .await?
        .and_then(|backup| {
            backup
                .snapshot
                .records
                .into_iter()
                .find(|record| record.id == id)
        })
        .filter(|record| matches!(record.document, Document::Overlay { .. }))
        .ok_or(Code::NOT_FOUND)
}

pub async fn issue(
    State(app): State<App>,
    Extension(account): Extension<Arc<Account>>,
    Path(id): Path<String>,
    body: Result<Json<TokenRequest>, axum::extract::rejection::JsonRejection>,
) -> Result<Json<IssuedToken>, Code> {
    overlay_record(&app, &account, &id).await?;
    let scene = match body {
        Ok(Json(request)) => request.scene,
        Err(_) => String::new(),
    };
    if scene.len() > 64
        || !scene
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
        || (!scene.is_empty() && !catalog::component(&scene))
    {
        return Err(Code::UNPROCESSABLE_ENTITY);
    }
    let token = random_hex()?;
    let token_id = random_hex()?;
    storage::insert_overlay_token(
        &mut *app.db.lock().await,
        &account.owner,
        &id,
        &scene,
        &token_id,
        &hex::encode(digest::digest(&digest::SHA256, token.as_bytes())),
    )
    .await?;
    Ok(Json(IssuedToken {
        player_path: format!("/overlay/{token}"),
        document_path: format!("/v1/overlay-access/{token}"),
        events_path: format!("/v1/overlay-access/{token}/events"),
        id: token_id,
        token,
        overlay_id: id,
        scene,
    }))
}

pub async fn list_tokens(
    State(app): State<App>,
    Extension(account): Extension<Arc<Account>>,
    Path(id): Path<String>,
) -> Result<Json<Vec<TokenInfo>>, Code> {
    overlay_record(&app, &account, &id).await?;
    Ok(Json(
        storage::list_overlay_tokens(&mut *app.db.lock().await, &account.owner, &id)
            .await?
            .into_iter()
            .map(|row| TokenInfo {
                id: row.id,
                overlay_id: row.overlay_id,
                scene: row.scene,
                revoked: row.revoked,
            })
            .collect(),
    ))
}

pub async fn rotate(
    State(app): State<App>,
    Extension(account): Extension<Arc<Account>>,
    Path((id, token_id)): Path<(String, String)>,
) -> Result<Json<IssuedToken>, Code> {
    overlay_record(&app, &account, &id).await?;
    let current =
        storage::overlay_token_by_id(&mut *app.db.lock().await, &account.owner, &token_id)
            .await?
            .filter(|row| row.overlay_id == id && !row.revoked)
            .ok_or(Code::NOT_FOUND)?;
    storage::revoke_overlay_token(&mut *app.db.lock().await, &account.owner, &token_id).await?;
    let token = random_hex()?;
    let new_id = random_hex()?;
    storage::insert_overlay_token(
        &mut *app.db.lock().await,
        &account.owner,
        &id,
        &current.scene,
        &new_id,
        &hex::encode(digest::digest(&digest::SHA256, token.as_bytes())),
    )
    .await?;
    Ok(Json(IssuedToken {
        player_path: format!("/overlay/{token}"),
        document_path: format!("/v1/overlay-access/{token}"),
        events_path: format!("/v1/overlay-access/{token}/events"),
        id: new_id,
        token,
        overlay_id: id,
        scene: current.scene,
    }))
}

pub async fn revoke(
    State(app): State<App>,
    Extension(account): Extension<Arc<Account>>,
    Path((id, token_id)): Path<(String, String)>,
) -> Result<Code, Code> {
    overlay_record(&app, &account, &id).await?;
    let current =
        storage::overlay_token_by_id(&mut *app.db.lock().await, &account.owner, &token_id)
            .await?
            .filter(|row| row.overlay_id == id)
            .ok_or(Code::NOT_FOUND)?;
    if current.revoked {
        return Err(Code::NOT_FOUND);
    }
    storage::revoke_overlay_token(&mut *app.db.lock().await, &account.owner, &token_id).await?;
    Ok(Code::NO_CONTENT)
}

pub async fn publish(
    State(app): State<App>,
    Extension(account): Extension<Arc<Account>>,
    Path(id): Path<String>,
    Json(event): Json<OverlayEvent>,
) -> Result<Code, Code> {
    overlay_record(&app, &account, &id).await?;
    if !matches!(event.kind.as_str(), "test" | "alert")
        || event.text.chars().count() > 512
        || event.text.contains('\0')
    {
        return Err(Code::UNPROCESSABLE_ENTITY);
    }
    {
        let mut relay = app.relay.inner.lock().await;
        if limited(&mut relay.publish, &account.owner, PUBLISH_LIMIT) {
            return Err(Code::TOO_MANY_REQUESTS);
        }
    }
    let payload = serde_json::json!({
        "kind": event.kind,
        "text": if event.kind == "test" && event.text.is_empty() { "Test".into() } else { event.text },
        "overlay_id": id,
        "at": now(),
    })
    .to_string();
    app.relay
        .emit(&account.owner, &id, event.kind, payload)
        .await;
    Ok(Code::NO_CONTENT)
}

async fn resolve_access(app: &App, token: &str) -> Result<storage::OverlayAccess, Code> {
    let hash = token_hash(token).ok_or(Code::UNAUTHORIZED)?;
    {
        let mut relay = app.relay.inner.lock().await;
        if limited(&mut relay.connect, &hash, CONNECT_LIMIT) {
            return Err(Code::TOO_MANY_REQUESTS);
        }
    }
    storage::overlay_access(&mut *app.db.lock().await, &hash)
        .await?
        .filter(|access| !access.revoked)
        .ok_or(Code::UNAUTHORIZED)
}

pub async fn document(
    State(app): State<App>,
    Path(token): Path<String>,
) -> Result<Json<Record>, Code> {
    let access = resolve_access(&app, &token).await?;
    let account = app
        .store
        .overlay_account(&access.owner)
        .ok_or(Code::UNAUTHORIZED)?;
    overlay_record(&app, &account, &access.overlay_id)
        .await
        .map(Json)
}

pub async fn player(State(app): State<App>, Path(token): Path<String>) -> Response {
    match resolve_access(&app, &token).await {
        Ok(_) => Html(PLAYER.replace("{{TOKEN}}", &token)).into_response(),
        Err(code) => code.into_response(),
    }
}

pub async fn events(
    State(app): State<App>,
    Path(token): Path<String>,
    headers: axum::http::HeaderMap,
) -> Result<Sse<impl tokio_stream::Stream<Item = Result<Event, Infallible>>>, Code> {
    let access = resolve_access(&app, &token).await?;
    let last = headers
        .get("last-event-id")
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.parse::<u64>().ok())
        .unwrap_or(0);
    let hello = RelayEvent {
        id: 0,
        kind: "hello".into(),
        payload: serde_json::json!({
            "overlay_id": access.overlay_id,
            "scene": access.scene,
        })
        .to_string(),
    };
    let (mut replay, rx) = app
        .relay
        .subscribe(&access.owner, &access.overlay_id, last)
        .await;
    if last == 0 {
        replay.insert(0, hello);
    }
    let stream = tokio_stream::iter(replay.into_iter().map(|event| Ok(to_sse(event)))).chain(
        BroadcastStream::new(rx).filter_map(|item| item.ok().map(|event| Ok(to_sse(event)))),
    );
    Ok(Sse::new(stream).keep_alive(
        KeepAlive::new()
            .interval(Duration::from_secs(15))
            .text("ping"),
    ))
}

fn to_sse(event: RelayEvent) -> Event {
    Event::default()
        .id(event.id.to_string())
        .event(if event.kind == "hello" {
            "hello"
        } else {
            "alert"
        })
        .data(event.payload)
}

impl Relay {
    async fn emit(&self, owner: &str, overlay_id: &str, kind: String, payload: String) {
        let mut inner = self.inner.lock().await;
        let id = inner.next_id;
        inner.next_id += 1;
        let event = RelayEvent { id, kind, payload };
        let key = (owner.to_owned(), overlay_id.to_owned());
        inner
            .history
            .entry(key.clone())
            .or_default()
            .push_back(event.clone());
        if let Some(history) = inner.history.get_mut(&key)
            && history.len() > REPLAY
        {
            history.pop_front();
        }
        let sender = inner
            .channels
            .entry(key)
            .or_insert_with(|| broadcast::channel(64).0);
        let _ = sender.send(event);
    }

    async fn subscribe(
        &self,
        owner: &str,
        overlay_id: &str,
        last: u64,
    ) -> (Vec<RelayEvent>, broadcast::Receiver<RelayEvent>) {
        let mut inner = self.inner.lock().await;
        let key = (owner.to_owned(), overlay_id.to_owned());
        let sender = inner
            .channels
            .entry(key.clone())
            .or_insert_with(|| broadcast::channel(64).0)
            .clone();
        let replay = inner
            .history
            .get(&key)
            .into_iter()
            .flatten()
            .filter(|event| event.id > last)
            .cloned()
            .collect();
        (replay, sender.subscribe())
    }
}

const PLAYER: &str = r#"<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Overlay</title>
<style>
html,body{margin:0;background:transparent;overflow:hidden;font-family:sans-serif}
#stage{position:relative;width:100vw;height:100vh}
.layer{position:absolute;left:16px;color:#fff;text-shadow:0 1px 2px #000}
#alert{display:none;position:fixed;left:50%;bottom:12%;transform:translateX(-50%);
background:#111c;color:#fff;padding:12px 20px;border-radius:8px;font-size:28px}
</style>
</head>
<body>
<div id="stage"></div>
<div id="alert"></div>
<script>
const token = "{{TOKEN}}";
const alertBox = document.getElementById("alert");
async function load() {
  const response = await fetch("/v1/overlay-access/" + token);
  if (!response.ok) { document.body.replaceChildren(); return; }
  const record = await response.json();
  const stage = record.document && record.document.stage;
  const root = document.getElementById("stage");
  root.replaceChildren();
  if (!stage) return;
  (stage.scenes[0].layers || []).forEach((layer, index) => {
    if (!layer.text) return;
    const node = document.createElement("div");
    node.className = "layer";
    node.style.top = (16 + index * 36) + "px";
    node.textContent = layer.text;
    root.appendChild(node);
  });
}
function show(text) {
  alertBox.textContent = text || "Test";
  alertBox.style.display = "block";
}
function connect() {
  const source = new EventSource("/v1/overlay-access/" + token + "/events");
  source.addEventListener("alert", (event) => {
    try { show(JSON.parse(event.data).text); } catch (_) { show("Test"); }
  });
  source.onerror = () => { source.close(); setTimeout(connect, 1000); };
}
load();
connect();
</script>
</body>
</html>
"#;
