# RemakeBackend in standalone Blood

**Full migration is blocked.** The standalone Blood executable runs a loopback HTTP catalog with SQLite storage and a separate offline command mode. The server is a research target for synthetic data. Production features are incomplete. See the [viability report](VIABILITY.md) for results and gaps.

The earlier hybrid was removed from the working tree. All ten Rust workspace members, Cargo files, original tests, database migrations and deployment configuration match [the original master commit](https://github.com/RemakeLive/RemakeBackend/tree/cfa05cee6e5b82bd93f90935e144b9b9f36123bb). They remain available as a reference. The Blood package can be copied to an empty directory without them.

## Build and run

Use the [official Blood 0.0.22 release](https://github.com/anomalyco/blood/releases/tag/v0.0.22), [tagged installer](https://github.com/anomalyco/blood/blob/v0.0.22/tools/install/install.sh), and Clang 16 or later. For the tested Linux x86-64 installation the tarball SHA-256 was `f2189452575967f00d754e8a9c67dc6a915f9d8e8110b65514dcf52547e20b7b`, checked against the release's SHA256SUMS.txt and asset digest. Used the installer with --version 0.0.22, --archive and --checksums. This verifies consistency with the release. The [package lock](package.lock) pins nine official dependencies, including TOML, semver, HTTP and SQL adapters. Authority grants include transitive TLS dependencies even though this application never initiates TLS.

```sh
cd blood
blood pkg fetch
blood check
BLOOD_NO_VERDICT_CACHE=1 blood test --engine native
echo '{"op":"list","limit":2}' | blood run
blood build remake.main --release -o remake
echo '{"op":"summaries"}' | ./remake
echo '{"op":"get","kind":"profile","id":"profile-1"}' | ./remake
echo '{"op":"resolve","items":[{"kind":"overlay","id":"overlay-1"},{"kind":"plugin","id":"missing"}]}' | ./remake
echo '{"op":"equivalent","values":[{"n":1e18},{"n":1000000000000000000}]}' | ./remake
echo '{"op":"selections","changes":[{"key":"tts","action":"stage","value":{"schemaVersion":1,"pluginId":"tts","version":"1.0.0","enabled":true}}]}' | ./remake
```

Use only disposable synthetic data. Ordinary JSON input is bounded at 1 MiB per invocation. Bare JSON operations create no files. The sync, draft and mirror prefixes open a local database. Unknown operations return unsupportedOperation. The server and import commands use the same binary with broader capabilities declared in package.blood.

## Implemented behavior

| Operations | Actual port | Limits |
|---|---|---|
| list, get, resolve | Mixed plugin, profile, template and overlay projections, target/any filtering, ASCII-insensitive text matching, ranked keyset pagination, generation expiry and query binding, batch references with missing identities | Plain JSON cursor, synthetic IDs, one display manifest per plugin, maximum 50 per page or resolution. Search uses the selected localized summary. No user library, signed paths or installation decisions. |
| releases, versions, summaries | Descending total SemVer order with build metadata and stable ties, ASCII version/target order, latest stable by plugin, invalid release handling | Input describes display samples only. No publisher/key status, yanks, advisories, hashes or install references. Summaries and ASCII pages over 50 items return fixtureTooLarge. No SQL or wire continuation protocol for these operations. |
| present, assetLabel, overlayTitle | Unicode trimming and clipping, display categories, authors, dependencies, homepage display checks, label and title bounds. Overlay cards derive a display kind. | No package verification, script compilation or media handling. |
| variable, equivalent | Variable key/type/size rules and recursive JSON comparison by exact decimal digits and exponent, including nested arrays and objects | No sync write, general document admission or secret screening. Decimal exponents beyond ±1,000,000 are outside the model. Use unique JSON object keys. |
| checkPackage, completeFeed | Structural package pins and contiguous revision checks | No installation, synchronization or trusted preflight |
| libraryRecord, clientPage | Library schema, origin and v3 SDK page shape | Offline only. The original SDK rejects overlays. Missing updatedAt may serialize as null |
| planView | Format plan limits with explicit synthetic usage | No account lookup, assignment or enforcement |
| selections | Local plugin-selection snapshot validation, staging updates and deletes, monotonic remote observations, matching-edit resolution, explicit conflicts, rebase and discard | An ordered list of synthetic events, with optional initial snapshot. No account, credential store, durable writes, cloud transport or broader workspace sync. |

The built-in [sample](sample.blood) is used when data is absent. To replace it, supply a data object with generation (optional), plugins and documents arrays. The [models](catalog.blood) give their fields. IDs must be unique within kind. A previewVersion is a display value and conveys no trust or permission. [CLI transcripts](results/cli.json) show all 12 operations plus rejected requests. The client state model and event shapes are in [selections.blood](selections.blood).

## Loopback server

Build with the commands above. From this directory, use a newly created disposable directory. The server accepts no bind address, production environment configuration, account or secret. Use argv for migrate, sample, serve or inspect. The original stdin interface still accepts commands followed by EOF. Only the literal command `serve` listens, on 127.0.0.1 port 18967, over cleartext HTTP. Stop with Ctrl-C. Any local process can read the synthetic display data.

```sh
exe="$PWD/remake"
lab=$(mktemp -d)
cd "$lab"
"$exe" migrate
echo 'sync {"op":"put","legacy":false,"collection":"preferences","key":"desktop","value":{"schemaVersion":1,"theme":"dark"}}' | "$exe"
echo 'sync {"op":"snapshot","legacy":false}' | "$exe"
"$exe" sample
"$exe" serve
# From another local terminal
curl 'http://127.0.0.1:18967/api/v3/catalog/items?limit=2'
curl 'http://127.0.0.1:18967/api/v2/catalog/plugins/sample.demo/version-pages'
curl -H 'Content-Type: application/json' -d '{"items":[{"kind":"plugin","id":"sample.demo"}]}' http://127.0.0.1:18967/api/v3/catalog/items/resolve
```

`migrate` atomically replays the empty SQLite schema under its own version ledger in remake-lab.sqlite and initializes four additional lab tables. `sample` atomically imports [generation 1](sample.blood). Use `echo 'import {"generation":2,"plugins":[],"documents":[]}' | "$exe"` while stopped for another generation. Each successful import switches the active pointer and retains older generations. Import only synthetic public metadata. Durable imports require bounded semantic versions, unique release keys, and unambiguous document IDs. No network writes, credentials or real registry files. The application reads a whole immutable generation for a request and filters in memory. V2 pagination uses exclusive keys, V3 binds the opaque cursor to search, target, kind and generation. A newer generation expires V3 cursors. Documents expose display data and current revisions only. The laboratory accepts fixture IDs that are not production UUIDs. Metadata paths are strings for comparison. The corresponding registry files are unavailable.

[Route inventory](results/routes.csv) covers 214 literal registrations plus the merged Better Auth wildcard. Of 215 registrations, 16 have handlers. Two responses match directly, 13 are projections, and readiness returns 503 on the lab schema. The [199 absent samples](results/absent.csv) returned 404. Dynamic plugin dispatch and implicit HEAD are outside the count. V3 errors generate random correlation IDs with a timestamp fallback.

## Additional native entry points

Run in a **new disposable directory** each time. Never open an existing application database. The server has no protected routes or privileged actions. The journal and draft commands use one fixed synthetic partition named lab. They make no claim about who is running the program.

* `./remake inspect` reads raw bytes from stdin and reports PNG, JPEG or WebP header dimensions. It does not validate entire images.
* `sync` accepts a JSON [Edit](journal.blood). Operations include head, put, get, delete, list, snapshot, changes and advance. Set legacy to true for v1. See [restart and rollback checks](sync_contract.py).
* `draft` accepts a [DraftEdit](drafts.blood) for create, update, history, prune or delete. For template and profile edits without a digest, the native repository derives slug, title and digest from the document. The version and export operations retrieve a specific revision or all local template and profile revisions. The raw fixture path retains caller-supplied hashes as opaque data. No publication, rendering, signing or trusted content validation occurs. See [process examples](extended_contract.py).
* `mirror` accepts a [MirrorQuery](mirror.blood) for local display inspection of release rows. Supplying sample populates separate display tables. An empty registry returns null. [The repository tests](mirror_tests.blood) create an isolated nonempty mirror.
* Other bare JSON operations include pageQuery, publisherQuery, namespace, releaseQuery, commandId, libraryPaths, overview, planResponse, retryAfter and widget. The widget operation refuses all uncompiled templates.

## Local experiments added after f1b095e5

Run the executable by absolute path in a new private temporary directory. Use only synthetic input. These commands are independent of the server and never change its listener or register private routes.

* `config-plan` reads a [ConfigInput](configuration.blood) JSON object. It only describes bind, storage and database settings. `fixture-shape` reads a literal URL for offline grammar checks. No connection or restore operation follows.
* `catalog-read` reads [ReadQuery](reader.blood) JSON for one anonymous request on an unprivileged port at literal IPv4 loopback. [Examples](reader_contract.py) exercise the exact catalog and capabilities paths, response limits, cursor validation, origin pinning, and decimal strings. Use only an isolated fixture listener. Public document checks are for display diagnostics only. The code does not import content.
* `reconcile` reads an array of [ReplicaStep](replica.blood) values. `replica load`, `edit`, `save`, `snapshot`, `operation`, `guarded-save`, `legacy-load`, `legacy-edit` and `legacy-save` work under the fixed directory `remake-replica-lab`. Generation zero represents no saved workspace. A save uses the previous generation and complete candidate state. Guarded save reads a newline-terminated request, holds a lock and awaits coordinator instructions. See [store_contract.py](store_contract.py) for frame ordering, aborts and uncertain outcomes. This is a single synthetic partition with a separate file format. Never point it at desktop client state. No credential handling or authorization occurs.
* `workspace OP ORIGIN ACCOUNT` uses a separate directory per synthetic pair under `remake-replica-lab/workspace-v2`. Use origins like https://cloud.example and accounts like account-a. Operations include load, save, edit, snapshot, operation and hold. Hold waits for a byte on stdin. The operation lock is independent from local edits. This tests identity consistency only. It confers no access rights.
* `object put KEY SIZE SHA256` reads exactly SIZE bytes from stdin, between 1 and 134217728. Use a quarantine/UUID/UUID key and a lowercase hex digest. `object capture KEY SIZE` returns version metadata and `object download KEY SIZE SHA256` returns verified bytes. Uses `/usr/bin/sha256sum` and a private `remake-object-lab` directory. See [local examples](local_contract.py). Only use disposable fixtures.
* `dev` accepts setup, inspect, discover, changes, doctor, report, clean, test and a subset of db commands. Use a disposable trusted Cargo workspace. Test executes its build scripts and tests offline. Clean removes generated reports. The install and startup library tests use locally generated scripts in temporary directories. The startup trial supervises a non-SQL child through timeout and cleanup. No interactive installer, working database service or production backend is supplied. [dev_contract.py](dev_contract.py) builds the unchanged Rust CLI assertions with the path to a Blood invocation supplied at compile time.
* `inline-digests` uses Linux coreutils to check script and style bytes from the original HTML. The in-process PreviewApp mounts local fixture routes for tests only. The loopback server serves no admin UI. A system digest comparison establishes no trust in a release or document.

## Focused pass after 6c8f72e

* Run `widget-check` with a single synthetic backup document on stdin. It requires the trusted prebuilt Linux x86-64 tools-v0.1.3 asset at an absolute path in REMAKE_TOOLCHAIN_BIN or /usr/local/bin/tiktools-toolchain. See the [installation instructions](https://github.com/RemakeLive/RemakeBackend/blob/cfa05cee6e5b82bd93f90935e144b9b9f36123bb/docs/PREBUILT-WIDGET-TOOLCHAIN.md). The binary must remain in an operator-controlled directory. The [protocol](widget.blood) verifies the pinned digest, handles one bounded request and discards the generated bytes. It never evaluates the widget. The legacy bare widget operation remains structural only.
* `admin-preflight` reads ADMIN_URL and CLOUD_ADMIN_E2E_DATABASE_URL in an isolated synthetic environment. It never launches a service. `config-plan` also validates the three GOOGLE_JWKS interval settings, PEER_RELAY_URLS and RTC_STUN_URLS without network access.
* Bare JSON operations advisory and backupRestriction validate metadata. See [CLI fixtures](check_tools.py). The remaining new checks run as internal library tests. No additional public or private HTTP route was registered.

## Changes after e28aad6

* The no-argument, serve and migrate entry points check Railway deployment hints before opening the lab database. They refuse deployment even when the configuration is valid. The process never uses a supplied production database URL.
* Offline JSON operations uniqueId, discoveryCursor and readinessReason accept a text field. [CLI checks](check_tools.py) exercise all three.
* The replica omits unset writeEpoch and productGuarded fields, serializes productReceipts when present and accepts the former lab field aliases. Other fields retain the separate lab schema.
* [Backup operations](backups.blood) and [registry metadata](database.blood) run inside native SQLite tests with disposable fixtures. No private HTTP route, release operation or user-directed restore was added.

## Verification and scope

* [Native log](results/native.log) covers Linux x86-64, Debian 13.7, Clang 19.1.7, Blood 0.0.22. No interpreter or Rust application fallback is used. The loopback reader needs local networking. Unix tooling uses system programs including sha256sum. The dev test command explicitly runs Cargo in the selected workspace. System dynamic libraries are listed by ldd. No other runtime target or cross-build was verified.
* [CLI checks](results/cli.json) and [HTTP checks](results/integration.log) use isolated temporary directories. The latter force a mid-transaction failure, independently read the database, exercise restart, page 51 records, check changed filters and verify generation expiry. [Historical response pairs](results/wire.json) preserve both projections. In a ten-request workload, four complete JSON responses matched, including two empty collections. Six others matched on the fields selected in [contract.py](contract.py). The Rust side uses the reference binary's migrate command, then synthetic rows and a newly generated local secret. Blood never calls it.
* [SQLite DDL probe](results/schema.json) replays 64 explicit tables and 42 indexes in schema order against a fresh database using native sql.sqlite. All 106 executed and persisted, with SQLite integrity_check returning ok. This tests schema creation from Rust's final DDL. The test excludes sqlite_sequence and implicit indexes. It checks neither equivalent upgrades, constraint enforcement across every table, triggers, data migration, nor runtime repository parity. The server deliberately uses a separate database.
* [Source map](results/modules.csv) lists 510 tracked paths and 248 Rust files, with inline modules and broad gap classifications. [Tests](results/tests.csv) links all 470 default cases to source lines, additional execution status and adaptations. [Per-crate counts](results/parity.csv) are case counts, not line coverage. Names identify related assertions. A matching name never certifies full functional parity. No original suite was replaced.
* The [current reference run](results/reference.log) recorded 342 passes and 128 ignored. [Separate original runs](results/extra-rust.log) passed 120 PostgreSQL tests, the SDK epoch integration with its client child, and two startup tests. Four cases still require a live JWKS provider, staging registry with independent root, disposable ClamAV with staging packages, or a loopback sqld server. The separate runs were not one simultaneous workspace run.
* [Other tests](results/other-tests.csv) and [suite output](results/other-suites.log) cover the mock keychain, embedded Turso, Python supervisor, Node checks, admin Vitest and Playwright. The three browser tests used system Chromium, the original production UI build, real Rust API and a disposable postgres:18-bookworm database on loopback. Two native peer acceptance cases require the companion application and its lab launcher. The eight Node preflight refusals also passed on Blood. All 86 additional cases remain separate from the 470 default cases.

## Reproduction

From the repository root with the original pinned dependencies and toolchain available, use the following. The Rust test log must include Cargo's combined output. The comparative commands use an already installed compiler and disposable data. No production settings are needed.

```sh
# Use the existing trusted, pinned toolchain. Adjust this path to its actual location.
export REMAKE_TOOLCHAIN_BIN="$PWD/target/tools/tiktools-toolchain"
cargo build --locked --offline -p cloud-api
cargo test --workspace --offline --locked --no-fail-fast >/tmp/remake-cargo.log 2>&1
cd blood
node --test --test-reporter=tap ../scripts/test-admin-e2e-server.cjs >results/admin-reference.log
python3 inventory.py /tmp/remake-cargo.log
python3 verify.py ./remake
python3 integration.py ./remake
python3 absence.py ./remake
python3 lifecycle.py ./remake
python3 sync_contract.py ./remake
python3 extended_contract.py ./remake
python3 public_contract.py ./remake
BLOOD_NO_VERDICT_CACHE=1 blood test --engine native --json >results/dev.json
BLOOD_NO_VERDICT_CACHE=1 blood test --engine native --release --json >results/release.json
cp /tmp/remake-cargo.log results/reference.log
blood build remake.main --dev -o /tmp/remake-dev
for mode in dev release; do
  executable=/tmp/remake-dev
  if [ "$mode" = release ]; then executable=./remake; fi
  python3 admin_contract.py "$executable" >"results/admin-$mode.log"
  python3 dev_contract.py "$executable" >"results/$mode-cli.log" 2>&1
  python3 reader_contract.py "$executable" >"results/reader-$mode.log"
  python3 store_contract.py "$executable" >"results/store-$mode.log"
  python3 local_contract.py "$executable" >"results/local-$mode.log"
  python3 check_tools.py "$executable" >"results/tools-$mode.log"
done
python3 startup_contract.py
python3 sql_repro.py
# Requires the official pg, sql.pg, pool and dependency sources in the Blood package cache.
python3 pg_probe.py
python3 parity.py
python3 delta.py
python3 review.py
python3 measure.py /tmp/remake-dev >results/document-pairs.csv
```

The [dependency tree](results/dependencies.txt) and root README document the Rust reference. `cargo remake` drives the existing development tooling. Rust's cloud-api migrate and server commands remain the reference for real operations. The standalone experiment has no deploy command.

## Why full parity is blocked

The original server uses Axum, Tokio, Hyper and Tower with authenticated extractors, session and origin checks, streaming bodies, relay sockets, request limits, cancellation and shutdown. [Blood HTTP](https://github.com/anomalyco/blood/tree/v0.0.22/pkg/http) has routing and streaming facilities. Earlier native upstream tests exercised chunked input and SSE frames. They establish neither middleware parity nor transport safety. The [compiler project](https://github.com/anomalyco/blood/blob/v0.0.22/README.md) warns about ownership gaps and unaudited cryptography and TLS. Its WebSocket handshake also uses that stack. No sensitive control, access decision, TLS or signing path has been reimplemented, faked as successful or exposed.

[Blood SQL](https://github.com/anomalyco/blood/tree/v0.0.22/pkg/sql) and [PostgreSQL](https://github.com/anomalyco/blood/tree/v0.0.22/pkg/pg) libraries exist. The [isolated probe](results/pg-probe.json) verifies native codecs and the rejection of verify-full with a literal loopback IP before dialing. PostgreSQL authentication and optional TLS also rely on unaudited components. Those tests cannot establish Better Auth adapter behavior, SQLx/SeaORM transaction boundaries, locks, the 47 migration files, SQLite/libSQL remote behavior or atomic publication and recovery. The pinned Rust SDK, plugin verification, review workers, scanners, object storage and remote peer lifecycle need independent replacements and integration tests. Other ordinary application features remain unported as identified in the inventory. These are limits of this implementation. No general language impossibility was demonstrated.
