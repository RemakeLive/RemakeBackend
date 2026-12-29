//! The remote store has no SQLite file header. Bind and version the instance
//! row in the same transaction as its tables. Only the hosted CLI can opt in.
use crate::{
    ResultBox, checksum,
    storage::{self, Db},
};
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

fn engine(version: u32) -> String {
    format!("libsql-remote-v{version}")
}

pub async fn version(conn: &Connection, binding: &str) -> ResultBox<u32> {
    let mut rows = conn
        .query("SELECT binding,engine FROM instance WHERE singleton=1", ())
        .await?;
    let row = rows.next().await?.ok_or("uninitialized remote")?;
    if row.get::<String>(0)? != binding {
        return Err("remote profile mismatch".into());
    }
    let stored = row.get::<String>(1)?;
    (storage::BASE..=storage::TARGET)
        .find(|&version| stored == engine(version))
        .ok_or_else(|| "unknown remote version".into())
}

async fn tables(conn: &Connection, target: u32, migration: &'static str) -> ResultBox<()> {
    let pragma = format!("PRAGMA user_version={target}");
    // Only these reviewed, semicolon-delimited table definitions are shared.
    for sql in migration.split(';').map(str::trim) {
        match sql {
            "" | "BEGIN IMMEDIATE" | "COMMIT" | "PRAGMA application_id=0x4D434C44" => {}
            _ if sql == pragma => {}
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
            tables(&tx, storage::BASE, storage::BOOTSTRAP).await?;
            tx.execute(
                "INSERT INTO instance(singleton,binding,engine) VALUES(1,?,?)",
                (binding, engine(storage::BASE)),
            )
            .await?;
        } else {
            let old = version(&tx, binding).await?;
            if old == storage::TARGET {
                return Err("migration state changed".into());
            }
            for (target, sql) in storage::pending(old) {
                tables(&tx, target, sql).await?;
            }
            if tx
                .execute(
                    "UPDATE instance SET engine=? WHERE singleton=1 AND binding=? AND engine=?",
                    (engine(storage::TARGET), binding, engine(old)),
                )
                .await?
                != 1
            {
                return Err("remote binding changed".into());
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
    if current != Some(storage::TARGET) {
        return Err(axum::http::StatusCode::SERVICE_UNAVAILABLE);
    }
    Ok(next.run(request).await)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn upgrade_rolls_back_all_steps_and_retries_from_each_version() -> ResultBox<()> {
        let key = "test-profile";
        for from in storage::BASE..storage::TARGET {
            let client = libsql::Builder::new_local(":memory:").build().await?;
            let db = Db::new(client.connect()?).0;
            migrate(&db, key, true).await?;
            for (target, sql) in storage::pending(storage::BASE).take_while(|(v, _)| *v <= from) {
                tables(db.conn(), target, sql).await?;
            }
            db.conn()
                .execute("UPDATE instance SET engine=?", [engine(from)])
                .await?;
            db.conn()
                .execute("CREATE TABLE overlay_events(broken INTEGER)", ())
                .await?;
            assert!(migrate(&db, key, false).await.is_err());
            assert_eq!(version(db.conn(), key).await?, from);
            db.conn().execute("DROP TABLE overlay_events", ()).await?;
            migrate(&db, key, false).await?;
            assert_eq!(version(db.conn(), key).await?, storage::TARGET);
            storage::finish(&db, None).await?;
        }
        Ok(())
    }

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
