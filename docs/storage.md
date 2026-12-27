# CLI, storage and recovery

This page describes file-backed instances. See the [remote operator guide](remote.md) for hosted HTTPS storage, remote status and migration sequencing.

Use a trusted local filesystem with SQLite locking. Keep operator keys private and separate from storage. The file minimal-v4.sqlite3 and exported JSON are unencrypted. Run one build and profile for the lifetime of the directory.

## Commands

Commands exit nonzero on failure. Pipe private JSON into stdin, limited to 1 MiB. Redirect generated settings and exports into private files. Terminal output is refused for these commands. Read the [profile contract](../minimal/modes.md) before initialization.

| Command | Behavior |
|---|---|
| config local or config hosted | Generate independent keys. Hosted requires the hosted build. |
| init DIR local or init DIR hosted | Read matching config. Create a new mode-0700 directory and apply migrations. Bare init DIR creates only an automation store. |
| status DIR | Inspect the application ID and schema version in the file header. This does not check identity or integrity. |
| check DIR | Read config and check driver, profile, schema and catalog pins. Hosted also checks required identity tables. |
| migrate DIR | Read config and apply pending reviewed changes. Stop all processes and take an offline copy first. |
| serve DIR | Read config once, print the loopback address and serve until stopped. |
| user-add DIR | Read config and credentials in a JSON object. Hosted only. |
| backup-export DIR or backup-import DIR | Read an object containing config and, for authenticated profiles, token. Import also requires backup. Enforce the same owner and integrity checks as HTTP. |
| review DIR or verify DIR SHA256 FILE | Operator [catalog maintenance and verification](extensions.md). |
| schema | Print the versioned data definitions. |

## Versions

[003](../minimal/migrations/003.sql) bootstraps snapshots, deletion history and the instance binding. Hosted initialization applies Better Auth's pinned migration plan and secondary storage before [004](../minimal/migrations/004.sql) adds the catalog, [005](../minimal/migrations/005.sql) adds hashed overlay tokens and [006](../minimal/migrations/006.sql) adds the bounded overlay event log. A pending version requires explicit migrate. Migrating a current store checks the schema and refuses to recreate a missing identity table. Serve never upgrades a store. There is no SQL endpoint.

Keep legacy data and binaries together. Unknown versions, nonprivate directories and mismatched engines or modes are refused. Use fresh directories. Existing automation backup/v2 exports can be tested with the original owner and keys. Roll back offline with a complete pre-upgrade directory, matching binary and keys.

## Consistency

A single signed JSON envelope per owner keeps the stored data identical to the export. Each read verifies the owner, types, bounds, unique IDs and MAC. An immediate SQLite transaction checks the revision and serialized envelope size before writing. The response follows commit with synchronous FULL. The strict tables constrain the stored envelope to 256 KiB and the instance catalog to 1 MiB. A write that would exceed the envelope limit returns HTTP 413 without changing the records. The 1 MiB HTTP recovery limit accommodates re-encoding the signed JSON with Unicode escapes and wrapping it in a document restore request. Each edit rewrites one bounded envelope. The single-threaded process can stall on database contention. This tradeoff suits small local workspaces.

Deletes remove the live record. One integer per owner remembers the highest deleted revision so recreating an ID cannot reuse an old revision. This local guard remains after the last deletion. It is separate from the portable live records. Deletion is not secure erasure of filesystem history or exported files.

## Local restore exercise

Stop the server after the [first run](../README.md). Use a new destination.

A pinned catalog may remain in the original config. Initialization, migration and document backup commands do not require catalog contents. Restore documents first, then separately [review the catalog](extensions.md) on the destination. With a configured pin, check, serve and verify still fail until the reviewed catalog matches.

```sh
umask 077
bin=minimal/target/debug/minimal-cloud
export_input() {
    python3 -c 'import json; print(json.dumps(dict(config=json.load(open(".local/config.json")))))'
}
export_input | "$bin" backup-export .local/store > .local/export.json
"$bin" init .local/restore local < .local/config.json
python3 -c 'import json; print(json.dumps(dict(config=json.load(open(".local/config.json")),backup=json.load(open(".local/export.json")))))' | "$bin" backup-import .local/restore
export_input | "$bin" backup-export .local/restore > .local/check.json
cmp .local/export.json .local/check.json
```

Local and hosted profiles derive owner keys using HMAC-SHA256 and stable IDs. Hosted IDs use the Better Auth UUID, never email. Exports cover documents only. A hosted restore requires the original identity. Our test restores into a pre-write checkpoint with that UUID and signs in again. Registering the same email creates a new identity. Rolling back an entire database can also restore previously valid sessions. Keep such recovery offline pending a revocation plan.

Restore preserves record IDs, order, kinds and revisions. It requires a never-used destination for that owner. Other accounts may exist. Existing records or deletion history produce 409. Never replay pending writes from an old instance onto a restored instance. Stale queues must be reconciled by the client. The service accepts an authentic historical export on a fresh destination and cannot prove freshness. No merge, automatic mirror, backup retention or point-in-time recovery is provided.

For an active workspace, the [document restore API](../minimal/README.md#overlay-recovery) accepts the same signed backup format and copies one selected record's content into a new revision at its live ID. The native client retains checkpoints privately and confirms the rollback with the owner. The existing SQLite and libSQL schema applies to both workflows.

A failed integrity check on stored data returns 500 and blocks writes for that owner. Preserve the directory, check the configured owner and key, then restore a verified export to another directory. Do not edit SQLite rows manually. Keep the database volume, operator keys, exports and review policy separately protected. The local trust model assumes the OS account and operator are trusted.
