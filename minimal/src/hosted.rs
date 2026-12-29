//! Better Auth owns password hashing, identity, durable sessions and throttling.
use super::*;
use axum::http::HeaderMap;
use better_auth::{
    AuthContext, EmailPasswordService, LibSqlDbAdapter, RateLimitPolicy, RateLimiter,
    SessionTransport, SignInInput, SignUpInput,
    core::{
        AuthError,
        options::{AuthOptions, BaseUrl},
    },
};
use serde_json::{Value, json};

mod account;
mod email;
mod google;
mod password;
pub use email::EmailConfig;

type Database = Arc<tokio::sync::Mutex<storage::Db>>;

pub struct Hosted {
    google: Option<google::Provider>,
    email: Option<email::Verification>,
    pub live: live::Relay,
    pub kick: Option<kick::Relay>,
    auth: EmailPasswordService,
    limiter: RateLimiter,
    password: password::Passwords,
    policy: RateLimitPolicy,
    delete_limit: RateLimitPolicy,
    membership: plan::Policy,
    registration: Option<RateLimitPolicy>,
    recovery: String,
    pub binding: Option<String>,
}

impl Hosted {
    pub fn recovery(&self) -> &str {
        &self.recovery
    }
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Credentials {
    email: String,
    password: String,
}

/// Only this error may reach the terminal. It contains no account input or adapter diagnostics.
#[derive(Debug)]
pub struct ProvisioningIncomplete(String);

impl std::fmt::Display for ProvisioningIncomplete {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "Account {} created. Signup session revocation unconfirmed. Do not retry user-add.",
            self.0
        )
    }
}
impl std::error::Error for ProvisioningIncomplete {}

impl Hosted {
    pub async fn open(
        root: &std::path::Path,
        db: &storage::Db,
        options: &Hosting,
        profile: &str,
        migrate: bool,
        web_dev: bool,
    ) -> ResultBox<Self> {
        let database = Arc::new(match &options.remote {
            Some(r) => LibSqlDbAdapter::remote(r.url.clone(), r.token.clone()).await?,
            None => LibSqlDbAdapter::local(root.join(storage::FILE)).await?,
        });
        let secondary = Arc::new(database.secondary_storage());
        let mut hooks = options.membership.hooks();
        hooks.push(Arc::new(account::SessionOwner(database.clone())));
        let context = AuthContext::builder(AuthOptions {
            secret: options.secret.clone(),
            base_url: Some(BaseUrl::Static(
                options
                    .public_origin
                    .clone()
                    .unwrap_or_else(|| "http://127.0.0.1".into()),
            )),
            ..Default::default()
        })
        .database(database.clone())
        .hooks(hooks)
        .secondary_storage(Some(secondary.clone()))
        .build()?;
        if migrate {
            database.apply_migrations(&context.migration_plan()).await?;
            secondary.migrate().await?;
        }
        for check in [
            "SELECT id,email FROM user LIMIT 0",
            "SELECT id,password_hash FROM account LIMIT 0",
            "SELECT user_id,token_hash,expires_at FROM session LIMIT 0",
            "SELECT storage_key,value_json FROM _better_auth_kv LIMIT 0",
        ] {
            db.conn().query(check, ()).await?.next().await?;
        }
        Ok(Self {
            kick: kick::Relay::open(options)?,
            membership: (*options.membership).clone(),
            email: options
                .email
                .as_deref()
                .map(email::Verification::new)
                .transpose()?,
            google: options
                .google_client_id
                .as_deref()
                .map(google::Provider::new)
                .transpose()?,
            live: live::Relay::new(options, web_dev)?,
            auth: EmailPasswordService::new(context)?,
            limiter: RateLimiter::new(secondary, "minimal"),
            delete_limit: RateLimitPolicy::new(
                "account-delete",
                5,
                std::time::Duration::from_secs(60),
            )?,
            password: password::Passwords::new()?,
            policy: RateLimitPolicy::new("signin", 10, std::time::Duration::from_secs(60))?,
            registration: options
                .allow_registration
                .then(|| RateLimitPolicy::new("register", 5, std::time::Duration::from_secs(60)))
                .transpose()?,
            recovery: options.recovery_key.clone(),
            binding: options.remote.as_ref().map(|r| r.binding(profile)),
        })
    }
    async fn signup(&self, input: Credentials) -> Result<better_auth::AuthResult, AuthError> {
        let _gate = self.password.gate.read().await;
        // Keep operator provisioning and opt-in registration on Better Auth's
        // shared password policy for new credentials.
        self.auth
            .sign_up(
                SignUpInput {
                    name: "Member".into(),
                    email: input.email,
                    password: input.password,
                },
                true,
            )
            .await
    }
    pub async fn provision(&self, input: Credentials) -> ResultBox<String> {
        let result = self.signup(input).await?;
        let owner = format!("u-{}", result.user.id);
        match self
            .auth
            .sessions()
            .revoke_token(&result.session_token)
            .await
        {
            Ok(1) => Ok(owner),
            _ => Err(ProvisioningIncomplete(owner).into()),
        }
    }
    async fn principal(&self, headers: &HeaderMap) -> Result<better_auth::AuthPrincipal, Code> {
        bearer(headers)?;
        let principal = self
            .auth
            .sessions()
            .resolve_with_transport(headers, true, SessionTransport::Bearer)
            .await
            .map_err(|_| Code::SERVICE_UNAVAILABLE)?
            .ok_or(Code::UNAUTHORIZED)?;
        let owner = format!("u-{}", principal.user.id);
        if !catalog::component(&owner) || principal.session.user_id != principal.user.id {
            return Err(Code::UNAUTHORIZED);
        }
        Ok(principal)
    }
    pub async fn resolve(
        &self,
        headers: &HeaderMap,
    ) -> Result<(Arc<Account>, u64, plan::Status), Code> {
        let principal = self.principal(headers).await?;
        let owner = format!("u-{}", principal.user.id);
        let grant = self
            .membership
            .status(&owner, &principal.user, self.email.is_some());
        Ok((
            Account::bound(owner, &self.recovery),
            principal.session.expires_at,
            grant,
        ))
    }
}

pub fn routes(auth: Arc<Hosted>) -> Router {
    Router::new()
        .route("/v1/live/tiktok", axum::routing::post(live::connect))
        .route("/v1/live/tiktok/search", axum::routing::post(live::search))
        .route("/v1/register", axum::routing::post(register))
        .route("/v1/auth/providers", get(providers))
        .route(
            "/v1/google/challenge",
            axum::routing::post(google::challenge),
        )
        .route("/v1/google/session", axum::routing::post(google::session))
        .route("/v1/google/link", axum::routing::post(google::link))
        .route(
            "/v1/google/desktop/exchange",
            axum::routing::post(google::desktop::exchange),
        )
        .route("/v1/plan", get(plan))
        .route(
            "/v1/account/delete/challenge",
            axum::routing::post(account::challenge),
        )
        .route(
            "/v1/password/reset/request",
            axum::routing::post(password::request),
        )
        .route(
            "/v1/password/reset/confirm",
            axum::routing::post(password::confirm),
        )
        .route(
            "/v1/account/password",
            axum::routing::post(password::change),
        )
        .route("/v1/account/delete", axum::routing::post(account::delete))
        .route(
            "/v1/email/verification/request",
            axum::routing::post(email::request),
        )
        .route(
            "/v1/email/verification/confirm",
            axum::routing::post(email::confirm),
        )
        .route("/v1/session", get(session).post(login).delete(logout))
        .layer(DefaultBodyLimit::max(4096))
        .merge(kick::routes())
        .with_state(auth)
}

async fn providers(State(h): State<Arc<Hosted>>) -> Json<Value> {
    Json(json!({"google":h.google.is_some(), "password_reset":h.email.is_some()}))
}

fn signed_in(result: better_auth::AuthResult) -> Json<Value> {
    Json(
        json!({"token":result.session_token,"owner":format!("u-{}",result.user.id),"expires_at":result.session.expires_at}),
    )
}

async fn register(
    State(h): State<Arc<Hosted>>,
    headers: HeaderMap,
    body: Result<Json<Credentials>, axum::extract::rejection::JsonRejection>,
) -> Result<Json<Value>, Code> {
    let policy = h.registration.as_ref().ok_or(Code::NOT_FOUND)?;
    let input = authenticate_request(&h, policy, headers, body).await?;
    let result = h.signup(input).await.map_err(|error| match error {
        AuthError::InvalidRequest(_) | AuthError::Unauthorized | AuthError::Forbidden(_) => {
            Code::BAD_REQUEST
        }
        _ => Code::SERVICE_UNAVAILABLE,
    })?;
    Ok(signed_in(result))
}

async fn login(
    State(h): State<Arc<Hosted>>,
    headers: HeaderMap,
    body: Result<Json<Credentials>, axum::extract::rejection::JsonRejection>,
) -> Result<Json<Value>, Code> {
    let input = authenticate_request(&h, &h.policy, headers, body).await?;
    let _gate = h.password.gate.read().await;
    let result = h
        .auth
        .sign_in(
            SignInInput {
                email: input.email,
                password: input.password,
            },
            true,
        )
        .await
        .map_err(|e| match e {
            AuthError::Unauthorized | AuthError::InvalidRequest(_) | AuthError::Forbidden(_) => {
                Code::UNAUTHORIZED
            }
            _ => Code::SERVICE_UNAVAILABLE,
        })?;
    Ok(signed_in(result))
}
async fn plan(State(h): State<Arc<Hosted>>, headers: HeaderMap) -> Result<Json<Value>, Code> {
    let principal = h.principal(&headers).await?;
    let user = principal.user;
    let methods = account::Methods::load(h.auth.context(), &user.id, &user.email).await?;
    let status = h
        .membership
        .status(&format!("u-{}", user.id), &user, h.email.is_some());
    Ok(Json(status.response(
        methods.password.is_some(),
        methods.google.is_some(),
    )))
}
async fn session(State(h): State<Arc<Hosted>>, headers: HeaderMap) -> Result<Json<Value>, Code> {
    let (a, expires, _) = h.resolve(&headers).await?;
    Ok(Json(json!({"owner":a.owner,"expires_at":expires})))
}
async fn logout(State(h): State<Arc<Hosted>>, headers: HeaderMap) -> Result<Code, Code> {
    let (account, ..) = h.resolve(&headers).await?;
    if h.auth
        .sessions()
        .revoke_token(bearer(&headers)?)
        .await
        .map_err(|_| Code::SERVICE_UNAVAILABLE)?
        != 1
    {
        return Err(Code::UNAUTHORIZED);
    }
    if let Some(kick) = &h.kick {
        kick.revoke(&account.owner).await;
    }
    Ok(Code::NO_CONTENT)
}

async fn authenticate_request<T>(
    h: &Hosted,
    policy: &RateLimitPolicy,
    headers: HeaderMap,
    body: Result<Json<T>, axum::extract::rejection::JsonRejection>,
) -> Result<T, Code> {
    if headers.contains_key(header::AUTHORIZATION) {
        return Err(Code::UNAUTHORIZED);
    }
    let Json(input) = body.map_err(|e| e.status())?;
    if !h
        .limiter
        .check(policy, "instance")
        .await
        .map_err(|_| Code::SERVICE_UNAVAILABLE)?
        .allowed
    {
        return Err(Code::TOO_MANY_REQUESTS);
    }
    Ok(input)
}

#[cfg(test)]
async fn test_host() -> (Arc<Hosted>, Database, std::path::PathBuf) {
    let root = std::env::temp_dir().join(format!("studio-hosted-{}", uuid::Uuid::new_v4()));
    storage::init(&root, "test").await.unwrap();
    let conn = storage::open(&root, Some("test"), true).await.unwrap();
    let options: Hosting = serde_json::from_value(json!({
        "mode":"hosted", "secret":"a".repeat(64), "recovery_key":"b".repeat(64),
        "google_client_id":"123-test.apps.googleusercontent.com",
        "membership":{"beta":{"start":1,"end":4102444800_u64}}
    }))
    .unwrap();
    let h = Arc::new(
        Hosted::open(&root, &conn, &options, "test", true, false)
            .await
            .unwrap(),
    );
    storage::finish(&conn, Some(storage::BASE)).await.unwrap();
    let db = Arc::new(tokio::sync::Mutex::new(conn));
    (h, db, root)
}
