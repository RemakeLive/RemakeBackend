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
    collections::HashMap,
    convert::Infallible,
    time::{Duration, Instant},
};
use std::{
    pin::Pin,
    task::{Context, Poll},
};
use tokio::{
    sync::{OwnedSemaphorePermit, Semaphore},
    time::{Sleep, sleep},
};
use tokio_stream::Stream;

const TOKEN_BYTES: usize = 32;
const PUBLISH_LIMIT: usize = 30;
const CONNECT_LIMIT: usize = 60;
const WINDOW: Duration = Duration::from_secs(60);
const POLL: Duration = Duration::from_secs(1);
const MAX_LIMITER_KEYS: usize = 1024;
const MAX_STREAMS: usize = 128;

#[derive(Clone)]
pub struct Relay {
    inner: Arc<Mutex<Inner>>,
    streams: Arc<Semaphore>,
}

struct Inner {
    publish: HashMap<String, Vec<Instant>>,
    connect: HashMap<String, Vec<Instant>>,
}

#[derive(Clone)]
struct RelayEvent {
    id: i64,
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
    signal: Option<String>,
}

impl Relay {
    pub fn new() -> Self {
        Self {
            inner: Arc::new(Mutex::new(Inner {
                publish: HashMap::new(),
                connect: HashMap::new(),
            })),
            streams: Arc::new(Semaphore::new(MAX_STREAMS)),
        }
    }
}

#[derive(Clone, Copy)]
pub struct ReplayLimit(pub i32);

impl ReplayLimit {
    pub const FREE: Self = Self(32);
    #[cfg(feature = "hosted")]
    pub const PRO: Self = Self(128);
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
    if !bucket.contains_key(key) {
        bucket.retain(|_, entries| {
            entries
                .last()
                .is_some_and(|stamp| now.duration_since(*stamp) < WINDOW)
        });
        if bucket.len() >= MAX_LIMITER_KEYS {
            return true;
        }
    }
    let entries = bucket.entry(key.to_owned()).or_default();
    entries.retain(|stamp| now.duration_since(*stamp) < WINDOW);
    if entries.len() >= limit {
        return true;
    }
    entries.push(now);
    false
}

fn overlay_scenes(record: &Record) -> Vec<String> {
    record.document.overlay_scene_ids()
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
    let record = overlay_record(&app, &account, &id).await?;
    let scene = match body {
        Ok(Json(request)) => request.scene,
        Err(_) => String::new(),
    };
    if scene.len() > 64
        || !scene
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
        || (!scene.is_empty() && !catalog::component(&scene))
        || (!scene.is_empty() && !overlay_scenes(&record).iter().any(|item| item == &scene))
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
    Extension(history): Extension<ReplayLimit>,
    Extension(account): Extension<Arc<Account>>,
    Path(id): Path<String>,
    Json(event): Json<OverlayEvent>,
) -> Result<Code, Code> {
    overlay_record(&app, &account, &id).await?;
    if !matches!(event.kind.as_str(), "test" | "alert")
        || event
            .signal
            .as_deref()
            .is_some_and(|name| !catalog::component(name))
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
    let mut payload = serde_json::json!({
        "kind": event.kind,
        "text": if event.kind == "test" && event.text.is_empty() { "Test".into() } else { event.text },
        "overlay_id": id,
        "at": unix_seconds(),
    });
    if let Some(signal) = event.signal {
        payload["signal"] = signal.into();
    }
    let payload = payload.to_string();
    storage::append_overlay_event(
        &mut *app.db.lock().await,
        &account.owner,
        &id,
        &event.kind,
        &payload,
        history.0,
    )
    .await?;
    Ok(Code::NO_CONTENT)
}

async fn resolve_access(app: &App, token: &str) -> Result<(String, storage::OverlayAccess), Code> {
    let hash = token_hash(token).ok_or(Code::UNAUTHORIZED)?;
    let access = storage::overlay_access(&mut *app.db.lock().await, &hash)
        .await?
        .filter(|access| !access.revoked)
        .ok_or(Code::UNAUTHORIZED)?;
    {
        let mut relay = app.relay.inner.lock().await;
        if limited(&mut relay.connect, &hash, CONNECT_LIMIT) {
            return Err(Code::TOO_MANY_REQUESTS);
        }
    }
    Ok((hash, access))
}

pub async fn document(
    State(app): State<App>,
    Path(token): Path<String>,
) -> Result<Json<Record>, Code> {
    let (_, access) = resolve_access(&app, &token).await?;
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
        Ok((_, access)) if access.scene.is_empty() || catalog::component(&access.scene) => Html(
            PLAYER
                .replace("{{TOKEN}}", &token)
                .replace("{{SCENE}}", &access.scene),
        )
        .into_response(),
        Ok(_) => Code::INTERNAL_SERVER_ERROR.into_response(),
        Err(code) => code.into_response(),
    }
}

pub async fn events(
    State(app): State<App>,
    Path(token): Path<String>,
    headers: axum::http::HeaderMap,
    RawQuery(query): RawQuery,
) -> Result<Sse<impl tokio_stream::Stream<Item = Result<Event, Infallible>>>, Code> {
    let (hash, access) = resolve_access(&app, &token).await?;
    let live = query.as_deref() == Some("live=1");
    let cursor = headers
        .get("last-event-id")
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.parse::<i64>().ok())
        .filter(|value| *value >= 0);
    // Snapshot this token's bounded history before sending hello. A reconnect
    // with an explicit zero cursor must still receive the first event.
    let fresh = live && cursor.is_none();
    let last = if fresh {
        storage::overlay_event_batch(&mut *app.db.lock().await, &hash, 0)
            .await?
            .ok_or(Code::UNAUTHORIZED)?
            .last()
            .map_or(0, |row| row.id)
    } else {
        cursor.unwrap_or(0)
    };
    let hello = (fresh || (!live && last == 0)).then(|| RelayEvent {
        id: last,
        kind: "hello".into(),
        payload: serde_json::json!({
            "overlay_id": access.overlay_id,
            "scene": access.scene,
        })
        .to_string(),
    });
    let permit = app
        .relay
        .streams
        .clone()
        .try_acquire_owned()
        .map_err(|_| Code::TOO_MANY_REQUESTS)?;
    Ok(Sse::new(EventStream {
        app,
        hash,
        _permit: permit,
        last,
        hello,
        pending: Vec::new(),
        sleep: None,
        lookup: None,
        closed: false,
    })
    .keep_alive(
        KeepAlive::new()
            .interval(Duration::from_secs(15))
            .text("ping"),
    ))
}

type Lookup =
    Pin<Box<dyn std::future::Future<Output = Option<Vec<storage::OverlayEventRow>>> + Send>>;

struct EventStream {
    app: App,
    hash: String,
    _permit: OwnedSemaphorePermit,
    last: i64,
    hello: Option<RelayEvent>,
    pending: Vec<RelayEvent>,
    sleep: Option<Pin<Box<Sleep>>>,
    lookup: Option<Lookup>,
    closed: bool,
}

impl EventStream {
    fn start_lookup(&mut self) {
        let app = self.app.clone();
        let hash = self.hash.clone();
        let last = self.last;
        self.lookup = Some(Box::pin(async move {
            storage::overlay_event_batch(&mut *app.db.lock().await, &hash, last)
                .await
                .ok()
                .flatten()
        }));
    }
}

impl Stream for EventStream {
    type Item = Result<Event, Infallible>;

    fn poll_next(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Self::Item>> {
        if self.closed {
            return Poll::Ready(None);
        }
        if let Some(event) = self.hello.take() {
            return Poll::Ready(Some(Ok(to_sse(event))));
        }
        if let Some(event) = self.pending.first().cloned() {
            self.pending.remove(0);
            self.last = event.id;
            return Poll::Ready(Some(Ok(to_sse(event))));
        }
        if let Some(delay) = self.sleep.as_mut() {
            if delay.as_mut().poll(cx).is_pending() {
                return Poll::Pending;
            }
            self.sleep = None;
        }
        if self.lookup.is_none() {
            self.start_lookup();
        }
        match self.lookup.as_mut().unwrap().as_mut().poll(cx) {
            Poll::Pending => Poll::Pending,
            Poll::Ready(None) => {
                self.lookup = None;
                self.closed = true;
                Poll::Ready(None)
            }
            Poll::Ready(Some(events)) => {
                self.lookup = None;
                self.pending = events
                    .into_iter()
                    .map(|event| RelayEvent {
                        id: event.id,
                        kind: event.kind,
                        payload: event.payload,
                    })
                    .collect();
                if let Some(event) = self.pending.first().cloned() {
                    self.pending.remove(0);
                    self.last = event.id;
                    Poll::Ready(Some(Ok(to_sse(event))))
                } else {
                    self.sleep = Some(Box::pin(sleep(POLL)));
                    cx.waker().wake_by_ref();
                    Poll::Pending
                }
            }
        }
    }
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
const scene = "{{SCENE}}";
const alertBox = document.getElementById("alert");
async function load() {
  const response = await fetch("/v1/overlay-access/" + token);
  if (!response.ok) { document.body.replaceChildren(); return; }
  const record = await response.json();
  const stage = record.document && record.document.stage;
  const root = document.getElementById("stage");
  root.replaceChildren();
  if (!stage) return;
  const scenes = stage.scenes || [];
  const selected = scene ? scenes.find((item) => item.id === scene) : scenes[0];
  ((selected && selected.layers) || []).forEach((layer, index) => {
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
  const source = new EventSource("/v1/overlay-access/" + token + "/events?live=1");
  source.addEventListener("alert", (event) => {
    try { show(JSON.parse(event.data).text); } catch (_) { show("Test"); }
  });
}
load();
connect();
</script>
</body>
</html>
"#;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn limiter_bounds_keys_and_reclaims_expired_entries() {
        let mut bucket: HashMap<_, _> = (0..MAX_LIMITER_KEYS)
            .map(|n| (n.to_string(), vec![Instant::now()]))
            .collect();
        assert!(limited(&mut bucket, "next", CONNECT_LIMIT));
        assert_eq!(bucket.len(), MAX_LIMITER_KEYS);
        bucket.get_mut("0").unwrap()[0] -= WINDOW;
        assert!(!limited(&mut bucket, "next", CONNECT_LIMIT));
        assert!(!bucket.contains_key("0"));
        assert_eq!(bucket.len(), MAX_LIMITER_KEYS);
    }
}
