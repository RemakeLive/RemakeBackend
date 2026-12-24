# Local Rust experiment

[Decision and migration priorities](../docs/minimal/README.md) · [Measurements](../docs/minimal/results.md) · [JSON schemas](schemas.json)

Run from this directory on Linux with Rust 1.101 and Python 3.11+ with cryptography (tested with 50.0.0). No database or provider installation is required. The independent Cargo workspace keeps the parent dependency graph out of this build.

```sh
cargo build --locked
cargo test --locked
python3 tests/entry.py
target/debug/minimal-cloud schema | diff -u schemas.json -
cargo tree --locked -e normal,build
```

The Python suite starts the compiled binary on ephemeral IPv4 loopback ports, generates ephemeral accounts and test keys, and covers a restart. Use it as the runnable example. The server has **in-memory data only**. Export before stopping. Keep it private to a trusted development machine. No public ingress, TLS, durable writes, user enrollment or rate limiting are provided.

## Operator inputs

Run `target/debug/minimal-cloud serve < /private/path/config.json`. Read the bound address from stdout. The 1 MiB operator JSON is read once from stdin through EOF. Keep it outside the repository with owner-only permissions. Its only required property is a nonempty `accounts` array. Each entry contains

- `owner`, a stable lowercase ASCII identifier beginning with a letter, then letters, digits or hyphens, at most 64 bytes
- `token_sha256`, lowercase SHA-256 hex of the ASCII bearer token, itself 32 random bytes encoded as 64 lowercase hex characters
- `recovery_key`, a separate 32 random bytes encoded as lowercase hex

Generate fresh independent values with an operating-system random generator. Never reuse a recovery key across accounts or trust domains. Keep it separate from portable files. The key authenticates the snapshot and remains necessary for recovery after token rotation. Exported data is readable JSON. Protect it as private data.

Every registered operation requires `Authorization: Bearer <token>`. Use JSON for request bodies (8 KiB limit). The owner comes only from authentication. The four explicit method/path pairs are listed below. Axum also provides HEAD for GET routes.

| Operation | Behavior |
|---|---|
| PUT /v1/document | Submit `{"schema":"preferences/v1","theme":"dark","reduced_motion":true}`. Replaces the current value and increments the revision. Single-writer, last write wins. |
| GET /v1/backup | Export the current document, owner, revision and MAC in a backup/v1 envelope. Empty slots return 404. |
| POST /v1/backup | Import a complete envelope to the same owner's empty slot. A mismatched MAC or owner returns 422. An occupied slot returns 409. No partial writes. |
| GET /v1/catalog | List operator-approved signed references. Defaults to an empty array. |

Serde defines versioned shapes in src/lib.rs and src/catalog.rs. Each top-level entry in schemas.json is a standalone JSON Schema with its own definitions. Runtime checks also enforce identity, bounds, signatures and review policy. Backup authentication covers the fixed backup/v1 domain separator and typed snapshot serialized in field order. Never reorder those fields in v1. Unknown schema tags fail. No SQL, panel DDL or user code runs.

## Offline catalog

Optional `publishers` maps reviewed owner slugs to pinned Ed25519 public keys in hex. Optional `reviews` contains Review values from the catalog schema. Both inputs belong to the trusted operator. Never take the key or approval decision from a submitter. A release pins publisher, plugin, numeric version triple, source commit and SHA-256. Check the exact message format in Review::signed_bytes and the independent Python signer in tests/entry.py. This is an experimental signed metadata receipt. It grants no installation, package verification, registry or official publication authority.

The only URL layout derives GitHub repository commit and versioned release links from restricted identifiers. No URL submission, forwarding, fetching or binary storage. Review repository ownership, artifact durability, provenance and package signatures separately. Multiple reviews of the same identity and version fail startup. Disable a listing by setting its review to false and restarting after export. A valid signature from a configured pin is required for every visible record.

`target/debug/minimal-cloud verify SHA256 LOCAL_FILE < /private/path/config.json` checks an explicitly supplied local copy up to 64 MiB against an approved signed digest. It never installs or executes those bytes. A self-hoster may keep a verified copy outside the service under separate retention controls. Recheck approval and integrity on every use. A digest match alone cannot replace the existing installer trust chain.

## Separate synthetic provider lane

```sh
cd providers
cargo test --locked
```

This independent workspace uses the [documented v1 protocol](https://github.com/RemakeLive/tiktools-provider-sdk/blob/2098603a0ea023f99934552c653148eba35bc901/README.md) at SDK revision 8354e07, matching the pinned [native host](https://github.com/RemakeLive/TikTools-app/tree/52b72ad2dfa64d1029eb18cb37073e97c1a67889/crates/tiktools-provider-host) and registry. It requires Git access to those dependencies. No provider package, lock seed, credentials, provider API or launcher enters the ordinary core.

The test builds a local SDK example, signs its provider.json with an ephemeral key and installs it under a temporary registry. It checks bad signatures, altered bytes, missing capability, an enabled signed selection, identity-bound Subscribe/Ingest, a synthetic follow after SessionStart, cooperative EOF, CLI execution, disable and removal. It uses the registry's installed source exclusively. The native host checks selection through spawn, protocol and identity, then handles one framed request. Preview accepts a single bounded batch for the requested stream and channel. The process is stopped on receipt or timeout. This is an operator-only smoke test. Native executables require trusted installation and OS isolation. Do not expose the CLI to remote callers or use a shared desktop registry.
