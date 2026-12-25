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
    pub async fn account(&self, headers: &HeaderMap) -> Result<Arc<Account>, Code> {
        match self {
            Self::Local(a) if !headers.contains_key(header::AUTHORIZATION) => Ok(a.clone()),
            Self::Local(_) => Err(Code::UNAUTHORIZED),
            Self::Automation(store) => store
                .authenticate(bearer(headers)?)
                .ok_or(Code::UNAUTHORIZED),
            #[cfg(feature = "hosted")]
            Self::Hosted(h) => Ok(h.resolve(headers).await?.0),
        }
    }
}
pub async fn boundary(
    State((host, public)): State<(String, bool)>,
    req: Request,
    next: Next,
) -> Response {
    use axum::response::IntoResponse;
    let headers = req.headers();
    let blocked = headers.get_all(header::HOST).iter().count() != 1
        || headers.get(header::HOST).is_none_or(|h| h != host.as_str())
        || (public
            && (headers.get_all("x-forwarded-proto").iter().count() != 1
                || headers
                    .get("x-forwarded-proto")
                    .is_none_or(|p| p != "https")))
        || headers.keys().any(|k| {
            matches!(k.as_str(), "cookie" | "origin" | "referer")
                || k.as_str().starts_with("sec-fetch-")
                || (!public
                    && (k.as_str() == "forwarded" || k.as_str().starts_with("x-forwarded-")))
        });
    let mut response = if blocked {
        Code::FORBIDDEN.into_response()
    } else {
        next.run(req).await
    };
    response.headers_mut().insert(
        header::CACHE_CONTROL,
        header::HeaderValue::from_static("no-store"),
    );
    response
}
