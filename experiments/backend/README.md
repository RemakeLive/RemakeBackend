# Prebind in the Rust server

This branch moves SQLx migration expansion out of the server build and optionally
uses a second provider for version ordering in two live catalog handlers.
**Keep both opt-in.** The SQLx change removes duplicate host compilation.
The catalog change removes no crate and pays IPC per eligible page.
Neither change moves authentication, signing, storage or database execution.

## Observed build graph

Baseline [0abd3f0](https://github.com/RemakeLive/RemakeBackend/commit/0abd3f02a3ebd7b1c28213b05b035841d21a4ba9)
has the earlier [CLI control and CI evidence](../setup-provider/README.md).
The server still had its original dependency graph. Measurements here are in
the same Linux x86-64 VM with a four-CPU quota, Rust 1.100.1, default dev and
test profiles, cached downloads, offline locked Cargo, no Forge or compiler
cache. The [individual build units](units.csv) include build scripts, host
variants, features and frontend/codegen where available. Task durations
overlap. The [package edges](graph.csv) collapse target variants by name and
version and compare the final server modes, excluding dev dependencies.

| Server dev build or independent artifact | Cargo units | Wall s | User + system s | Final server cc s |
|---|---:|---:|---:|---:|
| Original, empty target | 653 | 132.167 | 373.567 | 0.794 |
| Migration provider already built, empty consumer target | 593 | 126.230 | 350.636 | 0.973 |
| SQLx provider alone | 144 | 8.570 | 30.677 | |
| Catalog provider alone | 50 | 5.201 | 14.216 | |

One full cold comparison, separate target directories, same linker timing
wrapper. The second row measures the SQLx change with catalog IPC off. It
includes the local catalog refactor. The observed 5.937 s (4.5%) difference
is a single observation, **not a forecast**. Building the SQLx provider first
costs 134.800 s sequentially, 2.633 s more than baseline. No combined cold
speedup is inferred. The provider binaries were 2,642,688 and 1,917,536 bytes.
Final local and combined builds each resolve 487 normal/build packages, with
1,775 and 1,751 distinct dependency edges. The two SQLx macro packages leave
the consumer and prebind-lite and hmac-sha256 enter. Reduced feature and host
duplication explains why unit counts change more than package counts.

| Library or target | Original dev unit seconds | Disposition and concrete constraint |
|---|---:|---|
| cloud-persistence | 37.30 | Retain. 35.09 s frontend. Queries borrow transaction handles and enforce account isolation, repeatable reads and rollback. Moving a query would need a remote session or independent connection with different failure and commit semantics. |
| cloud-api | 23.24 | Split out build-time migration codegen and runtime catalog sorting only. Request handling, authorization, error mapping, readiness and DB ownership stay in the server. |
| aws-sdk-s3, aws-smithy-http-client | 19.53, 4.62 | Retain. cloud-storage owns credentials, presigned URLs and streaming up to 128 MiB. Offload would convey bearer capabilities or change streaming and cancellation. |
| aws-lc-sys, rustls | 19.01 native, 3.31 + 2.73 + 1.94 | Retain TLS and certificate handling. One redundant host rustls unit disappears with the SQLx macro stack. No crypto implementation changed. |
| better-auth | 9.20 | Retain. Session and password handling share the database layer. |
| rquickjs-sys | 8.23 native | Retain. The path is ttl-sign-embedded → rquickjs. It belongs to signing. |
| sea-orm, sea-orm-macros | 6.66, 2.51 | Retain. Entity derives need rustc tokens and type context. Runtime joins and transactions share application state. |
| libsql, libsql-ffi, bindgen | 6.45, 4.33 native, 2.87 | Retain. Both better-auth and cloud-persistence own live DB handles. Moving one path leaves the other and the native build. |
| tokio, SQLx Postgres, MySQL, core | 3.91 + 3.20, 3.64 + 3.49, 1.71 + 1.50, 1.86 + 1.81 | **Remove one duplicate compilation of each** with the migration provider. Runtime drivers, pools, migration execution and errors remain local. |
| sqlx-macros-core, sqlx-macros | 0.96, 0.62 | **Replace the consumer macro expansion** with the pinned upstream expander in a separate project, with migrate only. |
| zlib-rs, zip | 2.44, 1.17 | Retain. Both HTTP compression and package archives need flate2. Package checks enforce archive and signature limits. A separate decompressor would duplicate trust checks and leave the other path compiled. |
| serde_json, semver | 0.80 + 0.69, 0.14 + 0.11 | **Move grouped version ordering** for v2 and v3. Retain local serialization, selection and fallback. Other packages directly require both libraries. |
| iroh, iroh-relay | 7.99, 3.24 in tests | Peer networking in the workspace test lane, outside the ordinary server build. Preserve connection state and the actual integration tests. |
| pgrust | absent | Existing managed executable with a prebuilt option. No server Cargo unit to remove. |

The workspace baseline compiled 822 units including two cloud-persistence
units (36.30 and 29.75 s) and two cloud-api units (31.99 and 21.79 s).
[Historical CI](https://github.com/RemakeLive/RemakeBackend/actions/runs/51582208783)
reported 218 s workspace MSRV check, 34.70 s Forge Clippy, 59.24 s workspace
test compilation and 53.99 s admin-web server build in separate lanes.
These data do not measure branch CI. CI and release commands are unchanged.

## Contracts and failure behavior

* The build script runs a **trusted executable that generates Rust**. It
  binds cloud_migrations v1, no inputs, one string output. Cargo runs it from
  crates/cloud-api. SQLx 0.9.1 reads the fixed migrations directory and uses
  its own expansion API. The provider must move in lockstep with SQLx.
  No connection or database URL is required. The script tracks edits to
  migrations, build.rs, an existing sqlx.toml, the executable and pin.
  If introducing sqlx.toml for the first time, touch build.rs too.
  A missing executable, bad pin or failed expansion fails the build.
  The all-zero digest test failed with PermissionDenied. Only build-script
  invalidation spawns it. Ordinary handler edits reuse the generated file.
  Eight test call sites share the same migrator. A new test compares every
  embedded SQL statement, checksum, flag and description to SQLx resolution.
* catalog_order v1 takes JSON arrays of public version labels inside a
  bounded string. It returns per-group indices. The caller checks counts,
  range and uniqueness. The pinned implementation is trusted for sort
  correctness, with stable descending SemVer and invalid labels last.
  Only local code decides visibility, approval, revocation, installation and
  record selection. No IDs, URLs, secrets, database rows or raw requests are
  sent. At most two blocking jobs, 100 groups, 10,000 labels, 512 KiB raw
  and 768 KiB serialized. A page without a group of two needs no process.
  Overload, unavailable IPC, bad pins and malformed permutations fall back
  to local sorting. Both existing registry catalog tests also passed with
  the wrong executable supplied. The remote unit test requires actual IPC
  when configured so fallback cannot mask a broken binding.
* Both clients remove inherited environment keys, check an absolute path and
  SHA-256, bind the contract and use the SDK's bounded pipes and child reaper.
  I/O deadlines are 10 s for codegen and 2 s for catalog. These are trusted
  same-user tools, **not a sandbox**. Keep executable directories protected
  against replacement. No new permissions, external registry or service.
  The runtime pin is compiled into the consumer. Updating it requires a
  consumer rebuild. The catalog process is fresh per eligible page. The
  migration process is fresh per expansion. Neither sits in the watcher.

## Warm results

Local and combined modes on the same edited branch, six pairs each, alternating
AB/BA after a discarded warmup. Times below are milliseconds. The paired
column is the median of combined minus local within a pair. The median of
the differences need not equal the difference between the medians.

| Operation | Local | Combined | Paired | Combined faster |
|---|---:|---:|---:|---:|
| No-change server build | 293.00 | 282.97 | −7.03 | 5/6 |
| Watcher save through HTTP 200 | 6,193.22 | 5,984.56 | −169.16 | 5/6 |
| Watcher debounce | 502.17 | 503.11 | +1.58 | 2/6 |
| Watcher Cargo stage | 5,485.71 | 5,250.04 | −210.15 | 4/6 |
| cc within that stage | 712.85 | 747.95 | −1.60 | 3/6 |
| Restart to new log marker | 206.73 | 200.10 | −12.88 | 4/6 |
| Edit + filtered workspace test | 6,307.32 | 5,856.70 | −418.38 | 5/6 |

* [No-change](warm.jsonl) used cargo build -p cloud-api with JSON artifact
  reporting. Cargo reported **all** 602 local and 545 combined artifacts
  fresh in every measured run. These records exclude build-script runs.
  Keeping separate writable target directories per mode reuses native and
  security-critical libraries without sending data out of process. Preserve
  the lockfile, target, compiler, profile, flags and paths for reuse. A
  target directory is trusted executable content. No remote cache was used.
* [Reload](reload.jsonl) exercised cargo remake dev --no-db with disposable
  loopback PostgreSQL. Each timed edit changed the listening log string in
  crates/cloud-api/src/main.rs. The harness started a watcher for each trial,
  waited for initial health, saved, observed the new marker and required
  /health/live HTTP 200. Initial launch and any cache repair before the edit
  are excluded. This is Rust rebuild and process restart, with no Bun/Hono
  reload. No request to /health/live needs catalog sorting. The server uses
  prebuilt providers and neither should spawn during these edits.
  One pair was particularly slow (9.33 vs 7.37 s). The paired median
  advantage is about 2.7% of the local median with substantial run-to-run
  variation. This does **not** demonstrate a large warm speedup.
* [Consumer edit and test](edit-test.jsonl) changed the same string then
  ran the workspace test command filtered to embedded_migrations_match_sqlx_resolver
  with both variants already compiled in the test cache. The separately
  reported full suites are unfiltered for normal tests.
* [Provider-only edits](rebuild.jsonl) changed a black-box revision marker
  inside each provider, rebuilt offline and copied into a temporary
  content-addressed directory with SHA-256 checked before and after copying.
  Six medians for compile / stage / combined were 177.80 / 9.70 / 187.40 ms
  (SQLx) and 130.37 / 7.12 / 137.64 ms (catalog). These totals exclude
  downstream repinning and relinking. Neither provider is hot swapped.

### Process cost

[Ten trials each](ipc.csv), after warmup, dev binaries and a dev-mode
prebind-lite client. Each trial starts a new process, verifies its pin,
binds, calls once, repeats 20 times on that process and drops it. Numbers
are median ms, including SDK transport. Reuse is the median of trial means.

| Work | Verify + spawn + bind | First call | Reused call | Drop |
|---|---:|---:|---:|---:|
| Actual migration tree, 36,723-byte output | 39.907 | 4.954 | 4.857 | 5.112 |
| One group of 512 labels 1.0.0 through 1.0.511 | 28.429 | 0.372 | 0.298 | 5.093 |

The catalog adapter deliberately avoids a persistent server child. Even
before caller-side grouping and validation, one fresh job costs around
34 ms here. The reused figure is a microbenchmark, not actual endpoint
latency. There is no demonstrated compile or latency benefit to enabling
catalog offload. The SQLx generator is the useful build-graph experiment.

## Verification

[Commands and prerequisites](reproduce.md) · [Recalculate medians](summary.py)

| Checkout and selection | Normal tests passed | CI database lane passed | Separate real SDK epoch |
|---|---:|---:|---:|
| Original server | 343 | 123 | — |
| Final local defaults | 344 | 123 | 1 |
| Final combined providers | 346 | 123 | 1 |

These were Cargo workspace tests with the existing pinned widget toolchain,
test-only fast fixture hashing and disposable PostgreSQL 17.12 on loopback.
The database lane used the CI exclusions. The epoch fixture was then run
separately in both final modes, supplying the matching real_backend_epoch
test executable to the PostgreSQL server harness. No existing test or
assertion was removed. All fourteen edit-test invocations including warmups
reported only cloud-api compiling. The desktop-login Node suite passed 5/5.

The original clean normal test run took 160.651 s including 152 s compilation.
Combined then local normal test runs took 126.049 and 54.416 s with a
partially shared test cache, so these are **not paired speed comparisons**.
The database runs took 29.289, 37.068 and 28.417 s respectively. Some
overlapped compilation. Switching between direct Cargo and the CLI caused
additional one-off recompilation starting at ring. The watcher and edit-test
trials warm their actual command first. Live Google JWKS, staging packages,
real ClamAV, managed pgrust, deployment and other platforms were not tested.

The real CLI also passed `cargo remake test --unit` twice, 344 local and
346 combined, with 128 skipped in each. Each command used the repository
alias with its outer target directory isolated. The all-features cloud-client
suite passed 86 tests. The independently locked providers and IPC bench
passed all-targets Clippy with warnings denied. The migration-only build
emits a Cargo manifest warning about the unused normal prebind-lite
dependency. Cargo activates the optional dependency in both build and normal
sections. Only codegen uses it in that mode. The combined path uses both.

For provenance the measured local binaries hashed to
`c18d837e696afa4f11beb5878ad908d1b52cfbf7744f85b35d37a548f3c4f75a`
(migration) and
`3b2e041a7dfba5a95f534838c87cbeaef97f3bba059e6bbc45d8da2310700ed3`
(catalog). These are build observations, not cross-platform release pins.

Workspace formatting and all-targets, all-features Clippy with
`-D warnings` passed. Cargo separately warned about unused optional
prebind-lite dependencies in cloud-api and devtools in the all-features
selection, where local expansion and setup take precedence.
