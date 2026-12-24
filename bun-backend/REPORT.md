# RemakeBackend Bun and Clever experiment

The independent branch starts at master `cfa05cee6e5b82bd93f90935e144b9b9f36123bb`. The tested implementation is [70192fd](https://github.com/RemakeLive/RemakeBackend/commit/70192fdb4e5371fe390e06255eb9dc217c048848). Later evidence and documentation commits do not change the service. There was no merge or deployment.

**Recommendation** Keep the branch experimental. The measured media edit cycle is promising. The current service cannot replace the Rust backend. Only 162 of 470 original cases have complete mapped Bun checks. The prototype uses more resident memory in the matched HTTP experiment.

## What runs

Bun 1.5.0 runs TypeScript with Hono 5.0.5, Better Auth 1.7.32, Zod, semver bun:sqlite and node-postgres. SQLite starts without an external database. Both modes run without Cargo or a Rust service. See the [run instructions](README.md).

- Browser signup, email and username login, availability, username assignment, session lookup and sign-out use Better Auth. Protected routes use server-side sessions. The adapter rejects Authorization headers, requires a matching Origin on mutations and applies a shared local auth budget. This is a more restrictive local setup with different rate-limit semantics. Native bearer, desktop handoff, provider login, step-up and scoped grants remain unavailable.
- SQLite starts from the Cloud DDL extracted from a new Rust reference file with 22 migration markers. The [extractor](schema-export.py) exports 58 tables and 33 indexes and adds local throttling. Bun maintains its own fingerprint and Better Auth tables. The plan check uses max per the API and later PostgreSQL migration. This does not replay historical SQLite upgrades or import Rust identities. A single local database handle substitutes for a one-connection pool.
- PostgreSQL 17.12 on loopback ran all 47 original migrations with advisory locking, SHA-384 checksums and a SQLx-style ledger. [Process tests](postgres.test.ts) exercise migration-only exit, server readiness, incompatible schema refusal and staged upgrades preserving seeded rows. [Epoch tests](epochs.test.ts) delay request bodies and pause actual transactions to measure write ordering. Both drivers drain HTTP on shutdown. No remote libSQL adapter, existing production database upgrade or cross-runtime identity transfer was tested.
- Cookie v1 supports plugin selections and automation profiles on both drivers. [Legacy client](selections.ts) stages edits in memory, reconciles equal conflicts and requires explicit resolution for different remote values. Bare IDs stage locally but the v1 service requires dotted IDs. The export decoder checks account binding and sensitive fields offline. The account export endpoint remains missing.
- [Client storage](client-store.ts) partitions workspace files by account and origin. Generation checks and contention tests span child processes. Loopback cookie tests persist edits, push, pull and observe deletion. Full native SDK compatibility, exact JSONB decimal normalization and uncertain write recovery remain open.
- Account roles gate plan assignment inside the transaction. The service handles usage, notification listing, marking read and reviewer fan-out. The repository fan-out helper has no automatic wiring to the absent plugin review workflows.
- Workspace sync supports six portable collections, ETags, atomic per-user cursors, epoch barriers and enforcement, bounded history, change feeds, snapshots and tombstones. Validation refuses unsafe integer values and additional reserved object keys. JavaScript number parsing, canonical JSON and Unicode edge cases do not establish byte parity with serde or PostgreSQL JSONB.
- On SQLite, templates and profiles support draft versions, immutable history, independent review, withdrawal, audit writes, public listing, fork metadata and owner-only provenance. V3 projects document items, batches and query-bound cursors in the no-active-generation state. Anonymous plugin list and detail routes exist on both drivers. Only the empty generation was exercised on PostgreSQL. SQLite also serves bounded, generation-pinned summaries and version pages. Missing generations surface as a not-found error. The client checks page identity, paths, ordering and exact large cursors. The [earlier catalog tests](https://github.com/RemakeLive/RemakeBackend/blob/361fcb7/apps/cloud-api/test/static-registry-catalog.test.ts) informed fixture design only. The signed generation and overlay pipelines are absent. Asset endpoints implement bounded raster header inspection, digest deduplication, rename, keyset lists, owner reads, reference checks and deletion. Overlay references were seeded directly in a repository fixture.
- Named and uploaded backups support preview and transactional restoration of workspace, legacy data and raster assets with retained IDs. SQLite supports draft library data. PostgreSQL refuses nonempty library sections. Unsupported media documents are excluded from the supported contract. [Offline recovery](offline.ts) verifies the database dump and object set, checks the restored inventory against the snapshot and publishes a fresh SQLite file last. The CLI drill tests corruption, wrong backend, missing kind and occupied targets. It does not implement coordinated PostgreSQL dumps, authenticated archives or crash recovery across volumes. Immutable local objects have no public route.
- The [Bun developer CLI](dev.ts) handles project setup, local cleanup, status, doctor, test and report. Toolchain installation, native binary management and database orchestration are incomplete.
- Security headers, liveness and readiness, desktop login files and optional dashboard static serving work locally. The desktop authentication flow and admin UI were not verified end to end. Capability advertisements omit unsupported areas. Integration provider discovery is empty and the operation endpoint returns 501.
- Other missing areas include native sync, account lifecycle and exports, publisher management, signing and key custody, package verification, moderation of plugins, registry promotion, hosted object stores, workers, scanner, relay, remote sessions, WebRTC, webhooks and TLS deployment. Existing Rust sources, SDK, CLI and deployment files remain reference material. Bun never invokes the Rust backend. No interoperability claim is made for existing desktop clients. Do not expose this loopback experiment through a public proxy.

## Evidence and counting

The base matches the merge base of the earlier Clever branch. The earlier target list, excluding its single added test, was cross-checked against a fresh `cargo test --locked --workspace -- --list` and unique source locations. No other experiment additions count. [Features and modules](evidence/features.json), [Cargo listing](evidence/rust-list.txt), [reference results](evidence/rust.txt), [per-case matrix](evidence/parity.json), [route matrix](evidence/routes.json).

| Original case status | Count |
|---|---:|
| Passed in a mapped Bun fixture | 162 |
| Partial assertions or different lifecycle | 6 |
| External fixtures blocked | 3 |
| Unported | 299 |
| Total | 470 |

A passed mapping means the identified reference scenario and assertions ran under Bun, sometimes using SQLite in place of PostgreSQL. It does not certify the original driver or all feature behavior. Paths in the manifest are relative to bun-backend. Assertion numbers refer to the mapped test file. Unmapped cases retain the Rust fixture location and null Bun evidence. No unchanged Rust client or tooling test is counted as a Bun pass.

The [combined Bun log](evidence/bun.txt) records 174 tests and 5,824 expectations with zero failures. The [default run](evidence/bun-sqlite.txt) and [CLI](evidence/cli.json) each passed 160 without the optional PostgreSQL fixtures. [Typecheck](evidence/typecheck.txt) and [33 focused tests](evidence/integration.txt) passed. These overlapping runs are counted once. The original 49 mapped passes at ab830aa increased by 113. Six partial cases cover cookie sync isolation, username handling, publication cleanup, offline recovery, SQLite remote boundaries and guarded asset deletion. [Remaining work by area](evidence/remaining.json) tracks 299 unported cases. These are implementation gaps, not demonstrated platform limits.

The matrix covers 215 explicit method/path entries including seven optional static mounts and one delegated Better Auth wildcard. There are 13 registered, 64 partial, one explicitly unsupported and 137 unported. The [84 SQLite registrations](evidence/hono.json) and [60 PostgreSQL registrations](evidence/hono-pg.json) include concrete auth paths under one wildcard. No implicit HEAD expansion is counted. Registration alone proves no behavior.

**Rust baseline** Rust 1.101.0 and the locked workspace compiled on the saved Cloud VM. Three widget tests first failed without the compiler. After the repository installer verified its pinned widget release, the normal workspace run passed 342 distinct cases with 128 ignored. A nested subprocess repeated a case. The selected ignored runs added 121 PostgreSQL cases, the SDK parent and its actual child, one PostgreSQL recovery test and one loopback sqld test. This yields 467 distinct successful reference cases. Google live JWKS, the independent staging registry and real ClamAV staging scan were excluded. No production credentials or external test targets were used.

The filtered Rust logs retain target headings, test outcomes and totals. The five sections record the ordinary workspace run, isolated PostgreSQL tests, isolated real SDK contract, serialized recovery drill and sqld smoke. Disposable PostgreSQL ran on loopback with SCRAM. The recovery drill used matching Debian PostgreSQL 17.12 server and client tools. The other PostgreSQL tests used the local embedded PostgreSQL 19 beta package. Loopback sqld used the checksum-checked libSQL server v0.24.32. These fixtures were stopped after testing.

## What Clever established

The [official installer log](evidence/installer.txt) includes the script and release digests. The retrieved Linux x86-64 0.4.2 archive matched the official sidecar before installation. Landlock was unavailable. The official script automatically selected its documented checksum-checked tar path after the sandboxed installer exited 70. No sandbox override was set.

[Rules](rules.clvr) adapt the prior nine pagination laws and add a page-size predicate and an overflow-safe capacity check. The kernel proved **12 laws**. Lean was not started. The generated JS module runs in Bun for notification limits, list limits and transactional workspace, asset and backup quotas. The review scan is exercised only in reference comparisons. The suite compares pagination on 1,027 inputs and checks capacity across 343 triples plus JS boundary checks.

The intentionally false control passed checking and failed proving with exit 4. The exact diagnostic was `false: the SAT solver found inputs for which the claim is false or traps`. No counterexample values were emitted. [Transcript](evidence/proof.txt), [positive results](evidence/rules.json), [negative result](evidence/control.json). These proofs cover bounded functions only. They do not cover the compiler, JS adapter, SQLite, authentication, concurrency or service.

## Matched developer measurements

### Persisted SDK workflow

[Harness](bench/workspace/run.py) and [all six samples](evidence/workspace-pairs.jsonl) use the real Rust cloud-client store and Bun workspace client store. A seed process stages 16 plugin selections. A separate process checks generation one and all pending edits before timing tests and HTTP. Three alternating pairs used fresh output directories and populated package caches. Setup measures offline Cargo workspace fetch or Bun fixture install. Dependency scopes differ, so these numbers cannot establish a cold download advantage. Rust debug builds omit debug symbols. The Bun build bundles the fixture, and tests and watch run TypeScript directly. Typechecking is separate.

Medians in milliseconds except memory. The four tests cover restart, account isolation, stale save and the size threshold. A temporary edit changes 16 to 17 for the focused restart test and reverts for the full four. The HTTP edit changes 16 to 15 and waits for a status change from 200 to 400. Bun watch restarts the process. Rust stops, rebuilds and restarts. Neither uses in-process hot reload.

| Measurement | Bun | Rust |
|---|---:|---:|
| Offline package setup | 8.156 | 239.597 |
| Clean build | 12.039 | 17493.785 |
| Unchanged build | 10.516 | 160.460 |
| Seed process | 46.690 | 6.104 |
| Reopen process | 39.612 | 1.758 |
| First four tests | 61.508 | 342.117 |
| Unchanged tests | 68.155 | 164.570 |
| Changed focused test | 51.264 | 315.605 |
| Changed four tests | 70.406 | 297.008 |
| Server to first success | 45.867 | 4.859 |
| HTTP median | 0.994 | 0.518 |
| HTTP p95 | 2.134 | 0.625 |
| Resident KiB | 68304 | 2692 |
| Edit to changed response | 47.209 | 292.324 |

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

**Keep the Bun port local while closing the 299 remaining cases and six partial mappings.** At 70192fd, 162 of 470 reference scenarios have passing Bun mappings. Three reference fixtures remain excluded. The persisted SDK edit median fell from 292 ms to 47 ms, with median RSS rising from 2,692 to 68,304 KiB. Prioritize verified identity and storage boundaries, historical SQLite upgrades, PostgreSQL library and recovery parity, then native clients and protected publication workflows. Recheck exact assertions and repeat paired measurements as shared scope increases. No issue, pull request, merge or deployment was made.
