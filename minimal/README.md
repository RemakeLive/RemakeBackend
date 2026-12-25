# Local Rust experiment

[Decision and migration priorities](../docs/minimal/README.md) · [Durable storage decision and measurements](../docs/minimal/durable.md) · [JSON schemas](schemas.json)

Run from this directory on Linux with Rust 1.101 and Python 3.11+ with cryptography (tested with 50.0.0). SQLite is bundled. No separate database or provider installation is required. The independent Cargo workspace keeps the parent dependency graph out of this build.

```sh
cargo build --locked
cargo test --locked
python3 tests/entry.py
target/debug/minimal-cloud schema | diff -u schemas.json -
cargo tree --locked -e normal,build
```

The Python suite starts the compiled binary on ephemeral IPv4 loopback ports, generates ephemeral accounts and test keys, and covers a restart. Use it as the runnable example. The server has **a private SQLite store**. Use a new directory and synthetic accounts only. Keep it private to a trusted development machine. Public ingress, TLS, user enrollment and rate limiting are outside this experiment.

## Operator inputs

Choose a new path under an operator-owned directory. Never point this experiment at a production volume or an existing database. The first command creates a private directory and refuses an existing one. Run it only once.

```sh
target/debug/minimal-cloud init /private/path/fresh
target/debug/minimal-cloud serve /private/path/fresh < /private/path/config.json
```

On subsequent starts run only serve. The store must already have the expected SQLite header, application ID and version. No environment database URL is consulted. Read the bound address from stdout. The 1 MiB operator JSON is read once from stdin through EOF. Keep it outside the repository with owner-only permissions. Its only required property is a nonempty `accounts` array. Each entry contains

- `owner`, a stable lowercase ASCII identifier beginning with a letter, then letters, digits or hyphens, at most 64 bytes
- `token_sha256`, lowercase SHA-256 hex of the ASCII bearer token, itself 32 random bytes encoded as 64 lowercase hex characters
- `recovery_key`, a separate 32 random bytes encoded as lowercase hex

Generate fresh independent values with an operating-system random generator. Never reuse a recovery key across accounts or trust domains. Keep it separate from portable files. The key authenticates the snapshot and remains necessary for recovery after token rotation. Exported data is readable JSON. Protect it as private data.

Every registered operation requires `Authorization: Bearer <token>`. The owner comes only from authentication. Use JSON for request bodies. Axum also provides HEAD for GET routes.

| Operation | Behavior |
|---|---|
| PUT /v1/documents/{id} | Create with expected_revision zero or replace the same document type with the last observed revision. Returns ID, incremented revision and document. Stale revision or changed type returns 409. Limit 8 KiB. |
| GET /v1/documents | List the caller’s records in insertion order, empty by default. |
| GET /v1/backup | Export the complete owner snapshot and MAC as backup/v2. An empty account returns 404. |
| POST /v1/backup | Restore the complete authenticated envelope to an empty account with the same owner and recovery key. Returns 201. Mismatched owner, invalid schema, duplicate IDs or bad MAC return 422. An occupied destination returns 409. Limit 512 KiB. |
| GET /v1/catalog | List currently pinned, operator-approved signed references. Defaults to an empty array. |

Example bodies for three different IDs, such as home, ideas and errands

```json
{"expected_revision":0,"document":{"schema":"preferences/v1","theme":"dark","reduced_motion":true}}
```
```json
{"expected_revision":0,"document":{"schema":"note/v1","text":"Review the outline"}}
```
```json
{"expected_revision":0,"document":{"schema":"task/v1","title":"Pick up tea","done":false}}
```

IDs use the owner grammar. Each owner can store 64 records. Note text and task titles accept 1–512 Unicode scalar values, excluding NUL and whitespace-only strings. Values are inert data. This format offers no secret vault. Revisions stop at the largest exactly representable JavaScript safe integer. Export via GET and POST the unchanged envelope to another explicitly initialized store. This preserves IDs, revisions and order. A valid old export can be restored into an empty destination. Keep private copies of the data and the required key separately. Cross-owner transfer, merge, document deletion and rollback protection are outside this slice.

The Document enum in src/lib.rs is the registry. Each top-level entry in schemas.json is a standalone JSON Schema with its own definitions. Regenerate with `target/debug/minimal-cloud schema > schemas.json`. Typed parsing, semantic validation and authenticated storage apply to both writes and restores. Backup authentication covers the fixed backup/v2 domain separator and typed snapshot serialized in field order. Unknown tags fail. No user-defined SQL, code execution or automatic upgrade.

## Offline catalog

Prepare a private review file with two fields. `publishers` maps reviewed owner slugs to pinned Ed25519 public keys in hex. `reviews` contains Review values from the catalog schema. The operator owns the keys and approval decisions. Never take either from a submitter.

```sh
target/debug/minimal-cloud review /private/path/fresh < /private/path/reviews.json
```

This command validates the complete selection before atomically replacing the metadata, then prints its SHA-256. Supply this value in `catalog_sha256` and the trusted `publishers` map in the server configuration. The account configuration is never stored in SQLite. Omitting the catalog pin disables listings. A wrong pin or signature prevents startup. A running instance returns 503 on catalog requests when the stored bytes change. Restart with the reviewed new pin. Withdraw a release by omitting it or setting approved to false in the replacement set. Only approved entries persist. Keep an operator copy of the policy outside user backups.

A release pins publisher, plugin, numeric version triple, source commit and SHA-256. Check the exact message format in Review::signed_bytes and the independent Python signer in tests/entry.py. This is an experimental signed metadata receipt. It grants no installation, package verification, registry or official publication authority.

The only URL layout derives GitHub repository commit and versioned release links from restricted identifiers. No URL submission, forwarding, fetching or binary storage. Review repository ownership, artifact durability, provenance and package signatures separately. Duplicate identity and version pairs fail review. A valid signature from a configured pin is required for every visible record.

`target/debug/minimal-cloud verify /private/path/fresh SHA256 LOCAL_FILE < /private/path/config.json` checks an explicitly supplied local copy up to 64 MiB against an approved signed digest. It never installs or executes those bytes. A self-hoster may keep a verified copy outside the service under separate retention controls. Recheck approval and integrity on every use. A digest match alone cannot replace the existing installer trust chain.

## Separate synthetic provider lane

```sh
cd providers
cargo test --locked
```

This independent workspace uses the [documented v1 protocol](https://github.com/RemakeLive/tiktools-provider-sdk/blob/2098603a0ea023f99934552c653148eba35bc901/README.md) at SDK revision 8354e07, matching the pinned [native host](https://github.com/RemakeLive/TikTools-app/tree/52b72ad2dfa64d1029eb18cb37073e97c1a67889/crates/tiktools-provider-host) and registry. It requires Git access to those dependencies. No provider package, lock seed, credentials, provider API or launcher enters the ordinary core.

The test builds a local SDK example, signs its provider.json with an ephemeral key and installs it under a temporary registry. It checks bad signatures, altered bytes, missing capability, an enabled signed selection, identity-bound Subscribe/Ingest, a synthetic follow after SessionStart, cooperative EOF, CLI execution, disable and removal. It uses the registry's installed source exclusively. The native host checks selection through spawn, protocol and identity, then handles one framed request. Preview accepts a single bounded batch for the requested stream and channel. The process is stopped on receipt or timeout. This is an operator-only smoke test. Native executables require trusted installation and OS isolation. Do not expose the CLI to remote callers or use a shared desktop registry.
