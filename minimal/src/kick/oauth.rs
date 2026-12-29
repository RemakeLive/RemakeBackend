//! Session-bound Kick consent. No refresh tokens or account links are persisted.
use super::{Code, Config, Grant, read_json, slug};
use axum::http::HeaderMap;
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use ring::{digest, rand::SecureRandom};
use std::{collections::HashMap, sync::Arc, time::Duration};
use subtle::ConstantTimeEq;
use tokio::{
    sync::{Mutex, oneshot},
    time::{Instant, sleep_until},
};
use url::Url;

#[cfg(test)]
mod tests;
mod upstream;

const MAX_SLOTS: usize = 64;
const STATE_TTL: Duration = Duration::from_secs(300);
const SCOPES: &str = "channel:read events:subscribe";

#[derive(Default, Clone)]
pub(super) struct OAuth(Arc<Mutex<Registry>>);

#[derive(Default)]
struct Registry {
    pending: HashMap<String, Challenge>,
    slots: HashMap<String, Slot>,
}

struct Challenge {
    expires: Instant,
    owner: String,
    binding: digest::Digest,
    verifier: String,
}

// Reserve both identities through the end of cleanup. A concurrent relink
// must never reuse a subscription that's about to be deleted.
struct Slot {
    broadcaster: Option<u64>,
    active: Option<(Instant, Grant)>,
    stop: Option<oneshot::Sender<()>>,
}

impl Slot {
    fn current(&self) -> Option<&Grant> {
        let (expires, grant) = self.active.as_ref()?;
        (self.stop.is_some() && *expires > Instant::now()).then_some(grant)
    }
}

fn session_binding(headers: &HeaderMap) -> Result<digest::Digest, Code> {
    Ok(digest::digest(
        &digest::SHA256,
        crate::bearer(headers)?.as_bytes(),
    ))
}

fn nonce() -> Result<String, Code> {
    let mut bytes = [0; 32];
    ring::rand::SystemRandom::new()
        .fill(&mut bytes)
        .map_err(|_| Code::SERVICE_UNAVAILABLE)?;
    Ok(URL_SAFE_NO_PAD.encode(bytes))
}

impl Registry {
    fn begin(&mut self, owner: &str, binding: digest::Digest, url: &mut Url) -> Result<(), Code> {
        let now = Instant::now();
        self.pending
            .retain(|_, entry| entry.expires > now && entry.owner != owner);
        if self.slots.contains_key(owner) {
            return Err(Code::CONFLICT);
        }
        if self.pending.len() >= MAX_SLOTS || self.slots.len() >= MAX_SLOTS {
            return Err(Code::TOO_MANY_REQUESTS);
        }
        let state = nonce()?;
        let verifier = nonce()?;
        let hash = digest::digest(&digest::SHA256, verifier.as_bytes());
        url.query_pairs_mut()
            .append_pair("response_type", "code")
            .append_pair("scope", SCOPES)
            .append_pair("state", &state)
            .append_pair("code_challenge_method", "S256")
            .append_pair("code_challenge", &URL_SAFE_NO_PAD.encode(hash.as_ref()));
        self.pending.insert(
            state,
            Challenge {
                expires: now + STATE_TTL,
                owner: owner.into(),
                binding,
                verifier,
            },
        );
        Ok(())
    }

    fn consume(
        &mut self,
        state: &str,
        binding: digest::Digest,
        stop: oneshot::Sender<()>,
    ) -> Result<Challenge, Code> {
        let entry = self.pending.remove(state).ok_or(Code::UNAUTHORIZED)?;
        if entry.expires <= Instant::now()
            || !bool::from(entry.binding.as_ref().ct_eq(binding.as_ref()))
        {
            return Err(Code::UNAUTHORIZED);
        }
        if self.slots.len() >= MAX_SLOTS {
            return Err(Code::TOO_MANY_REQUESTS);
        }
        self.slots.insert(
            entry.owner.clone(),
            Slot {
                broadcaster: None,
                active: None,
                stop: Some(stop),
            },
        );
        Ok(entry)
    }

    fn claim(&mut self, owner: &str, broadcaster: u64) -> Result<(), Code> {
        if self
            .slots
            .values()
            .any(|s| s.broadcaster == Some(broadcaster))
        {
            return Err(Code::CONFLICT);
        }
        let slot = self
            .slots
            .get_mut(owner)
            .filter(|s| s.stop.is_some())
            .ok_or(Code::UNAUTHORIZED)?;
        slot.broadcaster = Some(broadcaster);
        Ok(())
    }
}

impl OAuth {
    pub(super) async fn start(
        &self,
        config: &Config,
        owner: &str,
        session: HeaderMap,
    ) -> Result<String, Code> {
        let mut url = Url::parse("https://id.kick.com/oauth/authorize")
            .map_err(|_| Code::INTERNAL_SERVER_ERROR)?;
        url.query_pairs_mut()
            .append_pair("client_id", &config.client_id)
            .append_pair("redirect_uri", &config.callback);
        self.0
            .lock()
            .await
            .begin(owner, session_binding(&session)?, &mut url)?;
        Ok(url.into())
    }

    // The callback page must POST through the authenticated opener. A code
    // and state sent from a different Studio session cannot link a channel.
    pub(super) async fn finish(
        &self,
        config: &Config,
        session: &HeaderMap,
        code: &str,
        state: &str,
    ) -> Result<String, Code> {
        if !(1..=2048).contains(&code.len())
            || !code.bytes().all(|b| b.is_ascii_graphic())
            || state.len() != 43
        {
            return Err(Code::BAD_REQUEST);
        }
        let (stop, stopped) = oneshot::channel();
        let entry = self
            .0
            .lock()
            .await
            .consume(state, session_binding(session)?, stop)?;
        let this = self.clone();
        let config = config.clone();
        let code = code.to_owned();
        let (tx, rx) = oneshot::channel();
        // A browser disconnect during POST must not strand a new subscription.
        tokio::spawn(async move {
            let owner = entry.owner;
            match upstream::exchange(&config, &code, &entry.verifier).await {
                Ok(mut token) => {
                    let result = this.install(&config, &owner, &mut token).await;
                    let active = result.is_ok();
                    if tx.send(result).is_ok() && active {
                        tokio::select! {
                            _ = stopped => {},
                            _ = sleep_until(token.expires) => {},
                            _ = token.until_revoked(&config) => {},
                        }
                    }
                    if let Some(slot) = this.0.lock().await.slots.get_mut(&owner) {
                        slot.active = None;
                    }
                    token.cleanup(&config).await;
                }
                Err(status) => {
                    let _ = tx.send(Err(status));
                }
            }
            this.0.lock().await.slots.remove(&owner);
        });
        rx.await.map_err(|_| Code::SERVICE_UNAVAILABLE)?
    }

    async fn install(
        &self,
        config: &Config,
        owner: &str,
        token: &mut upstream::UserToken,
    ) -> Result<String, Code> {
        let grant = token.subscribe(config, self, owner).await?;
        let mut registry = self.0.lock().await;
        let slot = registry
            .slots
            .get_mut(owner)
            .filter(|s| s.stop.is_some() && token.expires > Instant::now())
            .ok_or(Code::UNAUTHORIZED)?;
        let channel = grant.channel.clone();
        slot.active = Some((token.expires, grant));
        Ok(channel)
    }

    pub(super) async fn grant(&self, owner: &str, channel: &str) -> Option<Grant> {
        self.0
            .lock()
            .await
            .slots
            .get(owner)?
            .current()
            .filter(|g| g.channel == channel)
            .cloned()
    }

    pub(super) async fn channel(&self, owner: &str) -> Option<String> {
        Some(
            self.0
                .lock()
                .await
                .slots
                .get(owner)?
                .current()?
                .channel
                .clone(),
        )
    }

    pub(super) async fn revoke(&self, owner: &str) {
        let mut registry = self.0.lock().await;
        registry.pending.retain(|_, entry| entry.owner != owner);
        if let Some(slot) = registry.slots.get_mut(owner) {
            slot.stop.take();
        }
    }
}
