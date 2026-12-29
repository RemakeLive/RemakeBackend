//! Google Identity Services, web client. Identity belongs to the signed subject.
//! A password account, even at the same email address, is a different identity.
use super::*;
use axum::{extract::rejection::JsonRejection, http::HeaderValue};
use better_auth::{
    JwksIdTokenVerifier, OidcClaims, User,
    core::adapter::{DbOperation, Query},
};
use std::{
    collections::HashMap,
    sync::Mutex,
    time::{Duration, Instant},
};
use uuid::Uuid;

const WINDOW: Duration = Duration::from_secs(60);
const LIFETIME: Duration = Duration::from_secs(300);

// The hosted gateway has one replica. Keep abandoned challenges out of the
// database and fail closed on restart. Replicas would need shared atomic take.
pub(super) struct Provider {
    client_id: String,
    keys: JwksIdTokenVerifier,
    challenges: Mutex<HashMap<String, (Instant, Option<HeaderValue>)>>,
    issue: RateLimitPolicy,
    verify: RateLimitPolicy,
}

impl Provider {
    pub(super) fn new(id: &str) -> ResultBox<Self> {
        if !id
            .strip_suffix(".apps.googleusercontent.com")
            .is_some_and(|name| {
                (1..=180).contains(&name.len())
                    && name.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-')
            })
        {
            return Err("invalid Google web client ID".into());
        }
        Ok(Self {
            client_id: id.into(),
            keys: JwksIdTokenVerifier::google(id)?,
            challenges: Mutex::default(),
            issue: RateLimitPolicy::new("google-challenge", 60, WINDOW)?,
            verify: RateLimitPolicy::new("google-login", 10, WINDOW)?,
        })
    }

    fn issue_nonce(&self, origin: Option<HeaderValue>) -> Result<String, Code> {
        let mut active = self
            .challenges
            .lock()
            .map_err(|_| Code::SERVICE_UNAVAILABLE)?;
        let now = Instant::now();
        active.retain(|_, (expiry, _)| *expiry > now);
        if active.len() >= 360 {
            return Err(Code::TOO_MANY_REQUESTS);
        }
        let nonce = format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple());
        active.insert(nonce.clone(), (now + LIFETIME, origin));
        Ok(nonce)
    }

    fn take_nonce(&self, nonce: &str, origin: Option<HeaderValue>) -> Result<(), Code> {
        let mut active = self
            .challenges
            .lock()
            .map_err(|_| Code::SERVICE_UNAVAILABLE)?;
        match active.remove(nonce) {
            Some((expiry, issued_to)) if expiry > Instant::now() && origin == issued_to => Ok(()),
            _ => Err(Code::UNAUTHORIZED),
        }
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Challenge {}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Exchange {
    credential: String,
    nonce: String,
}

pub(super) async fn challenge(
    State(h): State<Arc<Hosted>>,
    headers: HeaderMap,
    body: Result<Json<Challenge>, JsonRejection>,
) -> Result<Json<Value>, Code> {
    let provider = h.google.as_ref().ok_or(Code::NOT_FOUND)?;
    let origin = headers.get(header::ORIGIN).cloned();
    authenticate_request(&h, &provider.issue, headers, body).await?;
    let nonce = provider.issue_nonce(origin)?;
    Ok(Json(json!({"client_id":provider.client_id,"nonce":nonce})))
}

pub(super) async fn session(
    State(h): State<Arc<Hosted>>,
    Extension(db): Extension<Arc<tokio::sync::Mutex<storage::Db>>>,
    headers: HeaderMap,
    body: Result<Json<Exchange>, JsonRejection>,
) -> Result<Json<Value>, Code> {
    let provider = h.google.as_ref().ok_or(Code::NOT_FOUND)?;
    let origin = headers.get(header::ORIGIN).cloned();
    let input = authenticate_request(&h, &provider.verify, headers, body).await?;
    provider.take_nonce(&input.nonce, origin)?;
    let claims = provider
        .keys
        .validate(&input.credential, Some(&input.nonce))
        .await
        .map_err(|error| match error {
            AuthError::Unauthorized | AuthError::InvalidRequest(_) => Code::UNAUTHORIZED,
            _ => Code::SERVICE_UNAVAILABLE,
        })?;
    let email = verified_email(&claims)?;
    let mut user = identity(
        h.auth.context(),
        &claims.sub,
        &email,
        h.registration.as_ref().map(|p| (&h.limiter, p)),
    )
    .await?;
    h.membership
        .enroll_verified(db.lock().await.conn(), &mut user)
        .await?;
    let result = h
        .auth
        .complete_sign_in(user, true)
        .await
        .map_err(|_| Code::SERVICE_UNAVAILABLE)?;
    let mut reply = signed_in(result);
    reply.0["email"] = Value::String(email);
    Ok(reply)
}

fn verified_email(claims: &OidcClaims) -> Result<String, Code> {
    // Google can verify a third-party email at signup without controlling it
    // later. Show the address for display only; never use it to recover access.
    if claims.email_verified != Some(true)
        || !(1..=255).contains(&claims.sub.len())
        || !claims.sub.bytes().all(|b| b.is_ascii_graphic())
    {
        return Err(Code::UNAUTHORIZED);
    }
    let email = claims.email.as_ref().ok_or(Code::UNAUTHORIZED)?;
    let Some((name, domain)) = email.split_once('@') else {
        return Err(Code::UNAUTHORIZED);
    };
    if name.is_empty()
        || domain.is_empty()
        || domain.contains('@')
        || email.len() > 320
        || email.chars().any(|c| c.is_whitespace() || c.is_control())
    {
        return Err(Code::UNAUTHORIZED);
    }
    Ok(email.to_ascii_lowercase())
}

// Use the adapter's OAuth key and transaction layout. Better Auth's One Tap
// service uses email as a lookup key, which is unsafe for our unverified
// password registrations. Never create a password or retain the ID token.
async fn identity(
    context: &AuthContext,
    subject: &str,
    email: &str,
    registration: Option<(&RateLimiter, &RateLimitPolicy)>,
) -> Result<User, Code> {
    // If MFA is added, a second-factor challenge must precede complete_sign_in.
    if context
        .plugins
        .plugins()
        .iter()
        .any(|plugin| plugin.name() == "two-factor")
    {
        return Err(Code::FORBIDDEN);
    }
    let db = &context.adapter;
    let key = format!("oauth:google:{subject}");
    if let Some(account) = db
        .find_one("account", Query::new().eq("id", key.clone()))
        .await
        .map_err(unavailable)?
    {
        let owner = account["user_id"]
            .as_str()
            .ok_or(Code::SERVICE_UNAVAILABLE)?;
        if account["account_id"] != subject || account["provider_id"] != "google" {
            return Err(Code::UNAUTHORIZED);
        }
        let record = db
            .find_one("user", Query::new().eq("id", owner))
            .await
            .map_err(unavailable)?
            .ok_or(Code::UNAUTHORIZED)?;
        return serde_json::from_value(record).map_err(|_| Code::SERVICE_UNAVAILABLE);
    }

    let (limiter, policy) = registration.ok_or(Code::FORBIDDEN)?;
    if !limiter
        .check(policy, "instance")
        .await
        .map_err(unavailable)?
        .allowed
    {
        return Err(Code::TOO_MANY_REQUESTS);
    }
    if db
        .find_one("user", Query::new().eq("email", email))
        .await
        .map_err(unavailable)?
        .is_some()
    {
        return Err(Code::CONFLICT);
    }
    let mut user = User {
        id: Uuid::new_v4().to_string(),
        name: "Member".into(),
        email: email.into(),
        email_verified: true,
        image: None,
        additional_fields: Default::default(),
    };
    context
        .before_user_create(&mut user)
        .await
        .map_err(unavailable)?;
    let inserted = db
        .transaction(vec![
            DbOperation::InsertRecord {
                table: "user".into(),
                record: json!(user),
            },
            DbOperation::InsertRecord {
                table: "account".into(),
                record: json!({
                    "id":key,"provider_id":"google","account_id":subject,"user_id":user.id,
                }),
            },
        ])
        .await;
    if inserted.is_err() {
        // A concurrent registration can win after the email check.
        return Err(
            if db
                .find_one("user", Query::new().eq("email", email))
                .await
                .map_err(unavailable)?
                .is_some()
            {
                Code::CONFLICT
            } else {
                Code::SERVICE_UNAVAILABLE
            },
        );
    }
    if context.after_user_create(&user).await.is_err() {
        // Mirror Better Auth's cleanup if a future lifecycle hook rejects a signup.
        let _ = db
            .transaction(vec![
                DbOperation::DeleteWhere {
                    table: "account".into(),
                    query: Query::new().eq("id", key),
                },
                DbOperation::DeleteWhere {
                    table: "user".into(),
                    query: Query::new().eq("id", user.id),
                },
            ])
            .await;
        return Err(Code::SERVICE_UNAVAILABLE);
    }
    Ok(user)
}

fn unavailable(_: AuthError) -> Code {
    Code::SERVICE_UNAVAILABLE
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn nonces_are_single_use_and_expire() {
        assert!(Provider::new("https://example.invalid").is_err());
        let g = Provider::new("123-test.apps.googleusercontent.com").unwrap();
        let first = g.issue_nonce(None).unwrap();
        g.take_nonce(&first, None).unwrap();
        assert_eq!(g.take_nonce(&first, None), Err(Code::UNAUTHORIZED));
        let expired = g.issue_nonce(None).unwrap();
        g.challenges.lock().unwrap().get_mut(&expired).unwrap().0 = Instant::now();
        assert_eq!(g.take_nonce(&expired, None), Err(Code::UNAUTHORIZED));
    }

    #[test]
    fn only_verified_google_profiles_with_subjects_are_eligible() {
        let mut claims: OidcClaims = serde_json::from_value(json!({
            "iss":"https://accounts.google.com", "sub":"123", "aud":"test", "iat":1, "exp":2,
            "email":"Member@example.invalid", "email_verified":true
        }))
        .unwrap();
        assert_eq!(verified_email(&claims).unwrap(), "member@example.invalid");
        claims.email_verified = Some(false);
        assert_eq!(verified_email(&claims), Err(Code::UNAUTHORIZED));
        claims.email_verified = Some(true);
        claims.sub.clear();
        assert_eq!(verified_email(&claims), Err(Code::UNAUTHORIZED));
    }

    #[tokio::test]
    async fn verified_subject_owns_one_session_identity_and_never_claims_a_matching_email() {
        let db = Arc::new(LibSqlDbAdapter::local(":memory:").await.unwrap());
        let storage = Arc::new(db.secondary_storage());
        let plans: plan::Policy =
            serde_json::from_value(json!({"beta":{"start":1,"end":4102444800_u64}})).unwrap();
        let context = AuthContext::builder(AuthOptions {
            secret: "a".repeat(64),
            base_url: Some(BaseUrl::Static("https://example.invalid".into())),
            ..Default::default()
        })
        .database(db.clone())
        .hooks(plans.hooks())
        .secondary_storage(Some(storage.clone()))
        .build()
        .unwrap();
        db.apply_migrations(&context.migration_plan())
            .await
            .unwrap();
        storage.migrate().await.unwrap();
        let limiter = RateLimiter::new(storage, "test");
        let policy = RateLimitPolicy::new("register", 5, WINDOW).unwrap();
        let signup = Some((&limiter, &policy));
        let email = "streamer@example.invalid";
        assert_eq!(
            identity(&context, "123", email, None).await,
            Err(Code::FORBIDDEN)
        );
        let user = identity(&context, "123", email, signup).await.unwrap();
        assert_eq!(
            identity(&context, "456", email, signup).await,
            Err(Code::CONFLICT)
        );
        let returning = identity(&context, "123", "moved@example.invalid", None)
            .await
            .unwrap();
        assert_eq!(returning.id, user.id);
        let owner = format!("u-{}", user.id);
        let original = plans.grant(&owner, &user);
        assert!(matches!(original, plan::Grant::Beta(_)));
        assert_eq!(plans.grant(&owner, &returning), original);
        let auth = EmailPasswordService::new(context).unwrap();
        let login = auth.complete_sign_in(returning, true).await.unwrap();
        assert_eq!(login.session.user_id, user.id);
        assert_eq!(
            auth.sessions()
                .revoke_token(&login.session_token)
                .await
                .unwrap(),
            1
        );
    }
}
