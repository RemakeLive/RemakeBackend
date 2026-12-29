use super::*;
use axum::http::HeaderMap;

#[derive(Deserialize)]
pub struct Config {
    #[serde(flatten)]
    pub profile: Profile,
    #[serde(default)]
    pub port: u16,
    #[serde(default)]
    pub publishers: BTreeMap<String, String>,
    pub catalog_sha256: Option<String>,
    #[serde(default)]
    pub web_origins: Vec<String>,
    #[serde(default)]
    pub web_dev: bool,
    pub live_relay_origin: Option<String>,
}

#[derive(Clone, Default)]
pub struct WebPolicy {
    origins: Vec<String>,
    dev: bool,
}

#[derive(Clone)]
pub struct Gate {
    pub host: String,
    pub public: bool,
    pub web: WebPolicy,
}

pub const DEFAULT_LIVE_RELAY: &str = "https://live.remakelive.stream";

fn loopback_host(host: &str) -> bool {
    matches!(host, "localhost" | "127.0.0.1" | "[::1]")
}

pub fn canonical_origin(value: &str) -> bool {
    let (scheme, rest) = if let Some(rest) = value.strip_prefix("https://") {
        ("https", rest)
    } else if let Some(rest) = value.strip_prefix("http://") {
        ("http", rest)
    } else {
        return false;
    };
    if rest.is_empty()
        || rest.contains('/')
        || rest.contains('?')
        || rest.contains('#')
        || rest.contains('@')
        || rest.contains('\\')
    {
        return false;
    }
    let (host, port) = if let Some(inner) = rest.strip_prefix('[') {
        let Some((host, tail)) = inner.split_once(']') else {
            return false;
        };
        let port = if tail.is_empty() {
            None
        } else {
            tail.strip_prefix(':')
        };
        (format!("[{host}]"), port)
    } else if let Some((host, port)) = rest.rsplit_once(':') {
        if host.contains(':') {
            return false;
        }
        (host.to_owned(), Some(port))
    } else {
        (rest.to_owned(), None)
    };
    if host.is_empty()
        || host.starts_with('.')
        || host.ends_with('.')
        || !host
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'[' | b']' | b':'))
    {
        return false;
    }
    if let Some(port) = port
        && (port.is_empty()
            || !port.bytes().all(|b| b.is_ascii_digit())
            || port.parse::<u16>().ok().is_none_or(|p| p == 0)
            || (scheme == "https" && port == "443")
            || (scheme == "http" && port == "80"))
    {
        return false;
    }
    scheme == "https" || loopback_host(&host)
}

fn origin_from_referer(referer: &str) -> Option<String> {
    let (scheme, rest) = referer.split_once("://")?;
    let host = rest.split(['/', '?', '#']).next()?;
    Some(format!("{scheme}://{host}"))
}

impl WebPolicy {
    pub fn from_config(config: &Config) -> ResultBox<Self> {
        let mut origins = config.web_origins.clone();
        if let Ok(extra) = std::env::var("REMAKE_WEB_ORIGINS") {
            origins.extend(
                extra
                    .split(',')
                    .map(str::trim)
                    .filter(|value| !value.is_empty())
                    .map(str::to_owned),
            );
        }
        let dev = config.web_dev
            || matches!(
                std::env::var("REMAKE_WEB_DEV").ok().as_deref(),
                Some("1" | "true" | "TRUE")
            );
        origins.sort();
        origins.dedup();
        if origins.iter().any(|origin| !canonical_origin(origin)) {
            return Err("invalid web origin".into());
        }
        if !dev
            && origins
                .iter()
                .any(|origin| origin.starts_with("http://") && !origin.starts_with("https://"))
        {
            return Err("loopback web origins require web_dev".into());
        }
        Ok(Self { origins, dev })
    }

    pub fn allows(&self, origin: &str) -> bool {
        if !canonical_origin(origin) {
            return false;
        }
        if self.origins.iter().any(|allowed| allowed == origin) {
            return true;
        }
        self.dev
            && origin.split_once("://").is_some_and(|(_, rest)| {
                let host = rest.split(':').next().unwrap_or(rest);
                loopback_host(host) || rest.starts_with("[::1]")
            })
    }
}

pub fn live_relay_origin(config: &Config) -> ResultBox<String> {
    let origin = std::env::var("REMAKE_LIVE_RELAY_ORIGIN")
        .ok()
        .filter(|value| !value.is_empty())
        .or_else(|| config.live_relay_origin.clone())
        .unwrap_or_else(|| DEFAULT_LIVE_RELAY.into());
    if !canonical_origin(&origin) || !origin.starts_with("https://") {
        return Err("invalid live relay origin".into());
    }
    Ok(origin)
}

fn browser_request(headers: &HeaderMap) -> bool {
    headers.keys().any(|k| {
        matches!(k.as_str(), "cookie" | "origin" | "referer")
            || k.as_str().starts_with("sec-fetch-")
    })
}

fn overlay_public(path: &str) -> bool {
    path.starts_with("/overlay/") || path.starts_with("/v1/overlay-access/")
}

fn apply_cors(response: &mut Response, origin: &str) {
    let headers = response.headers_mut();
    if let (Ok(origin), Ok(methods), Ok(allow), Ok(expose)) = (
        origin.parse(),
        "GET,PUT,POST,DELETE,OPTIONS".parse(),
        "authorization,content-type,last-event-id".parse(),
        "cache-control".parse(),
    ) {
        headers.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, origin);
        headers.insert(
            header::ACCESS_CONTROL_ALLOW_CREDENTIALS,
            header::HeaderValue::from_static("true"),
        );
        headers.insert(header::ACCESS_CONTROL_ALLOW_METHODS, methods);
        headers.insert(header::ACCESS_CONTROL_ALLOW_HEADERS, allow);
        headers.insert(header::ACCESS_CONTROL_EXPOSE_HEADERS, expose);
        headers.insert(
            header::ACCESS_CONTROL_MAX_AGE,
            header::HeaderValue::from_static("600"),
        );
        headers.insert(header::VARY, header::HeaderValue::from_static("Origin"));
    }
}

#[derive(Deserialize)]
#[serde(untagged, deny_unknown_fields)]
pub enum Profile {
    Private {
        mode: LocalMode,
        recovery_key: String,
    },
    #[cfg(feature = "hosted")]
    Hosted(Hosting),
    Automation {
        accounts: Vec<Account>,
    },
}
#[derive(Deserialize)]
pub enum LocalMode {
    #[serde(rename = "local")]
    Local,
}
#[cfg(feature = "hosted")]
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Hosting {
    #[serde(rename = "mode")]
    _mode: HostedMode,
    pub secret: String,
    pub recovery_key: String,
    pub public_origin: Option<String>,
    #[serde(default)]
    pub allow_registration: bool,
    #[serde(default)]
    pub membership: Box<plan::Policy>,
    #[serde(default)]
    pub allow_tiktok_live: bool,
    pub kick: Option<Box<kick::Settings>>,
    pub google_client_id: Option<String>,
    pub email: Option<Box<hosted::EmailConfig>>,
    #[serde(default, deserialize_with = "non_null_remote")]
    pub remote: Option<remote::Remote>,
}
#[cfg(feature = "hosted")]
fn non_null_remote<'de, D: serde::Deserializer<'de>>(
    d: D,
) -> Result<Option<remote::Remote>, D::Error> {
    remote::Remote::deserialize(d).map(Some)
}
#[cfg(feature = "hosted")]
#[derive(Deserialize)]
enum HostedMode {
    #[serde(rename = "hosted")]
    Hosted,
}

pub enum Identity {
    Local(Arc<Account>),
    Automation(Store),
    #[cfg(feature = "hosted")]
    Hosted(Arc<hosted::Hosted>),
}
impl Config {
    pub fn binding(&self) -> ResultBox<String> {
        match &self.profile {
            Profile::Private {
                mode: LocalMode::Local,
                recovery_key,
            } if catalog::hash(recovery_key) => {
                Ok(format!("local:{}", checksum(recovery_key.as_bytes())))
            }
            Profile::Automation { .. } => Ok("automation".into()),
            #[cfg(feature = "hosted")]
            Profile::Hosted(h)
                if catalog::hash(&h.secret)
                    && catalog::hash(&h.recovery_key)
                    && h.secret != h.recovery_key =>
            {
                h.membership.validate()?;
                if let Some(email) = &h.email {
                    email.validate(h)?;
                }
                if let Some(remote) = &h.remote {
                    remote.validate()?;
                    if remote.token == h.secret || remote.token == h.recovery_key {
                        return Err("independent credentials required".into());
                    }
                }
                let origin = h.public_origin.as_deref().unwrap_or_default();
                if h.public_origin.is_some() {
                    let parsed = url::Url::parse(origin)?;
                    if self.port == 0
                        || parsed.scheme() != "https"
                        || parsed.domain().is_none()
                        || parsed.origin().ascii_serialization() != origin
                    {
                        return Err(
                            "expected canonical HTTPS origin and fixed loopback port".into()
                        );
                    }
                }
                Ok(format!(
                    "hosted:{}",
                    checksum(format!("{}:{}:{}", h.secret, h.recovery_key, origin).as_bytes())
                ))
            }
            _ => Err("invalid configuration".into()),
        }
    }
    pub fn public_host(&self) -> Option<String> {
        #[cfg(feature = "hosted")]
        if let Profile::Hosted(h) = &self.profile {
            return h.public_origin.as_ref().map(|s| s[8..].to_owned());
        }
        None
    }
}

pub fn bearer(headers: &HeaderMap) -> Result<&str, Code> {
    if headers.get_all(header::AUTHORIZATION).iter().count() != 1 {
        return Err(Code::UNAUTHORIZED);
    }
    headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.strip_prefix("Bearer "))
        .filter(|s| !s.is_empty() && s.bytes().all(|b| b.is_ascii_graphic()))
        .ok_or(Code::UNAUTHORIZED)
}
impl Identity {
    pub async fn account(
        &self,
        headers: &HeaderMap,
    ) -> Result<(Arc<Account>, relay::ReplayLimit), Code> {
        let account = match self {
            Self::Local(a) if !headers.contains_key(header::AUTHORIZATION) => a.clone(),
            Self::Local(_) => return Err(Code::UNAUTHORIZED),
            Self::Automation(store) => store
                .authenticate(bearer(headers)?)
                .ok_or(Code::UNAUTHORIZED)?,
            #[cfg(feature = "hosted")]
            Self::Hosted(h) => {
                let (account, _, grant) = h.resolve(headers).await?;
                return Ok((account, grant.history()));
            }
        };
        Ok((account, relay::ReplayLimit::FREE))
    }

    pub fn overlay_account(&self, owner: &str) -> Option<Arc<Account>> {
        match self {
            Self::Local(account) if account.owner == owner => Some(account.clone()),
            Self::Automation(store) => store.by_owner(owner),
            #[cfg(feature = "hosted")]
            Self::Hosted(hosted) if catalog::component(owner) => {
                Some(Account::bound(owner.to_owned(), hosted.recovery()))
            }
            _ => None,
        }
    }
}
pub async fn boundary(State(gate): State<Gate>, req: Request, next: Next) -> Response {
    use axum::response::IntoResponse;
    let headers = req.headers();
    let origin = headers
        .get(header::ORIGIN)
        .and_then(|value| value.to_str().ok())
        .map(str::to_owned);
    let referer_ok = headers.get(header::REFERER).is_none_or(|value| {
        value
            .to_str()
            .ok()
            .and_then(origin_from_referer)
            .is_some_and(|referer| {
                gate.web.allows(&referer)
                    || overlay_public(req.uri().path())
                        && referer
                            .split_once("://")
                            .is_some_and(|(_, host)| host == gate.host)
            })
    });
    let browser = browser_request(headers);
    // OAuth redirects are top-level navigations without an Origin header.
    // Only the inert callback page may bypass browser API origin checks.
    let kick_redirect = req.method() == axum::http::Method::GET
        && req.uri().path() == "/v1/live/kick/callback"
        && !headers.contains_key(header::AUTHORIZATION)
        && !headers.contains_key(header::ORIGIN);
    let overlay = overlay_public(req.uri().path());
    let origin_ok = origin.as_deref().is_some_and(|value| {
        gate.web.allows(value)
            || overlay
                && value
                    .split_once("://")
                    .is_some_and(|(_, host)| host == gate.host)
    });
    let blocked = headers.get_all(header::HOST).iter().count() != 1
        || headers
            .get(header::HOST)
            .is_none_or(|h| h != gate.host.as_str())
        || (gate.public
            && (headers.get_all("x-forwarded-proto").iter().count() != 1
                || headers
                    .get("x-forwarded-proto")
                    .is_none_or(|p| p != "https")))
        || headers.keys().any(|k| {
            !gate.public && (k.as_str() == "forwarded" || k.as_str().starts_with("x-forwarded-"))
        })
        || (browser
            && !kick_redirect
            && !overlay
            && (origin.is_none()
                || !origin_ok
                || !referer_ok
                || headers.get_all(header::ORIGIN).iter().count() != 1))
        || (browser && overlay && origin.is_some() && !origin_ok);
    let mut response = if blocked {
        Code::FORBIDDEN.into_response()
    } else if req.method() == axum::http::Method::OPTIONS {
        Code::NO_CONTENT.into_response()
    } else {
        next.run(req).await
    };
    let policy = match response.headers().get(header::CONTENT_TYPE) {
        Some(value) if value == "application/x-ndjson" => "no-store, no-transform",
        _ => "no-store",
    };
    response.headers_mut().insert(
        header::CACHE_CONTROL,
        header::HeaderValue::from_static(policy),
    );
    if let Some(origin) = origin.filter(|value| {
        gate.web.allows(value)
            || overlay
                && value
                    .split_once("://")
                    .is_some_and(|(_, host)| host == gate.host)
    }) {
        apply_cors(&mut response, &origin);
    }
    response
}
