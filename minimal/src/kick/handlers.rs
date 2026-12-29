//! Hosted Studio OAuth routes. The redirect never exchanges credentials itself.
use super::{Code, Relay, enabled};
use crate::{hosted::Hosted, live::authenticated};
use axum::{
    Json, Router,
    extract::{Request, State},
    http::header,
    response::{Html, IntoResponse, Response},
    routing::{get, post},
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::sync::Arc;

pub(super) fn routes() -> Router<Arc<Hosted>> {
    Router::new()
        .route(
            "/v1/live/kick/authorize",
            get(status).post(start).delete(revoke),
        )
        .route("/v1/live/kick/finish", post(finish))
        .route("/v1/live/kick/callback", get(callback))
}

fn configured(host: &Hosted) -> Result<&Relay, Code> {
    let relay = enabled(host)?;
    if relay.config.callback.is_empty() {
        return Err(Code::NOT_FOUND);
    }
    Ok(relay)
}

async fn owner(host: &Hosted, request: Request) -> Result<String, Code> {
    if request.uri().query().is_some() || request.headers().contains_key(header::COOKIE) {
        return Err(Code::BAD_REQUEST);
    }
    Ok(host.resolve(request.headers()).await?.0.owner.clone())
}

async fn status(State(host): State<Arc<Hosted>>, request: Request) -> Result<Json<Value>, Code> {
    let relay = configured(&host)?;
    let owner = owner(&host, request).await?;
    relay.oauth.restore(&relay.config, &owner).await?;
    Ok(Json(json!({"uniqueId":relay.oauth.channel(&owner).await})))
}

async fn revoke(State(host): State<Arc<Hosted>>, request: Request) -> Result<Code, Code> {
    let relay = configured(&host)?;
    let owner = owner(&host, request).await?;
    relay.revoke(&owner).await?;
    Ok(Code::NO_CONTENT)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Begin {}

async fn start(State(host): State<Arc<Hosted>>, request: Request) -> Result<Json<Value>, Code> {
    let relay = configured(&host)?;
    let (owner, headers, _) = authenticated::<Begin>(&host, request).await?;
    relay.oauth.restore(&relay.config, &owner).await?;
    let url = relay.oauth.start(&relay.config, &owner, headers).await?;
    Ok(Json(json!({"url":url})))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Completion {
    code: String,
    state: String,
}

async fn finish(State(host): State<Arc<Hosted>>, request: Request) -> Result<Json<Value>, Code> {
    let relay = configured(&host)?;
    let (owner, headers, input) = authenticated::<Completion>(&host, request).await?;
    let channel = relay
        .oauth
        .finish(&relay.config, &headers, &input.code, &input.state)
        .await
        // Only a rejected Studio session should sign the workspace out.
        .map_err(|code| {
            if code == Code::UNAUTHORIZED {
                Code::FORBIDDEN
            } else {
                code
            }
        })?;
    // The bearer may have expired or been revoked during the upstream exchange.
    match host.resolve(&headers).await {
        Ok((account, ..)) if account.owner == owner => Ok(Json(json!({"uniqueId":channel}))),
        result => {
            relay.revoke(&owner).await?;
            Err(result.err().unwrap_or(Code::UNAUTHORIZED))
        }
    }
}

async fn callback(State(host): State<Arc<Hosted>>) -> Result<Response, Code> {
    configured(&host)?;
    Ok(callback_page())
}

fn callback_page() -> Response {
    // Only a random per-response CSP nonce is interpolated, never query data.
    let nonce = uuid::Uuid::new_v4().simple().to_string();
    let policy = format!(
        "default-src 'none'; script-src 'nonce-{nonce}'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"
    );
    let html = format!(
        r#"<!doctype html><meta charset="utf-8"><title>Kick · RemakeLive Studio</title>
<script nonce="{nonce}">{SCRIPT}</script>
<p>Return to RemakeLive Studio to finish connecting Kick.</p>"#
    );
    (
        [
            (header::CONTENT_SECURITY_POLICY, policy.as_str()),
            (header::REFERRER_POLICY, "no-referrer"),
            (header::CACHE_CONTROL, "no-store"),
            (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
        ],
        Html(html),
    )
        .into_response()
}

const SCRIPT: &str = r#"
const q = new URLSearchParams(location.search);
history.replaceState(null, '', location.pathname);
if (window.opener && q.getAll('state').length === 1) {
    const code = !q.has('error') && q.getAll('code').length === 1 ? q.get('code') : null;
    window.opener.postMessage({type:'kick-oauth', code, state:q.get('state')}, 'https://remakelive.stream');
}
"#;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn popup_cannot_load_other_resources_or_reuse_a_script_nonce() {
        let page = callback_page();
        let headers = page.headers();
        let policy = headers[header::CONTENT_SECURITY_POLICY].to_str().unwrap();
        assert!(policy.contains("default-src 'none'"));
        assert!(policy.contains("frame-ancestors 'none'"));
        assert!(policy.contains("script-src 'nonce-"));
        assert_ne!(
            policy,
            callback_page().headers()[header::CONTENT_SECURITY_POLICY]
                .to_str()
                .unwrap()
        );
        assert_eq!(headers[header::REFERRER_POLICY], "no-referrer");
        assert_eq!(headers[header::CACHE_CONTROL], "no-store");
    }

    #[test]
    fn authorization_cannot_select_a_channel_or_another_redirect() {
        assert!(serde_json::from_str::<Begin>("{}").is_ok());
        assert!(
            serde_json::from_str::<Begin>(r#"{"redirect_uri":"https://example.org"}"#).is_err()
        );
        assert!(
            serde_json::from_str::<Completion>(r#"{"code":"c","state":"s","uniqueId":"other"}"#)
                .is_err()
        );
    }
}
