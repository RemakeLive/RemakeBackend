# Native Blood migration status for issue #24

**The native backend cannot replace the Rust service.** The [tested Blood code](https://github.com/RemakeLive/RemakeBackend/tree/dce753d6b3c282fcbb04e17167d6627a57a73d5f/blood) passes 187 of 470 original contracts (39.8%). Another 21 have partial checks and 262 are blocked. All 283 outstanding cases count against parity. The original HTTP route gap remains large. This branch adds executable local SDK and developer workflows. No Rust backend fallback, proxy, application FFI, production configuration change or deployment is involved.

Relative to [f1b095e5](https://github.com/RemakeLive/RemakeBackend/tree/f1b095e5924ad7e744f3afc253f2788c6d4bafac/blood), all 77 previous passes remain. Of 104 previously unported cases, 83 now have equivalent passing checks, 14 have partial checks and seven require authenticated SDK calls. Of 275 previously blocked cases, 19 now pass and one has partial checks. Of 14 earlier partial cases, eight now pass and six remain partial. The [transition table](results/transitions.csv) shows every case, including unchanged verdicts. The zero unported count means all default cases received a disposition. It does not imply complete implementation. The [reference](https://github.com/RemakeLive/RemakeBackend/tree/cfa05cee6e5b82bd93f90935e144b9b9f36123bb) remains unchanged.

## Test evidence

The [reference run](results/reference.log) contains 342 distinct passing tests and 128 ignored cases. One child repeats a case. [Earlier isolated runs](results/extra-rust.log) covered 123 more plus the SDK child. Live JWKS, staging with an independent root, ClamAV with nine staged packages and a separate sqld are excluded. The [86 additional cases](results/other-tests.csv) include feature gates, peer acceptance and external suites. Earlier evidence records 84 passes and two blocked peer cases. None earns native credit. This iteration ran no external integration suite.

[Dev](results/dev.json) and [release](results/release.json) each executed 173 Blood tests with zero failures, refusals, skips or cached results. Of these, 153 match reference contracts, three are partial and 17 are additional checks. These two runs exercise the same cases.

Each profile also passed the eight **unchanged Rust CLI tests** invoked against the Blood executable via [dev_contract.py](dev_contract.py) ([dev](results/dev-cli.log), [release](results/release-cli.log)). This is a test harness. The separate dev test command itself launches Cargo in temporary projects as required by its contract. Another 39 process checks passed per profile. These include 15 [reader checks](results/reader-release.log) with 80 loopback GETs and 24 [state and tool checks](results/store-release.log). Of the 39, 26 match complete cases and 13 exercise a subset. Five further partials refer to related integration checks. The resulting equivalent count is 153 + 8 + 26. [Extra command checks](results/tools-release.log) have no additional parity credit.

| Reference crate | Cases | Equivalent pass | Partial | Blocked | Unported |
|---|---:|---:|---:|---:|---:|
| cloud-api | 258 | 56 | 6 | 196 | 0 |
| cloud-client | 85 | 56 | 9 | 20 | 0 |
| cloud-contracts | 9 | 4 | 4 | 1 | 0 |
| cloud-peer-relay | 1 | 0 | 0 | 1 | 0 |
| cloud-persistence | 47 | 19 | 1 | 27 | 0 |
| cloud-snapshot | 6 | 0 | 0 | 6 | 0 |
| cloud-storage | 7 | 0 | 0 | 7 | 0 |
| cloud-verifier | 8 | 4 | 0 | 4 | 0 |
| devtools | 8 | 8 | 0 | 0 | 0 |
| devtools-core | 41 | 40 | 1 | 0 | 0 |
| default total | 470 | 187 | 21 | 262 | 0 |

[Machine-readable manifest](results/equivalence.jsonl) · [Coverage](results/coverage.csv) · [Feature map](results/features.csv) · [Module map](results/modules.csv) · [Route map](results/routes.csv)

The manifest uses crate, Cargo target and complete test name for default tests. Other suites use source path and case. It pairs whole source blocks with fixture and assertion line numbers and points into both native execution reports. A case counts when the reference passed and native assertions exercise the same observable outcomes on corresponding data. Random IDs, wall-clock values and driver-specific representations can differ. This is a source review with automated source indexing and run verification. It is not a formal equivalence proof. Assertion line indexes use lexical matches and can miss indirect checks in helpers. Blocked and unported reasons are grouped by dependencies in [parity.py](parity.py) and [inventory.py](inventory.py). Blocked means a missing prerequisite in this experiment. It does not mean the compiler rejected every case. The module map marks overlap in 73 of 248 Rust files. No complete crate has been replaced.

## What runs

* [Client state](replica.blood) handles queued edits, frozen original requests, newer edits, uncertain acknowledgements, stale reviews, immutable revision checks, cursor expiry, rebuilds and exact decimal comparisons. [Local persistence](replica_store.blood) uses private files, no-follow reads, advisory locks, optimistic generations and atomic rename. Tests cover concurrent writers, restarts, failed and repeated publication, legacy pending-choice migration, and exact synthetic epochs. Guarded saves use a local coordinator protocol. The disk schema differs from Rust and has a single synthetic workspace. Decisions and epochs are inert input. No authentication or remote dispatch occurs.
* [Anonymous client](reader.blood) and [bounded pages](bounded.blood) use the actual HTTP client against ephemeral loopback listeners. Tests include 64-, 128- and 129-byte release versions via both list and detail, cursor mismatch before dispatch, integer strings above 2^53, redirect rejection, body limits and public document hashes. The body decoder aborts oversized streams, so the fixture accepts early socket closure for these cases. [SQLite expression checks](drafts_tests.blood) also test the UUID normalization expression over three spellings. Neither release publishing nor asset access is needed for those two ordinary cases.
* [Developer tools](developer.blood) read TOML, inspect workspaces, discover test markers, run tests, analyze results and clean reports. [Unix library tests](install_tests.blood) use throwaway scripts and a real filesystem to check version output, directory hashes, failed upgrades, port contention, initialization and child timeout. No trusted managed SQL service is provided. The remaining partial core contract concerns a managed startup and the scope of the Cargo shim. A bounded foreground trial does not supply managed PID reporting. No CLI installation of user-supplied binaries is enabled.
* [Configuration](configuration.blood) is a dry run. The file preview and inline hashes never mount an admin application. [Interchange checks](interchange.blood) validate template, profile and filter shapes without executing actions. All three original portable-document cases remain partial pending full sensitive-content screening. Use disposable synthetic data only.

* [Startup](results/lifecycle.log) applies 64 empty tables and 42 explicit indexes under an isolated version ledger, rejects unknown future versions, rolls back conflicting DDL, persists across restarts and drains on SIGINT or SIGTERM. It never forges Rust migration stamps. Historical upgrades, data repair, PostgreSQL and managed libSQL remain unverified.
* [Public contract](results/documents.json) uses the real Rust and Blood binaries and equivalent populated SQLite fixtures. Seven successful JSON responses matched fully, including pagination and resolution. Three errors matched status and code. Drafts were excluded. The authenticated owner assertion remains partial. Public template compilation and signed release metadata are missing.
* [Journal](results/sync.log) covers revision and epoch preconditions, tombstones, retained feeds, partition exclusion and rollback across process restarts. [Local drafts](results/extended.log) support revision conflicts, history and deletion. The native repository suite also exercises BLOB deduplication, labels, pinned deletion and pruning. Local template and profile writes can derive display fields and a digest from submitted JSON. [Process checks](results/tools-dev.log) read a specific version, verify a sorted fixture digest independently and export a transactionally consistent set of revisions. This covers the original simple template. Encoder compatibility for arbitrary numeric spellings and full safe-content policy remain open. No private HTTP operation exposes these repositories.
* Of 215 declared method or service registrations, two public responses match, 13 serve projections and readiness fails closed on a fresh database. [199 inert samples](results/absent.csv) returned 404. The count includes the wildcard registered by [Better Auth](https://github.com/RemakeLive/better-auth-rs/blob/a2bfb5d/crates/better-auth/src/axum_integration.rs) under its default base. It excludes implicit HEAD and individual plugin dispatch within that wildcard.

## Matched local measurements

[Five alternating pairs](results/document-pairs.csv) compare prebuilt development binaries on Linux x86-64. Each run migrates and seeds an isolated database before timing. The start clock precedes process launch. First page includes liveness polling and one populated template query. Warm timing repeats the seven successful operations ten times with a new loopback connection per request, Python client overhead, JSON decoding and body equality checks. All ten outcomes were compared within every pair.

| Median elapsed milliseconds | Rust dev | Blood dev |
|---|---:|---:|
| Launch to liveness | 17.343 | 30.091 |
| Launch to first validated page | 19.069 | 30.964 |
| 70 warm requests | 52.905 | 20.974 |

Blood did less middleware work. These timings apply only to this synthetic workload. Readiness for a production service was never reached. The [older build measurements](https://github.com/RemakeLive/RemakeBackend/blob/2961e0f/blood/VIABILITY.md) belong to an earlier program. No fresh matched cold-build, edit cycle or installation timing is claimed.

## Reproducible limitations

[Native run](results/native.log) used Blood 0.0.22, Clang 19.1.7 and nine verified packages. The [build instructions](README.md) include the checked release digest and commands. Only native Linux x86-64 ran here.

* [Borrowed row writes](results/ownership-before.log) were fixed by owning copied strings. [Random service wiring](results/service-before.log) required declaring the service and supplying its layer at entry. Both now compile.
* [Nine-query reproduction](sql_repro.py) and [raw SQL results](results/sql-probe.json) compare the identical two-row schema against SQLite 3.53.1 and Blood 0.0.22. Scalar binding, constant json_each with or without a parameter, correlated scalar SQL and a constant subquery work. A correlated EXISTS over json_each(s.tags) fails with sql.Error.Usage for both a literal match and a parameterized instr expression. SQLite returns 1 for both. JOIN json_each(s.tags) with a parameter returns 1 on both, as does json_extract at the first index. Neither is a universal substitution because joins can duplicate rows and one index misses later tags. [Registry search](mirror.blood) filters decoded categories before truncation. The probe isolates a supported-query gap, without attributing it to all SQLite implementations.
* The [initial timeout test](results/trial-before.log) returned std.sys.IoError. Blood's [process implementation](https://github.com/anomalyco/blood/blob/v0.0.22/std/sys/process/spawn.blood) raises IoKind.TimedOut on the normal expired path. Handling that specific error gave a [passing isolated rerun](results/trial-after.log) and both full profiles passed. This was a recoverable integration error.
* [A concurrent run](results/overlap.log) occupied the fixed port. All process checks and measurements passed serially. Run them one at a time in disposable directories.
* [Blood's own warnings](https://github.com/anomalyco/blood/blob/v0.0.22/README.md) preclude assuming audited cryptography and TLS. No audited native integration for the original Better Auth, signing, authenticated peer lifecycle or remote database stack was established. The widget validator stops at compilerUnavailable without the pinned compiler protocol. Arbitrary documents, portable secret screening, storage, scanners, production-compatible account partitions, full administration and operational tools are incomplete. No bypass or successful placeholder is exposed.

The seven newly identified blockers all use Session or native_session. They cover legacy pull counts, a push conflict followed by feed refresh, redirection before bearer forwarding, mutation status handling, private document versions and deletion, conditional workspace CRUD and write-barrier responses. Their original transport and identity assertions cannot be satisfied by a local state-machine replay. The [manifest](results/equivalence.jsonl) retains the original IDs and assertion ranges. No external or protected service was exercised for them.

The implementation demonstrates ordinary local computation, storage and HTTP behavior. The outstanding work includes ordinary engineering as well as trust dependencies. No hard language limit was demonstrated for all remaining functionality.
