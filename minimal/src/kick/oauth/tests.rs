use super::*;
use axum::http::header::AUTHORIZATION;

fn binding(token: &str) -> digest::Digest {
    let mut headers = HeaderMap::new();
    headers.insert(AUTHORIZATION, format!("Bearer {token}").parse().unwrap());
    session_binding(&headers).unwrap()
}

fn begin(registry: &mut Registry, owner: &str) -> (String, String) {
    let mut url = Url::parse("https://id.kick.com/oauth/authorize").unwrap();
    registry
        .begin(owner, binding("original"), &mut url)
        .unwrap();
    let pairs: HashMap<_, _> = url.query_pairs().into_owned().collect();
    assert_eq!(pairs["scope"], SCOPES);
    assert_eq!(pairs["code_challenge_method"], "S256");
    assert!(!pairs.contains_key("code_verifier"));
    (pairs["state"].clone(), pairs["code_challenge"].clone())
}

#[test]
fn challenge_expires_and_cannot_be_redeemed_by_another_session_or_twice() {
    let mut registry = Registry::default();
    let (first, _) = begin(&mut registry, "u-owner");
    let (second, _) = begin(&mut registry, "u-owner");
    assert_ne!(first, second);
    assert!(
        registry
            .consume(&first, binding("original"), oneshot::channel().0)
            .is_err()
    );
    assert!(
        registry
            .consume(&second, binding("other"), oneshot::channel().0)
            .is_err()
    );
    let (expired, _) = begin(&mut registry, "u-owner");
    registry.pending.get_mut(&expired).unwrap().expires = Instant::now();
    assert!(
        registry
            .consume(&expired, binding("original"), oneshot::channel().0)
            .is_err()
    );
    let (state, challenge) = begin(&mut registry, "u-owner");
    let ticket = registry
        .consume(&state, binding("original"), oneshot::channel().0)
        .unwrap();
    assert_eq!(ticket.verifier.len(), 43);
    let hash = digest::digest(&digest::SHA256, ticket.verifier.as_bytes());
    assert_eq!(challenge, URL_SAFE_NO_PAD.encode(hash.as_ref()));
    assert!(
        registry
            .consume(&state, binding("original"), oneshot::channel().0)
            .is_err()
    );
}

#[tokio::test]
async fn revoke_stops_delivery_immediately_and_keeps_claim_until_cleanup() {
    let db = better_auth::LibSqlDbAdapter::local(":memory:")
        .await
        .unwrap();
    let storage = Arc::new(db.secondary_storage());
    storage.migrate().await.unwrap();
    let oauth = OAuth::new(storage, "test", "client");
    let (stop, stopped) = oneshot::channel();
    {
        let mut registry = oauth.0.lock().await;
        let (state, _) = begin(&mut registry, "u-owner");
        registry.consume(&state, binding("original"), stop).unwrap();
        registry.claim("u-owner", 42).unwrap();
        registry.slots.get_mut("u-owner").unwrap().active = Some((
            Instant::now() + STATE_TTL,
            Grant {
                channel: "studio".into(),
                broadcaster: 42,
                subscriptions: HashMap::new(),
            },
        ));
    }
    assert!(oauth.grant("other", "studio").await.is_none());
    assert!(oauth.grant("u-owner", "other").await.is_none());
    assert!(oauth.grant("u-owner", "studio").await.is_some());
    oauth.revoke("u-owner", None).await.unwrap();
    assert!(stopped.await.is_err());
    assert!(oauth.channel("u-owner").await.is_none());
    assert!(oauth.grant("u-owner", "studio").await.is_none());
    assert_eq!(oauth.0.lock().await.claim("other", 42), Err(Code::CONFLICT));
}

fn saved_token() -> UserToken {
    serde_json::from_value(serde_json::json!({
        "access":"old-fixture",
        "refresh":"refresh-fixture",
        "valid_until":1,
        "created":["sub0"],
        "broadcaster":42
    }))
    .unwrap()
}

#[tokio::test]
async fn vault_binds_grants_to_account_and_client_and_hides_credentials() {
    use better_auth::core::adapter::SecondaryStorage;
    let db = better_auth::LibSqlDbAdapter::local(":memory:")
        .await
        .unwrap();
    let storage = Arc::new(db.secondary_storage());
    storage.migrate().await.unwrap();
    let vault = vault::Vault::new(storage.clone(), "test-key", "client");
    let owner_key = format!("minimal:kick:{}", crate::checksum(b"owner"));
    let other_key = format!("minimal:kick:{}", crate::checksum(b"other"));
    vault.save("u-owner", &saved_token()).await.unwrap();
    let stored = storage.get(&owner_key).await.unwrap().unwrap();
    assert!(stored.expires_in.is_some());
    assert!(!stored.value.to_string().contains("fixture"));
    assert!(vault.load("u-other").await.unwrap().is_none());
    storage.set(&other_key, stored).await.unwrap();
    assert!(vault.load("u-other").await.is_err());
    let oauth = OAuth::new(storage.clone(), "test-key", "client");
    assert!(matches!(
        oauth.revoke("u-other", None).await,
        Err(Code::SERVICE_UNAVAILABLE)
    ));
    assert!(storage.get(&other_key).await.unwrap().is_some());
    assert!(oauth.dormant("u-other").await.unwrap().is_none());
    assert!(oauth.dormant("u-owner").await.unwrap().is_some());
    let different = vault::Vault::new(storage, "test-key", "other-client");
    assert!(different.load("u-owner").await.is_err());
    vault.erase("u-owner").await.unwrap();
    assert!(vault.load("u-owner").await.unwrap().is_none());
}

#[tokio::test]
async fn concurrent_restart_rotates_once_revalidates_and_revokes_the_saved_link() {
    check_restart(false).await;
}

#[tokio::test]
async fn partial_restore_records_new_subscription_ids_for_later_cleanup() {
    check_restart(true).await;
}

async fn check_restart(partial: bool) {
    use axum::{
        Json, Router,
        routing::{get, post},
    };
    use serde_json::json;
    use std::sync::atomic::{AtomicUsize, Ordering};
    let count = Arc::new(AtomicUsize::new(0));
    let exchanges = count.clone();
    let subscriptions = super::super::webhook::EVENTS.iter().take(if partial {1} else {usize::MAX}).enumerate().map(|(i,name)|json!({
        "id":format!("sub{i}"),"method":"webhook","event":name,"version":1,"app_id":"app","broadcaster_user_id":42
    })).collect::<Vec<_>>();
    let routes = Router::new()
        .route("/oauth/token", post(move |body:String| async move {
            assert!(body.contains("grant_type=refresh_token"));
            assert!(body.contains("refresh_token=refresh-fixture"));
            exchanges.fetch_add(1, Ordering::SeqCst);
            Json(json!({"access_token":"next-fixture","refresh_token":"rotated-fixture","expires_in":3600}))
        }))
        .route("/oauth/token/introspect", post(|headers:HeaderMap| async move {
            assert_eq!(headers[AUTHORIZATION],"Bearer next-fixture");
            Json(json!({"data":{"active":true,"token_type":"user","client_id":"app","scope":SCOPES}}))
        }))
        .route("/public/v1/channels",get(|| async {
            Json(json!({"data":[{"slug":"studio","broadcaster_user_id":42}]}))
        }))
        .route("/public/v1/events/subscriptions",get(move || async move {
            Json(json!({"data":subscriptions}))
        }).post(|| async {
            let event = super::super::webhook::EVENTS[1];
            Json(json!({"data":[{"name":event,"version":1,"subscription_id":"added"}]}))
        }).delete(||async {Code::NO_CONTENT}))
        .route("/oauth/revoke",post(||async {Code::OK}));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let config = Config {
        client_id: "app".into(),
        secret: "fixture".into(),
        callback: String::new(),
        http: reqwest::Client::builder().no_proxy().build().unwrap(),
        fixture: Some(format!("http://{}", listener.local_addr().unwrap())),
    };
    let server = tokio::spawn(async move { axum::serve(listener, routes).await.unwrap() });
    let db = better_auth::LibSqlDbAdapter::local(":memory:")
        .await
        .unwrap();
    let storage = Arc::new(db.secondary_storage());
    storage.migrate().await.unwrap();
    let first = OAuth::new(storage.clone(), "server", "app");
    first.1.save("u-owner", &saved_token()).await.unwrap();
    drop(first);
    let next = OAuth::new(storage, "server", "app");
    if partial {
        assert_eq!(
            next.restore(&config, "u-owner").await,
            Err(Code::BAD_GATEWAY)
        );
        let saved = next.1.load("u-owner").await.unwrap().unwrap();
        assert_eq!(saved.created, ["sub0", "added"]);
        assert!(next.channel("u-owner").await.is_none());
        server.abort();
        return;
    }
    let (inspection, connection) = tokio::join!(
        next.restore(&config, "u-owner"),
        next.restore(&config, "u-owner")
    );
    assert_eq!(inspection, Ok(()));
    assert_eq!(connection, Ok(()));
    assert_eq!(count.load(Ordering::SeqCst), 1);
    assert_eq!(next.channel("u-owner").await.as_deref(), Some("studio"));
    assert!(next.dormant("u-owner").await.unwrap().is_some());
    // A separate dormant link cannot take over or tear down this live channel.
    next.1.save("u-other", &saved_token()).await.unwrap();
    assert_eq!(next.restore(&config, "u-other").await, Err(Code::CONFLICT));
    assert_eq!(count.load(Ordering::SeqCst), 1);
    assert!(next.revoke("u-other", None).await.unwrap().is_none());
    assert!(next.grant("u-owner", "studio").await.is_some());
    let token = serde_json::to_value(next.1.load("u-owner").await.unwrap().unwrap()).unwrap();
    assert_eq!(token["refresh"], "rotated-fixture");
    assert_eq!(token["created"], json!(["sub0"]));
    next.revoke("u-owner", None).await.unwrap();
    assert!(next.channel("u-owner").await.is_none());
    assert!(next.1.load("u-owner").await.unwrap().is_none());
    server.abort();
}

#[tokio::test]
async fn dormant_cleanup_reserves_both_identities_and_prevents_late_writes() {
    let db = better_auth::LibSqlDbAdapter::local(":memory:")
        .await
        .unwrap();
    let storage = Arc::new(db.secondary_storage());
    storage.migrate().await.unwrap();
    let oauth = OAuth::new(storage, "server", "app");
    let mut token = saved_token();
    oauth.1.save("u-owner", &token).await.unwrap();
    assert!(oauth.revoke("u-owner", None).await.unwrap().is_some());
    assert_eq!(oauth.0.lock().await.claim("other", 42), Err(Code::CONFLICT));
    let mut url = Url::parse("https://example.invalid").unwrap();
    assert_eq!(
        oauth
            .0
            .lock()
            .await
            .begin("u-owner", binding("session"), &mut url),
        Err(Code::CONFLICT)
    );
    token.unsaved = true;
    assert_eq!(
        oauth.persist_changes("u-owner", &mut token).await,
        Err(Code::FORBIDDEN)
    );
    assert!(token.unsaved);
    assert!(oauth.1.load("u-owner").await.unwrap().is_none());
    oauth.cleanup_done("u-owner").await;
    assert!(
        oauth
            .0
            .lock()
            .await
            .begin("u-owner", binding("session"), &mut url)
            .is_ok()
    );
}

#[tokio::test]
async fn rejected_restore_releases_the_owner_before_new_consent() {
    use axum::{Router, routing::post};
    let routes = Router::new()
        .route("/oauth/token", post(|| async { Code::BAD_REQUEST }))
        .route("/oauth/revoke", post(|| async { Code::OK }));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let config = Config {
        client_id: "app".into(),
        secret: "fixture".into(),
        callback: String::new(),
        http: reqwest::Client::builder().no_proxy().build().unwrap(),
        fixture: Some(format!("http://{}", listener.local_addr().unwrap())),
    };
    let server = tokio::spawn(async move { axum::serve(listener, routes).await.unwrap() });
    let db = better_auth::LibSqlDbAdapter::local(":memory:")
        .await
        .unwrap();
    let storage = Arc::new(db.secondary_storage());
    storage.migrate().await.unwrap();
    let oauth = OAuth::new(storage, "server", "app");
    let mut token = saved_token();
    token.created.clear();
    oauth.1.save("u-owner", &token).await.unwrap();
    oauth.restore(&config, "u-owner").await.unwrap();
    begin(&mut *oauth.0.lock().await, "u-owner");
    assert!(oauth.1.load("u-owner").await.unwrap().is_none());
    server.abort();
}

#[tokio::test]
async fn rotation_retry_saves_the_replacement_and_stops_on_revocation() {
    let db = better_auth::LibSqlDbAdapter::local(":memory:")
        .await
        .unwrap();
    let storage = Arc::new(db.secondary_storage());
    storage.migrate().await.unwrap();
    let oauth = OAuth::new(storage, "server", "app");
    let (stop, mut stopped) = oneshot::channel();
    {
        let mut registry = oauth.0.lock().await;
        let (state, _) = begin(&mut registry, "u-owner");
        registry.consume(&state, binding("original"), stop).unwrap();
    }
    let mut token = saved_token();
    token.unsaved = true;
    oauth
        .retry_rotation("u-owner", &mut token, &mut stopped)
        .await;
    assert!(!token.unsaved);
    assert!(oauth.1.load("u-owner").await.unwrap().is_some());
    token.unsaved = true;
    oauth.revoke("u-owner", None).await.unwrap();
    oauth
        .retry_rotation("u-owner", &mut token, &mut stopped)
        .await;
    assert!(token.unsaved);
    assert!(oauth.1.load("u-owner").await.unwrap().is_none());
}

#[tokio::test]
async fn expired_dormant_cleanup_uses_a_fresh_token_for_owned_subscriptions() {
    use axum::{
        Json, Router,
        routing::{delete, post},
    };
    use std::sync::atomic::{AtomicBool, Ordering};
    let removed = Arc::new(AtomicBool::new(false));
    let observed = removed.clone();
    let routes = Router::new()
        .route("/oauth/token",post(||async {
            Json(serde_json::json!({"access_token":"new-fixture","refresh_token":"new-refresh","expires_in":3600}))
        }))
        .route("/public/v1/events/subscriptions", delete(move |headers:HeaderMap, uri:axum::http::Uri| async move {
            observed.store(headers[AUTHORIZATION]=="Bearer new-fixture" && uri.query()==Some("id=sub0"), Ordering::SeqCst);
            Code::NO_CONTENT
        }))
        .route("/oauth/revoke",post(||async {Code::OK}));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let config = Config {
        client_id: "app".into(),
        secret: "fixture".into(),
        callback: String::new(),
        http: reqwest::Client::builder().no_proxy().build().unwrap(),
        fixture: Some(format!("http://{}", listener.local_addr().unwrap())),
    };
    let server = tokio::spawn(async move { axum::serve(listener, routes).await.unwrap() });
    saved_token().cleanup_dormant(&config).await;
    assert!(removed.load(Ordering::SeqCst));
    server.abort();
}
