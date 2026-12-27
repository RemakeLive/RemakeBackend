//! Explicit transport integration only. The shipped CLI has no remote DB path.
#![cfg(feature = "hosted")]
#![forbid(unsafe_code)]
#[allow(dead_code)]
#[path = "../src/storage.rs"]
mod storage;
use axum::http::HeaderMap;
use better_auth::{
    AuthContext, EmailPasswordService, LibSqlDbAdapter, SessionTransport, SignInInput, SignUpInput,
    core::options::{AuthOptions, BaseUrl},
};
use minimal_cloud::{Account, Record};
use std::sync::Arc;
type ResultBox<T> = Result<T, Box<dyn std::error::Error>>;

#[tokio::test]
#[ignore = "requires disposable authenticated loopback sqld via tests/sqld.py"]
async fn loopback_sqld() -> ResultBox<()> {
    let (port, token, secret, recovery, password): (u16, String, String, String, String) =
        serde_json::from_reader(std::io::stdin())?;
    let url = format!("http://127.0.0.1:{port}");
    let client = libsql::Builder::new_remote(url.clone(), token.clone())
        .build()
        .await?;
    let mut db = storage::Db::new(client.connect()?).0;
    // A remote database has no local file header. Keep the exact table DDL.
    for migration in [
        include_str!("../migrations/003.sql"),
        include_str!("../migrations/004.sql"),
        include_str!("../migrations/005.sql"),
        include_str!("../migrations/006.sql"),
    ] {
        let ddl = migration
            .lines()
            .filter(|line| !line.starts_with("PRAGMA "))
            .collect::<Vec<_>>()
            .join("\n");
        db.conn().execute_batch(&ddl).await?;
    }
    storage::finish(&db, None).await?;
    println!("Drizzle remote schema applied");

    let adapter = Arc::new(LibSqlDbAdapter::remote(url, token).await?);
    let kv = Arc::new(adapter.secondary_storage());
    let context = AuthContext::builder(AuthOptions {
        secret,
        base_url: Some(BaseUrl::Static("http://127.0.0.1".into())),
        ..Default::default()
    })
    .database(adapter.clone())
    .secondary_storage(Some(kv.clone()))
    .build()?;
    adapter.apply_migrations(&context.migration_plan()).await?;
    kv.migrate().await?;
    println!("Better Auth remote schema applied");
    let service = EmailPasswordService::new(context)?;
    let email = "fixture@example.invalid".to_owned();
    let enrolled = service
        .sign_up(
            SignUpInput {
                email: email.clone(),
                name: "Fixture".into(),
                password: password.clone(),
            },
            true,
        )
        .await?;
    service
        .sessions()
        .revoke_token(&enrolled.session_token)
        .await?;
    let signed = service
        .sign_in(SignInInput { email, password }, true)
        .await?;
    let mut headers = HeaderMap::new();
    headers.insert(
        "authorization",
        format!("Bearer {}", signed.session_token).parse()?,
    );
    let user = service
        .sessions()
        .resolve_with_transport(&headers, true, SessionTransport::Bearer)
        .await?
        .ok_or("missing session")?
        .user;
    assert_eq!(user.id, enrolled.user.id);
    println!("Remote identity and session resolved");
    let owner = Account::bound(format!("u-{}", user.id), &recovery);
    let row: Record = serde_json::from_str(
        r#"{"id":"one","revision":1,"document":{"schema":"note/v1","text":"fixture"}}"#,
    )?;
    storage::update(&mut db, &owner, |snapshot, _| {
        snapshot.records.push(row);
        Ok(())
    })
    .await
    .map_err(|_| "remote update failed")?;
    let mut other = storage::Db::new(client.connect()?).0;
    let backup = storage::read(&mut other, &owner)
        .await
        .map_err(|_| "remote read failed")?
        .ok_or("missing data")?;
    assert!(owner.verify(&backup));
    assert_eq!(backup.snapshot.records[0].id, "one");
    let empty = Account::bound("another".into(), &recovery);
    assert!(
        storage::read(&mut other, &empty)
            .await
            .map_err(|_| "isolation")?
            .is_none()
    );
    storage::replace_catalog(&mut db, b"[]").await?;
    assert_eq!(storage::catalog(&mut other).await?, b"[]");
    assert_eq!(
        service
            .sessions()
            .revoke_token(&signed.session_token)
            .await?,
        1
    );
    assert!(
        service
            .sessions()
            .resolve_with_transport(&headers, true, SessionTransport::Bearer)
            .await?
            .is_none()
    );
    println!("Remote transaction, verified backup, isolation, catalog and revocation passed");
    Ok(())
}
