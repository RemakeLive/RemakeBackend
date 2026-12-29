//! Drizzle models shared by both drivers. Only bootstrap, schema checks and connection settings use SQL.
use crate::ResultBox;
use axum::http::StatusCode as Code;
use drizzle::{
    core::expr::{and, eq, lte},
    sqlite::{TransactionConfig, prelude::*},
};
use minimal_cloud::{Account, Backup, Snapshot};
use std::{
    fs,
    io::Read,
    os::unix::fs::{DirBuilderExt, PermissionsExt},
    path::Path,
};

#[cfg(feature = "embedded")]
use drizzle::sqlite::libsql::Drizzle;
#[cfg(feature = "sqlite")]
use drizzle::sqlite::rusqlite::Drizzle;

#[SQLiteTable]
pub struct Snapshots {
    #[column(primary)]
    pub owner: String,
    pub envelope: String,
}
#[SQLiteTable]
pub struct DeletedRevision {
    #[column(primary)]
    pub owner: String,
    pub floor: i64,
}
#[SQLiteTable]
pub struct Catalog {
    #[column(primary)]
    pub singleton: i64,
    pub reviews: String,
}
#[SQLiteTable]
pub struct Instance {
    #[column(primary)]
    pub singleton: i64,
    pub binding: String,
    pub engine: String,
}
#[SQLiteTable]
pub struct OverlayTokens {
    #[column(primary)]
    pub token_sha256: String,
    pub id: String,
    pub owner: String,
    pub overlay_id: String,
    pub scene: String,
    pub revoked: i64,
}
#[SQLiteTable]
pub struct OverlayEvents {
    #[column(primary)]
    pub id: i64,
    pub owner: String,
    pub overlay_id: String,
    pub kind: String,
    pub payload: String,
}
#[derive(SQLiteSchema)]
pub struct Schema {
    snapshots: Snapshots,
    deleted_revision: DeletedRevision,
    catalog: Catalog,
    instance: Instance,
    overlay_tokens: OverlayTokens,
    overlay_events: OverlayEvents,
}
pub type Db = Drizzle<Schema>;
pub const FILE: &str = "minimal-v4.sqlite3";
pub const BASE: u32 = 3;
pub const BOOTSTRAP: &str = include_str!("../migrations/003.sql");
const STEPS: &[(u32, &str)] = &[
    (4, include_str!("../migrations/004.sql")),
    (5, include_str!("../migrations/005.sql")),
    (6, include_str!("../migrations/006.sql")),
];
pub const TARGET: u32 = STEPS[STEPS.len() - 1].0;

pub fn pending(version: u32) -> impl Iterator<Item = (u32, &'static str)> {
    STEPS
        .iter()
        .copied()
        .filter(move |(target, _)| *target > version)
}

// Keep this in sync with the snapshots CHECK in migration 003.
const MAX_ENVELOPE_BYTES: usize = 256 * 1024;
pub const ENGINE: &str = if cfg!(feature = "sqlite") {
    "sqlite"
} else {
    "libsql"
};

// Same typed operations, synchronous for rusqlite and async for libSQL.
#[cfg(feature = "sqlite")]
macro_rules! run {
    ($q:expr) => {
        $q
    };
}
#[cfg(feature = "embedded")]
macro_rules! run {
    ($q:expr) => {
        $q.await
    };
}
macro_rules! atomic {
    ($db:expr, $tx:ident, $body:block) => {{
        #[cfg(feature = "sqlite")]
        let result = $db.transaction(TransactionConfig::Immediate, |$tx| $body);
        #[cfg(feature = "embedded")]
        let result = $db
            .transaction(TransactionConfig::Immediate, async |$tx| $body)
            .await;
        result
    }};
}

pub fn version(root: &Path) -> ResultBox<u32> {
    let dir = root.symlink_metadata()?;
    if !dir.is_dir() || dir.permissions().mode() & 0o077 != 0 {
        return Err("expected private directory".into());
    }
    let path = root.join(FILE);
    if !path.symlink_metadata()?.is_file() {
        return Err("expected local store".into());
    }
    let mut header = [0; 72];
    fs::File::open(path)?.read_exact(&mut header)?;
    let version = u32::from_be_bytes(header[60..64].try_into()?);
    if &header[..16] != b"SQLite format 3\0"
        || &header[68..] != b"MCLD"
        || !(BASE..=TARGET).contains(&version)
    {
        return Err("unknown database or schema".into());
    }
    Ok(version)
}

async fn connect(root: &Path, create: bool) -> ResultBox<Db> {
    let path = root.join(FILE);
    #[cfg(feature = "sqlite")]
    let conn = {
        use rusqlite::{Connection, OpenFlags};
        let mut flags = OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NOFOLLOW;
        if create {
            flags |= OpenFlags::SQLITE_OPEN_CREATE;
        }
        Connection::open_with_flags(path, flags)?
    };
    #[cfg(feature = "embedded")]
    let conn = {
        use libsql::{Builder, OpenFlags};
        let mut flags = OpenFlags::SQLITE_OPEN_READ_WRITE;
        if create {
            flags |= OpenFlags::SQLITE_OPEN_CREATE;
        }
        Builder::new_local(path)
            .flags(flags)
            .build()
            .await?
            .connect()?
    };
    conn.busy_timeout(std::time::Duration::from_secs(5))?;
    run!(conn.execute_batch("PRAGMA trusted_schema=OFF; PRAGMA synchronous=FULL;"))?;
    Ok(Db::new(conn).0)
}

// Only reclaim the exact, empty database left by the old two-commit bootstrap.
// No new setup is allowed in an existing directory with unrelated files.
async fn recover(root: &Path, binding: &str) -> ResultBox<()> {
    if version(root)? != BASE || fs::read_dir(root)?.count() != 1 {
        return Err("store already exists".into());
    }
    let db = connect(root, false).await?;
    let sql = "INSERT INTO instance(singleton,binding,engine)
        SELECT 1, ?1, ?2
        WHERE (SELECT count(*) FROM sqlite_schema WHERE sql IS NOT NULL)=3
          AND (SELECT count(*) FROM sqlite_schema WHERE type='table'
               AND name IN ('snapshots','deleted_revision','instance')
               AND instr(?3,sql||';')>0)=3
          AND NOT EXISTS(SELECT 1 FROM snapshots)
          AND NOT EXISTS(SELECT 1 FROM deleted_revision)
          AND NOT EXISTS(SELECT 1 FROM instance)";
    if run!(db.conn().execute(sql, (binding, ENGINE, BOOTSTRAP)))? != 1 {
        return Err("expected an empty interrupted store".into());
    }
    Ok(())
}

async fn bootstrap(root: &Path, binding: &str) -> ResultBox<()> {
    let db = connect(root, true).await?;
    let ddl = BOOTSTRAP
        .trim_end()
        .strip_suffix("COMMIT;")
        .ok_or("invalid bootstrap")?;
    run!(db.conn().execute_batch(ddl))?;
    run!(
        db.insert(db.schema().instance)
            .values([InsertInstance::new(binding, ENGINE)])
            .execute()
    )?;
    run!(db.conn().execute_batch("COMMIT;"))?;
    Ok(())
}

pub async fn init(root: &Path, binding: &str) -> ResultBox<()> {
    if root.symlink_metadata().is_ok() {
        return recover(root, binding).await;
    }
    // Publish the entire private directory only after the bound schema commits.
    // An interrupted attempt never reserves the requested path.
    let mut id = [0; 16];
    ring::rand::SecureRandom::fill(&ring::rand::SystemRandom::new(), &mut id)
        .map_err(|_| "randomness unavailable")?;
    let stage = root.with_file_name(format!(".minimal-init-{}", hex::encode(id)));
    fs::DirBuilder::new().mode(0o700).create(&stage)?;
    let result = async {
        bootstrap(&stage, binding).await?;
        if root.symlink_metadata().is_ok() {
            return Err("store appeared during setup".into());
        }
        fs::rename(&stage, root)?;
        Ok(())
    }
    .await;
    if result.is_err() {
        let _ = fs::remove_dir_all(stage);
    }
    result
}

pub async fn open(root: &Path, binding: Option<&str>, migrate: bool) -> ResultBox<Db> {
    let version = version(root)?;
    let db = connect(root, false).await?;
    let rows: Vec<SelectInstance> = run!(db.select(()).from(db.schema().instance).all())?;
    if rows.len() != 1 || rows[0].engine != ENGINE || binding.is_some_and(|b| b != rows[0].binding)
    {
        return Err("instance mismatch".into());
    }
    if version < TARGET && !migrate {
        return Err("run migrate".into());
    }
    Ok(db)
}

pub async fn finish(db: &Db, from_version: Option<u32>) -> ResultBox<()> {
    if let Some(version) = from_version {
        for (_, sql) in pending(version) {
            run!(db.conn().execute_batch(sql))?;
        }
    }
    for check in [
        "SELECT owner,envelope FROM snapshots LIMIT 0",
        "SELECT owner,floor FROM deleted_revision LIMIT 0",
        "SELECT singleton,reviews FROM catalog LIMIT 0",
        "SELECT token_sha256,id,owner,overlay_id,scene,revoked FROM overlay_tokens LIMIT 0",
        "SELECT id,owner,overlay_id,kind,payload FROM overlay_events LIMIT 0",
    ] {
        #[cfg(feature = "sqlite")]
        db.conn().prepare(check)?;
        #[cfg(feature = "embedded")]
        db.conn().query(check, ()).await?.next().await?;
    }
    Ok(())
}

fn decode(rows: Vec<SelectSnapshots>, account: &Account) -> Result<Option<Backup>, Code> {
    rows.into_iter()
        .next()
        .map(|row| {
            let backup =
                serde_json::from_str(&row.envelope).map_err(|_| Code::INTERNAL_SERVER_ERROR)?;
            account
                .verified_backup(backup)
                .ok_or(Code::INTERNAL_SERVER_ERROR)
        })
        .transpose()
}

pub async fn read(db: &mut Db, account: &Account) -> Result<Option<Backup>, Code> {
    let s = db.schema().snapshots;
    let rows = run!(
        db.select(())
            .from(s)
            .r#where(eq(s.owner, account.owner.as_str()))
            .all()
    )
    .map_err(|_| Code::INTERNAL_SERVER_ERROR)?;
    decode(rows, account)
}

// Authorization can predate a concurrent account deletion, even on another
// replica. Check Better Auth ownership inside the same immediate transaction
// as each document, token or event write. Private and automation stores have
// no user table.
#[cfg(feature = "hosted")]
#[derive(SQLiteFromRow)]
struct HostedOwner {
    id: String,
}

macro_rules! guard_owner {
    ($tx:ident, $account:ident) => {
        #[cfg(feature = "hosted")]
        if let Some(id) = $account.hosted_user_id() {
            let current: Option<HostedOwner> = $tx
                .get(drizzle::sql!("SELECT id FROM user WHERE id = {}", id))
                .await?;
            if !current.is_some_and(|user| user.id == id) {
                return Ok(Err(Code::UNAUTHORIZED));
            }
        }
    };
}

pub async fn update<T>(
    db: &mut Db,
    account: &Account,
    edit: impl FnOnce(&mut Snapshot, &mut u64) -> Result<T, Code>,
) -> Result<T, Code> {
    let Schema {
        snapshots: s,
        deleted_revision: d,
        ..
    } = *db.schema();
    let owner = account.owner.as_str();
    atomic!(db, tx, {
        guard_owner!(tx, account);
        let rows = run!(tx.select(()).from(s).r#where(eq(s.owner, owner)).all())?;
        let mut snapshot = match decode(rows, account) {
            Ok(Some(b)) => b.snapshot,
            Ok(None) => Snapshot {
                owner: account.owner.clone(),
                records: vec![],
            },
            Err(e) => return Ok(Err(e)),
        };
        let deleted: Vec<SelectDeletedRevision> =
            run!(tx.select(()).from(d).r#where(eq(d.owner, owner)).all())?;
        let old = deleted.first().map_or(0, |r| r.floor as u64);
        let mut floor = old;
        let result = match edit(&mut snapshot, &mut floor) {
            Ok(v) => v,
            Err(e) => return Ok(Err(e)),
        };
        let envelope = if snapshot.records.is_empty() {
            None
        } else {
            if !snapshot.valid() || snapshot.owner != owner {
                return Ok(Err(Code::UNPROCESSABLE_ENTITY));
            }
            let json =
                serde_json::to_string(&account.export(snapshot)).expect("bounded JSON records");
            if json.len() > MAX_ENVELOPE_BYTES {
                return Ok(Err(Code::PAYLOAD_TOO_LARGE));
            }
            Some(json)
        };
        if floor > old {
            run!(tx.delete(d).r#where(eq(d.owner, owner)).execute())?;
            run!(
                tx.insert(d)
                    .values([InsertDeletedRevision::new(owner, floor as i64)])
                    .execute()
            )?;
        }
        run!(tx.delete(s).r#where(eq(s.owner, owner)).execute())?;
        if let Some(json) = envelope {
            run!(
                tx.insert(s)
                    .values([InsertSnapshots::new(owner, json)])
                    .execute()
            )?;
        }
        Ok(Ok(result))
    })
    .map_err(|_| Code::INTERNAL_SERVER_ERROR)?
}

pub async fn replace_catalog(db: &mut Db, bytes: &[u8]) -> ResultBox<()> {
    let c = db.schema().catalog;
    let reviews = std::str::from_utf8(bytes)?;
    atomic!(db, tx, {
        run!(tx.delete(c).r#where(eq(c.singleton, 1i64)).execute())?;
        run!(tx.insert(c).values([InsertCatalog::new(reviews)]).execute())?;
        Ok(())
    })?;
    Ok(())
}

pub async fn catalog(db: &mut Db) -> ResultBox<Vec<u8>> {
    let rows: Vec<SelectCatalog> = run!(db.select(()).from(db.schema().catalog).all())?;
    Ok(rows
        .into_iter()
        .next()
        .ok_or("missing catalog")?
        .reviews
        .into_bytes())
}

#[derive(Clone)]
pub struct OverlayAccess {
    pub owner: String,
    pub overlay_id: String,
    pub scene: String,
    pub revoked: bool,
}

#[derive(Clone)]
pub struct OverlayTokenRow {
    pub id: String,
    pub overlay_id: String,
    pub scene: String,
    pub revoked: bool,
}

fn token_row(row: SelectOverlayTokens) -> OverlayTokenRow {
    OverlayTokenRow {
        id: row.id,
        overlay_id: row.overlay_id,
        scene: row.scene,
        revoked: row.revoked != 0,
    }
}

pub async fn insert_overlay_token(
    db: &mut Db,
    account: &Account,
    overlay_id: &str,
    scene: &str,
    id: &str,
    token_sha256: &str,
    replaces: Option<&str>,
) -> Result<(), Code> {
    let owner = account.owner.as_str();
    let table = db.schema().overlay_tokens;
    atomic!(db, tx, {
        guard_owner!(tx, account);
        if let Some(previous) = replaces {
            // A concurrent rotation or revocation can win after the scene lookup.
            let changed = run!(
                tx.update(table)
                    .set(UpdateOverlayTokens::default().with_revoked(1))
                    .r#where(and(
                        and(eq(table.owner, owner), eq(table.overlay_id, overlay_id)),
                        and(eq(table.id, previous), eq(table.revoked, 0)),
                    ))
                    .execute()
            )?;
            if changed == 0 {
                return Ok(Err(Code::NOT_FOUND));
            }
        }
        let inserted = run!(
            tx.insert(table)
                .values([InsertOverlayTokens::new(
                    token_sha256,
                    id,
                    owner,
                    overlay_id,
                    scene,
                    0
                )])
                .execute()
        )?;
        if inserted != 1 {
            // An ignored insert must roll back any preceding revocation too.
            return Err(drizzle::error::DrizzleError::TransactionError(
                "overlay token was not inserted".into(),
            ));
        }
        Ok(Ok(()))
    })
    .map_err(|_| Code::INTERNAL_SERVER_ERROR)?
}

pub async fn list_overlay_tokens(
    db: &mut Db,
    owner: &str,
    overlay_id: &str,
) -> Result<Vec<OverlayTokenRow>, Code> {
    let table = db.schema().overlay_tokens;
    let rows: Vec<SelectOverlayTokens> =
        run!(db.select(()).from(table).all()).map_err(|_| Code::INTERNAL_SERVER_ERROR)?;
    Ok(rows
        .into_iter()
        .filter(|row| row.owner == owner && row.overlay_id == overlay_id)
        .map(token_row)
        .collect())
}

pub async fn overlay_token_by_id(
    db: &mut Db,
    owner: &str,
    id: &str,
) -> Result<Option<OverlayTokenRow>, Code> {
    let table = db.schema().overlay_tokens;
    let rows: Vec<SelectOverlayTokens> = run!(
        db.select(())
            .from(table)
            .r#where(and(eq(table.owner, owner), eq(table.id, id)))
            .all()
    )
    .map_err(|_| Code::INTERNAL_SERVER_ERROR)?;
    Ok(rows.into_iter().next().map(token_row))
}

pub async fn revoke_overlay_token(db: &mut Db, owner: &str, id: &str) -> Result<(), Code> {
    let table = db.schema().overlay_tokens;
    let changed = run!(
        db.update(table)
            .set(UpdateOverlayTokens::default().with_revoked(1))
            .r#where(and(
                and(eq(table.owner, owner), eq(table.id, id)),
                eq(table.revoked, 0),
            ))
            .execute()
    )
    .map_err(|_| Code::INTERNAL_SERVER_ERROR)?;
    if changed == 0 {
        return Err(Code::NOT_FOUND);
    }
    Ok(())
}

pub async fn overlay_access(
    db: &mut Db,
    token_sha256: &str,
) -> Result<Option<OverlayAccess>, Code> {
    let table = db.schema().overlay_tokens;
    let rows: Vec<SelectOverlayTokens> = run!(
        db.select(())
            .from(table)
            .r#where(eq(table.token_sha256, token_sha256))
            .all()
    )
    .map_err(|_| Code::INTERNAL_SERVER_ERROR)?;
    Ok(rows.into_iter().next().map(|row| OverlayAccess {
        owner: row.owner,
        overlay_id: row.overlay_id,
        scene: row.scene,
        revoked: row.revoked != 0,
    }))
}

pub struct OverlayEventRow {
    pub id: i64,
    pub kind: String,
    pub payload: String,
}

struct RawOverlayEvent {
    id: Option<i64>,
    kind: String,
    payload: String,
}

pub async fn append_overlay_event(
    db: &mut Db,
    account: &Account,
    overlay_id: &str,
    kind: &str,
    payload: &str,
    history_limit: i32,
) -> Result<(), Code> {
    let owner = account.owner.as_str();
    let table = db.schema().overlay_events;
    let route = || and(eq(table.owner, owner), eq(table.overlay_id, overlay_id));
    atomic!(db, tx, {
        guard_owner!(tx, account);
        run!(
            tx.insert(table)
                .values([InsertOverlayEvents::new(owner, overlay_id, kind, payload)])
                .execute()
        )?;
        let excess: Vec<i64> = run!(
            tx.select(table.id)
                .from(table)
                .r#where(route())
                .order_by(desc(table.id))
                .limit(1)
                .offset(history_limit)
                .all()
        )?;
        if let Some(oldest_excess) = excess.first() {
            run!(
                tx.delete(table)
                    .r#where(and(route(), lte(table.id, *oldest_excess)))
                    .execute()
            )?;
        }
        Ok(Ok(()))
    })
    .map_err(|_| Code::INTERNAL_SERVER_ERROR)?
}

// A left join distinguishes an active token with an empty batch from a
// revoked token. Authorization and the events are read in one SQL snapshot.
const OVERLAY_EVENT_BATCH: &str = "
    SELECT event.id,event.kind,event.payload FROM overlay_tokens AS token
    LEFT JOIN overlay_events AS event
      ON event.owner=token.owner AND event.overlay_id=token.overlay_id AND event.id>?2
    WHERE token.token_sha256=?1 AND token.revoked=0
    ORDER BY event.id";

pub async fn overlay_event_batch(
    db: &mut Db,
    hash: &str,
    after: i64,
) -> Result<Option<Vec<OverlayEventRow>>, Code> {
    let rows = read_overlay_event_rows(db, hash, after)
        .await
        .map_err(|_| Code::INTERNAL_SERVER_ERROR)?;
    Ok((!rows.is_empty()).then(|| {
        rows.into_iter()
            .filter_map(|row| {
                row.id.map(|id| OverlayEventRow {
                    id,
                    kind: row.kind,
                    payload: row.payload,
                })
            })
            .collect()
    }))
}

#[cfg(feature = "sqlite")]
async fn read_overlay_event_rows(
    db: &mut Db,
    hash: &str,
    after: i64,
) -> ResultBox<Vec<RawOverlayEvent>> {
    let conn = db.conn();
    let mut stmt = conn.prepare(OVERLAY_EVENT_BATCH)?;
    Ok(stmt
        .query_map((hash, after), |row| {
            Ok(RawOverlayEvent {
                id: row.get(0)?,
                kind: row.get::<_, Option<String>>(1)?.unwrap_or_default(),
                payload: row.get::<_, Option<String>>(2)?.unwrap_or_default(),
            })
        })?
        .collect::<Result<_, _>>()?)
}

#[cfg(feature = "embedded")]
async fn read_overlay_event_rows(
    db: &mut Db,
    hash: &str,
    after: i64,
) -> ResultBox<Vec<RawOverlayEvent>> {
    let mut rows = db.conn().query(OVERLAY_EVENT_BATCH, (hash, after)).await?;
    let mut batch = Vec::new();
    while let Some(row) = rows.next().await? {
        batch.push(RawOverlayEvent {
            id: row.get(0)?,
            kind: row.get::<Option<String>>(1)?.unwrap_or_default(),
            payload: row.get::<Option<String>>(2)?.unwrap_or_default(),
        });
    }
    Ok(batch)
}
