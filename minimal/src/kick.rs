//! Fan signed Kick events out to live readers on a single hosted instance.
//! Public guest rooms require explicit operator approval per subscription.
use crate::{Code, Hosting, ResultBox, hosted::Hosted, live};
use axum::{
    Json, Router,
    extract::{DefaultBodyLimit, FromRequest, Request, State},
    http::header,
    response::Response,
    routing::{get, post},
};
use serde::Deserialize;
use serde_json::json;
use std::{collections::HashMap, convert::Infallible, sync::Arc, time::Duration};
use tokio::{
    sync::{broadcast, mpsc},
    time,
};

mod api;
mod handlers;
mod oauth;
mod webhook;
use api::read_json;

#[derive(Deserialize, Clone, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
struct Grant {
    channel: String,
    broadcaster: u64,
    subscriptions: HashMap<String, String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Settings {
    client_id: String,
    secret: String,
    #[serde(default)]
    guests: Vec<Grant>,
}

#[derive(Clone)]
struct Config {
    client_id: String,
    secret: String,
    callback: String,
    http: reqwest::Client,
    #[cfg(test)]
    fixture: Option<String>,
}

impl Config {
    fn endpoint(&self, url: &str) -> String {
        #[cfg(test)]
        if let Some(origin) = &self.fixture {
            return format!("{origin}/{}", url.split_once(".com/").unwrap().1);
        }
        url.to_owned()
    }
}

fn slug(value: &str) -> bool {
    (1..=25).contains(&value.len())
        && value
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'-' | b'_'))
}

fn identifier(value: &str) -> bool {
    (1..=128).contains(&value.len())
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
}

pub(crate) struct Cleanup(oauth::CleanupToken);

pub struct Relay {
    config: Config,
    guests: HashMap<String, Grant>,
    oauth: oauth::OAuth,
    api: api::Directory,
    webhook: webhook::Receiver,
    events: broadcast::Sender<Arc<webhook::Event>>,
}

impl Relay {
    pub fn open(
        options: &Hosting,
        storage: Arc<dyn better_auth::core::adapter::SecondaryStorage>,
    ) -> ResultBox<Option<Self>> {
        let Some(settings) = options.kick.as_deref() else {
            return Ok(None);
        };
        let origin = options
            .public_origin
            .as_deref()
            .ok_or("Kick requires public HTTPS")?;
        if !identifier(&settings.client_id)
            || !(16..=512).contains(&settings.secret.len())
            || !settings.secret.bytes().all(|b| b.is_ascii_graphic())
            || settings.secret == options.secret
            || settings.secret == options.recovery_key
            || settings.guests.len() > 64
        {
            return Err("Invalid Kick configuration".into());
        }
        let mut guests = HashMap::new();
        let mut ids = std::collections::HashSet::new();
        for g in &settings.guests {
            if !slug(&g.channel)
                || g.broadcaster == 0
                || g.subscriptions.is_empty()
                || g.subscriptions.len() > webhook::EVENTS.len()
                || g.subscriptions.iter().any(|(id, event)| {
                    !identifier(id) || !ids.insert(id) || !webhook::supported(event)
                })
                || guests.insert(g.channel.clone(), g.clone()).is_some()
            {
                return Err("Invalid Kick guest grant".into());
            }
        }
        let http = reqwest::Client::builder()
            .https_only(true)
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(8))
            .build()?;
        Ok(Some(Self {
            config: Config {
                client_id: settings.client_id.clone(),
                secret: settings.secret.clone(),
                callback: format!("{origin}/v1/live/kick/callback"),
                http,
                #[cfg(test)]
                fixture: None,
            },
            guests,
            oauth: oauth::OAuth::new(storage, &options.secret, &settings.client_id),
            api: Default::default(),
            webhook: Default::default(),
            events: broadcast::channel(256).0,
        }))
    }
    pub(crate) async fn dormant_cleanup(&self, owner: &str) -> Result<Option<Cleanup>, Code> {
        Ok(self.oauth.dormant(owner).await?.map(Cleanup))
    }

    pub(crate) async fn deleted(&self, owner: &str, dormant: Option<Cleanup>) {
        if self.unlink(owner, dormant).await.is_err() {
            eprintln!("Kick link deletion could not be confirmed");
        }
    }

    pub async fn revoke(&self, owner: &str) -> Result<(), Code> {
        self.unlink(owner, None).await
    }

    async fn unlink(&self, owner: &str, dormant: Option<Cleanup>) -> Result<(), Code> {
        if let Some(token) = self.oauth.revoke(owner, dormant.map(|c| c.0)).await? {
            let config = self.config.clone();
            let owner = owner.to_owned();
            let oauth = self.oauth.clone();
            tokio::spawn(async move {
                token.cleanup_dormant(&config).await;
                oauth.cleanup_done(&owner).await;
            });
        }
        Ok(())
    }
}

fn enabled(host: &Hosted) -> Result<&Relay, Code> {
    host.kick.as_ref().ok_or(Code::SERVICE_UNAVAILABLE)
}

pub fn routes() -> Router<Arc<Hosted>> {
    handlers::routes()
        .route("/v1/live/kick", post(connect))
        .route("/v1/live/kick/feed", get(api::feed))
        .layer(DefaultBodyLimit::max(4096))
        .route(
            "/v1/live/kick/webhook",
            post(webhook::receive).layer(DefaultBodyLimit::max(65536)),
        )
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Input {
    #[serde(rename = "uniqueId")]
    channel: String,
}

async fn connect(State(host): State<Arc<Hosted>>, request: Request) -> Result<Response, Code> {
    let relay = enabled(&host)?;
    let (owner, headers, input) = if request.headers().contains_key(header::AUTHORIZATION) {
        let (owner, headers, input) = live::authenticated::<Input>(&host, request).await?;
        (owner, Some(headers), input)
    } else {
        if request.uri().query().is_some() || request.headers().contains_key(header::COOKIE) {
            return Err(Code::BAD_REQUEST);
        }
        let Json(input) = time::timeout(
            Duration::from_secs(5),
            Json::<Input>::from_request(request, &()),
        )
        .await
        .map_err(|_| Code::REQUEST_TIMEOUT)?
        .map_err(|e| e.status())?;
        (format!("guest-{}", uuid::Uuid::new_v4()), None, input)
    };
    let channel = input
        .channel
        .strip_prefix('@')
        .unwrap_or(&input.channel)
        .to_ascii_lowercase();
    if !slug(&channel) {
        return Err(Code::BAD_REQUEST);
    }
    let guest = relay.guests.get(&channel);
    if headers.is_some()
        && let Err(code) = relay.oauth.restore(&relay.config, &owner).await
        && guest.is_none()
    {
        return Err(code);
    }
    let private = relay.oauth.grant(&owner, &channel).await;
    let connection = Connection {
        events: relay.events.subscribe(),
        owner: private.as_ref().map(|_| owner.clone()),
        grant: private.or_else(|| guest.cloned()).ok_or(Code::FORBIDDEN)?,
    };
    let room = format!("kick:{}", connection.grant.broadcaster);
    live::kick_stream(host, headers, &owner, room, connection)
}

pub struct Connection {
    events: broadcast::Receiver<Arc<webhook::Event>>,
    owner: Option<String>,
    grant: Grant,
}

impl Connection {
    async fn current(&self, relay: &Relay) -> bool {
        match &self.owner {
            Some(owner) => {
                relay.oauth.grant(owner, &self.grant.channel).await.as_ref() == Some(&self.grant)
            }
            None => true,
        }
    }
    pub async fn read(
        &mut self,
        host: &Hosted,
        tx: &mpsc::Sender<String>,
    ) -> Result<Infallible, &'static str> {
        let relay = host.kick.as_ref().ok_or("interrupted")?;
        let mut check = time::interval(Duration::from_secs(5));
        loop {
            tokio::select! {
                biased;
                _=check.tick()=> if !self.current(relay).await {return Err("revoked")},
                received=self.events.recv()=>{
                    let e=received.map_err(|_|"interrupted")?;
                    if e.matches(&self.grant) {
                        if !self.current(relay).await {return Err("revoked")}
                        live::send(tx,json!({"type":"event","event":e.data})).await?;
                    }
                }
            }
        }
    }
}
