//! Session-bound Kick consent with encrypted, account-scoped grant recovery.
use super::{Code, Config, Grant, read_json, slug};
use axum::http::HeaderMap;
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use ring::{digest, rand::SecureRandom};
use std::{collections::HashMap, sync::Arc, time::Duration};
use subtle::ConstantTimeEq;
use tokio::{
    sync::{Mutex, oneshot, watch},
    time::{Instant, sleep},
};
use url::Url;

#[cfg(test)]
mod tests;
mod upstream;
mod vault;
use upstream::UserToken;
pub(super) type CleanupToken = UserToken;

const MAX_SLOTS: usize = 64;
const STATE_TTL: Duration = Duration::from_secs(300);
const SCOPES: &str = "channel:read events:subscribe";

#[derive(Clone)]
pub(super) struct OAuth(Arc<Mutex<Registry>>, Arc<vault::Vault>);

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
    last_used: Instant,
    restoring: Option<watch::Receiver<Option<Result<(), Code>>>>,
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
        if self.slots.contains_key(&entry.owner) {
            return Err(Code::CONFLICT);
        }
        if self.slots.len() >= MAX_SLOTS {
            return Err(Code::TOO_MANY_REQUESTS);
        }
        self.slots.insert(
            entry.owner.clone(),
            Slot {
                broadcaster: None,
                active: None,
                last_used: Instant::now(),
                restoring: None,
                stop: Some(stop),
            },
        );
        Ok(entry)
    }

    fn reserved(&self, owner: &str, broadcaster: u64) -> bool {
        self.slots
            .iter()
            .any(|(other, slot)| other != owner && slot.broadcaster == Some(broadcaster))
    }

    fn claim(&mut self, owner: &str, broadcaster: u64) -> Result<(), Code> {
        if self.reserved(owner, broadcaster) {
            return Err(Code::CONFLICT);
        }
        let slot = self
            .slots
            .get_mut(owner)
            .filter(|s| s.stop.is_some())
            .ok_or(Code::UNAUTHORIZED)?;
        if slot.broadcaster.is_some_and(|id| id != broadcaster) {
            return Err(Code::CONFLICT);
        }
        slot.broadcaster = Some(broadcaster);
        Ok(())
    }
}

impl OAuth {
    pub(super) fn new(
        storage: Arc<dyn better_auth::core::adapter::SecondaryStorage>,
        secret: &str,
        client: &str,
    ) -> Self {
        Self(
            Default::default(),
            Arc::new(vault::Vault::new(storage, secret, client)),
        )
    }

    // Restore lazily, so a restart never subscribes inactive accounts. Reserve
    // the owner before doing network I/O, just like an interactive exchange.
    pub(super) async fn restore(&self, config: &Config, owner: &str) -> Result<(), Code> {
        let mut registry = self.0.lock().await;
        if let Some(slot) = registry.slots.get(owner) {
            if slot.current().is_some() {
                return Ok(());
            }
            // A manual Connect may overlap the initial account inspection.
            let Some(mut restored) = slot.restoring.clone() else {
                return Err(Code::CONFLICT);
            };
            drop(registry);
            return Self::wait_for_restore(&mut restored).await;
        }
        let Some(token) = self.1.load(owner).await? else {
            return Ok(());
        };
        if registry.slots.len() >= MAX_SLOTS {
            return Err(Code::TOO_MANY_REQUESTS);
        }
        // Reserve the saved broadcaster before any network operation. A revoke
        // during introspection must not clean up another owner's subscriptions.
        let broadcaster = token.broadcaster.ok_or(Code::SERVICE_UNAVAILABLE)?;
        if registry.reserved(owner, broadcaster) {
            return Err(Code::CONFLICT);
        }
        let (stop, stopped) = oneshot::channel();
        let (ready, mut restored) = watch::channel(None);
        registry.slots.insert(
            owner.into(),
            Slot {
                broadcaster: Some(broadcaster),
                active: None,
                last_used: Instant::now(),
                restoring: Some(restored.clone()),
                stop: Some(stop),
            },
        );
        drop(registry);
        let this = self.clone();
        let owner = owner.to_owned();
        let config = config.clone();
        let (tx, rx) = oneshot::channel();
        let worker = tokio::spawn(async move {
            this.run(&config, &owner, token, stopped, tx, true).await;
            this.0.lock().await.slots.remove(&owner);
        });
        tokio::spawn(async move {
            // A rejected grant must release its slot before start() can
            // reserve it for a replacement authorization.
            let result = match rx.await {
                Ok(Ok(_)) => Ok(()),
                Ok(Err(Code::SERVICE_UNAVAILABLE)) => Err(Code::SERVICE_UNAVAILABLE),
                failure => match (worker.await, failure) {
                    (Ok(()), Ok(Err(Code::FORBIDDEN))) => Ok(()),
                    (Ok(()), Ok(Err(status))) => Err(status),
                    _ => Err(Code::SERVICE_UNAVAILABLE),
                },
            };
            ready.send_replace(Some(result));
        });
        Self::wait_for_restore(&mut restored).await
    }

    async fn wait_for_restore(
        result: &mut watch::Receiver<Option<Result<(), Code>>>,
    ) -> Result<(), Code> {
        let value = result
            .wait_for(Option::is_some)
            .await
            .map_err(|_| Code::SERVICE_UNAVAILABLE)?;
        value.unwrap_or(Err(Code::SERVICE_UNAVAILABLE))
    }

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
                Ok(token) => this.run(&config, &owner, token, stopped, tx, false).await,
                Err(status) => {
                    let _ = tx.send(Err(status));
                }
            }
            this.0.lock().await.slots.remove(&owner);
        });
        rx.await.map_err(|_| Code::SERVICE_UNAVAILABLE)?
    }

    async fn run(
        &self,
        config: &Config,
        owner: &str,
        mut token: UserToken,
        mut stopped: oneshot::Receiver<()>,
        tx: oneshot::Sender<Result<String, Code>>,
        restoring: bool,
    ) {
        let result = self
            .install(config, owner, &mut token, restoring)
            .await
            .map_err(|code| {
                if code == Code::UNAUTHORIZED {
                    Code::FORBIDDEN
                } else {
                    code
                }
            });
        let installed = result.is_ok();
        let invalid = result == Err(Code::FORBIDDEN);
        let received = tx.send(result).is_ok();
        // Keep the durable grant on a temporary failure. Explicit revocation
        // always wins over an in-flight refresh or channel discovery.
        let cleanup = if installed && (received || restoring) {
            tokio::select! {
                _ = &mut stopped => true,
                revoked = self.maintain(config, owner, &mut token) => revoked,
            }
        } else {
            !restoring || invalid
        };
        if !cleanup && token.unsaved {
            self.retry_rotation(owner, &mut token, &mut stopped).await;
        }
        let mut registry = self.0.lock().await;
        let Some(slot) = registry.slots.get_mut(owner) else {
            return;
        };
        slot.active = None;
        if cleanup || slot.stop.is_none() {
            if self.1.erase(owner).await.is_err() {
                eprintln!("Kick link cleanup failed");
            }
            drop(registry);
            token.cleanup(config).await;
        }
    }

    // A temporary storage outage can outlast the HTTP request. Retain the
    // rotated credentials in the owner slot until saved, revoked or idle.
    async fn retry_rotation(
        &self,
        owner: &str,
        token: &mut UserToken,
        stopped: &mut oneshot::Receiver<()>,
    ) {
        let deadline = Instant::now() + Duration::from_secs(900);
        let mut delay = Duration::from_secs(2);
        while Instant::now() < deadline {
            tokio::select! {
                _ = &mut *stopped => return,
                _ = sleep(delay) => {}
            }
            if self.persist_changes(owner, token).await != Err(Code::SERVICE_UNAVAILABLE) {
                return;
            }
            delay = (delay * 2).min(Duration::from_secs(30));
        }
    }

    async fn maintain(&self, config: &Config, owner: &str, token: &mut UserToken) -> bool {
        let mut failures = 0;
        loop {
            sleep(Duration::from_secs(if failures == 0 { 60 } else { 10 })).await;
            {
                let registry = self.0.lock().await;
                let Some(slot) = registry.slots.get(owner) else {
                    return false;
                };
                if slot.last_used.elapsed() >= Duration::from_secs(900) {
                    return false;
                }
            }
            match self.renew(config, owner, token).await {
                Ok(()) => failures = 0,
                Err(Code::FORBIDDEN) => return true,
                Err(_) if failures < 2 => failures += 1,
                Err(_) => return false,
            }
        }
    }

    async fn renew(&self, config: &Config, owner: &str, token: &mut UserToken) -> Result<(), Code> {
        if !token.unsaved {
            token.renew(config).await?;
        }
        self.persist_changes(owner, token).await?;
        token.verify(config).await?;
        if let Some(slot) = self.0.lock().await.slots.get_mut(owner)
            && let Some((expires, _)) = &mut slot.active
        {
            *expires = token.expires();
        }
        Ok(())
    }

    async fn persist_changes(&self, owner: &str, token: &mut UserToken) -> Result<(), Code> {
        if !token.unsaved {
            return Ok(());
        }
        // Startup has no maintenance loop yet. Retry the same grant
        // here as well as on the next active check if these writes fail.
        for delay in [100, 400] {
            match self.save(owner, token).await {
                Ok(()) => {
                    token.unsaved = false;
                    return Ok(());
                }
                Err(Code::SERVICE_UNAVAILABLE) => sleep(Duration::from_millis(delay)).await,
                Err(code) => return Err(code),
            }
        }
        self.save(owner, token).await?;
        token.unsaved = false;
        Ok(())
    }

    async fn save(&self, owner: &str, token: &UserToken) -> Result<(), Code> {
        let registry = self.0.lock().await;
        if !registry
            .slots
            .get(owner)
            .is_some_and(|slot| slot.stop.is_some())
        {
            return Err(Code::FORBIDDEN);
        }
        self.1.save(owner, token).await
    }

    async fn install(
        &self,
        config: &Config,
        owner: &str,
        token: &mut UserToken,
        restoring: bool,
    ) -> Result<String, Code> {
        if restoring && token.expires() <= Instant::now() + Duration::from_secs(120) {
            self.renew(config, owner, token).await?;
        }
        let previous = token.created.clone();
        let grant = token.subscribe(config, self, owner).await;
        // Even a partial response may have added subscriptions. Preserve
        // their ownership on retry, or undo just the newly confirmed IDs
        // if the durable record cannot be updated.
        if grant.is_ok() || (restoring && token.created != previous) {
            token.unsaved = true;
            if let Err(code) = self.persist_changes(owner, token).await {
                if restoring && code != Code::FORBIDDEN {
                    let added = token
                        .created
                        .iter()
                        .filter(|id| !previous.contains(id))
                        .cloned()
                        .collect::<Vec<_>>();
                    token.remove_subscriptions(config, &added).await;
                    // The prior grant, including any rotation, is already durable.
                    token.unsaved = false;
                }
                return Err(code);
            }
        }
        let grant = grant?;
        let mut registry = self.0.lock().await;
        let slot = registry
            .slots
            .get_mut(owner)
            .filter(|s| s.stop.is_some() && token.expires() > Instant::now())
            .ok_or(Code::FORBIDDEN)?;
        let channel = grant.channel.clone();
        slot.restoring = None;
        slot.active = Some((token.expires(), grant));
        Ok(channel)
    }

    pub(super) async fn grant(&self, owner: &str, channel: &str) -> Option<Grant> {
        let mut registry = self.0.lock().await;
        let slot = registry.slots.get_mut(owner)?;
        let grant = slot.current().filter(|g| g.channel == channel)?.clone();
        slot.last_used = Instant::now();
        Some(grant)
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

    pub(super) async fn dormant(&self, owner: &str) -> Result<Option<UserToken>, Code> {
        // Even a current worker may retire before the deletion commits.
        // revoke() prefers the worker if it is still present after commit.
        let _registry = self.0.lock().await;
        self.1.load_for_deletion(owner).await
    }

    pub(super) async fn revoke(
        &self,
        owner: &str,
        dormant: Option<UserToken>,
    ) -> Result<Option<UserToken>, Code> {
        let mut registry = self.0.lock().await;
        registry.pending.retain(|_, entry| entry.owner != owner);
        if let Some(slot) = registry.slots.get_mut(owner) {
            slot.stop.take();
            self.1.erase(owner).await?;
            return Ok(None);
        }
        let saved = match dormant {
            Some(token) => Some(token),
            None => self.1.load(owner).await?,
        };
        self.1.erase(owner).await?;
        let Some(token) = saved else { return Ok(None) };
        // Another account might already have reauthorized the broadcaster
        // while this link was dormant. Never delete subscriptions it now uses.
        if registry
            .slots
            .values()
            .any(|s| s.broadcaster == token.broadcaster)
        {
            return Ok(None);
        }
        registry.slots.insert(
            owner.into(),
            Slot {
                broadcaster: token.broadcaster,
                active: None,
                last_used: Instant::now(),
                restoring: None,
                stop: None,
            },
        );
        Ok(Some(token))
    }

    pub(super) async fn cleanup_done(&self, owner: &str) {
        self.0.lock().await.slots.remove(owner);
    }
}
