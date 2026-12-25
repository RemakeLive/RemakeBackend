# RemakeBackend

An experimental Rust service for a small, private TikTools workspace. It stores typed documents, exports authenticated backups and lists reviewed plugin metadata. A clean instance starts one local process, with no providers, downloads, account signup or background jobs.

**Scope** — Use a trusted Linux machine and disposable local data. The listener is IPv4 loopback only. No public deployment, old database upgrade or desktop client switch is part of this branch. [Read the migration decision](docs/decisions.md) before planning a cutover.

## First run

Use Rust 1.101 with Cargo, a C compiler, make, Python 3.11+ and curl. SQLite builds with the binary. The default build needs crates.io access on first use. It does not require the TikTools repositories. Start in the repository root.

```sh
make build
umask 077
mkdir .local
minimal/target/debug/minimal-cloud init .local/store
```

The last command creates a new directory. If it already exists, stop and use a different path for a fresh trial. Never point the command at existing service data. The following example creates one synthetic account and a private curl header file. It refuses to overwrite either file.

```sh
python3 - <<'PY'
import hashlib, json, secrets
token = secrets.token_hex(32)
account = dict(owner="demo", token_sha256=hashlib.sha256(token.encode()).hexdigest(),
               recovery_key=secrets.token_hex(32))
with open(".local/config.json", "x") as config:
    json.dump({"accounts": [account]}, config)
with open(".local/header", "x") as header:
    header.write("Authorization: Bearer " + token + "\n")
PY
minimal/target/debug/minimal-cloud serve .local/store < .local/config.json
```

Copy the printed `127.0.0.1:PORT` address. In a second terminal at the repository root, replace the example port with the printed port. The first request creates a non-secret counter and returns its server-issued revision.

```sh
umask 077
origin=http://127.0.0.1:49152
curl --fail-with-body -H @.local/header -X PUT "$origin/v1/documents/counter" \
  --json '{"expected_revision":0,"document":{"schema":"variable/v1","name":"counter","value":42}}'
curl --fail-with-body -H @.local/header "$origin/v1/documents"
curl --fail-with-body -H @.local/header "$origin/v1/backup" -o .local/export.json
```

Stop with Ctrl+C. Only repeat the serve command to restart. The port can change. Keep the owner name and recovery key stable. Losing the recovery key makes the stored records and exports unreadable by the service. The token and recovery key must stay private.

## Where to go next

- [Shared Manager UI](manager/README.md) covers the standalone catalog and the TikTools iframe contract.
- [Storage, identities and restore](docs/storage.md) covers a fresh-destination restore and key rotation limits.
- [HTTP client guide](minimal/README.md) defines the seven operations, record kinds, errors and exact SDK pin. [OpenAPI](minimal/openapi.json) and [JSON Schema](minimal/schemas.json) ship with the source.
- [Catalog and optional providers](docs/extensions.md) explains publisher verification and the separate synthetic SDK test.
- [Migration decisions](docs/decisions.md) maps retained TikTools workflows and the retired service surface.
- [Testing and measurements](docs/testing.md) describes local test requirements, observed behavior and timing.

The core runs with no Docker, database daemon, provider process or optional Manager UI. For Cargo directly, work in `minimal/` and run `cargo build --locked`.
