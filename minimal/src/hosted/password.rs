//! Reset codes prove access to a verified mailbox; they never sign in or add a credential.
use super::*;
use axum::extract::rejection::JsonRejection;
use better_auth::{User, core::adapter::Query};
use libsql::params;
use ring::rand::{SecureRandom, SystemRandom};
use std::{
    collections::HashMap,
    sync::Mutex,
    time::{Duration, Instant},
};
use tokio::sync::RwLock;

const WINDOW: Duration = Duration::from_secs(60);
const LIFETIME: Duration = Duration::from_secs(600);

struct Pending {
    user_id: String,
    fingerprint: String,
    expires: Instant,
}

pub(super) struct Passwords {
    // Single hosted replica. Login (including the automatic rehash path),
    // linking and grant redemption must finish before rotation revokes sessions.
    pub(super) gate: RwLock<()>,
    pending: Mutex<HashMap<String, Pending>>,
    request: RateLimitPolicy,
    confirm: RateLimitPolicy,
    change: RateLimitPolicy,
}

impl Passwords {
    pub(super) fn new() -> ResultBox<Self> {
        Ok(Self {
            gate: RwLock::default(),
            pending: Mutex::default(),
            request: RateLimitPolicy::new("reset-request", 20, WINDOW)?,
            confirm: RateLimitPolicy::new("reset-confirm", 20, WINDOW)?,
            change: RateLimitPolicy::new("password-change", 5, WINDOW)?,
        })
    }

    fn check(&self, key: &str, user: &User, previous: &str) -> Result<(), Code> {
        let pending = self.pending.lock().map_err(|_| Code::SERVICE_UNAVAILABLE)?;
        if !pending.get(key).is_some_and(|item| {
            item.expires > Instant::now()
                && item.user_id == user.id
                && item.fingerprint == checksum(previous.as_bytes())
        }) {
            return Err(Code::BAD_REQUEST);
        }
        Ok(())
    }
}

impl Hosted {
    pub(super) fn forget_proofs(&self, id: &str) {
        if let Ok(mut pending) = self.password.pending.lock() {
            pending.retain(|_, item| item.user_id != id);
        }
        if let Some(provider) = &self.google {
            provider.forget(id);
        }
        if let Some(provider) = &self.email {
            provider.forget(id);
        }
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Request {
    email: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Confirm {
    email: String,
    code: String,
    new_password: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Change {
    current_password: String,
    new_password: String,
}

fn key(email: &str, code: &str) -> String {
    checksum(format!("{email}\0{code}").as_bytes())
}

async fn eligible(h: &Hosted, address: &str) -> Result<(User, String), Code> {
    let context = h.auth.context();
    let row = context
        .adapter
        .find_one("user", Query::new().eq("email", address))
        .await
        .map_err(|_| Code::SERVICE_UNAVAILABLE)?
        .ok_or(Code::BAD_REQUEST)?;
    let user: User = serde_json::from_value(row).map_err(|_| Code::SERVICE_UNAVAILABLE)?;
    if user.email != address || !user.email_verified {
        return Err(Code::BAD_REQUEST);
    }
    let previous = account::Methods::load(context, &user.id, &user.email)
        .await?
        .password
        .ok_or(Code::BAD_REQUEST)?;
    Ok((user, previous))
}

pub(super) async fn request(
    State(h): State<Arc<Hosted>>,
    headers: HeaderMap,
    body: Result<Json<Request>, JsonRejection>,
) -> Result<Code, Code> {
    h.email.as_ref().ok_or(Code::NOT_FOUND)?;
    let input = authenticate_request(&h, &h.password.request, headers, body).await?;
    // Keep lookup, account limits and delivery entirely off the response path.
    tokio::spawn(async move {
        let _ = deliver(&h, &input.email).await;
    });
    Ok(Code::ACCEPTED)
}

async fn deliver(h: &Hosted, address: &str) -> Result<(), Code> {
    let mail = h.email.as_ref().ok_or(Code::NOT_FOUND)?;
    let address = address.trim().to_ascii_lowercase();
    if !email::mailbox(&address) {
        return Err(Code::BAD_REQUEST);
    }
    let mut bytes = [0; 16];
    SystemRandom::new()
        .fill(&mut bytes)
        .map_err(|_| Code::SERVICE_UNAVAILABLE)?;
    let code = hex::encode(bytes);
    let ticket = key(&address, &code);
    {
        let _gate = h.password.gate.read().await;
        let (user, previous) = eligible(h, &address).await?;
        mail.throttle(&h.limiter, &user.id).await?;
        let now = Instant::now();
        let mut pending = h
            .password
            .pending
            .lock()
            .map_err(|_| Code::SERVICE_UNAVAILABLE)?;
        pending.retain(|_, item| item.expires > now && item.user_id != user.id);
        pending.insert(
            ticket.clone(),
            Pending {
                user_id: user.id,
                fingerprint: checksum(previous.as_bytes()),
                expires: now + LIFETIME,
            },
        );
    }
    if let Err(status) = mail
        .mailer
        .send(&address, &code, email::Purpose::Reset)
        .await
    {
        h.password
            .pending
            .lock()
            .map_err(|_| Code::SERVICE_UNAVAILABLE)?
            .remove(&ticket);
        return Err(status);
    }
    Ok(())
}

// The pinned Better Auth signup validator is crate-private.
fn validate(password: &str) -> Result<(), Code> {
    if !(8..=128).contains(&password.chars().count()) {
        return Err(Code::UNPROCESSABLE_ENTITY);
    }
    Ok(())
}

pub(super) async fn confirm(
    State(h): State<Arc<Hosted>>,
    Extension(db): Extension<Database>,
    headers: HeaderMap,
    body: Result<Json<Confirm>, JsonRejection>,
) -> Result<Code, Code> {
    h.email.as_ref().ok_or(Code::NOT_FOUND)?;
    let input = authenticate_request(&h, &h.password.confirm, headers, body).await?;
    validate(&input.new_password)?;
    let address = input.email.trim().to_ascii_lowercase();
    let ticket = key(&address, &input.code);
    if !h
        .password
        .pending
        .lock()
        .map_err(|_| Code::SERVICE_UNAVAILABLE)?
        .contains_key(&ticket)
    {
        return Err(Code::BAD_REQUEST);
    }
    let (user, previous) = eligible(&h, &address).await?;
    h.password.check(&ticket, &user, &previous)?;
    if h.auth
        .context()
        .password_provider
        .verify(&input.new_password, &previous)
        .await
        .map_err(|_| Code::SERVICE_UNAVAILABLE)?
        .valid
    {
        return Err(Code::UNPROCESSABLE_ENTITY);
    }
    rotate(
        &h,
        &db,
        user,
        previous,
        input.new_password,
        Proof::Reset(ticket),
    )
    .await
}

pub(super) async fn change(
    State(h): State<Arc<Hosted>>,
    Extension(db): Extension<Database>,
    headers: HeaderMap,
    body: Result<Json<Change>, JsonRejection>,
) -> Result<Code, Code> {
    let principal = h.principal(&headers).await?;
    let Json(input) = body.map_err(|e| e.status())?;
    validate(&input.new_password)?;
    let user = principal.user;
    for (policy, id) in [
        (&h.password.change, user.id.as_str()),
        (&h.policy, "instance"),
    ] {
        if !h
            .limiter
            .check(policy, id)
            .await
            .map_err(|_| Code::SERVICE_UNAVAILABLE)?
            .allowed
        {
            return Err(Code::TOO_MANY_REQUESTS);
        }
    }
    let context = h.auth.context();
    let previous = account::Methods::load(context, &user.id, &user.email)
        .await?
        .password
        .ok_or(Code::FORBIDDEN)?;
    if !context
        .password_provider
        .verify(&input.current_password, &previous)
        .await
        .map_err(|_| Code::SERVICE_UNAVAILABLE)?
        .valid
    {
        return Err(Code::FORBIDDEN);
    }
    if input.current_password == input.new_password {
        return Err(Code::UNPROCESSABLE_ENTITY);
    }
    let proof = Proof::Session(principal.session.id, checksum(bearer(&headers)?.as_bytes()));
    rotate(&h, &db, user, previous, input.new_password, proof).await
}

enum Proof {
    Reset(String),
    Session(String, String),
}

async fn rotate(
    h: &Hosted,
    db: &Database,
    user: User,
    previous: String,
    password: String,
    proof: Proof,
) -> Result<Code, Code> {
    let context = h.auth.context();
    let replacement = context
        .password_provider
        .hash(&password)
        .await
        .map_err(|_| Code::SERVICE_UNAVAILABLE)?;
    let _gate = h.password.gate.write().await;
    let (session, token) = match proof {
        Proof::Session(id, token) => (Some(id), Some(token)),
        Proof::Reset(ticket) => {
            h.password.check(&ticket, &user, &previous)?;
            (None, None)
        }
    };
    // Better Auth's change_password retains the current cookie session. Here
    // the observed credential and bearer must still match, and revocation of
    // *all* sessions must commit atomically with the new password.
    let conn = db.lock().await;
    let unavailable = |_| Code::SERVICE_UNAVAILABLE;
    let tx = conn
        .conn()
        .transaction_with_behavior(libsql::TransactionBehavior::Immediate)
        .await
        .map_err(unavailable)?;
    let result = async {
        let changed = tx
            .execute(
                "UPDATE account SET password_hash=?4
             WHERE id=?1 || ':credential' AND provider_id='credential'
               AND user_id=?1 AND account_id=?2 AND password_hash=?3
               AND EXISTS (SELECT 1 FROM user WHERE id=?1 AND email=?2
                   AND (?5 IS NOT NULL OR email_verified=1))
               AND (?5 IS NULL OR EXISTS (SELECT 1 FROM session WHERE user_id=?1
                   AND id=?5 AND token_hash=?6 AND expires_at>?7))",
                params![
                    user.id.as_str(),
                    user.email.as_str(),
                    previous,
                    replacement,
                    session,
                    token,
                    unix_seconds() as i64
                ],
            )
            .await
            .map_err(unavailable)?;
        if changed != 1 {
            return Err(Code::CONFLICT);
        }
        tx.execute("DELETE FROM session WHERE user_id=?1", [user.id.as_str()])
            .await
            .map_err(unavailable)?;
        Ok(())
    }
    .await;
    if let Err(error) = result {
        tx.rollback().await.map_err(unavailable)?;
        return Err(error);
    }
    tx.commit().await.map_err(unavailable)?;
    drop(conn);
    h.forget_proofs(&user.id);
    context
        .after_password_change(&user.id)
        .await
        .map_err(|_| Code::SERVICE_UNAVAILABLE)?;
    Ok(Code::NO_CONTENT)
}

#[cfg(test)]
mod tests {
    use super::*;

    const ADDRESS: &str = "member@example.invalid";

    #[derive(Clone, Default)]
    struct Inbox(Arc<Mutex<String>>);

    #[async_trait::async_trait]
    impl email::Mailer for Inbox {
        async fn send(
            &self,
            recipient: &str,
            code: &str,
            purpose: email::Purpose,
        ) -> Result<(), Code> {
            assert_eq!(purpose, email::Purpose::Reset);
            assert_eq!(recipient, ADDRESS);
            *self.0.lock().unwrap() = code.to_owned();
            Ok(())
        }
    }

    #[tokio::test]
    async fn only_verified_password_accounts_can_reset_and_one_concurrent_attempt_wins() {
        let (mut h, db, root) = test_host().await;
        let inbox = Inbox::default();
        Arc::get_mut(&mut h).unwrap().email =
            Some(email::Verification::with_mailer(Box::new(inbox.clone())).unwrap());
        let account = h
            .signup(Credentials {
                email: ADDRESS.into(),
                password: uuid::Uuid::new_v4().to_string(),
            })
            .await
            .unwrap();
        assert_eq!(deliver(&h, ADDRESS).await, Err(Code::BAD_REQUEST));
        assert!(inbox.0.lock().unwrap().is_empty());
        db.lock()
            .await
            .conn()
            .execute("UPDATE user SET email_verified=1 WHERE email=?1", [ADDRESS])
            .await
            .unwrap();
        deliver(&h, &ADDRESS.to_ascii_uppercase()).await.unwrap();
        assert_eq!(deliver(&h, ADDRESS).await, Err(Code::TOO_MANY_REQUESTS));
        let code = inbox.0.lock().unwrap().clone();
        assert_eq!(code.len(), 32);
        assert_eq!(code, hex::encode(hex::decode(&code).unwrap()));

        let password = uuid::Uuid::new_v4().to_string();
        let attempt = |email: &str, code: &str| {
            confirm(
                State(h.clone()),
                Extension(db.clone()),
                HeaderMap::new(),
                Ok(Json(Confirm {
                    email: email.into(),
                    code: code.into(),
                    new_password: password.clone(),
                })),
            )
        };
        assert_eq!(
            attempt("other@example.invalid", &code).await,
            Err(Code::BAD_REQUEST)
        );
        assert_eq!(attempt(ADDRESS, "12345678").await, Err(Code::BAD_REQUEST));
        let ticket = key(ADDRESS, &code);
        {
            let mut pending = h.password.pending.lock().unwrap();
            pending.get_mut(&ticket).unwrap().expires = Instant::now();
        }
        assert_eq!(attempt(ADDRESS, &code).await, Err(Code::BAD_REQUEST));
        {
            let mut pending = h.password.pending.lock().unwrap();
            pending.get_mut(&ticket).unwrap().expires = Instant::now() + LIFETIME;
        }
        let (first, second) = tokio::join!(attempt(ADDRESS, &code), attempt(ADDRESS, &code));
        assert!(matches!(
            (first, second),
            (Ok(Code::NO_CONTENT), Err(Code::BAD_REQUEST))
                | (Err(Code::BAD_REQUEST), Ok(Code::NO_CONTENT))
        ));
        assert_eq!(attempt(ADDRESS, &code).await, Err(Code::BAD_REQUEST));
        assert_eq!(
            h.auth
                .sessions()
                .revoke_token(&account.session_token)
                .await
                .unwrap(),
            0
        );
        let user = h
            .auth
            .verify_credentials(SignInInput {
                email: ADDRESS.into(),
                password,
            })
            .await
            .unwrap();
        assert_eq!(user.id, account.user.id);
        db.lock()
            .await
            .conn()
            .execute("DELETE FROM account WHERE provider_id='credential'", ())
            .await
            .unwrap();
        assert_eq!(deliver(&h, ADDRESS).await, Err(Code::BAD_REQUEST));
        drop((h, db));
        std::fs::remove_dir_all(root).unwrap();
    }
}
