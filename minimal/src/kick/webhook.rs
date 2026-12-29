//! Authenticate the exact bytes delivered by Kick before parsing any identity.
//! Only normalized observations enter the bounded, non-persistent broadcast.
use super::{Code, Grant, Hosted, enabled, identifier, read_json, slug};
use axum::{body::Bytes, extract::State, http::HeaderMap};
use base64::{Engine, engine::general_purpose::STANDARD};
use ring::signature::{RSA_PKCS1_2048_8192_SHA256, UnparsedPublicKey};
use serde_json::{Value, json};
use spki::{SubjectPublicKeyInfoOwned, der::DecodePem};
use std::{
    collections::{HashSet, VecDeque},
    sync::Arc,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use tokio::sync::Mutex;

const CHAT: &str = "chat.message.sent";
const FOLLOW: &str = "channel.followed";
const GIFT: &str = "kicks.gifted";
pub(super) fn supported(name: &str) -> bool {
    matches!(name, CHAT | FOLLOW | GIFT)
}

pub(super) struct Event {
    channel: String,
    broadcaster: u64,
    subscription: String,
    name: String,
    pub(super) data: Value,
}

impl Event {
    pub(super) fn matches(&self, grant: &Grant) -> bool {
        self.channel == grant.channel
            && self.broadcaster == grant.broadcaster
            && grant.subscriptions.get(&self.subscription) == Some(&self.name)
    }
}

fn text(value: &Value, max: usize) -> Option<&str> {
    value
        .as_str()
        .filter(|s| !s.trim().is_empty() && s.len() <= max && !s.contains('\0'))
}

fn map(raw: &[u8], name: &str, subscription: &str, id: &str) -> Option<Event> {
    let payload: Value = serde_json::from_slice(raw).ok()?;
    let owner = &payload["broadcaster"];
    let broadcaster = owner["user_id"].as_u64().filter(|n| *n > 0)?;
    let channel = owner["channel_slug"].as_str()?.to_ascii_lowercase();
    if !slug(&channel) {
        return None;
    }
    let actor = if name == FOLLOW {
        &payload["follower"]
    } else {
        &payload["sender"]
    };
    let mut data = match name {
        CHAT => {
            let msg = payload["message_id"]
                .as_str()
                .filter(|s| identifier(s) && *s != "0")?;
            if actor["is_anonymous"] != false {
                return None;
            }
            json!({"type":"chat","comment":text(&payload["content"],4096)?,"msgId":msg})
        }
        FOLLOW => json!({"type":"social","action":1,"msgId":id}),
        GIFT => {
            let gift = &payload["gift"];
            // Amount is the KICK value, not a multiplier for points or actions.
            gift["amount"].as_u64().filter(|v| *v > 0)?;
            json!({"type":"gift","giftName":text(&gift["name"],128)?,"repeatCount":1,"streakable":false,"repeatEnd":true,"msgId":id})
        }
        _ => return None,
    };
    let uid = actor["user_id"].as_u64().filter(|n| *n > 0)?;
    if !(actor["is_anonymous"] == false || (name == GIFT && actor.get("is_anonymous").is_none())) {
        return None;
    }
    data["isHistory"] = json!(false);
    data["user"] =
        json!({"uniqueId":format!("kick:{uid}"),"nickname":text(&actor["username"],128)?});
    if data.to_string().len() > 8000 {
        return None;
    }
    Some(Event {
        channel,
        broadcaster,
        subscription: subscription.into(),
        name: name.into(),
        data,
    })
}

#[derive(Default)]
struct Replay {
    ids: HashSet<String>,
    queue: VecDeque<(Instant, String)>,
}

impl Replay {
    fn accept(&mut self, key: String, now: Instant) -> Result<bool, Code> {
        while self
            .queue
            .front()
            .is_some_and(|(at, _)| now.duration_since(*at) > Duration::from_secs(601))
        {
            if let Some((_, expired)) = self.queue.pop_front() {
                self.ids.remove(&expired);
            }
        }
        if self.ids.contains(&key) {
            return Ok(false);
        }
        if self.queue.len() >= 65536 {
            return Err(Code::TOO_MANY_REQUESTS);
        }
        self.ids.insert(key.clone());
        self.queue.push_back((now, key));
        Ok(true)
    }
}

#[derive(Default)]
struct Key {
    der: Vec<u8>,
    attempt: Option<Instant>,
    loaded: Option<Instant>,
}

impl Key {
    fn valid(&self, body: &[u8], signature: &[u8]) -> bool {
        self.loaded
            .is_some_and(|at| at.elapsed() < Duration::from_secs(3600))
            && UnparsedPublicKey::new(&RSA_PKCS1_2048_8192_SHA256, &self.der)
                .verify(body, signature)
                .is_ok()
    }

    async fn verify(
        &mut self,
        http: &reqwest::Client,
        body: &[u8],
        signature: &[u8],
    ) -> Result<(), Code> {
        if self.valid(body, signature) {
            return Ok(());
        }
        if self
            .attempt
            .is_none_or(|at| at.elapsed() >= Duration::from_secs(30))
        {
            self.attempt = Some(Instant::now());
            let result = http
                .get("https://api.kick.com/public/v1/public-key")
                .send()
                .await
                .map_err(|_| Code::BAD_GATEWAY)?;
            let response = read_json(result).await?;
            let pem = response["data"]["public_key"]
                .as_str()
                .ok_or(Code::BAD_GATEWAY)?;
            let key = SubjectPublicKeyInfoOwned::from_pem(pem).map_err(|_| Code::BAD_GATEWAY)?;
            if key.algorithm.oid.to_string() != "1.2.840.113549.1.1.1" {
                return Err(Code::BAD_GATEWAY);
            }
            self.der = key
                .subject_public_key
                .as_bytes()
                .ok_or(Code::BAD_GATEWAY)?
                .to_vec();
            self.loaded = Some(Instant::now());
            if self.valid(body, signature) {
                return Ok(());
            }
        }
        Err(Code::UNAUTHORIZED)
    }
}

#[derive(Default)]
pub(super) struct Receiver {
    key: Mutex<Key>,
    replay: Mutex<Replay>,
}

fn single<'a>(headers: &'a HeaderMap, key: &'static str) -> Result<&'a str, Code> {
    let mut values = headers.get_all(key).iter();
    let value = values
        .next()
        .and_then(|v| v.to_str().ok())
        .ok_or(Code::BAD_REQUEST)?;
    if values.next().is_some() {
        return Err(Code::BAD_REQUEST);
    }
    Ok(value)
}

pub(super) async fn receive(
    State(host): State<Arc<Hosted>>,
    headers: HeaderMap,
    raw: Bytes,
) -> Result<Code, Code> {
    let relay = enabled(&host)?;
    let id = single(&headers, "kick-event-message-id")?;
    let stamp = single(&headers, "kick-event-message-timestamp")?;
    let subscription = single(&headers, "kick-event-subscription-id")?;
    let name = single(&headers, "kick-event-type")?;
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|_| Code::INTERNAL_SERVER_ERROR)?
        .as_secs();
    let sent = chrono::DateTime::parse_from_rfc3339(stamp)
        .map_err(|_| Code::BAD_REQUEST)?
        .timestamp();
    if !identifier(id)
        || !identifier(subscription)
        || sent.abs_diff(now as i64) > 300
        || !supported(name)
        || single(&headers, "kick-event-version")? != "1"
    {
        return Err(Code::FORBIDDEN);
    }
    let sig = STANDARD
        .decode(single(&headers, "kick-event-signature")?)
        .map_err(|_| Code::BAD_REQUEST)?;
    if !(256..=1024).contains(&sig.len()) {
        return Err(Code::UNAUTHORIZED);
    }
    let mut signed = format!("{id}.{stamp}.").into_bytes();
    signed.extend_from_slice(&raw);
    time_bound_verify(&relay.webhook.key, &relay.config.http, &signed, &sig).await?;
    if let Some(event) = map(&raw, name, subscription, id) {
        let key = format!(
            "{}:{}:{}",
            event.broadcaster, event.name, event.data["msgId"]
        );
        if relay
            .webhook
            .replay
            .lock()
            .await
            .accept(key, Instant::now())?
        {
            let _ = relay.events.send(Arc::new(event));
        }
    }
    Ok(Code::NO_CONTENT)
}

async fn time_bound_verify(
    key: &Mutex<Key>,
    http: &reqwest::Client,
    signed: &[u8],
    sig: &[u8],
) -> Result<(), Code> {
    tokio::time::timeout(Duration::from_secs(10), async {
        key.lock().await.verify(http, signed, sig).await
    })
    .await
    .map_err(|_| Code::SERVICE_UNAVAILABLE)?
}
