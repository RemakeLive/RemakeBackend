//! Signed-in address verification and shared transactional mail transport.
use super::*;
use axum::extract::rejection::JsonRejection;
use better_auth::{AuthPrincipal, User, core::adapter::Query};
use ring::{
    hmac,
    rand::{SecureRandom, SystemRandom},
};
use std::{
    collections::HashMap,
    sync::Mutex,
    time::{Duration, Instant},
};

const RETRY: Duration = Duration::from_secs(60);
const LIFETIME: Duration = Duration::from_secs(600);
const GUESSES: u8 = 5;

#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct EmailConfig {
    account_id: String,
    token: String,
    from: String,
}

impl EmailConfig {
    pub fn validate(&self, hosting: &Hosting) -> ResultBox<()> {
        if self.account_id.len() != 32
            || !self.account_id.bytes().all(|c| c.is_ascii_hexdigit())
            || !(20..=4096).contains(&self.token.len())
            || !self.token.bytes().all(|c| c.is_ascii_graphic())
            || self.token == hosting.secret
            || self.token == hosting.recovery_key
            || hosting
                .remote
                .as_ref()
                .is_some_and(|db| db.token == self.token)
            || !mailbox(&self.from)
        {
            return Err("invalid Cloudflare email settings or reused credential".into());
        }
        Ok(())
    }
}

// Accept a single bare address only, including for older accounts whose
// registration could have accepted a list, display name or control characters.
pub(super) fn mailbox(value: &str) -> bool {
    let Some((name, domain)) = value.split_once('@') else {
        return false;
    };
    value.len() <= 254
        && (1..=64).contains(&name.len())
        && !name.starts_with('.')
        && !name.ends_with('.')
        && !name.contains("..")
        && name
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b".!#$%&'*+-/=?^_`{|}~".contains(&c))
        && domain.contains('.')
        && domain.split('.').all(|part| {
            (1..=63).contains(&part.len())
                && !part.starts_with('-')
                && !part.ends_with('-')
                && part.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-')
        })
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Purpose {
    Verify,
    Reset,
}

#[async_trait::async_trait]
pub(super) trait Mailer: Send + Sync {
    async fn send(&self, recipient: &str, code: &str, purpose: Purpose) -> Result<(), Code>;
}

struct Cloudflare {
    client: reqwest::Client,
    config: EmailConfig,
}

fn accepted(reply: &Value, recipient: &str) -> bool {
    reply["success"] == true
        && ["delivered", "queued"].iter().any(|field| {
            reply["result"][*field]
                .as_array()
                .is_some_and(|recipients| recipients.iter().any(|address| address == recipient))
        })
}

#[async_trait::async_trait]
impl Mailer for Cloudflare {
    async fn send(&self, recipient: &str, code: &str, purpose: Purpose) -> Result<(), Code> {
        let (subject, label) = match purpose {
            Purpose::Verify => (
                "Verify your RemakeLive Studio email",
                "Email verification code",
            ),
            Purpose::Reset => (
                "Reset your RemakeLive Studio password",
                "Password reset code",
            ),
        };
        let notice = "Enter this code in RemakeLive Studio within 10 minutes. Never share it. If you did not request this, ignore this email.";
        let reply = self.client.post(format!(
            "https://api.cloudflare.com/client/v4/accounts/{}/email/sending/send", self.config.account_id
        ))
        .bearer_auth(&self.config.token)
        .json(&json!({
            "from":self.config.from, "to":recipient,
            "subject":subject,
            "text":format!("{label}: {code}\n\n{notice}"),
            "html":format!("<h2>RemakeLive Studio</h2><p>{label}</p><p style=\"overflow-wrap:anywhere\"><strong>{code}</strong></p><p>{notice}</p>")
        }))
        .send().await.map_err(|_| Code::SERVICE_UNAVAILABLE)?;
        if !reply.status().is_success() {
            return Err(Code::SERVICE_UNAVAILABLE);
        }
        let result: Value = reply.json().await.map_err(|_| Code::SERVICE_UNAVAILABLE)?;
        if !accepted(&result, recipient) {
            return Err(Code::SERVICE_UNAVAILABLE);
        }
        Ok(())
    }
}

struct Pending {
    expires: Instant,
    remaining: u8,
    tag: hmac::Tag,
}

pub(super) struct Verification {
    pub(super) mailer: Box<dyn Mailer>,
    key: hmac::Key,
    pending: Mutex<HashMap<String, Pending>>,
    cooldown: RateLimitPolicy,
    hourly: RateLimitPolicy,
    global: RateLimitPolicy,
}

fn random_code() -> Result<String, Code> {
    // Drop the partial range at the top so all eight-digit codes are equally likely.
    let mut bytes = [0u8; 4];
    loop {
        SystemRandom::new()
            .fill(&mut bytes)
            .map_err(|_| Code::SERVICE_UNAVAILABLE)?;
        let n = u32::from_le_bytes(bytes);
        if n < 4_200_000_000 {
            return Ok(format!("{:08}", n % 100_000_000));
        }
    }
}

fn binding(principal: &AuthPrincipal, origin: &str, code: &str) -> String {
    format!(
        "{}\0{}\0{}\0{}",
        principal.session.id, principal.user.email, origin, code
    )
}

impl Verification {
    pub(super) fn forget(&self, user_id: &str) {
        if let Ok(mut pending) = self.pending.lock() {
            pending.remove(user_id);
        }
    }

    pub(super) fn new(config: &EmailConfig) -> ResultBox<Self> {
        Self::with_mailer(Box::new(Cloudflare {
            client: reqwest::Client::builder()
                .https_only(true)
                .redirect(reqwest::redirect::Policy::none())
                .timeout(Duration::from_secs(10))
                .build()?,
            config: config.clone(),
        }))
    }

    pub(super) fn with_mailer(mailer: Box<dyn Mailer>) -> ResultBox<Self> {
        Ok(Self {
            mailer,
            key: hmac::Key::generate(hmac::HMAC_SHA256, &SystemRandom::new())
                .map_err(|_| "email verifier unavailable")?,
            pending: Mutex::default(),
            cooldown: RateLimitPolicy::new("mail-resend", 1, RETRY)?,
            hourly: RateLimitPolicy::new("mail-hour", 5, Duration::from_secs(3600))?,
            global: RateLimitPolicy::new("mail-instance", 20, RETRY)?,
        })
    }

    async fn issue(
        &self,
        limiter: &RateLimiter,
        principal: &AuthPrincipal,
        origin: &str,
    ) -> Result<(), Code> {
        let user = &principal.user;
        if !mailbox(&user.email) {
            return Err(Code::BAD_REQUEST);
        }
        self.throttle(limiter, &user.id).await?;
        let code = random_code()?;
        self.mailer
            .send(&user.email, &code, Purpose::Verify)
            .await?;
        self.remember(principal, origin, &code)
    }

    pub(super) async fn throttle(&self, limiter: &RateLimiter, id: &str) -> Result<(), Code> {
        for (policy, key) in [
            (&self.cooldown, id),
            (&self.hourly, id),
            (&self.global, "instance"),
        ] {
            if !limiter
                .check(policy, key)
                .await
                .map_err(|_| Code::SERVICE_UNAVAILABLE)?
                .allowed
            {
                return Err(Code::TOO_MANY_REQUESTS);
            }
        }
        Ok(())
    }

    fn remember(&self, principal: &AuthPrincipal, origin: &str, code: &str) -> Result<(), Code> {
        let user = &principal.user;
        // One replica. Only the keyed tag lives past delivery. Restart invalidates
        // all codes. The instance send limit bounds this ten-minute in-memory set.
        let mut pending = self.pending.lock().map_err(|_| Code::SERVICE_UNAVAILABLE)?;
        let now = Instant::now();
        pending.retain(|_, item| item.expires > now);
        pending.insert(
            user.id.clone(),
            Pending {
                expires: now + LIFETIME,
                remaining: GUESSES,
                tag: hmac::sign(&self.key, binding(principal, origin, code).as_bytes()),
            },
        );
        Ok(())
    }

    fn consume(&self, principal: &AuthPrincipal, origin: &str, code: &str) -> Result<(), Code> {
        let mut pending = self.pending.lock().map_err(|_| Code::SERVICE_UNAVAILABLE)?;
        let id = &principal.user.id;
        let mut item = pending.remove(id).ok_or(Code::BAD_REQUEST)?;
        if item.expires <= Instant::now() {
            return Err(Code::BAD_REQUEST);
        }
        if code.len() == 8
            && code.bytes().all(|c| c.is_ascii_digit())
            && hmac::verify(
                &self.key,
                binding(principal, origin, code).as_bytes(),
                item.tag.as_ref(),
            )
            .is_ok()
        {
            return Ok(());
        }
        item.remaining -= 1;
        if item.remaining == 0 {
            return Err(Code::TOO_MANY_REQUESTS);
        }
        pending.insert(id.clone(), item);
        Err(Code::BAD_REQUEST)
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct RequestCode {}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Confirm {
    code: String,
}

async fn unverified<'a>(
    h: &'a Hosted,
    headers: &HeaderMap,
) -> Result<(&'a Verification, AuthPrincipal), Code> {
    let principal = h.principal(headers).await?;
    let provider = h.email.as_ref().ok_or(Code::NOT_FOUND)?;
    if principal.user.email_verified {
        return Err(Code::CONFLICT);
    }
    Ok((provider, principal))
}

fn origin(headers: &HeaderMap) -> Result<&str, Code> {
    headers
        .get(header::ORIGIN)
        .map_or(Ok(""), |v| v.to_str().map_err(|_| Code::FORBIDDEN))
}

pub(super) async fn request(
    State(h): State<Arc<Hosted>>,
    headers: HeaderMap,
    body: Result<Json<RequestCode>, JsonRejection>,
) -> Result<Json<Value>, Code> {
    let (provider, principal) = unverified(&h, &headers).await?;
    let Json(RequestCode {}) = body.map_err(|e| e.status())?;
    provider
        .issue(&h.limiter, &principal, origin(&headers)?)
        .await?;
    Ok(Json(
        json!({"expires_in":LIFETIME.as_secs(),"retry_after":RETRY.as_secs()}),
    ))
}

pub(super) async fn confirm(
    State(h): State<Arc<Hosted>>,
    headers: HeaderMap,
    body: Result<Json<Confirm>, JsonRejection>,
) -> Result<Json<Value>, Code> {
    let _gate = h.password.gate.read().await;
    let (provider, principal) = unverified(&h, &headers).await?;
    let Json(input) = body.map_err(|e| e.status())?;
    provider.consume(&principal, origin(&headers)?, &input.code)?;
    let user = mark_verified(h.auth.context(), &h.membership, principal.user).await?;
    Ok(Json(
        json!({"email":user.email,"verified":true,"enabled":true}),
    ))
}

async fn mark_verified(
    context: &AuthContext,
    membership: &plan::Policy,
    mut user: User,
) -> Result<User, Code> {
    user.email_verified = true;
    let mut patch = json!({"email_verified":true});
    if membership.grant_beta(&mut user) {
        patch["additional_fields"] = json!(user.additional_fields);
    }
    // Verify only the address that received this code. A replacement address
    // or a concurrent verification must never inherit this authorization.
    let selector = Query::new()
        .eq("id", user.id.as_str())
        .eq("email", user.email.as_str())
        .eq("email_verified", false);
    let changed = context
        .adapter
        .update_where("user", selector, patch)
        .await
        .map_err(|_| Code::SERVICE_UNAVAILABLE)?;
    if changed != 1 {
        return Err(Code::CONFLICT);
    }
    Ok(user)
}

#[cfg(test)]
mod tests {
    use super::*;
    use better_auth::{core::adapter::memory::MemorySecondaryStorage, email_password::Session};

    const ADDRESS: &str = "member+test@example.invalid";

    #[derive(Default, Clone)]
    struct Fake(Arc<Mutex<String>>);

    #[async_trait::async_trait]
    impl Mailer for Fake {
        async fn send(&self, recipient: &str, code: &str, purpose: Purpose) -> Result<(), Code> {
            assert_eq!(purpose, Purpose::Verify);
            assert_eq!(recipient, ADDRESS);
            *self.0.lock().unwrap() = code.into();
            Ok(())
        }
    }

    fn principal() -> AuthPrincipal {
        AuthPrincipal {
            user: User {
                id: "member".into(),
                name: "Member".into(),
                email: ADDRESS.into(),
                email_verified: false,
                image: None,
                additional_fields: Default::default(),
            },
            session: Session {
                id: "current".into(),
                user_id: "member".into(),
                expires_at: 4_102_444_800,
            },
        }
    }

    #[test]
    fn only_one_mailbox_and_a_matching_delivery_or_queue_receipt_are_accepted() {
        assert!(mailbox(ADDRESS));
        for address in [
            "a@b.test,x@y.test",
            "x@y.test\r\nBcc: a@b.test",
            "Name <x@y.test>",
            "a@b@c.test",
        ] {
            assert!(!mailbox(address));
        }
        let mut reply = json!({"success":true,"result":{"suppressed_recipients":[ADDRESS],"delivered":[],"queued":[]}});
        assert!(!accepted(&reply, ADDRESS));
        reply["result"]["queued"] = json!([ADDRESS]);
        assert!(accepted(&reply, ADDRESS));
        assert!(!accepted(&reply, "someone@example.invalid"));
        reply["success"] = json!(false);
        assert!(!accepted(&reply, ADDRESS));
    }

    #[tokio::test]
    async fn code_requires_same_session_address_and_origin_and_is_single_use() {
        let fake = Fake::default();
        let verifier = Verification::with_mailer(Box::new(fake.clone())).unwrap();
        let limiter = RateLimiter::new(Arc::new(MemorySecondaryStorage::default()), "test");
        let p = principal();
        let origin = "https://example.invalid";
        verifier.issue(&limiter, &p, origin).await.unwrap();
        let code = fake.0.lock().unwrap().clone();
        assert_eq!(code.len(), 8);
        assert_eq!(
            verifier.issue(&limiter, &p, origin).await,
            Err(Code::TOO_MANY_REQUESTS)
        );
        assert_eq!(verifier.consume(&p, "", &code), Err(Code::BAD_REQUEST));
        let mut other = p.clone();
        other.session.id = "other".into();
        assert_eq!(
            verifier.consume(&other, origin, &code),
            Err(Code::BAD_REQUEST)
        );
        let mut changed = p.clone();
        changed.user.email = "other@example.invalid".into();
        assert_eq!(
            verifier.consume(&changed, origin, &code),
            Err(Code::BAD_REQUEST)
        );
        verifier.consume(&p, origin, &code).unwrap();
        assert_eq!(verifier.consume(&p, origin, &code), Err(Code::BAD_REQUEST));
    }

    #[tokio::test]
    async fn expiry_and_attempt_limit_destroy_the_code() {
        let fake = Fake::default();
        let verifier = Verification::with_mailer(Box::new(fake.clone())).unwrap();
        let p = principal();
        let storage = Arc::new(MemorySecondaryStorage::default());
        verifier
            .issue(&RateLimiter::new(storage.clone(), "a"), &p, "")
            .await
            .unwrap();
        let expired = fake.0.lock().unwrap().clone();
        verifier
            .pending
            .lock()
            .unwrap()
            .get_mut(&p.user.id)
            .unwrap()
            .expires = Instant::now();
        assert_eq!(verifier.consume(&p, "", &expired), Err(Code::BAD_REQUEST));
        verifier
            .issue(&RateLimiter::new(storage, "b"), &p, "")
            .await
            .unwrap();
        let valid = fake.0.lock().unwrap().clone();
        for _ in 1..GUESSES {
            assert_eq!(verifier.consume(&p, "", "invalid"), Err(Code::BAD_REQUEST));
        }
        assert_eq!(
            verifier.consume(&p, "", "invalid"),
            Err(Code::TOO_MANY_REQUESTS)
        );
        assert_eq!(verifier.consume(&p, "", &valid), Err(Code::BAD_REQUEST));
    }

    #[tokio::test]
    async fn existing_password_account_is_verified_and_enrolled_in_one_conditional_update() {
        let db = Arc::new(LibSqlDbAdapter::local(":memory:").await.unwrap());
        let context = AuthContext::builder(AuthOptions {
            secret: "a".repeat(64),
            base_url: Some(BaseUrl::Static("https://example.invalid".into())),
            ..Default::default()
        })
        .database(db.clone())
        .build()
        .unwrap();
        db.apply_migrations(&context.migration_plan())
            .await
            .unwrap();
        let plans: plan::Policy =
            serde_json::from_value(json!({"beta":{"start":1,"end":4102444800_u64}})).unwrap();
        let user = principal().user;
        context
            .adapter
            .insert_record("user", json!(user))
            .await
            .unwrap();
        let mut other = user.clone();
        other.email = "different@example.invalid".into();
        assert_eq!(
            mark_verified(&context, &plans, other).await,
            Err(Code::CONFLICT)
        );
        let verified = mark_verified(&context, &plans, user.clone()).await.unwrap();
        assert_eq!(
            mark_verified(&context, &plans, user).await,
            Err(Code::CONFLICT)
        );
        let stored = context
            .adapter
            .find_one("user", Query::new().eq("id", verified.id.as_str()))
            .await
            .unwrap()
            .unwrap();
        let persisted: User = serde_json::from_value(stored).unwrap();
        assert_eq!(persisted, verified);
        assert!(persisted.email_verified);
        assert!(matches!(
            plans.grant("u-member", &persisted),
            plan::Grant::Beta(_)
        ));
    }
}
