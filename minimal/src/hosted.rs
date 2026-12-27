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

pub struct Hosted {
    auth: EmailPasswordService,
    limiter: RateLimiter,
    policy: RateLimitPolicy,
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
    ) -> ResultBox<Self> {
        let database = Arc::new(match &options.remote {
            Some(r) => LibSqlDbAdapter::remote(r.url.clone(), r.token.clone()).await?,
            None => LibSqlDbAdapter::local(root.join(storage::FILE)).await?,
        });
        let secondary = Arc::new(database.secondary_storage());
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
            auth: EmailPasswordService::new(context)?,
            limiter: RateLimiter::new(secondary, "minimal"),
            policy: RateLimitPolicy::new("signin", 10, std::time::Duration::from_secs(60))?,
            recovery: options.recovery_key.clone(),
            binding: options.remote.as_ref().map(|r| r.binding(profile)),
        })
    }
    pub async fn provision(&self, input: Credentials) -> ResultBox<String> {
        if input.password.chars().count() < 12 {
            return Err("password too short".into());
        }
        let result = self
            .auth
            .sign_up(
                SignUpInput {
                    name: "Member".into(),
                    email: input.email,
                    password: input.password,
                },
                true,
            )
            .await?;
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
    pub async fn resolve(&self, headers: &HeaderMap) -> Result<(Arc<Account>, u64), Code> {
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
        Ok((
            Account::bound(owner, &self.recovery),
            principal.session.expires_at,
        ))
    }
}

pub fn routes(auth: Arc<Hosted>) -> Router {
    Router::new()
        .route("/v1/session", get(session).post(login).delete(logout))
        .layer(DefaultBodyLimit::max(4096))
        .with_state(auth)
}

async fn login(
    State(h): State<Arc<Hosted>>,
    headers: HeaderMap,
    body: Result<Json<Credentials>, axum::extract::rejection::JsonRejection>,
) -> Result<Json<Value>, Code> {
    if headers.contains_key(header::AUTHORIZATION) {
        return Err(Code::UNAUTHORIZED);
    }
    let Json(input) = body.map_err(|e| e.status())?;
    if !h
        .limiter
        .check(&h.policy, "instance")
        .await
        .map_err(|_| Code::SERVICE_UNAVAILABLE)?
        .allowed
    {
        return Err(Code::TOO_MANY_REQUESTS);
    }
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
    Ok(Json(
        json!({"token":result.session_token,"owner":format!("u-{}",result.user.id),"expires_at":result.session.expires_at}),
    ))
}
async fn session(State(h): State<Arc<Hosted>>, headers: HeaderMap) -> Result<Json<Value>, Code> {
    let (a, expires) = h.resolve(&headers).await?;
    Ok(Json(json!({"owner":a.owner,"expires_at":expires})))
}
async fn logout(State(h): State<Arc<Hosted>>, headers: HeaderMap) -> Result<Code, Code> {
    h.resolve(&headers).await?;
    if h.auth
        .sessions()
        .revoke_token(bearer(&headers)?)
        .await
        .map_err(|_| Code::SERVICE_UNAVAILABLE)?
        != 1
    {
        return Err(Code::UNAUTHORIZED);
    }
    Ok(Code::NO_CONTENT)
}
