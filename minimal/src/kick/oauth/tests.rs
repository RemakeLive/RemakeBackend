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
    let (first, _) = begin(&mut registry, "owner");
    let (second, _) = begin(&mut registry, "owner");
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
    let (expired, _) = begin(&mut registry, "owner");
    registry.pending.get_mut(&expired).unwrap().expires = Instant::now();
    assert!(
        registry
            .consume(&expired, binding("original"), oneshot::channel().0)
            .is_err()
    );
    let (state, challenge) = begin(&mut registry, "owner");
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
    let oauth = OAuth::default();
    let (stop, stopped) = oneshot::channel();
    {
        let mut registry = oauth.0.lock().await;
        let (state, _) = begin(&mut registry, "owner");
        registry.consume(&state, binding("original"), stop).unwrap();
        registry.claim("owner", 42).unwrap();
        registry.slots.get_mut("owner").unwrap().active = Some((
            Instant::now() + STATE_TTL,
            Grant {
                channel: "studio".into(),
                broadcaster: 42,
                subscriptions: HashMap::new(),
            },
        ));
    }
    assert!(oauth.grant("other", "studio").await.is_none());
    assert!(oauth.grant("owner", "other").await.is_none());
    assert!(oauth.grant("owner", "studio").await.is_some());
    oauth.revoke("owner").await;
    assert!(stopped.await.is_err());
    assert!(oauth.channel("owner").await.is_none());
    assert!(oauth.grant("owner", "studio").await.is_none());
    assert_eq!(oauth.0.lock().await.claim("other", 42), Err(Code::CONFLICT));
}
