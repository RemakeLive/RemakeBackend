# RemakeBackend Bun and Clever experiment

The independent branch starts at master `cfa05cee6e5b82bd93f90935e144b9b9f36123bb`. The tested implementation is [391fa1f](https://github.com/RemakeLive/RemakeBackend/commit/391fa1fa4c2ddce3cd8f6529a9840bc143b9d845). Later evidence and documentation commits do not change the service. There was no merge or deployment.

**Recommendation** Keep the branch experimental. The measured media edit cycle is promising. The current service cannot replace the Rust backend. Only 49 of 470 original cases have complete mapped Bun checks. The prototype uses more resident memory in the matched HTTP experiment.

## What runs

Bun 1.5.0 runs TypeScript with Hono 5.0.5, Better Auth 1.7.32, Zod, semver and bun:sqlite. It starts without Cargo, a Rust backend or a separate database process. See the [run instructions](README.md).

- Browser signup, email and username login, availability, username assignment, session lookup and sign-out use Better Auth. Protected routes use server-side sessions. The adapter rejects Authorization headers, requires a matching Origin on mutations and applies a shared local auth budget. This is a more restrictive local setup with different rate-limit semantics. Native bearer, desktop handoff, provider login, step-up and scoped grants remain unavailable.
- Startup runs Better Auth migrations and the selected SQLite DDL from the original workspace, library, overlay support, notifications, assets, plans and backup repositories. An independent schema fingerprint gates reopen and readiness. The plan check uses max per the API and later PostgreSQL migration, unlike the older SQLite team check. No existing data upgrade, PostgreSQL adapter, remote libSQL adapter or Rust session import has been demonstrated. Single-process writes use SQLite transactions. Shutdown drains HTTP before closing the database.
- Account roles gate plan assignment inside the transaction. The service handles usage, notification listing, marking read and reviewer fan-out. The repository fan-out helper has no automatic wiring to the absent plugin review workflows.
- Workspace sync supports six portable collections, ETags, atomic per-user cursors, epoch barriers and enforcement, bounded history, change feeds, snapshots and tombstones. Validation refuses unsafe integer values and additional reserved object keys. JavaScript number parsing, canonical JSON and Unicode edge cases do not establish byte parity with serde or PostgreSQL JSONB.
- Templates and profiles support draft versions, immutable history, independent review, withdrawal, audit writes, public listing, fork metadata and owner-only provenance. V3 projects document items, batches and query-bound cursors in the no-active-generation state. The plugin generation and overlay pipelines are absent. Asset endpoints implement bounded raster header inspection, digest deduplication, rename, keyset lists, owner reads, reference checks and deletion. Overlay references were seeded directly in a repository fixture.
- Named server snapshots and downloads include workspace, library and raster assets for this isolated database. Legacy sync and media-document sections are empty. Unsupported media documents stop export. Client imports, restore and disaster recovery are unavailable on Bun.
- Security headers, liveness and readiness, desktop login files and optional dashboard static serving work locally. The desktop authentication flow and admin UI were not verified end to end. Capability advertisements omit unsupported areas. Integration provider discovery is empty and the operation endpoint returns 501.
- Other missing areas include v1 legacy sync, account lifecycle and exports, publisher management, signing and key custody, package verification, moderation of plugins, registry promotion, object stores, workers, scanner, relay, remote sessions, WebRTC, webhooks and TLS deployment. Existing Rust sources, SDK, CLI and deployment files remain reference material. Bun never invokes the Rust backend. No interoperability claim is made for existing desktop clients. Do not expose this loopback experiment through a public proxy.

## Evidence and counting

The base matches the merge base of the earlier Clever branch. The earlier target list, excluding its single added test, was cross-checked against a fresh `cargo test --locked --workspace -- --list` and unique source locations. No other experiment additions count. [Features and modules](evidence/features.json), [Cargo listing](evidence/rust-list.txt), [reference results](evidence/rust.txt), [per-case matrix](evidence/parity.json), [route matrix](evidence/routes.json).

| Original case status | Count |
|---|---:|
| Passed in a mapped Bun fixture | 49 |
| Partial assertions or different lifecycle | 10 |
| External fixtures blocked | 3 |
| Unported | 408 |
| Total | 470 |

A passed mapping means the identified reference scenario and assertions ran under Bun, sometimes using SQLite in place of PostgreSQL. It does not certify the original driver or all feature behavior. Paths in the manifest are relative to bun-backend. Assertion numbers refer to the mapped test file. Unmapped cases retain the Rust fixture location and null Bun evidence. No unchanged Rust client or tooling test is counted as a Bun pass.

The [Bun log](evidence/bun.txt) contains 54 passing tests, zero failed. There are 49 complete mappings, a partial username test, a shared process fixture, two Clever comparisons and a public surface check. [Typecheck](evidence/typecheck.txt) and [separate integration run](evidence/integration.txt) passed. The process test exercises migration, two accounts, cross-owner denial, origin and authorization rejection, restart, persistence and failed readiness after a table is removed in a disposable file.

The matrix counts 215 explicit method/path entries including seven optional static mounts, one delegated Better Auth wildcard and no implicit HEAD expansion. Of these, 13 are registered, 51 have limited support, one explicitly returns unsupported and 150 have no implementation. The [71 distinct Hono registrations](evidence/hono.json) include seven concrete routes under the one auth wildcard. Registration does not establish full behavior.

**Rust baseline** Rust 1.101.0 and the locked workspace compiled on the saved Cloud VM. Three widget tests first failed without the compiler. After the repository installer verified its pinned widget release, the normal workspace run passed 342 distinct cases with 128 ignored. A nested subprocess repeated a case. The selected ignored runs added 121 PostgreSQL cases, the SDK parent and its actual child, one PostgreSQL recovery test and one loopback sqld test. This yields 467 distinct successful reference cases. Google live JWKS, the independent staging registry and real ClamAV staging scan were excluded. No production credentials or external test targets were used.

The filtered Rust logs retain target headings, test outcomes and totals. The five sections record the ordinary workspace run, isolated PostgreSQL tests, isolated real SDK contract, serialized recovery drill and sqld smoke. Disposable PostgreSQL ran on loopback with SCRAM. The recovery drill used matching Debian PostgreSQL 17.12 server and client tools. The other PostgreSQL tests used the local embedded PostgreSQL 19 beta package. Loopback sqld used the checksum-checked libSQL server v0.24.32. These fixtures were stopped after testing.

## What Clever established

The [official installer log](evidence/installer.txt) includes the script and release digests. The retrieved Linux x86-64 0.4.2 archive matched the official sidecar before installation. Landlock was unavailable. The official script automatically selected its documented checksum-checked tar path after the sandboxed installer exited 70. No sandbox override was set.

[Rules](rules.clvr) adapt the prior nine pagination laws and add a page-size predicate and an overflow-safe capacity check. The kernel proved **12 laws**. Lean was not started. The generated JS module runs in Bun for notification limits, list limits and transactional workspace, asset and backup quotas. The review scan is exercised only in reference comparisons. The suite compares pagination on 1,027 inputs and checks capacity across 343 triples plus JS boundary checks.

The intentionally false control passed checking and failed proving with exit 4. The exact diagnostic was `false: the SAT solver found inputs for which the claim is false or traps`. No counterexample values were emitted. [Transcript](evidence/proof.txt), [positive results](evidence/rules.json), [negative result](evidence/control.json). These proofs cover bounded functions only. They do not cover the compiler, JS adapter, SQLite, authentication, concurrency or service.

## Matched developer measurements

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

**Continue the Bun port behind local-only configuration.** Preserve the frozen 470-case inventory and require explicit per-case fixture and assertion evidence. Prioritize compatibility of identity, native handoff, migrations and storage isolation before connecting ordinary clients. Add independent database upgrade and recovery fixtures, then port the remaining signed publication and remote workflows with their existing gates. Repeat paired measurements at increasing equal scopes. No production rollout is justified by the current results. No issue or pull request was opened.
