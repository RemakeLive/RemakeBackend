//! A single bounded, authenticated envelope per owner. No runtime schema input.
use axum::http::StatusCode as Code;
use minimal_cloud::{Account, Backup, Snapshot};
use rusqlite::{Connection, OpenFlags, OptionalExtension, TransactionBehavior, params};
use std::{fs, io::Read, os::unix::fs::DirBuilderExt, path::Path};

const FILE: &str = "minimal-v2.sqlite3";

pub fn init(root: &Path) -> Result<(), Box<dyn std::error::Error>> {
    fs::DirBuilder::new().mode(0o700).create(root)?;
    let db = Connection::open_with_flags(
        root.join(FILE),
        OpenFlags::SQLITE_OPEN_CREATE
            | OpenFlags::SQLITE_OPEN_READ_WRITE
            | OpenFlags::SQLITE_OPEN_NOFOLLOW,
    )?;
    db.execute_batch(
        "
        BEGIN IMMEDIATE;
        PRAGMA application_id=0x4D434C44;
        PRAGMA user_version=2;
        CREATE TABLE snapshots(
            owner TEXT PRIMARY KEY CHECK(length(owner) BETWEEN 1 AND 64),
            envelope TEXT NOT NULL CHECK(length(CAST(envelope AS BLOB)) <= 262144
              AND json_valid(envelope)
              AND json_extract(envelope,'$.schema') IS 'backup/v2'
              AND json_extract(envelope,'$.snapshot.owner') IS owner
              AND json_type(envelope,'$.snapshot.records') IS 'array'
              AND json_array_length(envelope,'$.snapshot.records') BETWEEN 1 AND 64)
        ) STRICT;
        CREATE TABLE deleted_revision(
            owner TEXT PRIMARY KEY CHECK(length(owner) BETWEEN 1 AND 64),
            floor INTEGER NOT NULL CHECK(floor BETWEEN 1 AND 9007199254740991)
        ) STRICT;
        CREATE TABLE catalog(
            singleton INTEGER PRIMARY KEY CHECK(singleton=1),
            reviews BLOB NOT NULL CHECK(length(reviews)<=1048576)
        ) STRICT;
        COMMIT;",
    )?;
    Ok(())
}

pub fn open(root: &Path) -> Result<Connection, Box<dyn std::error::Error>> {
    let path = root.join(FILE);
    if !path.symlink_metadata()?.is_file() {
        return Err("expected local store".into());
    }
    let mut header = [0; 72];
    fs::File::open(&path)?.read_exact(&mut header)?;
    if &header[..16] != b"SQLite format 3\0"
        || &header[68..] != b"MCLD"
        || header[60..64] != 2u32.to_be_bytes()
    {
        return Err("unknown database or schema".into());
    }
    let db = Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NOFOLLOW,
    )?;
    db.execute_batch("PRAGMA trusted_schema=OFF; PRAGMA synchronous=FULL;")?;
    Ok(db)
}

fn database(_: rusqlite::Error) -> Code {
    Code::INTERNAL_SERVER_ERROR
}

pub fn read(db: &Connection, account: &Account) -> Result<Option<Backup>, Code> {
    let json: Option<String> = db
        .query_row(
            "SELECT envelope FROM snapshots WHERE owner=?1",
            [&account.owner],
            |r| r.get(0),
        )
        .optional()
        .map_err(database)?;
    json.map(|s| {
        let backup = serde_json::from_str(&s).map_err(|_| Code::INTERNAL_SERVER_ERROR)?;
        if !account.verify(&backup) {
            return Err(Code::INTERNAL_SERVER_ERROR);
        }
        Ok(backup)
    })
    .transpose()
}

pub fn update<T>(
    db: &mut Connection,
    account: &Account,
    edit: impl FnOnce(&mut Snapshot, &mut u64) -> Result<T, Code>,
) -> Result<T, Code> {
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(database)?;
    let mut snapshot = read(&tx, account)?
        .map(|b| b.snapshot)
        .unwrap_or_else(|| Snapshot {
            owner: account.owner.clone(),
            records: Vec::new(),
        });
    // A single high-water mark prevents stale writes to recreated IDs without
    // retaining deleted payloads or an unbounded tombstone per ID.
    let old_floor: u64 = tx
        .query_row(
            "SELECT floor FROM deleted_revision WHERE owner=?1",
            [&account.owner],
            |row| row.get::<_, i64>(0),
        )
        .optional()
        .map_err(database)?
        .unwrap_or(0)
        .try_into()
        .map_err(|_| Code::INTERNAL_SERVER_ERROR)?;
    let mut floor = old_floor;
    let result = edit(&mut snapshot, &mut floor)?;
    if floor > old_floor {
        tx.execute(
            "INSERT INTO deleted_revision(owner,floor) VALUES(?1,?2)
            ON CONFLICT(owner) DO UPDATE SET floor=excluded.floor",
            params![
                account.owner,
                i64::try_from(floor).map_err(|_| Code::INTERNAL_SERVER_ERROR)?
            ],
        )
        .map_err(database)?;
    }
    if snapshot.records.is_empty() {
        tx.execute("DELETE FROM snapshots WHERE owner=?1", [&account.owner])
            .map_err(database)?;
        tx.commit().map_err(database)?;
        return Ok(result);
    }
    if !snapshot.valid() || snapshot.owner != account.owner {
        return Err(Code::UNPROCESSABLE_ENTITY);
    }
    let json = serde_json::to_string(&account.export(snapshot))
        .map_err(|_| Code::INTERNAL_SERVER_ERROR)?;
    tx.execute(
        "INSERT INTO snapshots(owner,envelope) VALUES(?1,?2)
        ON CONFLICT(owner) DO UPDATE SET envelope=excluded.envelope",
        params![account.owner, json],
    )
    .map_err(database)?;
    tx.commit().map_err(database)?;
    Ok(result)
}

pub fn replace_catalog(db: &Connection, bytes: &[u8]) -> rusqlite::Result<()> {
    db.execute(
        "INSERT INTO catalog(singleton,reviews) VALUES(1,?1)
        ON CONFLICT(singleton) DO UPDATE SET reviews=excluded.reviews",
        [bytes],
    )?;
    Ok(())
}

pub fn catalog(db: &Connection) -> rusqlite::Result<Vec<u8>> {
    db.query_row("SELECT reviews FROM catalog WHERE singleton=1", [], |row| {
        row.get(0)
    })
}
