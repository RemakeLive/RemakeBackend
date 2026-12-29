//! A verified Google credential and a fresh password proof are both required.
//! Only a random ticket leaves the process. The caller cannot choose an owner.
use super::*;

pub(super) struct PendingLink {
    pub(super) user_id: String,
    email: String,
    subject: String,
}

impl PendingLink {
    async fn credential(&self, context: &AuthContext) -> Result<String, Code> {
        let credential = Query::new()
            .eq("id", format!("{}:credential", self.user_id))
            .eq("user_id", self.user_id.as_str())
            .eq("provider_id", "credential")
            .eq("account_id", self.email.as_str());
        context
            .adapter
            .find_one("account", credential)
            .await
            .map_err(unavailable)?
            .and_then(|entry| entry["password_hash"].as_str().map(str::to_owned))
            .filter(|hash| !hash.is_empty())
            .ok_or(Code::CONFLICT)
    }
}

pub(super) async fn offer(
    h: &Hosted,
    subject: &str,
    email: &str,
    origin: Option<HeaderValue>,
) -> Result<(Code, Json<Value>), Code> {
    let provider = h.google.as_ref().ok_or(Code::NOT_FOUND)?;
    let context = h.auth.context();
    let target = context
        .adapter
        .find_one("user", Query::new().eq("email", email))
        .await
        .map_err(unavailable)?
        .ok_or(Code::CONFLICT)?;
    let user_id = target["id"].as_str().ok_or(Code::SERVICE_UNAVAILABLE)?;
    for selector in [
        Query::new().eq("user_id", user_id),
        Query::new().eq("account_id", subject),
    ] {
        if context
            .adapter
            .find_one("account", selector.eq("provider_id", "google"))
            .await
            .map_err(unavailable)?
            .is_some()
        {
            return Err(Code::CONFLICT);
        }
    }
    let pending = PendingLink {
        user_id: user_id.into(),
        email: email.into(),
        subject: subject.into(),
    };
    pending.credential(context).await?;
    let token = provider.links.issue(origin, pending)?;
    Ok((
        Code::CONFLICT,
        Json(json!({"link_token":token,"email":email})),
    ))
}

pub(super) async fn attach(
    h: &Hosted,
    db: &Database,
    pending: PendingLink,
    password: String,
) -> Result<User, Code> {
    let credential = pending.credential(h.auth.context()).await?;
    let mut user = h
        .auth
        .verify_credentials(SignInInput {
            email: pending.email.clone(),
            password,
        })
        .await
        .map_err(|e| match e {
            AuthError::Unauthorized | AuthError::InvalidRequest(_) | AuthError::Forbidden(_) => {
                Code::UNAUTHORIZED
            }
            _ => Code::SERVICE_UNAVAILABLE,
        })?;
    if user.id != pending.user_id || user.email != pending.email {
        return Err(Code::CONFLICT);
    }
    let db = db.lock().await;
    let tx = db
        .conn()
        .transaction_with_behavior(libsql::TransactionBehavior::Immediate)
        .await
        .map_err(|_| Code::SERVICE_UNAVAILABLE)?;
    let result = bind(&tx, &h.membership, &mut user, &pending.subject, &credential).await;
    if let Err(code) = result {
        tx.rollback().await.map_err(|_| Code::SERVICE_UNAVAILABLE)?;
        return Err(code);
    }
    tx.commit().await.map_err(|_| Code::SERVICE_UNAVAILABLE)?;
    Ok(user)
}

// The adapter does not expose a conditional insert with affected-row checks.
// Recheck the credential and both uniqueness directions under the same write
// lock as email verification and enrollment. A concurrent change fails closed.
async fn bind(
    tx: &libsql::Transaction,
    membership: &plan::Policy,
    user: &mut User,
    subject: &str,
    credential: &str,
) -> Result<(), Code> {
    let added = tx
        .execute(
            "INSERT INTO account(id, user_id, provider_id, account_id)
         SELECT ?1, u.id, 'google', ?2
         FROM user u JOIN account a ON a.user_id = u.id
         WHERE u.id = ?3 AND u.email = ?4
           AND a.id = u.id || ':credential' AND a.provider_id = 'credential'
           AND a.account_id = u.email AND a.password_hash = ?5
           AND NOT EXISTS (
             SELECT 1 FROM account g WHERE g.id = ?1
               OR (g.provider_id = 'google' AND (g.user_id = u.id OR g.account_id = ?2))
           )",
            libsql::params![
                format!("oauth:google:{subject}"),
                subject,
                user.id.as_str(),
                user.email.as_str(),
                credential
            ],
        )
        .await
        .map_err(|_| Code::SERVICE_UNAVAILABLE)?;
    if added != 1 {
        return Err(Code::CONFLICT);
    }
    tx.execute(
        "UPDATE user SET email_verified=1 WHERE id=?1 AND email=?2",
        libsql::params![user.id.as_str(), user.email.as_str()],
    )
    .await
    .map_err(|_| Code::SERVICE_UNAVAILABLE)?;
    user.email_verified = true;
    membership.enroll_verified(tx, user).await
}

#[cfg(test)]
mod tests {
    use super::*;
    const EMAIL: &str = "member@example.invalid";
    const ORIGIN: &str = "https://example.invalid";

    #[test]
    fn link_tickets_are_bounded_expiring_single_use_and_origin_bound() {
        let tickets = Tickets::new(LINK_LIFETIME, 1);
        let origin = HeaderValue::from_static(ORIGIN);
        let key = tickets.issue(Some(origin.clone()), "first").unwrap();
        assert_eq!(tickets.issue(None, "other"), Err(Code::TOO_MANY_REQUESTS));
        assert_eq!(tickets.take(&key, None), Err(Code::UNAUTHORIZED));
        assert_eq!(tickets.take(&key, Some(&origin)), Err(Code::UNAUTHORIZED));
        let expired = tickets.issue(None, "expired").unwrap();
        tickets
            .active
            .lock()
            .unwrap()
            .get_mut(&expired)
            .unwrap()
            .expires = Instant::now();
        assert_eq!(tickets.take(&expired, None), Err(Code::UNAUTHORIZED));
        let fresh = tickets.issue(None, "fresh").unwrap();
        assert_eq!(tickets.take(&fresh, None), Ok("fresh"));
        assert_eq!(tickets.take(&fresh, None), Err(Code::UNAUTHORIZED));
    }

    async fn prompt(h: &Hosted, db: &Database, subject: &str) -> String {
        let (status, Json(value)) = exchange_verified(
            h,
            db,
            subject,
            EMAIL,
            Some(HeaderValue::from_static(ORIGIN)),
        )
        .await
        .unwrap();
        assert_eq!(status, Code::CONFLICT);
        assert_eq!(value["email"], EMAIL);
        assert_eq!(value.as_object().unwrap().len(), 2);
        value["link_token"].as_str().unwrap().to_owned()
    }

    async fn submit(
        h: &Arc<Hosted>,
        db: &Database,
        link_token: String,
        password: &str,
    ) -> Result<Json<Value>, Code> {
        let mut headers = HeaderMap::new();
        headers.insert(header::ORIGIN, HeaderValue::from_static(ORIGIN));
        link(
            State(h.clone()),
            Extension(db.clone()),
            headers,
            Ok(Json(Link {
                link_token,
                password: password.into(),
            })),
        )
        .await
    }

    #[tokio::test]
    async fn verified_google_user_must_prove_password_and_keeps_existing_workspace() {
        let root = std::env::temp_dir().join(format!("studio-link-{}", Uuid::new_v4()));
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
        storage::finish(&conn, Some(3)).await.unwrap();
        let db = Arc::new(tokio::sync::Mutex::new(conn));
        let password = Uuid::new_v4().to_string();
        let initial = h
            .signup(Credentials {
                email: EMAIL.into(),
                password: password.clone(),
            })
            .await
            .unwrap();
        let owner = format!("u-{}", initial.user.id);
        let account = Account::bound(owner.clone(), h.recovery());
        storage::update(&mut *db.lock().await, &account, |snapshot, _| {
            snapshot.records.push(Record {
                id: "rehearsal".into(),
                revision: 1,
                document: Document::Note {
                    text: "saved".into(),
                },
            });
            Ok(())
        })
        .await
        .unwrap();

        let wrong = prompt(&h, &db, "123").await;
        assert_eq!(
            submit(&h, &db, wrong.clone(), "wrong-password")
                .await
                .unwrap_err(),
            Code::UNAUTHORIZED
        );
        assert_eq!(
            submit(&h, &db, wrong, &password).await.unwrap_err(),
            Code::UNAUTHORIZED
        );
        let pending = prompt(&h, &db, "123").await;
        let race = prompt(&h, &db, "456").await;
        assert_eq!(
            identity(h.auth.context(), "123", EMAIL, None).await,
            Err(Code::CONFLICT)
        );
        let Json(linked) = submit(&h, &db, pending, &password).await.unwrap();
        assert_eq!(linked["owner"], owner);
        assert_eq!(linked["email"], EMAIL);
        let mut bearer_headers = HeaderMap::new();
        bearer_headers.insert(
            header::AUTHORIZATION,
            HeaderValue::from_str(&format!("Bearer {}", linked["token"].as_str().unwrap()))
                .unwrap(),
        );
        let (resolved, _, status) = h.resolve(&bearer_headers).await.unwrap();
        assert_eq!(resolved.owner, owner);
        assert_eq!(status.response()["source"], "beta");
        assert_eq!(status.response()["email_verified"], true);
        let saved = storage::read(&mut *db.lock().await, &resolved)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(saved.snapshot.records[0].id, "rehearsal");

        assert_eq!(
            submit(&h, &db, race, &password).await.unwrap_err(),
            Code::CONFLICT
        );
        assert_eq!(
            exchange_verified(&h, &db, "456", EMAIL, None)
                .await
                .unwrap_err(),
            Code::CONFLICT
        );
        let (status, Json(again)) = exchange_verified(&h, &db, "123", EMAIL, None)
            .await
            .unwrap();
        assert_eq!(status, Code::OK);
        assert_eq!(again["owner"], owner);
        let user = h
            .auth
            .verify_credentials(SignInInput {
                email: EMAIL.into(),
                password,
            })
            .await
            .unwrap();
        assert_eq!(user.id, initial.user.id);
        assert!(user.email_verified);
        drop((db, h));
        std::fs::remove_dir_all(root).unwrap();
    }
}
