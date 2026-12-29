//! A verified Google credential and a fresh password proof are both required.
//! Only a random ticket leaves the process. The caller cannot choose an owner.
use super::*;

pub(super) struct PendingLink {
    pub(super) user_id: String,
    email: String,
    pub(super) subject: String,
    pub(super) desktop_challenge: Option<String>,
}

impl PendingLink {
    async fn credential(&self, context: &AuthContext) -> Result<String, Code> {
        account::Methods::load(context, &self.user_id, &self.email)
            .await?
            .password
            .ok_or(Code::CONFLICT)
    }
}

pub(super) async fn offer(
    h: &Hosted,
    subject: &str,
    email: &str,
    origin: Option<HeaderValue>,
    desktop_challenge: Option<String>,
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
        desktop_challenge,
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
    pending: &PendingLink,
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
        let tickets = Tickets::<_>::new(LINK_LIFETIME, 1);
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
            None,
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

    async fn redeem(h: &Arc<Hosted>, code: &str, verifier: &str) -> Result<Json<Value>, Code> {
        let proof = serde_json::from_value(json!({"code":code, "verifier":verifier})).unwrap();
        desktop::exchange(State(h.clone()), HeaderMap::new(), Ok(Json(proof))).await
    }

    async fn desktop_code(h: &Hosted, db: &Database, challenge: &str) -> String {
        let (status, Json(data)) =
            exchange_verified(h, db, "123", EMAIL, None, Some(challenge.into()))
                .await
                .unwrap();
        assert_eq!(status, Code::OK);
        assert_eq!(data["email"], EMAIL);
        assert_eq!(data.as_object().unwrap().len(), 2);
        data["code"].as_str().unwrap().into()
    }

    async fn session_count(h: &Hosted, id: &str) -> usize {
        h.auth
            .context()
            .adapter
            .find_many("session", Query::new().eq("user_id", id))
            .await
            .unwrap()
            .len()
    }

    #[tokio::test]
    async fn desktop_link_and_repeat_login_only_issue_sessions_for_the_initiating_client() {
        let (h, db, root) = test_host().await;
        let password = Uuid::new_v4().to_string();
        let user = h
            .signup(Credentials {
                email: EMAIL.into(),
                password: password.clone(),
            })
            .await
            .unwrap()
            .user;
        let before = session_count(&h, &user.id).await;
        let verifier = "ab".repeat(32);
        let challenge = checksum(verifier.as_bytes());
        let (status, Json(prompt)) = exchange_verified(
            &h,
            &db,
            "123",
            EMAIL,
            Some(HeaderValue::from_static(ORIGIN)),
            Some(challenge.clone()),
        )
        .await
        .unwrap();
        assert_eq!(status, Code::CONFLICT);
        let ticket = prompt["link_token"].as_str().unwrap().into();
        let Json(issued) = submit(&h, &db, ticket, &password).await.unwrap();
        assert_eq!(issued["email"], EMAIL);
        assert_eq!(issued.as_object().unwrap().len(), 2);
        let code = issued["code"].as_str().unwrap();
        assert_eq!(code.len(), 32);
        assert_eq!(session_count(&h, &user.id).await, before);

        let Json(session) = redeem(&h, code, &verifier).await.unwrap();
        assert_eq!(session["email"], EMAIL);
        assert_eq!(session["owner"], format!("u-{}", user.id));
        assert!(session["expires_at"].is_number());
        let mut headers = HeaderMap::new();
        headers.insert(
            header::AUTHORIZATION,
            HeaderValue::from_str(&format!("Bearer {}", session["token"].as_str().unwrap()))
                .unwrap(),
        );
        let (account, _, _) = h.resolve(&headers).await.unwrap();
        assert_eq!(account.owner, session["owner"]);
        assert_eq!(
            redeem(&h, code, &verifier).await.unwrap_err(),
            Code::UNAUTHORIZED
        );

        let wrong = desktop_code(&h, &db, &challenge).await;
        assert_eq!(
            redeem(&h, &wrong, &"cd".repeat(32)).await.unwrap_err(),
            Code::UNAUTHORIZED
        );
        assert_eq!(
            redeem(&h, &wrong, &verifier).await.unwrap_err(),
            Code::UNAUTHORIZED
        );

        let provider = h.google.as_ref().unwrap();
        let expired = desktop_code(&h, &db, &challenge).await;
        provider
            .grants
            .active
            .lock()
            .unwrap()
            .get_mut(&expired)
            .unwrap()
            .expires = Instant::now();
        assert_eq!(
            redeem(&h, &expired, &verifier).await.unwrap_err(),
            Code::UNAUTHORIZED
        );

        let cancelled = desktop_code(&h, &db, &challenge).await;
        provider.forget(&user.id);
        assert_eq!(
            redeem(&h, &cancelled, &verifier).await.unwrap_err(),
            Code::UNAUTHORIZED
        );

        let detached = desktop_code(&h, &db, &challenge).await;
        db.lock()
            .await
            .conn()
            .execute("DELETE FROM account WHERE id='oauth:google:123'", ())
            .await
            .unwrap();
        assert_eq!(
            redeem(&h, &detached, &verifier).await.unwrap_err(),
            Code::UNAUTHORIZED
        );
        assert_eq!(session_count(&h, &user.id).await, before + 1);
        drop((db, h));
        std::fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn verified_google_user_must_prove_password_and_keeps_existing_workspace() {
        let (h, db, root) = test_host().await;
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
        assert_eq!(status.response(true, true)["source"], "beta");
        assert_eq!(status.response(true, true)["email_verified"], true);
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
            exchange_verified(&h, &db, "456", EMAIL, None, None)
                .await
                .unwrap_err(),
            Code::CONFLICT
        );
        let (status, Json(again)) = exchange_verified(&h, &db, "123", EMAIL, None, None)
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
