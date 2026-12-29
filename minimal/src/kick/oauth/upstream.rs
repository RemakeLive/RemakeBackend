//! Kick's user token determines the broadcaster. Never accept a slug or a
//! broadcaster ID from the browser when creating webhook subscriptions.
use super::{Code, Config, Duration, Grant, HashMap, Instant, OAuth, SCOPES, read_json, slug};
use reqwest::RequestBuilder;
use serde_json::{Value, json};
use url::form_urlencoded::Serializer;

use super::super::webhook::EVENTS;
const SUBSCRIPTIONS: &str = "https://api.kick.com/public/v1/events/subscriptions";
const INVALID: Code = Code::BAD_GATEWAY;

pub(super) struct UserToken {
    access: String,
    pub(super) expires: Instant,
    created: Vec<String>,
}

fn form(request: RequestBuilder, params: &[(&str, &str)]) -> RequestBuilder {
    let body = Serializer::new(String::new()).extend_pairs(params).finish();
    request
        .header("Content-Type", "application/x-www-form-urlencoded")
        .body(body)
}

async fn json_response(request: RequestBuilder) -> Result<Value, Code> {
    read_json(request.send().await.map_err(|_| INVALID)?).await
}

pub(super) async fn exchange(
    config: &Config,
    code: &str,
    verifier: &str,
) -> Result<UserToken, Code> {
    let start = Instant::now();
    let token = json_response(form(
        config.http.post("https://id.kick.com/oauth/token"),
        &[
            ("grant_type", "authorization_code"),
            ("code", code),
            ("code_verifier", verifier),
            ("client_id", &config.client_id),
            ("client_secret", &config.secret),
            ("redirect_uri", &config.callback),
        ],
    ))
    .await?;
    let access = token["access_token"]
        .as_str()
        .filter(|s| (1..=8192).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_graphic()))
        .ok_or(INVALID)?;
    let lifetime = token["expires_in"]
        .as_u64()
        .or_else(|| token["expires_in"].as_str()?.parse().ok())
        .ok_or(INVALID)?;
    // Leave time to delete only our own subscriptions before the token expires.
    Ok(UserToken {
        access: access.into(),
        expires: start + Duration::from_secs(lifetime.min(7200).saturating_sub(60)),
        created: vec![],
    })
}

fn authorized(data: &Value, client: &str) -> bool {
    let scopes = data["scope"].as_str().unwrap_or_default();
    data["active"] == true
        && data["client_id"] == client
        && data["token_type"] == "user"
        && SCOPES
            .split_ascii_whitespace()
            .all(|scope| scopes.split_ascii_whitespace().any(|s| s == scope))
}

fn broadcaster(data: &Value) -> Result<Grant, Code> {
    let [row] = data.as_array().ok_or(INVALID)?.as_slice() else {
        return Err(INVALID);
    };
    let channel = row["slug"].as_str().ok_or(INVALID)?.to_ascii_lowercase();
    if !slug(&channel) {
        return Err(INVALID);
    }
    Ok(Grant {
        channel,
        broadcaster: row["broadcaster_user_id"]
            .as_u64()
            .filter(|id| *id > 0)
            .ok_or(INVALID)?,
        subscriptions: HashMap::new(),
    })
}

fn id(value: &Value) -> Option<&str> {
    value.as_str().filter(|s| {
        (1..=128).contains(&s.len())
            && s.bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
    })
}

// Existing subscriptions belong to the app operator. They can be reused but
// are never included in the deletion list, even on partial setup failure.
fn existing(data: &Value, client: &str, grant: &mut Grant) -> Result<(), Code> {
    for row in data.as_array().ok_or(INVALID)? {
        if row["method"] != "webhook"
            || row["version"] != 1
            || row["app_id"] != client
            || row["broadcaster_user_id"] != grant.broadcaster
        {
            continue;
        }
        if let Some(event) = row["event"].as_str().filter(|name| EVENTS.contains(name)) {
            grant
                .subscriptions
                .insert(id(&row["id"]).ok_or(INVALID)?.into(), event.into());
        }
    }
    Ok(())
}

fn created(
    data: &Value,
    requested: &[&str],
    grant: &mut Grant,
    owned: &mut Vec<String>,
) -> Result<(), Code> {
    let rows = data.as_array().ok_or(INVALID)?;
    let mut missing = requested.to_vec();
    for row in rows {
        let Some(event) = row["name"].as_str() else {
            continue;
        };
        let Some(index) = missing.iter().position(|name| *name == event) else {
            continue;
        };
        let Some(key) = id(&row["subscription_id"]) else {
            continue;
        };
        if row["version"] != 1
            || !(row["error"].is_null() || row["error"] == "")
            || grant.subscriptions.contains_key(key)
        {
            continue;
        }
        missing.swap_remove(index);
        owned.push(key.into());
        grant.subscriptions.insert(key.into(), event.into());
    }
    if !missing.is_empty() || rows.len() != requested.len() {
        return Err(INVALID);
    }
    Ok(())
}

impl UserToken {
    async fn verify(&self, config: &Config) -> Result<(), Code> {
        let response = json_response(
            config
                .http
                .post("https://id.kick.com/oauth/token/introspect")
                .bearer_auth(&self.access),
        )
        .await?;
        if !authorized(&response["data"], &config.client_id) {
            return Err(Code::FORBIDDEN);
        }
        Ok(())
    }

    pub(super) async fn until_revoked(&self, config: &Config) {
        loop {
            tokio::time::sleep(Duration::from_secs(60)).await;
            if self.verify(config).await.is_err() {
                return;
            }
        }
    }

    pub(super) async fn subscribe(
        &mut self,
        config: &Config,
        oauth: &OAuth,
        owner: &str,
    ) -> Result<Grant, Code> {
        if self.expires <= Instant::now() {
            return Err(Code::UNAUTHORIZED);
        }
        self.verify(config).await?;
        let channel = json_response(
            config
                .http
                .get("https://api.kick.com/public/v1/channels")
                .bearer_auth(&self.access),
        )
        .await?;
        let mut grant = broadcaster(&channel["data"])?;
        oauth.0.lock().await.claim(owner, grant.broadcaster)?;
        let url = format!("{SUBSCRIPTIONS}?broadcaster_user_id={}", grant.broadcaster);
        let list = json_response(config.http.get(url).bearer_auth(&self.access)).await?;
        existing(&list["data"], &config.client_id, &mut grant)?;
        let missing: Vec<_> = EVENTS
            .into_iter()
            .filter(|name| !grant.subscriptions.values().any(|v| v == name))
            .collect();
        if !missing.is_empty() {
            let events: Vec<_> = missing
                .iter()
                .map(|name| json!({"name":name,"version":1}))
                .collect();
            let response = json_response(
                config
                    .http
                    .post(SUBSCRIPTIONS)
                    .bearer_auth(&self.access)
                    .json(&json!({"method":"webhook","events":events})),
            )
            .await?;
            created(&response["data"], &missing, &mut grant, &mut self.created)?;
        }
        Ok(grant)
    }

    pub(super) async fn cleanup(&self, config: &Config) {
        // Upstream cleanup is best effort. Local delivery has already stopped.
        if !self.created.is_empty() {
            let query = self
                .created
                .iter()
                .map(|id| format!("id={id}"))
                .collect::<Vec<_>>()
                .join("&");
            let response = config
                .http
                .delete(format!("{SUBSCRIPTIONS}?{query}"))
                .bearer_auth(&self.access)
                .send()
                .await;
            if !response.is_ok_and(|r| r.status() == Code::NO_CONTENT) {
                eprintln!("Kick subscription cleanup unconfirmed. Check developer settings.");
            }
        }
        let response = form(
            config
                .http
                .post("https://id.kick.com/oauth/revoke")
                .basic_auth(&config.client_id, Some(&config.secret)),
            &[("token", &self.access), ("token_type_hint", "access_token")],
        )
        .send()
        .await;
        if !response.is_ok_and(|r| r.status().is_success()) {
            eprintln!("Kick token revocation unconfirmed. Check authorized apps.");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn requires_active_user_token_with_app_identity_and_both_scopes() {
        let mut payload = json!({"client_id":"studio","active":true,"token_type":"user",
            "scope":"user:read events:subscribe channel:read"});
        assert!(authorized(&payload, "studio"));
        assert!(!authorized(&payload, "other"));
        payload["scope"] = json!("events:subscribe channel:read-extra");
        assert!(!authorized(&payload, "studio"));
        payload["scope"] = json!(SCOPES);
        payload["token_type"] = json!("app");
        assert!(!authorized(&payload, "studio"));
        payload["token_type"] = json!("user");
        payload["active"] = json!(false);
        assert!(!authorized(&payload, "studio"));
    }

    #[test]
    fn complete_setup_accepts_reordered_event_confirmations() {
        let mut grant = broadcaster(&json!([{"slug":"host","broadcaster_user_id":7}])).unwrap();
        let rows = json!([
            {"name":"kicks.gifted","version":1,"subscription_id":"gift","error":""},
            {"name":"channel.followed","version":1,"subscription_id":"follow","error":null},
            {"name":"channel.reward.redemption.updated","version":1,"subscription_id":"reward"},
            {"name":"channel.subscription.new","version":1,"subscription_id":"new"},
            {"name":"channel.subscription.renewal","version":1,"subscription_id":"renewal"},
            {"name":"channel.subscription.gifts","version":1,"subscription_id":"gifts"},
            {"name":"chat.message.sent","version":1,"subscription_id":"chat"},
        ]);
        let mut owned = Vec::new();
        created(&rows, &EVENTS, &mut grant, &mut owned).unwrap();
        assert_eq!(
            owned,
            [
                "gift", "follow", "reward", "new", "renewal", "gifts", "chat"
            ]
        );
        assert_eq!(grant.subscriptions["chat"], "chat.message.sent");
        assert_eq!(grant.subscriptions["follow"], "channel.followed");
        assert_eq!(grant.subscriptions["gift"], "kicks.gifted");
    }

    #[test]
    fn partial_setup_tracks_only_confirmed_owned_subscriptions_for_cleanup() {
        let mut grant = broadcaster(&json!([{"slug":"ExAmPle","broadcaster_user_id":42}])).unwrap();
        assert_eq!(grant.channel, "example");
        assert!(broadcaster(&json!([{"slug":"example","broadcaster_user_id":0}])).is_err());
        let mut row = json!({"event":"chat.message.sent","version":1,"method":"webhook",
            "id":"guest","broadcaster_user_id":42,"app_id":"studio"});
        let mut existing_rows = vec![row.clone()];
        row["id"] = json!("wrong-owner");
        row["broadcaster_user_id"] = json!(43);
        existing_rows.push(row);
        existing(&json!(existing_rows), "studio", &mut grant).unwrap();
        assert_eq!(grant.subscriptions.len(), 1);
        let created_rows = json!([
            {"subscription_id":"guest","version":1,"name":"channel.followed"},
            {"subscription_id":"failed","version":1,"name":"channel.followed","error":"denied"},
            {"subscription_id":"owned","version":1,"name":"kicks.gifted"},
        ]);
        let mut owned = vec![];
        assert!(created(&created_rows, &EVENTS[1..], &mut grant, &mut owned).is_err());
        assert_eq!(owned, ["owned"]);
        assert_eq!(grant.subscriptions["guest"], "chat.message.sent");
        assert_eq!(grant.subscriptions["owned"], "kicks.gifted");
    }
}
