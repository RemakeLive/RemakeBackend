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
const REDEMPTION: &str = "channel.reward.redemption.updated";
const NEW: &str = "channel.subscription.new";
const RENEW: &str = "channel.subscription.renewal";
const SUB_GIFTS: &str = "channel.subscription.gifts";
pub(super) const EVENTS: [&str; 7] = [CHAT, FOLLOW, GIFT, REDEMPTION, NEW, RENEW, SUB_GIFTS];

pub(super) fn supported(name: &str) -> bool {
    EVENTS.contains(&name)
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
    let actor = match name {
        FOLLOW => &payload["follower"],
        REDEMPTION => &payload["redeemer"],
        NEW | RENEW => &payload["subscriber"],
        SUB_GIFTS => &payload["gifter"],
        _ => &payload["sender"],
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
        REDEMPTION => {
            let reward = &payload["reward"];
            let redemption = payload["id"]
                .as_str()
                .filter(|s| identifier(s) && *s != "0")?;
            let status = payload["status"]
                .as_str()
                .filter(|s| matches!(*s, "pending" | "accepted" | "rejected"))?;
            let cost = reward["cost"].as_u64().filter(|n| *n <= u32::MAX as u64)?;
            // A single redemption can change state in different webhook deliveries.
            json!({"type":"redemption","msgId":format!("reward-{redemption}-{status}"),
                "status":status, "rewardTitle":text(&reward["title"],256)?, "cost":cost,
                "comment":text(&payload["user_input"],2048).unwrap_or_default()})
        }
        NEW | RENEW => {
            let months = payload["duration"]
                .as_u64()
                .filter(|n| (1..=u32::MAX as u64).contains(n))?;
            json!({"type":"subscription","msgId":id,"months":months,
                "subscriptionKind":if name == NEW { "new" } else { "renewal" }})
        }
        SUB_GIFTS => {
            let count = payload["giftees"].as_array()?.len();
            if count == 0 {
                return None;
            }
            json!({"type":"subscription","msgId":id,"subscriptionKind":"gifts","memberCount":count})
        }
        GIFT => {
            let gift = &payload["gift"];
            // Amount is the KICK value, not a multiplier for points or actions.
            let amount = gift["amount"].as_u64().filter(|v| *v > 0)?;
            let mut gift_event = json!({"type":"gift","giftAmount":amount.to_string(),"giftName":text(&gift["name"],128)?,"repeatCount":1,"streakable":false,"repeatEnd":true,"msgId":id});
            if let Some(message) = text(&gift["message"], 2048) {
                gift_event["comment"] = json!(message);
            }
            gift_event
        }
        _ => return None,
    };
    let uid = actor["user_id"].as_u64().filter(|n| *n > 0)?;
    if !(actor["is_anonymous"] == false
        || (matches!(name, GIFT | REDEMPTION) && actor.get("is_anonymous").is_none()))
    {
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
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|_| Code::INTERNAL_SERVER_ERROR)?
        .as_secs();
    if let Some(event) = relay
        .webhook
        .accept(&relay.config.http, headers, raw, now)
        .await?
    {
        let _ = relay.events.send(Arc::new(event));
    }
    Ok(Code::NO_CONTENT)
}

impl Receiver {
    async fn accept(
        &self,
        http: &reqwest::Client,
        headers: HeaderMap,
        raw: Bytes,
        now: u64,
    ) -> Result<Option<Event>, Code> {
        let id = single(&headers, "kick-event-message-id")?;
        let stamp = single(&headers, "kick-event-message-timestamp")?;
        let subscription = single(&headers, "kick-event-subscription-id")?;
        let name = single(&headers, "kick-event-type")?;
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
        time_bound_verify(&self.key, http, &signed, &sig).await?;
        if let Some(event) = map(&raw, name, subscription, id) {
            let key = format!(
                "{}:{}:{}",
                event.broadcaster, event.name, event.data["msgId"]
            );
            if self.replay.lock().await.accept(key, Instant::now())? {
                return Ok(Some(event));
            }
        }
        Ok(None)
    }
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

#[cfg(test)]
mod tests {
    use super::*;

    fn payload() -> Value {
        json!({"broadcaster":{"user_id":42,"channel_slug":"host"},
                "sender":{"user_id":7,"username":"User","is_anonymous":false,"email":"ignored"},
                "content":"hello", "message_id":"message-1"})
    }

    #[test]
    fn subscription_and_broadcaster_must_both_match_the_signed_message() {
        let event = map(
            &serde_json::to_vec(&payload()).unwrap(),
            CHAT,
            "sub",
            "delivery",
        )
        .unwrap();
        let mut grant = Grant {
            channel: "host".into(),
            broadcaster: 42,
            subscriptions: [("sub".into(), CHAT.into())].into(),
        };
        assert!(event.matches(&grant));
        assert_eq!(
            event.data,
            json!({"msgId":"message-1","isHistory":false,"type":"chat","comment":"hello",
            "user":{"uniqueId":"kick:7","nickname":"User"}})
        );
        grant.channel = "wrong".into();
        assert!(!event.matches(&grant));
        grant.channel = "host".into();
        grant.broadcaster = 43;
        assert!(!event.matches(&grant));
        grant.broadcaster = 42;
        grant.subscriptions.insert("sub".into(), FOLLOW.into());
        assert!(!event.matches(&grant));
        grant.subscriptions.clear();
        assert!(!event.matches(&grant));
    }

    #[test]
    fn follows_and_gifts_use_delivery_id_and_do_not_multiply_kicks() {
        let mut body = payload();
        body["follower"] = body["sender"].clone();
        body["gift"] = json!({"name":"Rage Quit","amount":500,"message":"great stream"});
        body["sender"]
            .as_object_mut()
            .unwrap()
            .remove("is_anonymous");
        let data = serde_json::to_vec(&body).unwrap();
        let gift = map(&data, GIFT, "g", "gift1").unwrap().data;
        assert_eq!(gift["msgId"], "gift1");
        assert_eq!(gift["repeatCount"], 1);
        assert_eq!(gift["giftAmount"], "500");
        assert_eq!(gift["comment"], "great stream");
        assert_eq!(gift["giftName"], "Rage Quit");
        let follow = map(&data, FOLLOW, "f", "follow1").unwrap().data;
        assert_eq!(follow["msgId"], "follow1");
        assert_eq!(follow["type"], "social");
        assert_eq!(follow["action"], 1);
        body["sender"]["is_anonymous"] = true.into();
        let data = serde_json::to_vec(&body).unwrap();
        assert!(map(&data, GIFT, "g", "gift1").is_none());
        assert!(map(&data, CHAT, "c", "chat1").is_none());
    }

    #[test]
    fn redemption_ids_track_state_not_delivery_and_never_credit_currency() {
        let mut body = payload();
        body["redeemer"] = json!({"user_id":8,"username":"Viewer"});
        body["id"] = json!("reward1");
        body["reward"] = json!({"title":"Wave","cost":250,"description":"private"});
        body["user_input"] = json!("hello");
        for status in ["pending", "accepted", "rejected"] {
            body["status"] = json!(status);
            let raw = serde_json::to_vec(&body).unwrap();
            let data = map(&raw, REDEMPTION, "sub", "one").unwrap().data;
            assert_eq!(data, map(&raw, REDEMPTION, "sub", "two").unwrap().data);
            assert_eq!(
                data,
                json!({"type":"redemption","msgId":format!("reward-reward1-{status}"),
                "status":status,"cost":250,"rewardTitle":"Wave","comment":"hello",
                "isHistory":false,"user":{"uniqueId":"kick:8","nickname":"Viewer"}})
            );
        }
        body["status"] = json!("other");
        assert!(
            map(
                &serde_json::to_vec(&body).unwrap(),
                REDEMPTION,
                "sub",
                "one"
            )
            .is_none()
        );
    }

    #[test]
    fn subscriptions_report_the_actor_and_only_aggregate_gift_recipients() {
        let mut body = payload();
        body["subscriber"] = json!({"user_id":8,"username":"Viewer","is_anonymous":false});
        body["duration"] = json!(3);
        body["gifter"] = body["subscriber"].clone();
        body["giftees"] = json!([{"username":"private1"},{"username":"private2"}]);
        let raw = serde_json::to_vec(&body).unwrap();
        for (topic, kind) in [(NEW, "new"), (RENEW, "renewal"), (SUB_GIFTS, "gifts")] {
            let data = map(&raw, topic, "sub", "one").unwrap().data;
            assert_eq!(data["subscriptionKind"], kind);
            assert_eq!(data["user"]["uniqueId"], "kick:8");
            assert!(!data.to_string().contains("private"));
            if topic == SUB_GIFTS {
                assert_eq!(data["memberCount"], 2);
            } else {
                assert_eq!(data["months"], 3);
            }
        }
        body["gifter"]["is_anonymous"] = json!(true);
        assert!(map(&serde_json::to_vec(&body).unwrap(), SUB_GIFTS, "sub", "one").is_none());
    }

    #[test]
    fn repeated_observations_are_suppressed_past_the_timestamp_window() {
        let mut replay = Replay::default();
        let start = Instant::now();
        assert_eq!(replay.accept("42:chat:1".into(), start), Ok(true));
        assert_eq!(
            replay.accept("42:chat:1".into(), start + Duration::from_secs(600)),
            Ok(false)
        );
        assert_eq!(
            replay.accept("43:chat:1".into(), start + Duration::from_secs(600)),
            Ok(true)
        );
        assert_eq!(
            replay.accept("42:chat:1".into(), start + Duration::from_secs(602)),
            Ok(true)
        );
        let mut headers = HeaderMap::new();
        headers.append("kick-event-type", CHAT.parse().unwrap());
        headers.append("kick-event-type", GIFT.parse().unwrap());
        assert_eq!(single(&headers, "kick-event-type"), Err(Code::BAD_REQUEST));
    }

    #[tokio::test]
    async fn signed_delivery_rejects_changed_bytes_expired_frames_and_replay() {
        // Synthetic RSA fixture. Only the test public key and signature are retained.
        let receiver = Receiver::default();
        *receiver.key.lock().await=Key{
            der:STANDARD.decode("MIIBCgKCAQEAgzWrpp202eeACGIU3tOZGFgO14eDhtig5IqD++DrvHDf5z9GF6+SoQx9dj8LrVE8zbLfiflo6zNj+0C98GZGbRFstXT6pBYZvVRMUAeq+ns66c6TKfbIgj+Gpv2VyZf/w1pXHCQGy5p2tiVuE9UdVm3o11xTGzaznRxdil3aIwIk+cFwP6gfaVxIv6wUDPoUU65sGlzV6DyCS8OUBqqBllY3y0DPaop8bWTNLUGGaLolA68AUZy8t6ZxO28bioDihYTtpZfSbDS/cGFIeMajcFrphEiXkR5hs5a1v/FIqUH+hThocnAJIB7Pb5UMjp0Tpd5ytrNK1TltKMF1D0SItwIDAQAB").unwrap(),
            loaded:Some(Instant::now()),attempt:Some(Instant::now())
        };
        let http = reqwest::Client::new();
        let mut headers = HeaderMap::new();
        for (key, value) in [
            ("kick-event-message-id", "delivery"),
            ("kick-event-subscription-id", "sub"),
            ("kick-event-message-timestamp", "2025-01-01T00:00:00Z"),
            ("kick-event-version", "1"),
            ("kick-event-type", CHAT),
            (
                "kick-event-signature",
                "NwbHcKQao0pOs3A67vQztOkDAI62hc4HEy7i43huqAi6/n+G7cV2Z1BZHfhhLGMJ+ZUNKirkz4F3u3Po+srtgIDVtjl58eUh+1+81EvZ+JbRt50y8dRemy3HN0gDc5GU5r4WJpddPZzD4jjHgm+aq7b665Ep//MGs1Y6G3m6BeFPeQGy+JkXZgqtJePtUapStkJJV2ml7fbfmTJcqe7/aDqbf7olzdPiMv0xiIguUeH6oekdgdHHyivOm60FB6b/rcIiMHDtn4eqg37QMbLk4x1vecNFyKPj16y3Rqv8k8j3+ze3fmB3SWkoqyCyApBgEI+upIoFFByUKPlezaOnuw==",
            ),
        ] {
            headers.insert(key, value.parse().unwrap());
        }
        let raw=Bytes::from_static(br#"{"broadcaster":{"user_id":42,"channel_slug":"host"},"sender":{"user_id":7,"username":"User","is_anonymous":false},"content":"hola","message_id":"one"}"#);
        let now = 1735689600;
        assert!(matches!(
            receiver
                .accept(&http, headers.clone(), raw.clone(), now + 301)
                .await,
            Err(Code::FORBIDDEN)
        ));
        assert!(matches!(
            receiver
                .accept(&http, headers.clone(), Bytes::from_static(b"{}"), now)
                .await,
            Err(Code::UNAUTHORIZED)
        ));
        let event = receiver
            .accept(&http, headers.clone(), raw.clone(), now)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(event.data["comment"], "hola");
        assert!(
            receiver
                .accept(&http, headers, raw, now)
                .await
                .unwrap()
                .is_none()
        );
    }
}
