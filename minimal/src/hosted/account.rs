//! Authenticated, explicitly confirmed self-deletion. Derive the user and
//! workspace owner exclusively from Better Auth's bearer principal.
use super::*;
use axum::extract::rejection::JsonRejection;
use better_auth::{
    AuthHooks, AuthPrincipal, User,
    core::adapter::{DbAdapter, Query},
    email_password::Session,
};
use libsql::params;

// Better Auth discards a newly inserted session if an after-create hook fails.
// A password check can finish after deletion has committed on another replica.
pub(super) struct SessionOwner(pub(super) Arc<dyn DbAdapter>);

#[async_trait::async_trait]
impl AuthHooks for SessionOwner {
    async fn after_session_create(
        &self,
        user: &User,
        _session: &Session,
    ) -> better_auth::core::Result<()> {
        self.0
            .find_one("user", Query::new().eq("id", user.id.as_str()))
            .await?
            .ok_or(AuthError::Unauthorized)?;
        Ok(())
    }
}

#[derive(Default)]
pub(super) struct Methods {
    pub(super) password: Option<String>,
    pub(super) google: Option<String>,
}

impl Methods {
    pub(super) async fn load(context: &AuthContext, id: &str, email: &str) -> Result<Self, Code> {
        let rows = context
            .adapter
            .find_many("account", Query::new().eq("user_id", id))
            .await
            .map_err(|_| Code::SERVICE_UNAVAILABLE)?;
        let mut methods = Self::default();
        for row in rows {
            let Some(account_id) = row["account_id"].as_str() else {
                continue;
            };
            match row["provider_id"].as_str() {
                Some("credential")
                    if account_id == email && row["id"] == format!("{id}:credential") =>
                {
                    methods.password = row["password_hash"]
                        .as_str()
                        .filter(|p| !p.is_empty())
                        .map(str::to_owned);
                }
                Some("google")
                    if !account_id.is_empty()
                        && row["id"] == format!("oauth:google:{account_id}") =>
                {
                    if methods.google.is_some() {
                        return Err(Code::CONFLICT);
                    }
                    methods.google = Some(account_id.into());
                }
                _ => {}
            }
        }
        Ok(methods)
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Challenge {}

#[derive(Deserialize)]
#[serde(untagged, deny_unknown_fields)]
pub(super) enum Request {
    Password {
        confirm: String,
        password: String,
    },
    Google {
        confirm: String,
        credential: String,
        nonce: String,
    },
}

enum Proof {
    Password(String),
    Google(String),
}

async fn authorize(h: &Hosted, headers: &HeaderMap) -> Result<AuthPrincipal, Code> {
    let principal = h.principal(headers).await?;
    if !h
        .limiter
        .check(&h.delete_limit, &principal.user.id)
        .await
        .map_err(|_| Code::SERVICE_UNAVAILABLE)?
        .allowed
    {
        return Err(Code::TOO_MANY_REQUESTS);
    }
    Ok(principal)
}

pub(super) async fn challenge(
    State(h): State<Arc<Hosted>>,
    headers: HeaderMap,
    body: Result<Json<Challenge>, JsonRejection>,
) -> Result<Json<Value>, Code> {
    let principal = authorize(&h, &headers).await?;
    let Json(Challenge {}) = body.map_err(|e| e.status())?;
    let google = h.google.as_ref().ok_or(Code::NOT_FOUND)?;
    let methods =
        Methods::load(h.auth.context(), &principal.user.id, &principal.user.email).await?;
    if methods.google.is_none() {
        return Err(Code::FORBIDDEN);
    }
    google.deletion_challenge(&principal, headers.get(header::ORIGIN).cloned())
}

pub(super) async fn delete(
    State(h): State<Arc<Hosted>>,
    Extension(db): Extension<Database>,
    headers: HeaderMap,
    body: Result<Json<Request>, JsonRejection>,
) -> Result<Code, Code> {
    let principal = authorize(&h, &headers).await?;
    let Json(input) = body.map_err(|e| e.status())?;
    let (Request::Password { confirm, .. } | Request::Google { confirm, .. }) = &input;
    if confirm != "DELETE" {
        return Err(Code::BAD_REQUEST);
    }
    let context = h.auth.context();
    let user = &principal.user;
    let methods = Methods::load(context, &user.id, &user.email).await?;
    let proof = match input {
        Request::Password { password, .. } => {
            let hash = methods.password.ok_or(Code::FORBIDDEN)?;
            if !h
                .limiter
                .check(&h.policy, "instance")
                .await
                .map_err(|_| Code::SERVICE_UNAVAILABLE)?
                .allowed
            {
                return Err(Code::TOO_MANY_REQUESTS);
            }
            // Match Better Auth's sensitive-change check. Avoid issuing a
            // session or modifying the password while confirming deletion.
            if !context
                .password_provider
                .verify(&password, &hash)
                .await
                .map_err(|_| Code::SERVICE_UNAVAILABLE)?
                .valid
            {
                return Err(Code::FORBIDDEN);
            }
            Proof::Password(hash)
        }
        Request::Google {
            credential, nonce, ..
        } => {
            let bound = methods.google.ok_or(Code::FORBIDDEN)?;
            let subject = h
                .google
                .as_ref()
                .ok_or(Code::NOT_FOUND)?
                .verify_deletion(&principal, headers.get(header::ORIGIN), &nonce, &credential)
                .await?;
            if bound != subject {
                return Err(Code::FORBIDDEN);
            }
            Proof::Google(subject)
        }
    };
    context
        .before_user_delete(&user.id)
        .await
        .map_err(|_| Code::SERVICE_UNAVAILABLE)?;
    let _gate = h.password.gate.write().await;
    // Account deletion removes the encrypted row in the same transaction.
    // Keep a cleanup handle for dormant links until that commit succeeds.
    let owner = format!("u-{}", user.id);
    let dormant = if let Some(kick) = &h.kick {
        kick.dormant_cleanup(&owner).await?
    } else {
        None
    };
    erase(db.lock().await.conn(), &principal, bearer(&headers)?, proof).await?;
    h.forget_proofs(&user.id);
    drop(_gate);
    if let Some(kick) = &h.kick {
        kick.deleted(&owner, dormant).await;
    }
    Ok(Code::NO_CONTENT)
}

// Better Auth's password-only delete_user uses cookie transport and its own
// transaction. Use one SQLite transaction spanning both data sets instead.
async fn erase(
    db: &libsql::Connection,
    principal: &AuthPrincipal,
    token: &str,
    proof: Proof,
) -> Result<(), Code> {
    let tx = db
        .transaction_with_behavior(libsql::TransactionBehavior::Immediate)
        .await
        .map_err(unavailable)?;
    let result = erase_rows(&tx, principal, token, proof).await;
    if let Err(code) = result {
        tx.rollback().await.map_err(unavailable)?;
        return Err(code);
    }
    tx.commit().await.map_err(unavailable)
}

fn unavailable(_: libsql::Error) -> Code {
    Code::SERVICE_UNAVAILABLE
}

async fn erase_rows(
    tx: &libsql::Transaction,
    principal: &AuthPrincipal,
    token: &str,
    proof: Proof,
) -> Result<(), Code> {
    let id = &principal.user.id;
    let email = &principal.user.email;
    let owner = format!("u-{id}");
    let (provider, key, account, password) = match proof {
        Proof::Password(hash) => (
            "credential",
            format!("{id}:credential"),
            email.clone(),
            Some(hash),
        ),
        Proof::Google(subject) => ("google", format!("oauth:google:{subject}"), subject, None),
    };
    // Compare the exact session and proof again under the write lock. Logout,
    // credential rotation, or a concurrent unlink invalidates the request.
    let removed = tx
        .execute(
            "DELETE FROM user WHERE id = ?1 AND email = ?2
         AND EXISTS (SELECT 1 FROM session WHERE user_id = ?1 AND id = ?3
             AND token_hash = ?4 AND expires_at > ?5)
         AND EXISTS (SELECT 1 FROM account WHERE user_id = ?1 AND provider_id = ?6
             AND id = ?7 AND account_id = ?8 AND password_hash IS ?9)",
            params![
                id.as_str(),
                email.as_str(),
                principal.session.id.as_str(),
                checksum(token.as_bytes()),
                unix_seconds() as i64,
                provider,
                key,
                account,
                password
            ],
        )
        .await
        .map_err(unavailable)?;
    if removed != 1 {
        return Err(Code::CONFLICT);
    }
    for query in [
        "DELETE FROM session WHERE user_id = ?1",
        "DELETE FROM account WHERE user_id = ?1",
    ] {
        tx.execute(query, [id.as_str()])
            .await
            .map_err(unavailable)?;
    }
    tx.execute(
        "DELETE FROM verification WHERE identifier IN (?1,?2)",
        [id.as_str(), email.as_str()],
    )
    .await
    .map_err(unavailable)?;
    // The pinned Better Auth limiter keys its counters by the digest of the
    // identity. Keep shared instance limits and other users' counters intact.
    tx.execute(
        "DELETE FROM _better_auth_kv WHERE storage_key GLOB ('minimal:*:' || ?1)",
        [checksum(id.as_bytes())],
    )
    .await
    .map_err(unavailable)?;
    for query in [
        "DELETE FROM overlay_events WHERE owner = ?1",
        "DELETE FROM overlay_tokens WHERE owner = ?1",
        "DELETE FROM snapshots WHERE owner = ?1",
        "DELETE FROM deleted_revision WHERE owner = ?1",
    ] {
        tx.execute(query, [owner.as_str()])
            .await
            .map_err(unavailable)?;
    }
    Ok(())
}

#[tokio::test]
async fn only_a_current_session_and_link_can_erase_and_stale_writes_cannot_restore_it() {
    let (h, db, root) = test_host().await;
    let result = h
        .signup(Credentials {
            email: "erase@example.invalid".into(),
            password: uuid::Uuid::new_v4().to_string(),
        })
        .await
        .unwrap();
    let principal = AuthPrincipal {
        user: result.user,
        session: result.session,
    };
    let id = &principal.user.id;
    let account = Account::bound(format!("u-{id}"), h.recovery());
    let mut conn = db.lock().await;
    conn.conn().execute(
        "INSERT INTO account(id,user_id,provider_id,account_id) VALUES ('oauth:google:123',?1,'google','123')",
        [id.as_str()]
    ).await.unwrap();
    let token = &result.session_token;
    for (bearer, subject) in [(token.as_str(), "456"), ("stale", "123")] {
        assert_eq!(
            erase(
                conn.conn(),
                &principal,
                bearer,
                Proof::Google(subject.into())
            )
            .await,
            Err(Code::CONFLICT)
        );
    }
    erase(conn.conn(), &principal, token, Proof::Google("123".into()))
        .await
        .unwrap();
    assert_eq!(
        storage::update(&mut conn, &account, |_, _| Ok(())).await,
        Err(Code::UNAUTHORIZED)
    );
    assert!(
        h.auth
            .complete_sign_in(principal.user.clone(), true)
            .await
            .is_err()
    );
    for table in ["session", "account"] {
        assert!(
            h.auth
                .context()
                .adapter
                .find_many(table, Query::new().eq("user_id", id.as_str()))
                .await
                .unwrap()
                .is_empty()
        );
    }
    drop((conn, h));
    drop(db);
    std::fs::remove_dir_all(root).unwrap();
}
