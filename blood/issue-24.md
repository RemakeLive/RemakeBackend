# Native Blood migration status for issue #24

**Full replacement remains incomplete.** The [tested implementation](https://github.com/RemakeLive/RemakeBackend/tree/ac30a90e4c13200e6ecf872b7afa7197a57a28ed/blood) passed 77 of 470 original test contracts under the equivalence criteria below. Another 14 have incomplete counterparts, 275 depend on unavailable integrations or protected workflows, and 104 remain unported. All 393 outstanding cases count against parity. No Rust fallback, proxy, FFI application, deployment or production configuration change is involved.

The branch continues [2961e0f](https://github.com/RemakeLive/RemakeBackend/commit/2961e0f) against [the unchanged reference](https://github.com/RemakeLive/RemakeBackend/tree/cfa05cee6e5b82bd93f90935e144b9b9f36123bb). The earlier 41 adaptations used a different counting rule. They cannot be subtracted from 77 to calculate progress.

## Test evidence

The [reference run](https://github.com/RemakeLive/RemakeBackend/blob/88e5504cf26979fa25b23cbd83b542f82855f2cf/blood/results/reference.log) contains 342 distinct passing tests and 128 ignored cases. One child repeats a case. [Earlier isolated runs](https://github.com/RemakeLive/RemakeBackend/blob/88e5504cf26979fa25b23cbd83b542f82855f2cf/blood/results/extra-rust.log) covered 123 more plus the SDK child. Live JWKS, staging with an independent root, ClamAV with nine staged packages and a separate sqld are excluded. The [86 additional cases](https://github.com/RemakeLive/RemakeBackend/blob/88e5504cf26979fa25b23cbd83b542f82855f2cf/blood/results/other-tests.csv) include feature gates, peer acceptance and external suites. Earlier evidence records 84 passes and two blocked peer cases. None earns native credit. This iteration ran no external integration suite.

[Dev](https://github.com/RemakeLive/RemakeBackend/blob/88e5504cf26979fa25b23cbd83b542f82855f2cf/blood/results/dev.json) and [release](https://github.com/RemakeLive/RemakeBackend/blob/88e5504cf26979fa25b23cbd83b542f82855f2cf/blood/results/release.json) each executed 103 Blood tests with zero failures, refusals, skips or cached results. These runs exercise the same cases twice. Only 86 have names corresponding to original cases. Nine of those are partial. Seventeen are additional native checks. Five other partial cases have process or related checks.

| Reference crate | Cases | Equivalent pass | Partial | Blocked | Unported |
|---|---:|---:|---:|---:|---:|
| cloud-api | 258 | 42 | 5 | 199 | 12 |
| cloud-client | 85 | 11 | 5 | 30 | 39 |
| cloud-contracts | 9 | 4 | 1 | 1 | 3 |
| cloud-peer-relay | 1 | 0 | 0 | 1 | 0 |
| cloud-persistence | 47 | 16 | 3 | 27 | 1 |
| cloud-snapshot | 6 | 0 | 0 | 6 | 0 |
| cloud-storage | 7 | 0 | 0 | 7 | 0 |
| cloud-verifier | 8 | 4 | 0 | 4 | 0 |
| devtools | 8 | 0 | 0 | 0 | 8 |
| devtools-core | 41 | 0 | 0 | 0 | 41 |
| **Total** | **470** | **77** | **14** | **275** | **104** |

[Machine-readable manifest](https://github.com/RemakeLive/RemakeBackend/blob/88e5504cf26979fa25b23cbd83b542f82855f2cf/blood/results/equivalence.jsonl) · [Coverage](https://github.com/RemakeLive/RemakeBackend/blob/88e5504cf26979fa25b23cbd83b542f82855f2cf/blood/results/coverage.csv) · [Feature map](https://github.com/RemakeLive/RemakeBackend/blob/88e5504cf26979fa25b23cbd83b542f82855f2cf/blood/results/features.csv) · [Module map](https://github.com/RemakeLive/RemakeBackend/blob/88e5504cf26979fa25b23cbd83b542f82855f2cf/blood/results/modules.csv) · [Route map](https://github.com/RemakeLive/RemakeBackend/blob/88e5504cf26979fa25b23cbd83b542f82855f2cf/blood/results/routes.csv)

The manifest uses crate, Cargo target and complete test name for default tests. Other suites use source path and case. It pairs whole source blocks with fixture and assertion line numbers and points into both native execution reports. A case counts when the reference passed and native assertions exercise the same observable outcomes on corresponding data. Random IDs, wall-clock values and driver-specific representations can differ. This is a source review with automated source indexing and run verification. It is not a formal equivalence proof. Assertion line indexes use lexical matches and can miss indirect checks in helpers. Blocked and unported reasons are grouped by dependencies in [parity.py](https://github.com/RemakeLive/RemakeBackend/blob/88e5504cf26979fa25b23cbd83b542f82855f2cf/blood/parity.py) and [inventory.py](https://github.com/RemakeLive/RemakeBackend/blob/88e5504cf26979fa25b23cbd83b542f82855f2cf/blood/inventory.py). Blocked means a missing prerequisite in this experiment. It does not mean the compiler rejected every case. The module map marks overlap in 42 of 248 Rust files. No complete crate has been replaced.

## What runs

* [Startup](https://github.com/RemakeLive/RemakeBackend/blob/88e5504cf26979fa25b23cbd83b542f82855f2cf/blood/results/lifecycle.log) applies 64 empty tables and 42 explicit indexes under an isolated version ledger, rejects unknown future versions, rolls back conflicting DDL, persists across restarts and drains on SIGINT or SIGTERM. It never forges Rust migration stamps. Historical upgrades, data repair, PostgreSQL and managed libSQL remain unverified.
* [Public contract](https://github.com/RemakeLive/RemakeBackend/blob/88e5504cf26979fa25b23cbd83b542f82855f2cf/blood/results/documents.json) uses the real Rust and Blood binaries and equivalent populated SQLite fixtures. Seven successful JSON responses matched fully, including pagination and resolution. Three errors matched status and code. Drafts were excluded. The authenticated owner assertion remains partial. Public template compilation and signed release metadata are missing.
* [Journal](https://github.com/RemakeLive/RemakeBackend/blob/88e5504cf26979fa25b23cbd83b542f82855f2cf/blood/results/sync.log) covers revision and epoch preconditions, tombstones, retained feeds, partition exclusion and rollback across process restarts. [Local drafts](https://github.com/RemakeLive/RemakeBackend/blob/88e5504cf26979fa25b23cbd83b542f82855f2cf/blood/results/extended.log) support revision conflicts, history and deletion. The native repository suite also exercises BLOB deduplication, labels, pinned deletion and pruning. No private HTTP operation exposes these repositories.
* Of 215 declared method or service registrations, two public responses match, 13 serve projections and readiness fails closed on a fresh database. [199 inert samples](https://github.com/RemakeLive/RemakeBackend/blob/88e5504cf26979fa25b23cbd83b542f82855f2cf/blood/results/absent.csv) returned 404. The count includes the wildcard registered by [Better Auth](https://github.com/RemakeLive/better-auth-rs/blob/a2bfb5d/crates/better-auth/src/axum_integration.rs) under its default base. It excludes implicit HEAD and individual plugin dispatch within that wildcard.

## Matched local measurements

[Five alternating pairs](https://github.com/RemakeLive/RemakeBackend/blob/88e5504cf26979fa25b23cbd83b542f82855f2cf/blood/results/document-pairs.csv) compare prebuilt development binaries on Linux x86-64. Each run migrates and seeds an isolated database before timing. The start clock precedes process launch. First page includes liveness polling and one populated template query. Warm timing repeats the seven successful operations ten times with a new loopback connection per request, Python client overhead, JSON decoding and body equality checks. All ten outcomes were compared within every pair.

| Median elapsed milliseconds | Rust dev | Blood dev |
|---|---:|---:|
| Launch to liveness | 26.583 | 27.473 |
| Launch to first validated page | 28.489 | 28.488 |
| 70 warm requests | 52.716 | 30.185 |

Blood did less middleware work. These timings apply only to this synthetic workload. Readiness for a production service was never reached. The [older build measurements](https://github.com/RemakeLive/RemakeBackend/blob/2961e0f/blood/VIABILITY.md) belong to an earlier program. No fresh matched cold-build, edit cycle or installation timing is claimed.

## Reproducible limitations

[Native run](https://github.com/RemakeLive/RemakeBackend/blob/88e5504cf26979fa25b23cbd83b542f82855f2cf/blood/results/native.log) used Blood 0.0.22, Clang 19.1.7 and eight verified packages. The [build instructions](https://github.com/RemakeLive/RemakeBackend/blob/88e5504cf26979fa25b23cbd83b542f82855f2cf/blood/README.md) include the checked release digest and commands. Only native Linux x86-64 ran here.

* [Borrowed row writes](https://github.com/RemakeLive/RemakeBackend/blob/88e5504cf26979fa25b23cbd83b542f82855f2cf/blood/results/ownership-before.log) were fixed by owning copied strings. [Random service wiring](https://github.com/RemakeLive/RemakeBackend/blob/88e5504cf26979fa25b23cbd83b542f82855f2cf/blood/results/service-before.log) required declaring the service and supplying its layer at entry. Both now compile.
* Adding the correlated predicate `OR EXISTS (SELECT 1 FROM json_each(r.categories) c WHERE instr(c.value,lower($q))>0)` to the registry search produced [sql.Error tag 1](https://github.com/RemakeLive/RemakeBackend/blob/88e5504cf26979fa25b23cbd83b542f82855f2cf/blood/results/sql-before.log) in three cases. Removing that predicate allowed all three to run. [The implementation](https://github.com/RemakeLive/RemakeBackend/blob/88e5504cf26979fa25b23cbd83b542f82855f2cf/blood/mirror.blood) now reads categories and filters in Blood before truncation. This trades extra reads for compatibility. The exact upstream cause is unconfirmed.
* [A concurrent run](https://github.com/RemakeLive/RemakeBackend/blob/88e5504cf26979fa25b23cbd83b542f82855f2cf/blood/results/overlap.log) occupied the fixed port. All process checks and measurements passed serially. Run them one at a time in disposable directories.
* [Blood's own warnings](https://github.com/anomalyco/blood/blob/v0.0.22/README.md) preclude assuming audited cryptography and TLS. No audited native integration for the original Better Auth, signing, authenticated peer lifecycle or remote database stack was established. The widget validator stops at compilerUnavailable without the pinned compiler protocol. Arbitrary documents, portable secret screening, storage, scanners, durable SDK state, full administration and operational tools are incomplete. No bypass or successful placeholder is exposed.

The implementation demonstrates ordinary local computation, storage and HTTP behavior. The outstanding work includes ordinary engineering as well as trust dependencies. No hard language limit was demonstrated for all remaining functionality.
