# Storage and recovery

The service accepts a trusted local directory. Use a private parent and local filesystem with SQLite locking. `init NEW_DIRECTORY` creates a mode-0700 directory and a database named `minimal-v2.sqlite3`. The service checks the file type, SQLite header, application ID and storage version before opening it without create privileges. It never reads a database URL. An unknown version stops startup. There is no implicit upgrade.

## Operator configuration

Pass JSON on stdin to `serve DIRECTORY` and close stdin. The maximum input is 1 MiB. Required `accounts` is a nonempty array. Every owner has three fields.

| Field | Meaning |
|---|---|
| owner | Stable, unique, lowercase ID matching `^[a-z][a-z0-9-]{0,63}$` |
| token_sha256 | SHA-256 of the **ASCII token**, encoded as 64 lowercase hex characters. Generate the token itself from 32 random bytes encoded in lowercase hex. |
| recovery_key | Independent 32 random bytes in lowercase hex. Backs HMAC-SHA256 authentication of this owner's data. |

The operator file also accepts `publishers` and `catalog_sha256` for an optional reviewed catalog. It is read once per startup. No credential is stored in the database. To rotate access, generate a new random token, replace the configured token digest and restart every instance. Keep the recovery key unchanged. There is no recovery key rotation tool. Removing an account from the configuration blocks its access while retaining its rows. Never reassign an existing owner.

## Consistency

A single signed JSON envelope per owner keeps the stored data identical to the export. Each read verifies the owner, types, bounds, unique IDs and MAC. An immediate SQLite transaction checks the revision before writing. The response follows commit with synchronous FULL. The strict tables constrain the stored envelope to 256 KiB and the instance catalog to 1 MiB. Each edit rewrites one bounded envelope. The single-threaded process can stall on database contention. This tradeoff suits small local workspaces.

Deletes remove the live record. One integer per owner remembers the highest deleted revision so recreating an ID cannot reuse an old revision. This local guard remains after the last deletion. It is separate from the portable live records. Deletion is not secure erasure of filesystem history or exported files.

## Restore into a separate instance

Use the export from the [first run](../README.md). Protect the unencrypted JSON. Make a private copy of the configuration with the same owner and recovery key. Omit catalog pins for a fresh empty catalog. For the first-run configuration the original file works unchanged.

```sh
minimal/target/debug/minimal-cloud init .local/restore
minimal/target/debug/minimal-cloud serve .local/restore < .local/config.json
```

In another terminal use the new port. Import returns 201 with no response body. Re-export and compare the bytes for a file obtained directly from this build.

```sh
umask 077
origin=http://127.0.0.1:49153
curl --fail-with-body -H @.local/header --json @.local/export.json "$origin/v1/backup"
curl --fail-with-body -H @.local/header "$origin/v1/backup" -o .local/check.json
cmp .local/export.json .local/check.json
```

Restore preserves record IDs, order, kinds and revisions. It requires a never-used destination for that owner. Other accounts may exist. Existing records or deletion history produce 409. Never replay pending writes from an old instance onto a restored instance. Stale queues must be reconciled by the client. The service accepts an authentic historical export on a fresh destination and cannot prove freshness. No merge, automatic mirror, backup retention or point-in-time recovery is provided.

A failed integrity check on stored data returns 500 and blocks writes for that owner. Preserve the directory, check the configured owner and key, then restore a verified export to another directory. Do not edit SQLite rows manually. Keep the database volume, operator keys, exports and review policy separately protected. The local trust model assumes the OS account and operator are trusted.
