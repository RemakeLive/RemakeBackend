//! The remote store has no SQLite file header. Bind and version the instance
//! row in the same transaction as its tables. Only the hosted CLI can opt in.
use crate::{ResultBox, checksum, storage::Db};
use libsql::{Connection, TransactionBehavior};
use serde::Deserialize;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Remote {
    #[serde(deserialize_with = "endpoint")]
    pub url: String,
    pub token: String,
}

fn endpoint<'de, D: serde::Deserializer<'de>>(d: D) -> Result<String, D::Error> {
    let value = String::deserialize(d)?;
    if let Some(host) = value.strip_prefix("libsql://") {
        if !host.ends_with(".turso.io") {
            return Err(serde::de::Error::custom("expected managed endpoint"));
        }
        return Ok(format!("https://{host}"));
    }
    Ok(value)
}

impl Remote {
    pub fn validate(&self) -> ResultBox<()> {
        let url = url::Url::parse(&self.url)?;
        let trusted = match url.host() {
            Some(url::Host::Domain(name)) if url.port().is_none() => {
                // Restrict regional routing to the provisioned Turso region.
                name.strip_suffix(".aws-us-east-2.turso.io")
                    .or_else(|| name.strip_suffix(".turso.io"))
                    .is_some_and(|label| {
                        (1..=63).contains(&label.len())
                            && !label.starts_with('-')
                            && !label.ends_with('-')
                            && label
                                .bytes()
                                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
                    })
            }
            Some(url::Host::Ipv4(ip)) => {
                ip == std::net::Ipv4Addr::LOCALHOST && url.port().is_some_and(|p| p > 0)
            }
            _ => false,
        };
        if !trusted
            || url.scheme() != "https"
            || url.origin().ascii_serialization() != self.url
            || !(32..=8192).contains(&self.token.len())
            || !self.token.bytes().all(|b| b.is_ascii_graphic())
        {
            return Err("invalid remote settings".into());
        }
        Ok(())
    }

    pub async fn connect(&self) -> ResultBox<Db> {
        self.validate()?;
        let database = libsql::Builder::new_remote(self.url.clone(), self.token.clone())
            .build()
            .await?;
        Ok(Db::new(database.connect()?).0)
    }

    // The transport credential may rotate without changing account identity.
    pub fn binding(&self, profile: &str) -> String {
        checksum(format!("minimal-cloud/remote/v1\0{}\0{profile}", self.url).as_bytes())
    }
}

const V3: &str = "libsql-remote-v3";
const V4: &str = "libsql-remote-v4";
const V5: &str = "libsql-remote-v5";
const V6: &str = "libsql-remote-v6";

pub async fn version(conn: &Connection, binding: &str) -> ResultBox<u32> {
    let mut rows = conn
        .query("SELECT binding,engine FROM instance WHERE singleton=1", ())
        .await?;
    let row = rows.next().await?.ok_or("uninitialized remote")?;
    if row.get::<String>(0)? != binding {
        return Err("remote profile mismatch".into());
    }
    match row.get::<String>(1)?.as_str() {
        V3 => Ok(3),
        V4 => Ok(4),
        V5 => Ok(5),
        V6 => Ok(6),
        _ => Err("unknown remote version".into()),
    }
}

async fn tables(conn: &Connection, migration: &'static str) -> ResultBox<()> {
    // Only these reviewed, semicolon-delimited table definitions are shared.
    for sql in migration.split(';').map(str::trim) {
        match sql {
            ""
            | "BEGIN IMMEDIATE"
            | "COMMIT"
            | "PRAGMA application_id=0x4D434C44"
            | "PRAGMA user_version=3"
            | "PRAGMA user_version=4"
            | "PRAGMA user_version=5"
            | "PRAGMA user_version=6" => {}
            _ if sql.starts_with("CREATE TABLE ") || sql.starts_with("CREATE INDEX ") => {
                conn.execute(sql, ()).await?;
            }
            _ => return Err("unreviewed remote migration".into()),
        }
    }
    Ok(())
}

pub async fn migrate(db: &Db, binding: &str, init: bool) -> ResultBox<()> {
    let tx = db
        .conn()
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .await?;
    let result: ResultBox<()> = async {
        if init {
            if tx
                .query("SELECT 1 FROM sqlite_schema LIMIT 1", ())
                .await?
                .next()
                .await?
                .is_some()
            {
                return Err("remote initialization requires an empty database".into());
            }
            tables(&tx, include_str!("../migrations/003.sql")).await?;
            tx.execute(
                "INSERT INTO instance(singleton,binding,engine) VALUES(1,?,?)",
                (binding, V3),
            )
            .await?;
        } else {
            match version(&tx, binding).await? {
                3 => {
                    tables(&tx, include_str!("../migrations/004.sql")).await?;
                    tables(&tx, include_str!("../migrations/005.sql")).await?;
                    tables(&tx, include_str!("../migrations/006.sql")).await?;
                    if tx
                        .execute(
                            "UPDATE instance SET engine=? WHERE singleton=1 AND binding=? AND engine=?",
                            (V6, binding, V3),
                        )
                        .await?
                        != 1
                    {
                        return Err("remote binding changed".into());
                    }
                }
                4 => {
                    tables(&tx, include_str!("../migrations/005.sql")).await?;
                    tables(&tx, include_str!("../migrations/006.sql")).await?;
                    if tx
                        .execute(
                            "UPDATE instance SET engine=? WHERE singleton=1 AND binding=? AND engine=?",
                            (V6, binding, V4),
                        )
                        .await?
                        != 1
                    {
                        return Err("remote binding changed".into());
                    }
                }
                5 => {
                    tables(&tx, include_str!("../migrations/006.sql")).await?;
                    if tx
                        .execute(
                            "UPDATE instance SET engine=? WHERE singleton=1 AND binding=? AND engine=?",
                            (V6, binding, V5),
                        )
                        .await?
                        != 1
                    {
                        return Err("remote binding changed".into());
                    }
                }
                _ => return Err("migration state changed".into()),
            }
        }
        Ok(())
    }
    .await;
    if let Err(e) = result {
        tx.rollback().await?;
        return Err(e);
    }
    tx.commit().await?;
    Ok(())
}

// Catch an operator switching the database behind a running service. The
// configured database and its routing remain part of the trust boundary.
pub async fn guard(
    axum::extract::State((db, key)): axum::extract::State<(
        std::sync::Arc<tokio::sync::Mutex<Db>>,
        String,
    )>,
    request: axum::extract::Request,
    next: axum::middleware::Next,
) -> Result<axum::response::Response, axum::http::StatusCode> {
    let current = {
        let db = db.lock().await;
        version(db.conn(), &key).await.ok()
    };
    if current != Some(6) {
        return Err(axum::http::StatusCode::SERVICE_UNAVAILABLE);
    }
    Ok(next.run(request).await)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn managed_scheme_always_uses_https() {
        let r: Remote = serde_json::from_value(
            serde_json::json!({"url":"libsql://workspace-org.turso.io","token":"x".repeat(50)}),
        )
        .unwrap();
        assert_eq!(r.url, "https://workspace-org.turso.io");
        r.validate().unwrap();
    }

    #[test]
    fn only_canonical_tls_endpoints() {
        for (url, ok) in [
            ("https://workspace-org.turso.io", true),
            ("https://127.0.0.1:9443", true),
            ("http://127.0.0.1:9443", false),
            ("https://127.0.0.1:0", false),
            ("https://127.0.0.1:443", false),
            ("https://127.0.0.1", false),
            ("https://workspace-org.aws-us-east-2.turso.io", true),
            (
                "https://workspace-org.aws-us-east-2.turso.io.invalid",
                false,
            ),
            ("https://workspace-org.aws-us-east-2.turso.io/path", false),
            ("https://x.workspace-org.aws-us-east-2.turso.io", false),
            ("https://a.b.turso.io", false),
            ("https://a.turso.io/path", false),
            ("https://user@a.turso.io", false),
            ("https://a.turso.io?x", false),
            ("https://a.turso.io.invalid", false),
            ("https://a.turso.io:8181", false),
        ] {
            assert_eq!(
                Remote {
                    url: url.into(),
                    token: "x".repeat(50)
                }
                .validate()
                .is_ok(),
                ok
            );
        }
    }
}
