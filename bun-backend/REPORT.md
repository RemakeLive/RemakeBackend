# RemakeBackend Bun and Clever experiment

The independent branch starts at master `cfa05cee6e5b82bd93f90935e144b9b9f36123bb`. The tested implementation is [407b476](https://github.com/RemakeLive/RemakeBackend/commit/407b47678b2b5faf666c7936795c4ef51bcb4a9b). Later evidence and documentation commits do not change the service. There was no merge or deployment.

**Recommendation** Keep the branch experimental. The measured media edit cycle is promising. The current service cannot replace the Rust backend. Only 251 of 470 original cases have complete mapped Bun checks. The prototype uses more resident memory in the matched HTTP experiment.

## What runs

Bun 1.5.0 runs TypeScript with Hono 5.0.5, Better Auth 1.7.32, Zod, semver, bun:sqlite and node-postgres. SQLite starts without an external database. Both modes run without Cargo or a Rust service. See the [run instructions](README.md).

- Browser signup, email and username login, availability, username assignment, session lookup and sign-out use Better Auth. Protected routes use server-side sessions. The adapter rejects Authorization headers, requires a matching Origin on mutations and applies a shared local auth budget. This is a more restrictive local setup with different rate-limit semantics. Native bearer, desktop handoff, provider login, step-up and scoped grants remain unavailable.
- [SQLite history](capture-history.py) captures SQL from the reference driver in a disposable Rust copy. Standalone replay over 22 stages matched [92 cloud definitions and all ledger names in order](evidence/history.txt). Tests reopen between stages, exercise conditional columns and refuse populated placeholder loss and ledger gaps. New Bun stores initialize Better Auth and replay with a local plan adjustment from team to max. They retain separate Bun markers. Earlier flattened experimental files retain their original checks. Standalone DDL equivalence does not authorize service startup on a Rust identity store. SQLite uses one handle.
- PostgreSQL 17.12 on loopback ran all 47 original migrations with advisory locking, SHA-384 checksums and a SQLx-style ledger. [Process tests](postgres.test.ts) exercise migration-only exit, server readiness, incompatible schema refusal and staged upgrades preserving seeded rows. [Epoch tests](epochs.test.ts) delay request bodies and pause actual transactions to measure write ordering. Both drivers drain HTTP on shutdown. A separate [sqld lane](sqld.test.ts) uses the HTTP libSQL client against a fresh checksum-pinned loopback process. It replays the 22 migrations twice and checks transaction rollback and foreign-key error classification. Version 0.24.32 returns the primary SQLite constraint code with diagnostic text, so this path also checks the specific message. Hosted libSQL, production upgrades and cross-runtime identity transfer remain unverified.
- Cookie v1 supports plugin selections and automation profiles on both drivers. [Legacy client](selections.ts) stages edits in memory, reconciles equal conflicts and requires explicit resolution for different remote values. Its rebuild reads a head, checks exclusive ordered continuation across pages, preserves pending edits and catches up the feed before publishing. PostgreSQL covered a 106-row punctuation boundary. Bare IDs stage locally but the v1 service requires dotted IDs. The export decoder checks account binding and sensitive fields offline. The account export endpoint remains missing.
- [Client storage](client-store.ts) partitions workspace files by account and origin. Generation checks and contention tests span child processes. Loopback cookie tests persist edits, push, pull and observe deletion. Full native SDK compatibility, exact JSONB decimal normalization and automatic handling of ambiguous writes remain open. A lost reply stays unconfirmed until explicit review. Tests cover stale absence across reload, expired cursors, snapshot rejection, generation-bound resolution, capacity and v1 cutover. The loopback client supports anonymous capability discovery and conditional workspace CRUD. Native header checks remain partial. Product decision receipts preserve generation and intent across restart, rebuild and acknowledgment. Recovery checks reject stale decisions. This state format is specific to Bun. A separate [decimal comparator](decimal-wire.ts) uses original JSON tokens and decimal.js. The main persistence and client value types still cannot round-trip all Rust numbers.
- Account roles gate plan assignment and read-only admin overview, publisher queue and redacted audit access inside transactions. Both drivers test revocation. The queue is seeded directly because publisher onboarding is unavailable. The service handles usage, notification listing, marking read and reviewer fan-out. The repository fan-out helper has no automatic wiring to the absent plugin review workflows.
- Workspace sync supports six portable collections, ETags, atomic per-user cursors, epoch barriers and enforcement, bounded history, change feeds, snapshots and tombstones. Validation refuses unsafe integer values and additional reserved object keys. JavaScript number parsing, canonical JSON and Unicode edge cases do not establish byte parity with serde or PostgreSQL JSONB.
- On both drivers, templates and profiles support draft versions, immutable history, independent review, withdrawal, audit writes, public listing, fork metadata and owner-only provenance. V3 projects document items, batches and query-bound cursors in the no-active-generation state. Anonymous plugin list and detail routes exist on both drivers. Both serve bounded, generation-pinned summaries and version pages. PostgreSQL tests use seeded rows with 56 IDs and 71 versions, live yanks and an advisory size limit. Advisory validation has no moderation endpoint. Missing generations surface as a not-found error. The client checks page identity, paths, ordering and exact large cursors. The [earlier catalog tests](https://github.com/RemakeLive/RemakeBackend/blob/361fcb7/apps/cloud-api/test/static-registry-catalog.test.ts) informed fixture design only. The signed generation and overlay pipelines are absent. Asset endpoints implement bounded raster header inspection, digest deduplication, rename, keyset lists, owner reads, reference checks and deletion. Overlay references were seeded directly, including a PostgreSQL HTTP delete check against a URN. The cookie SDK supports private draft listing, version history, mutations and validation. SQLite audit and conditional repair record operator receipts for reviewed canonical documents only.
- Named and uploaded backups support preview and transactional restoration of workspace, legacy data and raster assets with retained IDs. Both support draft library history. PostgreSQL rejects published, fork and media data in this path. Unsupported media documents are excluded from the supported contract. [Offline recovery](offline.ts) verifies the database dump and object set, checks the restored inventory against the snapshot and publishes a fresh SQLite file last. The CLI drill tests corruption, wrong backend, missing kind and occupied targets. [PostgreSQL recovery](recovery.test.ts) stages a populated pre-v2 database through v2, digest and current migrations. It uses an exported transaction snapshot for pg_dump, checks object digests, restores its own archive to a fresh database via pg_restore, compares every public table and checks login and object bytes. This is a fixture drill only. Full trust and review history, exact lock assertions, authenticated archives and crash recovery across volumes remain open. [Raw SQLite preview](restore-preview.ts) stages workspace, legacy, library, media and asset repository rows transactionally in a separate in-memory database. Media returns as draft and foreign collisions roll back. This covers the storage fixture only. The public import still rejects unsupported media. [Quarantine](quarantine.ts) uses the AWS SDK with a local bucket-versioning response and synthetic keys. Tests check signed upload headers and attachment version parameters. Local capabilities use node:crypto HMAC and bind origin, object, content, expiry and operation. Immutable local objects have no public route. No real S3 service was contacted.
- The [Bun developer CLI](dev.ts) supports setup, local cleanup, status, doctor, test, report, environment diagnostics, source classification and database health. [Loopback PostgreSQL answered SQL](evidence/health.json) but correctly failed the pgrust identity requirement. A positive pgrust probe was unavailable. Classification does not start a Cargo watcher. Explicit local prebuilt installation stages a trusted release, probes versions and verifies manifest hashes. The acceptance fixtures use synthetic executables like the original tests. A missing engine, busy port, missing confirmation or stopped server fails closed. Managed cluster initialization, startup timeout, shutdown and actual database reset remain missing. Offline command planning and Cargo transcript parsing do not execute the Rust backend.
- Security headers, liveness and readiness, desktop login files and optional dashboard static serving work locally. The desktop authentication flow and admin UI were not verified end to end. Capability advertisements omit unsupported areas. [Offline configuration checks](config.ts) cover the ten reference parser scenarios. The service still refuses hosted deployment settings.
- [Signed webhook tests](integrations.test.ts) cover real PostgreSQL and SQLite HTTP flows. A dedicated synthetic 32-byte key enables the provider. AES-256-GCM binds a sealed secret to its connection UUID. The server authenticates the timestamp and raw body with HMAC-SHA256, restricts owner reads and revocation, and bounds event history. The key is read at startup. Removing it takes effect on reload. The Bun listener additionally requires a matching Origin and omits automatic key derivation from AUTH_SECRET. Operation dispatch remains unavailable. No external webhook integration was exercised.
- Other missing areas include native sync, account lifecycle and exports, publisher management, signing and key custody, package verification, moderation of plugins, registry promotion, hosted object stores, workers, scanner, relay, remote sessions, WebRTC and TLS deployment. Existing Rust sources, SDK, CLI and deployment files remain reference material. Bun never invokes the Rust backend. No interoperability claim is made for existing desktop clients. Do not expose this loopback experiment through a public proxy.

## Evidence and counting

The base matches the merge base of the earlier Clever branch. The earlier target list, excluding its single added test, was cross-checked against a fresh `cargo test --locked --workspace -- --list` and unique source locations. No other experiment additions count. [Features and modules](evidence/features.json), [Cargo listing](evidence/rust-list.txt), [reference results](evidence/rust.txt), [per-case matrix](evidence/parity.json), [route matrix](evidence/routes.json).

| Original case status | Count |
|---|---:|
| Passed in a mapped Bun fixture | 251 |
| Partial assertions or different lifecycle | 23 |
| External fixtures blocked | 3 |
| Unported | 193 |
| Total | 470 |

A passed mapping means the identified reference scenario and assertions ran under Bun, sometimes using SQLite in place of PostgreSQL. It does not certify the original driver or all feature behavior. Paths in the manifest are relative to bun-backend. Assertion numbers refer to the mapped test file. Unmapped cases retain the Rust fixture location and null Bun evidence. No unchanged Rust client or tooling test is counted as a Bun pass.

The [combined Bun log](evidence/bun.txt) records 286 tests and 7,146 expectations with zero failures. The [default discovery run](evidence/bun-sqlite.txt) passed 257 without optional fixtures. [Typecheck](evidence/typecheck.txt) and [65 focused integration checks](evidence/integration.txt) passed. These runs overlap. Supplemental checks and partial scenarios do not increase the original denominator.

### The 104-case queue at 2f2cce5

[Queue decisions](queue.json) link each original ID to its scope or specific missing prerequisite. [Counts](evidence/queue-status.json) retain the prior workstream assignment. The broad application and catalog groups include native identity, signed publication and remote sessions. The manifest records source assertion lines, fixture ranges, JUnit IDs and lane membership. This is a scenario-level mapping with targeted manual review. It is not a line-by-line independent audit of every assertion in the repository.

| Workstream | Passed | Partial | Unported |
|---|---:|---:|---:|
| Application and persistence | 4 | 3 | 11 |
| Catalog, library and media | 4 | 4 | 18 |
| Client and durable sync | 14 | 4 | 6 |
| Configuration and lifecycle | 10 | 0 | 0 |
| Developer tools | 15 | 2 | 1 |
| Storage and recovery | 7 | 0 | 1 |
| Total | 54 | 13 | 37 |

Nine outstanding queue cases need ordinary implementation. These include lossless JSONB persistence and serde-compatible digests, overlay and package handling, and state serialization. Another 41 require verified integrations, including native transport, publisher and signing authority, authenticated peer sessions or managed pgrust. This category also entails missing code. It does not indicate a platform impossibility. No VM-wide blocker was established. Three excluded external Rust fixtures remain separate from these 104. [All outstanding work](evidence/outstanding.json) and [unported families](evidence/remaining.json) cover the full inventory.

The two-login race produced exactly one successful conditional write. V1 isolation, 50 plus six changes, expiration, snapshot and tombstone checks passed. Missing account exports keep that case partial. The original variables and v1 rebuild fixtures include native SDK integration, so their loopback cookie equivalents also remain partial. Isolated client protocol scenarios use synthetic HTTP replies where the Rust tests do. The application-level SDK child still needs native authentication. HTTP Origin rejection is distinct from an actual WebSocket handshake. PostgreSQL receipt expiry checks leave running commands untouched but no live relay delivers results.

### Local developer feedback

[Lane harness](check-lanes.py), [expected IDs](lanes.json), [JUnit-derived results](evidence/cli.json), [missing fixture checks](evidence/cli-missing.json) and [raw timings](evidence/cli-timing.json). The CLI passed 45 unit, 212 local, 27 PostgreSQL, one archive recovery and one sqld case. It retains separate per-lane results with durations and exact file/name identities. Every full run checked all five lists. Missing PostgreSQL, recovery and sqld settings yielded nonzero exits and not_run. The same 45 fast IDs passed in three runs with fixture settings and three without. Median elapsed time including CLI startup was **101 ms** for the fast lane and **12.57 s** across three full runs. These scopes differ and the figures describe local feedback options only. Typechecking and Clever verification are separate.

The matrix covers 215 explicit method/path entries including seven optional static mounts and one delegated Better Auth wildcard. There are 13 registered, 72 partial, one explicitly unsupported and 129 unported. The [92 SQLite registrations](evidence/hono.json) and [92 PostgreSQL registrations](evidence/hono-pg.json) include concrete auth paths under one wildcard. No implicit HEAD expansion is counted. Registration alone proves no behavior.

**Rust baseline** Rust 1.101.0 and the locked workspace compiled on the saved Cloud VM. Three widget tests first failed without the compiler. After the repository installer verified its pinned widget release, the normal workspace run passed 342 distinct cases with 128 ignored. A nested subprocess repeated a case. The selected ignored runs added 121 PostgreSQL cases, the SDK parent and its actual child, one PostgreSQL recovery test and one loopback sqld test. This yields 467 distinct successful reference cases. Google live JWKS, the independent staging registry and real ClamAV staging scan were excluded. No production credentials or external test targets were used.

A [focused rerun](evidence/reference-refresh.txt) reconfirmed 45 SQLite, 19 workspace state, 12 workspace store and two environment cases. One nested child repeated and one SQLite case was ignored. These runs overlap the original baseline. The [queue refresh](evidence/reference-queue.txt) passed 35 developer-tool cases, 19 workspace-state cases, one decimal contract and the SQLite atomic restore fixture with locked offline Cargo dependencies.

The filtered Rust logs retain target headings, test outcomes and totals. The five sections record the ordinary workspace run, isolated PostgreSQL tests, isolated real SDK contract, serialized recovery drill and sqld smoke. Disposable PostgreSQL ran on loopback with SCRAM. The recovery drill used matching Debian PostgreSQL 17.12 server and client tools. The other PostgreSQL tests used the local embedded PostgreSQL 19 beta package. Loopback sqld used the checksum-checked libSQL server v0.24.32. These fixtures were stopped after testing.

## What Clever established

The [official installer log](evidence/installer.txt) includes the script and release digests. The retrieved Linux x86-64 0.4.2 archive matched the official sidecar before installation. Landlock was unavailable. The official script automatically selected its documented checksum-checked tar path after the sandboxed installer exited 70. No sandbox override was set.

[Rules](rules.clvr) adapt the prior nine pagination laws and add a page-size predicate and an overflow-safe capacity check. The kernel proved **12 laws**. Lean was not started. The generated JS module runs in Bun for notification limits, list limits and transactional workspace, asset and backup quotas. The review scan is exercised only in reference comparisons. The suite compares pagination on 1,027 inputs and checks capacity across 343 triples plus JS boundary checks.

The intentionally false control passed checking and failed proving with exit 4. The exact diagnostic was `false: the SAT solver found inputs for which the claim is false or traps`. No counterexample values were emitted. [Transcript](evidence/proof.txt), [positive results](evidence/rules.json), [negative result](evidence/control.json). These proofs cover bounded functions only. They do not cover the compiler, JS adapter, SQLite, authentication, concurrency or service.

## Matched developer measurements

### Persisted SDK workflow

[Harness](bench/workspace/run.py) and [all six samples](evidence/workspace-pairs.jsonl) use the real Rust cloud-client store and Bun workspace client store. A seed process stages 16 plugin selections. A separate process checks generation one and all pending edits before timing tests and HTTP. The repeat at 53bcfc5 used unchanged SDK sources through 407b476. Some unrelated repository inspection and package setup occurred during the Rust builds. Treat small differences cautiously. Three alternating pairs used fresh output directories and populated package caches. Setup measures offline Cargo workspace fetch or Bun fixture install. Dependency scopes differ, so these numbers cannot establish a cold download advantage. Rust debug builds omit debug symbols. The Bun build bundles the fixture, and tests and watch run TypeScript directly. Typechecking is separate.

Medians in milliseconds except memory. The four tests cover restart, account isolation, stale save and the size threshold. A temporary edit changes 16 to 17 for the focused restart test and reverts for the full four. The HTTP edit changes 16 to 15 and waits for a status change from 200 to 400. Bun watch restarts the process. Rust stops, rebuilds and restarts. Neither uses in-process hot reload.

| Measurement | Bun | Rust |
|---|---:|---:|
| Offline package setup | 7.544 | 265.767 |
| Clean build | 13.501 | 17283.467 |
| Unchanged build | 12.068 | 146.163 |
| Seed process | 58.755 | 6.045 |
| Reopen process | 40.369 | 1.799 |
| First four tests | 95.165 | 346.612 |
| Unchanged tests | 84.839 | 146.075 |
| Changed focused test | 61.532 | 324.700 |
| Changed four tests | 86.407 | 293.572 |
| Server to first success | 42.876 | 5.062 |
| HTTP median | 0.805 | 0.603 |
| HTTP p95 | 1.536 | 0.693 |
| Resident KiB | 68940 | 2684 |
| Edit to changed response | 49.833 | 296.144 |

The diagnostic endpoints reopen durable state on each request using Bun.serve or a small Rust TCP listener. Each trial closes connections after each request, warms up 20 times and measures 200 sequential requests. RSS is the server PID from /proc. Bun reduced test and edit latency in this fixture but took longer to start and reopen state, served reads more slowly and used more memory. These are SDK fixture results. Full-service comparisons remain unavailable because the implemented feature sets differ.

### Earlier media fixture at 391fa1f

Three alternating pairs per cache condition on the same Linux x86-64 VM, 4 CPU quota and 16 GiB memory. Each pair uses a fresh project, the same four raster test scenarios, one focused case, the reference Rust inspection module with Axum and the ported TypeScript module with Hono. The two benchmark servers implement the same local PNG inspection POST. They omit auth, storage and the rest of the product. [Harness](bench/run.py), [fresh-cache samples](evidence/cold.jsonl), [warm-cache samples](evidence/paired.jsonl).

Medians in milliseconds except RSS. Fresh package caches are separate per trial. Toolchains and the OS page cache are already present. Cargo fetch and Bun install perform different package-manager work. Transfer time varied substantially. Builds compare a Rust debug binary to a Bun bundle, with typechecking separate. The full column scope is four media cases only.

| Measurement | Bun fresh | Rust fresh | Bun warm | Rust warm |
|---|---:|---:|---:|---:|
| Install or fetch | 87.85 | 6818.01 | 9.73 | 49.58 |
| Clean build | 5.02 | 6707.47 | 8.84 | 6926.26 |
| Unchanged build | 4.42 | 27.57 | 4.03 | 27.97 |
| First tests after build | 5.14 | 174.86 | 4.97 | 186.87 |
| Unchanged tests | 4.26 | 28.28 | 4.21 | 29.05 |
| Changed focused test | 3.88 | 142.84 | 5.41 | 138.03 |
| Changed full media tests | 4.69 | 176.72 | 3.64 | 138.51 |
| Process to first success | 9.06 | 4.69 | 12.44 | 4.58 |
| Edit to changed HTTP result | 9.61 | 209.44 | 26.75 | 224.29 |
| HTTP median | 0.039 | 0.071 | 0.061 | 0.080 |
| HTTP p95 | 0.064 | 0.142 | 0.180 | 0.151 |
| Resident KiB after requests | 32724 | 3688 | 32616 | 3696 |

Changed tests toggle the maximum dimension between 4096 and 4095 in temporary copies. Edit-to-ready changes that limit to 63 and waits for a 64-pixel PNG to switch from HTTP 200 to 400. Bun uses actual watch-mode restart. Rust stops, rebuilds and restarts. Probes poll every 3 ms. HTTP samples use one sequential keep-alive client, 50 warmups and 500 measured calls per trial. RSS comes from the server process in /proc. Neither concurrency scaling nor production throughput was measured. The three-pair samples support further investigation of local iteration time only.

## Issue-ready summary

**Keep the Bun port local.** At 407b476, 251 of 470 original scenarios have passing mappings, 23 are partial, 193 unported and three excluded. The 104-case queue added 54 passes. The five explicit CLI lanes check 286 JUnit IDs, with a 101 ms median for the 45 fast checks. The paired persisted SDK edit median was 50 ms for Bun and 296 ms for Rust, with 68,940 and 2,684 KiB median RSS respectively. Whole-backend speed remains unknown. Prioritize lossless numeric transport and transactional digest handling, private overlay and package contracts, then verified native session and account lifecycle integration. No issue, pull request, merge or deployment was made.
