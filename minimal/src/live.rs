//! Hosted-only guest LIVE. A request owns one stream for one verified account.
use super::{Code, Hosting, Json, Request, Response, ResultBox, State, header, hosted::Hosted};
use axum::{body::Body, extract::FromRequest, http::HeaderMap};
use serde::{Deserialize, de::DeserializeOwned};
use serde_json::{Value, json};
use std::{
    collections::{HashSet, VecDeque},
    convert::Infallible,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use tokio::{sync::mpsc, time};
use tokio_stream::{StreamExt, wrappers::ReceiverStream};

#[cfg(feature = "tiktok-live")]
mod provider;
#[cfg(feature = "tiktok-live")]
pub use provider::verify;

const WINDOW: Duration = Duration::from_secs(60);
const CHECK: Duration = Duration::from_secs(10);
// Start revalidation before the next mandatory gate. Never forward past
// the gate until the session store has confirmed the owner.
const CHECK_LEAD: Duration = Duration::from_secs(1);
const MAX_AGE: Duration = Duration::from_secs(2 * 60 * 60);
const MAX_STREAMS: usize = 4;
const MAX_STARTS: usize = 60;
const OWNER_STARTS: usize = 12;
const MAX_SEARCHES: usize = 180;
const OWNER_SEARCHES: usize = 30;
const MAX_OFFSET: usize = 60;
const BYTES_PER_SECOND: usize = 256 * 1024;
const BURST: usize = 2 * BYTES_PER_SECOND;
const LOCAL: &str = "local-test";

struct Budget {
    last: Instant,
    remaining: f64,
}

impl Budget {
    fn new(now: Instant) -> Self {
        Self {
            last: now,
            remaining: BURST as f64,
        }
    }

    fn allows(&mut self, bytes: usize, now: Instant) -> bool {
        let refill = now.duration_since(self.last).as_secs_f64() * BYTES_PER_SECOND as f64;
        self.remaining = (self.remaining + refill).min(BURST as f64);
        self.last = now;
        if self.remaining < bytes as f64 {
            return false;
        }
        self.remaining -= bytes as f64;
        true
    }
}

#[derive(Default)]
struct Limits {
    active: HashSet<String>,
    starts: VecDeque<(Instant, String)>,
}

struct Reservation {
    limits: Arc<Mutex<Limits>>,
    owner: String,
}

impl Drop for Reservation {
    fn drop(&mut self) {
        if let Ok(mut limits) = self.limits.lock() {
            limits.active.remove(&self.owner);
        }
    }
}

pub struct Relay {
    limits: Arc<Mutex<Limits>>,
    searches: Arc<Mutex<Limits>>,
    guests: Arc<Mutex<Limits>>,
    fixture: bool,
    #[cfg(feature = "tiktok-live")]
    enabled: bool,
}

impl Relay {
    pub fn new(config: &Hosting, web_dev: bool) -> ResultBox<Self> {
        if config.allow_tiktok_live {
            #[cfg(feature = "tiktok-live")]
            provider::verify()?;
            #[cfg(not(feature = "tiktok-live"))]
            return Err("build with tiktok-live before enabling guest LIVE".into());
        }
        Ok(Self {
            limits: Arc::default(),
            searches: Arc::default(),
            guests: Arc::default(),
            fixture: web_dev && config.public_origin.is_none() && config.remote.is_none(),
            #[cfg(feature = "tiktok-live")]
            enabled: config.allow_tiktok_live,
        })
    }

    fn reserve(&self, owner: &str) -> Result<Reservation, Code> {
        Reservation::acquire(&self.limits, owner, MAX_STARTS, OWNER_STARTS)
    }

    fn reserve_search(&self, owner: &str) -> Result<Reservation, Code> {
        match Reservation::acquire(&self.searches, owner, MAX_SEARCHES, OWNER_SEARCHES) {
            Err(Code::CONFLICT) => Err(Code::TOO_MANY_REQUESTS),
            result => result,
        }
    }

    async fn open(&self, handle: &str) -> Result<(String, Source), Code> {
        if self.fixture && handle == LOCAL {
            return Ok(("123".into(), Source::Fixture));
        }
        #[cfg(feature = "tiktok-live")]
        if self.enabled {
            return provider::open(handle).await;
        }
        Err(Code::SERVICE_UNAVAILABLE)
    }

    async fn search(&self, keyword: &str, offset: usize) -> Result<Value, Code> {
        if self.fixture {
            let mut rooms = Vec::new();
            if offset == 0 && LOCAL.contains(&keyword.trim_start_matches('@').to_ascii_lowercase())
            {
                rooms.push(
                    json!({"uniqueId": LOCAL, "roomId":"123", "nickname":"Local test",
                    "title":"", "viewers":0}),
                );
            }
            return Ok(json!({"rooms":rooms, "nextOffset":null}));
        }
        #[cfg(feature = "tiktok-live")]
        if self.enabled {
            return provider::search(keyword, offset).await;
        }
        Err(Code::SERVICE_UNAVAILABLE)
    }
}

impl Reservation {
    fn acquire(
        pool: &Arc<Mutex<Limits>>,
        owner: &str,
        total: usize,
        per_owner: usize,
    ) -> Result<Self, Code> {
        let mut limits = pool.lock().map_err(|_| Code::SERVICE_UNAVAILABLE)?;
        if limits.active.contains(owner) {
            return Err(Code::CONFLICT);
        }
        let now = Instant::now();
        limits
            .starts
            .retain(|(at, _)| now.duration_since(*at) < WINDOW);
        if limits.active.len() >= MAX_STREAMS
            || limits.starts.len() >= total
            || limits
                .starts
                .iter()
                .filter(|(_, user)| user == owner)
                .count()
                >= per_owner
        {
            return Err(Code::TOO_MANY_REQUESTS);
        }
        limits.active.insert(owner.to_owned());
        limits.starts.push_back((now, owner.to_owned()));
        Ok(Reservation {
            limits: pool.clone(),
            owner: owner.to_owned(),
        })
    }
}

enum Source {
    Kick(Box<crate::kick::Connection>),
    Fixture,
    #[cfg(feature = "tiktok-live")]
    Provider(Box<provider::Connection>),
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Input {
    unique_id: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Search {
    keyword: String,
    #[serde(default)]
    offset: usize,
}

fn creator(input: &str, fixture: bool) -> Result<&str, Code> {
    let id = input.strip_prefix('@').unwrap_or(input);
    if (fixture && id == LOCAL)
        || ((1..=24).contains(&id.len())
            && !id.ends_with('.')
            && id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.')))
    {
        Ok(id)
    } else {
        Err(Code::BAD_REQUEST)
    }
}

pub(crate) async fn authenticated<T: DeserializeOwned>(
    host: &Hosted,
    request: Request,
) -> Result<(String, HeaderMap, T), Code> {
    // Authenticate before inspecting the body. Only the bearer header is
    // retained for revocation checks. It never crosses the process boundary.
    let (account, ..) = host.resolve(request.headers()).await?;
    if request.uri().query().is_some() || request.headers().contains_key(header::COOKIE) {
        return Err(Code::BAD_REQUEST);
    }
    let mut headers = HeaderMap::new();
    let mut auth = request.headers()[header::AUTHORIZATION].clone();
    auth.set_sensitive(true);
    headers.insert(header::AUTHORIZATION, auth);
    let Json(input) = time::timeout(
        Duration::from_secs(5),
        Json::<T>::from_request(request, &()),
    )
    .await
    .map_err(|_| Code::REQUEST_TIMEOUT)?
    .map_err(|error| error.status())?;
    Ok((account.owner.clone(), headers, input))
}

pub async fn search(
    State(host): State<Arc<Hosted>>,
    request: Request,
) -> Result<Json<Value>, Code> {
    let (owner, headers, input) = authenticated::<Search>(&host, request).await?;
    if input.offset > MAX_OFFSET
        || input.keyword.chars().count() > 64
        || input.keyword.contains(char::is_control)
    {
        return Err(Code::BAD_REQUEST);
    }
    // A directory request never consumes the account's ongoing stream slot.
    let _permit = host.live.reserve_search(&owner)?;
    let page = time::timeout(
        Duration::from_secs(12),
        host.live.search(input.keyword.trim(), input.offset),
    )
    .await
    .map_err(|_| Code::GATEWAY_TIMEOUT)??;
    verify_session(&host, &headers, &owner).await?;
    Ok(Json(page))
}

pub async fn connect(State(host): State<Arc<Hosted>>, request: Request) -> Result<Response, Code> {
    let (owner, headers, input) = authenticated::<Input>(&host, request).await?;
    let handle = creator(&input.unique_id, host.live.fixture)?;
    let permit = host.live.reserve(&owner)?;
    let (room, source) = time::timeout(Duration::from_secs(35), host.live.open(handle))
        .await
        .map_err(|_| Code::GATEWAY_TIMEOUT)??;
    // A slow bootstrap can outlive the session which started it.
    verify_session(&host, &headers, &permit.owner).await?;
    respond(host, Some(headers), room, source, permit)
}

pub(crate) fn kick_stream(
    host: Arc<Hosted>,
    headers: Option<HeaderMap>,
    owner: &str,
    room: String,
    connection: crate::kick::Connection,
) -> Result<Response, Code> {
    let permit = if headers.is_some() {
        host.live.reserve(owner)?
    } else {
        Reservation::acquire(&host.live.guests, owner, MAX_STARTS, OWNER_STARTS)?
    };
    respond(
        host,
        headers,
        room,
        Source::Kick(Box::new(connection)),
        permit,
    )
}

fn respond(
    host: Arc<Hosted>,
    headers: Option<HeaderMap>,
    room: String,
    source: Source,
    permit: Reservation,
) -> Result<Response, Code> {
    let (tx, rx) = mpsc::channel(16);
    tx.try_send(format!("{}\n", json!({"type":"connected","roomId":room})))
        .map_err(|_| Code::INTERNAL_SERVER_ERROR)?;
    tokio::spawn(stream(host, headers, source, tx, permit));
    // Charge serialized UTF-8 bytes at the response boundary, including
    // control frames and newlines. End before emitting an over-budget line.
    let mut budget = Budget::new(Instant::now());
    Response::builder()
        .header(header::CONTENT_TYPE, "application/x-ndjson")
        .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff")
        .header("x-accel-buffering", "no")
        .body(Body::from_stream(
            ReceiverStream::new(rx)
                .take_while(move |line| budget.allows(line.len(), Instant::now()))
                .map(Ok::<_, Infallible>),
        ))
        .map_err(|_| Code::INTERNAL_SERVER_ERROR)
}

async fn verify_session(host: &Hosted, headers: &HeaderMap, owner: &str) -> Result<(), Code> {
    let (account, ..) = time::timeout(Duration::from_secs(3), host.resolve(headers))
        .await
        .map_err(|_| Code::SERVICE_UNAVAILABLE)??;
    if account.owner != owner {
        return Err(Code::UNAUTHORIZED);
    }
    Ok(())
}

type Output = mpsc::Sender<String>;

// Every failed revalidation stops the stream. Only a rejected bearer should
// tell the client to discard its entire signed-in workspace.
fn session_failure(status: Code) -> &'static str {
    match status {
        Code::UNAUTHORIZED => "session-ended",
        _ => "interrupted",
    }
}

pub(crate) async fn send(tx: &Output, value: Value) -> Result<(), &'static str> {
    let mut line = value.to_string();
    if line.len() >= 8192 {
        return Err("oversize");
    }
    line.push('\n');
    tx.send_timeout(line, Duration::from_secs(2))
        .await
        .map_err(|_| "backpressure")
}

async fn revalidate_while_reading(
    gate: time::Instant,
    verify: impl Future<Output = Result<(), Code>>,
    read: impl Future<Output = Result<Infallible, &'static str>>,
) -> Result<(), &'static str> {
    tokio::pin!(verify);
    if time::Instant::now() >= gate {
        return verify.await.map_err(session_failure);
    }
    tokio::select! {
        biased;
        result = &mut verify => result,
        _ = time::sleep_until(gate) => verify.await,
        result = read => return Err(result.unwrap_err()),
    }
    .map_err(session_failure)
}

async fn stream(
    host: Arc<Hosted>,
    headers: Option<HeaderMap>,
    source: Source,
    tx: Output,
    permit: Reservation,
) {
    // Pin one reader for the entire connection. A ping must not cancel a
    // partial length-prefixed frame or create a second upstream reader.
    let read = async {
        match source {
            Source::Fixture => fixture(&tx).await,
            Source::Kick(mut connection) => connection.read(&host, &tx).await,
            #[cfg(feature = "tiktok-live")]
            Source::Provider(connection) => connection.read(&tx).await,
        }
    };
    tokio::pin!(read);
    let mut checks = time::interval_at(time::Instant::now() + CHECK - CHECK_LEAD, CHECK);
    let deadline = time::Instant::now() + MAX_AGE;
    let reason = loop {
        tokio::select! {
            biased;
            _ = tx.closed() => {
                eprintln!("LIVE stream ended: client-disconnected");
                return;
            },
            _ = time::sleep_until(deadline) => break "timeout",
            tick = checks.tick() => {
                if let Some(headers) = headers.as_ref() {
                    let verify = verify_session(&host, headers, &permit.owner);
                    if let Err(reason) = revalidate_while_reading(tick + CHECK_LEAD, verify, &mut read).await {
                        break reason;
                    }
                }
                if send(&tx, json!({"type":"ping"})).await.is_err() {
                    break "backpressure";
                }
            }
            result = &mut read => break result.unwrap_err(),
        }
    };
    let diagnostic = if tx.is_closed() {
        "client-disconnected"
    } else {
        reason
    };
    eprintln!("LIVE stream ended: {diagnostic}");
    let _ = tx.try_send(format!("{}\n", json!({"type":"closed","reason":reason})));
}

async fn fixture(tx: &Output) -> Result<Infallible, &'static str> {
    for id in 1u64.. {
        time::sleep(Duration::from_secs(2)).await;
        let mut event = match id % 3 {
            1 => json!({"type":"chat","comment":"hello"}),
            2 => {
                json!({"type":"gift","giftName":"Rose","repeatCount":1,"streakable":false,"repeatEnd":true})
            }
            _ => json!({"type":"social","action":1}),
        };
        event["msgId"] = json!(id.to_string());
        event["user"] = json!({"uniqueId":"ana","nickname":"Ana"});
        event["isHistory"] = json!(false);
        send(tx, json!({"type":"event","event":event})).await?;
    }
    unreachable!()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn session_preflight_keeps_reading_only_before_the_gate() {
        let now = time::Instant::now();
        let read = async { Err("received") };
        assert_eq!(
            revalidate_while_reading(now + CHECK_LEAD, std::future::pending(), read).await,
            Err("received")
        );
        let rejected = async {
            tokio::task::yield_now().await;
            Err(Code::UNAUTHORIZED)
        };
        assert_eq!(
            revalidate_while_reading(now - CHECK_LEAD, rejected, async { Err("received") }).await,
            Err("session-ended")
        );
    }

    #[test]
    fn transient_session_store_failures_stop_only_the_live_stream() {
        assert_eq!(session_failure(Code::UNAUTHORIZED), "session-ended");
        assert_eq!(session_failure(Code::SERVICE_UNAVAILABLE), "interrupted");
    }

    #[test]
    fn transfer_budget_caps_bursts_and_refills_at_256_kib_per_second() {
        let start = Instant::now();
        let mut budget = Budget::new(start);
        for _ in 0..64 {
            assert!(budget.allows(8192, start));
        }
        assert!(!budget.allows(1, start));
        let half = start + Duration::from_millis(500);
        assert!(budget.allows(128 * 1024, half));
        assert!(!budget.allows(1, half));
        let idle = start + Duration::from_secs(60);
        assert!(budget.allows(512 * 1024, idle));
        assert!(!budget.allows(1, idle));
    }

    #[test]
    fn handles_are_not_origins_and_local_test_is_reserved() {
        for id in [
            "",
            "@@creator",
            "creator.",
            "u /x",
            "https://example.test",
            "local-test",
            &"u".repeat(25),
        ] {
            assert_eq!(creator(id, false), Err(Code::BAD_REQUEST));
        }
        assert_eq!(creator("@Creator_1", false), Ok("Creator_1"));
        assert_eq!(creator(LOCAL, true), Ok(LOCAL));
    }

    #[test]
    fn searches_have_a_separate_rate_limit_from_streams() {
        let relay = Relay {
            limits: Arc::default(),
            searches: Arc::default(),
            guests: Arc::default(),
            fixture: true,
            #[cfg(feature = "tiktok-live")]
            enabled: false,
        };
        let _stream = relay.reserve("user").unwrap();
        let search = |id| relay.reserve_search(id);
        for _ in 0..OWNER_SEARCHES {
            let _permit = search("user").unwrap();
            assert!(matches!(search("user"), Err(Code::TOO_MANY_REQUESTS)));
        }
        assert!(matches!(search("user"), Err(Code::TOO_MANY_REQUESTS)));
        assert!(search("other").is_ok());
        assert!(matches!(relay.reserve("user"), Err(Code::CONFLICT)));
    }

    #[test]
    fn dropping_one_stream_releases_only_its_slot_and_preserves_attempt_limits() {
        let relay = Relay {
            limits: Arc::default(),
            searches: Arc::default(),
            guests: Arc::default(),
            fixture: true,
            #[cfg(feature = "tiktok-live")]
            enabled: false,
        };
        let mut holds: Vec<_> = (0..MAX_STREAMS)
            .map(|i| relay.reserve(&i.to_string()).unwrap())
            .collect();
        assert!(matches!(relay.reserve("0"), Err(Code::CONFLICT)));
        assert!(matches!(
            relay.reserve("another"),
            Err(Code::TOO_MANY_REQUESTS)
        ));
        holds.pop();
        for _ in 0..OWNER_STARTS {
            drop(relay.reserve("another").unwrap());
        }
        assert!(matches!(
            relay.reserve("another"),
            Err(Code::TOO_MANY_REQUESTS)
        ));
        assert!(matches!(relay.reserve("0"), Err(Code::CONFLICT)));
        for i in MAX_STREAMS + OWNER_STARTS..MAX_STARTS {
            drop(relay.reserve(&i.to_string()).unwrap());
        }
        assert!(matches!(
            relay.reserve("extra"),
            Err(Code::TOO_MANY_REQUESTS)
        ));
    }
}
