//! One public read-only directory per process. Listing a channel never grants
//! chat access or creates a subscription.
use super::{Code, Config, enabled, slug};
use axum::{Json, extract::State};
use reqwest::{RequestBuilder, Response};
use serde_json::{Value, json};
use std::{collections::HashSet, sync::Arc, time::Duration};
use tokio::{sync::Mutex, time::Instant};
use url::form_urlencoded::Serializer;

const INVALID: Code = Code::BAD_GATEWAY;
const LIMIT: usize = 256 * 1024;
const TOKEN: &str = "https://id.kick.com/oauth/token";
const STREAMS: &str = "https://api.kick.com/public/v2/livestreams?limit=25";

// Discard upstream diagnostics. They may contain credentials or private data.
pub(super) async fn read_json(mut response: Response) -> Result<Value, Code> {
    if response.status() == Code::TOO_MANY_REQUESTS {
        return Err(Code::TOO_MANY_REQUESTS);
    }
    if !response.status().is_success()
        || response
            .content_length()
            .is_some_and(|len| len > LIMIT as u64)
    {
        return Err(INVALID);
    }
    let mut data = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| INVALID)? {
        if chunk.len() > LIMIT - data.len() {
            return Err(INVALID);
        }
        data.extend_from_slice(&chunk);
    }
    serde_json::from_slice(&data).map_err(|_| INVALID)
}

struct Token {
    access: String,
    expires: Instant,
}

impl Token {
    fn parse(start: Instant, body: Value) -> Result<Self, Code> {
        let access = body["access_token"]
            .as_str()
            .filter(|s| (1..=8192).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_graphic()))
            .ok_or(INVALID)?;
        let seconds = body["expires_in"]
            .as_u64()
            .or_else(|| body["expires_in"].as_str()?.parse().ok())
            .ok_or(INVALID)?;
        let expires = start + Duration::from_secs(seconds.min(86400 * 365).saturating_sub(30));
        if expires <= Instant::now() {
            return Err(INVALID);
        }
        Ok(Self {
            access: access.into(),
            expires,
        })
    }
}

fn directory(data: Value) -> Result<Value, Code> {
    let rows = data["data"]
        .as_array()
        .filter(|r| r.len() <= 25)
        .ok_or(INVALID)?;
    let mut seen = HashSet::new();
    let mut channels = Vec::new();
    for row in rows {
        let Some(id) = row["channel"]["slug"].as_str().map(str::to_ascii_lowercase) else {
            continue;
        };
        let Some(count) = row["viewer_count"]
            .as_u64()
            .filter(|n| *n <= u32::MAX as u64)
        else {
            continue;
        };
        if !slug(&id) || !seen.insert(id.clone()) {
            continue;
        }
        let nickname = row["broadcaster_user"]["username"]
            .as_str()
            .filter(|s| !s.trim().is_empty() && s.len() <= 128 && !s.chars().any(char::is_control))
            .unwrap_or(&id);
        channels.push(json!({"uniqueId":id,"nickname":nickname,"viewerCount":count}));
    }
    Ok(json!({"channels":channels}))
}

#[derive(Default)]
struct Cache {
    page: Option<(Instant, Result<Value, Code>)>,
    token: Option<Token>,
}

#[derive(Default)]
pub(super) struct Directory(Mutex<Cache>);

impl Directory {
    async fn get<F: Future<Output = Result<Response, Code>>>(
        &self,
        config: &Config,
        send: impl FnMut(RequestBuilder) -> F,
    ) -> Result<Value, Code> {
        // Keep a bounded number of in-flight requests even on a cold cache.
        let mut cache = self.0.try_lock().map_err(|_| Code::SERVICE_UNAVAILABLE)?;
        if let Some((until, result)) = &cache.page
            && *until > Instant::now()
        {
            return result.clone();
        }
        // A disconnect mid-refresh should also leave a backoff in place.
        cache.page = Some((
            Instant::now() + Duration::from_secs(10),
            Err(Code::SERVICE_UNAVAILABLE),
        ));
        let result = cache.refresh(config, send).await;
        let ttl = match result {
            Ok(_) => 30,
            Err(Code::TOO_MANY_REQUESTS) => 60,
            Err(_) => 10,
        };
        cache.page = Some((Instant::now() + Duration::from_secs(ttl), result.clone()));
        result
    }
}

impl Cache {
    async fn refresh<F: Future<Output = Result<Response, Code>>>(
        &mut self,
        config: &Config,
        mut send: impl FnMut(RequestBuilder) -> F,
    ) -> Result<Value, Code> {
        for _ in 0..2 {
            let start = Instant::now();
            let token = match &self.token {
                Some(token) if token.expires > start => token,
                _ => {
                    let form = Serializer::new(String::new())
                        .append_pair("grant_type", "client_credentials")
                        .append_pair("client_id", &config.client_id)
                        .append_pair("client_secret", &config.secret)
                        .finish();
                    let request = config
                        .http
                        .post(TOKEN)
                        .header("Content-Type", "application/x-www-form-urlencoded")
                        .body(form);
                    let data = read_json(send(request).await?).await?;
                    self.token.insert(Token::parse(start, data)?)
                }
            };
            let response = send(config.http.get(STREAMS).bearer_auth(&token.access)).await?;
            if response.status() != Code::UNAUTHORIZED {
                return directory(read_json(response).await?);
            }
            self.token = None;
        }
        Err(INVALID)
    }
}

pub(super) async fn feed(
    State(host): State<Arc<crate::hosted::Hosted>>,
) -> Result<Json<Value>, Code> {
    let relay = enabled(&host)?;
    relay
        .api
        .get(&relay.config, |request| async move {
            request.send().await.map_err(|_| INVALID)
        })
        .await
        .map(Json)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn config() -> Config {
        Config {
            http: reqwest::Client::new(),
            client_id: "example".into(),
            secret: "fictional & encoded".into(),
            callback: String::new(),
            fixture: None,
        }
    }

    fn response(status: u16, data: Value) -> Response {
        axum::http::Response::builder()
            .status(status)
            .body(data.to_string())
            .unwrap()
            .into()
    }

    #[tokio::test]
    async fn rejects_oversized_json_and_never_passes_through_error_bodies() {
        let oversized = json!({"data":"x".repeat(LIMIT)});
        assert_eq!(read_json(response(200, oversized)).await, Err(INVALID));
        assert_eq!(
            read_json(response(302, json!({"data":[]}))).await,
            Err(INVALID)
        );
        assert_eq!(
            read_json(response(429, json!({}))).await,
            Err(Code::TOO_MANY_REQUESTS)
        );
    }

    #[test]
    fn only_bounded_unique_public_fields_leave_the_directory() {
        let row = json!({"channel":{"slug":"Sample_1"}, "viewer_count":10,
            "broadcaster_user":{"username":"Display","id":1},"title":"unused"});
        let page = directory(json!({"data":[row,row,
            {"channel":{"slug":"bad/slug"},"viewer_count":0},
            {"channel":{"slug":"other"},"viewer_count":-1}
        ]}))
        .unwrap();
        assert_eq!(
            page,
            json!({"channels":[{"uniqueId":"sample_1","nickname":"Display","viewerCount":10}]})
        );
        assert_eq!(directory(json!({"data":vec![row;26]})), Err(INVALID));
    }

    #[tokio::test]
    async fn caches_page_and_reuses_token_until_expiry() {
        let config = config();
        let api = Directory::default();
        let mut calls = Vec::new();
        let mut send = |request: RequestBuilder| {
            let request = request.build().unwrap();
            let url = request.url().as_str();
            calls.push(url.to_owned());
            let data = if url == TOKEN {
                assert!(request.headers().get("authorization").is_none());
                assert_eq!(request.body().unwrap().as_bytes().unwrap(),
                    b"grant_type=client_credentials&client_id=example&client_secret=fictional+%26+encoded");
                json!({"access_token":"fixture","expires_in":"3600"})
            } else {
                assert_eq!(request.headers()["authorization"], "Bearer fixture");
                json!({"data":[]})
            };
            std::future::ready(Ok(response(200, data)))
        };
        for _ in 0..2 {
            api.get(&config, &mut send).await.unwrap();
        }
        api.0.lock().await.page = None;
        api.get(&config, &mut send).await.unwrap();
        {
            let mut cache = api.0.lock().await;
            cache.page = None;
            cache.token.as_mut().unwrap().expires = Instant::now();
        }
        api.get(&config, send).await.unwrap();
        assert_eq!(calls, [TOKEN, STREAMS, STREAMS, TOKEN, STREAMS]);
    }

    #[tokio::test]
    async fn retries_unauthorized_once_then_backs_off_without_another_request() {
        let config = config();
        let api = Directory::default();
        let mut calls = Vec::new();
        let mut send = |request: RequestBuilder| {
            let request = request.build().unwrap();
            let url = request.url().as_str();
            calls.push(url.to_owned());
            std::future::ready(Ok(if url == TOKEN {
                response(200, json!({"access_token":"fixture","expires_in":3600}))
            } else {
                response(401, json!({}))
            }))
        };
        for _ in 0..2 {
            assert_eq!(api.get(&config, &mut send).await, Err(INVALID));
        }
        assert_eq!(calls, [TOKEN, STREAMS, TOKEN, STREAMS]);
        assert!(api.0.lock().await.token.is_none());
    }
}
