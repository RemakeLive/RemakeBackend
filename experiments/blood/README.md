# Blood catalog experiment

Base [master cfa05ce](https://github.com/RemakeLive/RemakeBackend/commit/cfa05cee6e5b82bd93f90935e144b9b9f36123bb), checked against remote HEAD before branching. No other experiment in the ancestry of this change. Keep Rust as the default. The branch replaces three computations in four places in the real cloud-api process. It does not port a server, an entire crate or any security controls.

**Decision.** Keep this opt-in. The hybrid did not shorten the development loop. It beat the original comparator on larger batches, but Rust with cached keys was faster at every tested size. A separate Rust optimization would be worth evaluating. No default-path optimization has been applied here.

### End-to-end results

Seconds, lower is better. Five paired medians except the single empty-target observation. The percentage compares the two medians. See [all 62 observations](results/times.csv). Pair wins count strict Blood wins. Variability and ordering matter with this sample size.

| Phase | Rust | Hybrid | Change | Hybrid wins |
|---|---:|---:|---:|---:|
| Empty target, offline | 163.526 | 165.374 | +1.1% | 0/1 |
| Cold cloud-api package | 29.175 | 31.784 | +8.9% | 2/5 |
| Unchanged build | 0.307 | 0.319 | +3.8% | 2/5 |
| Edit through HTTP liveness | 3.774 | 4.070 | +7.9% | 1/5 |
| Launch through HTTP liveness | 0.0241 | 0.0239 | −0.7% | 3/5 |
| Eight focused tests | 0.899 | 0.933 | +3.8% | 2/5 |
| Four PostgreSQL catalog tests | 2.207 | 2.305 | +4.4% | 2/5 |

### Isolated computation

Median microseconds per optimized sort including input clone. [Raw nanoseconds](results/optimized.csv) cover six balanced rounds per size. Every case produced the same rows.

| Versions | Original Rust comparator | Rust cached keys | Blood including adapter |
|---:|---:|---:|---:|
| 6 | 0.420 | 0.198 | 7.419 |
| 128 | 42.739 | 5.403 | 13.444 |
| 1,024 | 614.185 | 69.102 | 177.431 |

At 128 rows the original comparator reparses each pair. Parsing once benefits both languages. The Blood path was about 3.2× faster than the original comparator and 2.5× slower than cached Rust. With only six rows the hybrid took nearly 18× as long as the original. The [debug test probe](results/calls.csv) measured 459.280 µs vs 61.316 µs at 128 rows and 37 ns per empty checked call. A no-op does not capture buffer allocation, copying, parsing, sorting or applying the permutation. Different optimization profiles also make the debug comparison a poor estimate of production impact.

## Run

Use Linux x86-64 glibc, Rust 1.100.0, Clang and the [official tagged installer](https://github.com/anomalyco/blood/blob/v0.0.22/tools/install/install.sh). These are the steps used with the release archive and tagged source downloaded separately. The installer also supports downloading by version.

```sh
# From a directory containing the release archive, checksums and extracted source
sha256sum -c --ignore-missing SHA256SUMS.txt
sh blood-0.0.22/tools/install/install.sh --version 0.0.22 --root "$PWD/install" \
  --archive "$PWD/blood-0.0.22-linux-x86_64.tar.gz" --checksums "$PWD/SHA256SUMS.txt"
export PATH="$PWD/install/bin:$PATH"
blood --version
```

From the backend root, with the normal local development environment and a disposable database configured as in the [backend README](../../README.md), run the following.

```sh
(cd crates/cloud-api/blood && blood pkg fetch && blood check && blood test)
export REMAKE_BLOOD_CATALOG=1
cargo run --locked -p cloud-api -- migrate
cargo run --locked -p cloud-api
# In a separate shell with the same opt-in, for the standard workspace suite
bash scripts/install-widget-toolchain.sh "$PWD/target/tiktools-toolchain"
export REMAKE_TOOLCHAIN_BIN="$PWD/target/tiktools-toolchain"
cargo test --workspace --locked
# With the dev binary already built, this launches a separate loopback SQLite fixture
python3 experiments/blood/measure.py
```

Unset REMAKE_BLOOD_CATALOG and rebuild to return to Rust. This is a compile-time switch. Default builds and Cargo's all-features combination require no Blood installation. An explicit opt-in fails on an unsupported host/target, a missing compiler or a failed build. The build script watches the switch, compiler override, package, lock and implementation. Clean the cloud-api package if replacing an installed compiler in place. Blood's --frozen checks an already accepted source head and rejected fresh edits in testing. Normal builds use the committed package.lock and support edits. The dev profile uses --dev and the release profile requests --release. Only the dev backend was run.

## What changed

| Path | Blood work | Rust retained |
|---|---|---|
| cloud_v2.rs, /api/v2/catalog/plugins and detail | Descending version permutation, one parse per key, invalid last, original order for ties, total order including builds | SQL page, JSON projection, latest eligibility and flags |
| catalog_v3.rs, /api/v3/catalog/items, detail and resolution | Same ordering for plugin presentation | Installability and stable/other representative choice, metadata, targets and advisories |
| catalog_pages.rs, /api/v2/catalog/plugin-summaries | Best stable version in one pass, including malformed-input error after a valid candidate | Eligibility filter, 10,000-row cap, error mapping, shard paths and cursors |
| catalog_v3.rs, document descriptions | English string first, otherwise least UTF-8 key among strings, including blank strings | JSON typing, whitespace trimming, character limit, serialization |

[Blood code](../../crates/cloud-api/blood/order.blood) has 97 physical lines including comments, ABI validation and a timing export. [Rust adapter](../../crates/cloud-api/src/blood_catalog.rs) has 165 lines before tests plus the 45-line build script. The original tree has 105,186 Rust lines including tests (248 files). New Blood LOC divided by backend LOC would misstate coverage. The pure operations above are the only replacements. Upstream [Blood SemVer](https://github.com/anomalyco/blood/tree/v0.0.22/pkg/semver) supplies the parser and comparison. The package lock pins commit 0d07ddcf89721ce27cff19f8a346029fc0f28937 and a content hash. Rust semver remains necessary elsewhere.

A synchronous native call takes concatenated UTF-8 and exclusive u64 end offsets. It returns an index, status or permutation. There is no interpreter, subprocess per request, shared object loader, Rust object layout dependency or database handle across the boundary. Copying, runtime entry/leave, trap checking, allocation, permutation checking and rearrangement cost time. The adapter checks traps immediately and validates returned indices before use. ABI failures log and recompute in Rust, and panic in tests to expose accidental fallback. Malformed version errors are domain results. A valid-looking but wrong answer cannot be detected by index validation alone. The adapter adds unsafe Rust and a pre-alpha runtime to the process. This is an experiment.

## Toolchain evidence

Fresh Debian 13.7 (trixie), kernel 6.18.64 x86_64, AMD EPYC 9V45, cgroup 4 CPUs / 16 GiB. Rust 1.100.0 (0ef1bc386), cargo 1.100.0 (3acc79c0c), Debian Clang/LLVM 19.1.7 (3+b1), GCC 14.2.0-19. [Latest release checked](https://github.com/anomalyco/blood/releases/tag/v0.0.22) reported blood 0.0.22 (#22a8a91f, store vintage #97d9c993). The linux-x86_64 tarball SHA-256 was f2189452575967f00d754e8a9c67dc6a915f9d8e8110b65514dcf52547e20b7b, matching the GitHub asset digest and SHA256SUMS.txt. These checks establish consistency with the published release, not independent provenance. Installation and tool downloads are outside the matched timers.

Before integration, compiled the [probe](abi) and ran native C assertions for a nonempty slice, empty slice and a trapped null/nonzero slice. Cross-compiled the same static library for linux-arm64 and verified AArch64 objects with readelf. No ARM execution or ARM backend link. Release host archives also cover Linux arm64, macOS arm64 and Windows x86-64. [Target support](https://github.com/anomalyco/blood/blob/v0.0.22/docs/guide/ffi.md) varies by artifact, including WebAssembly and Apple targets. No runtime claims for these or musl.

```sh
cd experiments/blood/abi
out=$(mktemp -d)
blood build demo --emit staticlib --emit-header "$out/probe.h" -o "$out/libdemo.a"
cc -I"$out" probe.c "$out/libdemo.a" -lpthread -ldl -lm -o "$out/smoke"
"$out/smoke"
blood build demo --emit staticlib --target linux-arm64 -o "$out/arm.a"
readelf -h "$out/arm.a" | grep Machine | sort -u
```

## Dependency and workflow inventory

Cargo metadata shows ten members. The [normal cloud-api graph](results/dependencies.txt) contains 460 distinct package/version/source entries including the root after deduplication. Generated with cargo tree -p cloud-api --locked --offline --edges normal --charset ascii. Counts below are direct normal manifest declarations.

| Member | Count | Local normal dependencies |
|---|---:|---|
| cloud-api | 46 | cloud-contracts, cloud-persistence, cloud-snapshot, cloud-storage, cloud-verifier |
| cloud-persistence | 21 | cloud-contracts |
| cloud-snapshot | 8 | cloud-verifier |
| cloud-client | 24 | cloud-contracts |
| devtools | 7 | devtools-core |
| cloud-contracts | 4 | none |
| cloud-storage | 10 | none |
| cloud-verifier | 5 | none |
| cloud-peer-relay | 10 | none |
| devtools-core | 10 | none |

cloud-api also uses cloud-client and cloud-peer-relay in tests. Pinned Git dependencies include Better Auth, the TikTools SDK, registry/package/runtime, widget contract, signer and live discovery, plus the crypto-glue patch. The server, workers (run-workers), migration commands, developer CLI (cargo remake db up and cargo remake test --integration), client and relay remain Rust. The documented build/test paths use Cargo. CI also uses pinned Forge 0.2.3 on Rust 1.100.1 and PostgreSQL-compatible pgrust. These measurements use Cargo's standard Rust backend and PostgreSQL 18, not Forge or pgrust. No production Docker build, external staging, frontend, deployment or previous experiment comparison.

## Feasibility beyond the catalog

[Blood HTTP](https://github.com/anomalyco/blood/tree/v0.0.22/pkg/http) has HTTP/1.1, routing, chunks, SSE, WebSockets and opt-in HTTP/2 streaming with explicit flow control. The Rust application combines Axum, Hyper, Tower, Tokio, streaming object bodies, relay sockets, deadlines and graceful shutdown. There is no automatic mapping from handler extractors, middleware, Rust futures, cancellation or Body backpressure to Blood service layers. A second listener would need parity for headers, limits, origin checks, error envelopes and disconnect behavior. It would also change the trust boundary. The [project warning](https://github.com/anomalyco/blood/blob/v0.0.22/README.md) explicitly calls out ownership gaps and unaudited cryptography/TLS. Even its WebSocket handshake uses that stack. Keep the existing network and security implementations.

[SQL](https://github.com/anomalyco/blood/tree/v0.0.22/pkg/sql) supports typed rows, SQLite and PostgreSQL. [pg](https://github.com/anomalyco/blood/tree/v0.0.22/pkg/pg) includes transaction/savepoint helpers, but its SCRAM and optional TLS use the unaudited implementation. Neither a wire client nor an in-memory SQLite test proves compatibility with SQLx/SeaORM, Better Auth's adapters, libSQL remote mode, migration history, isolation, locks, conflict handling or atomic publication. The existing repository methods own their transactions. No Rust async trait objects, connection handles, secrets, TLS, signing, authorization or trust decisions were transferred. A full rewrite would require these independent integrations and parity tests. The current evidence supports only a small native compute boundary.

## Correctness evidence

The [test inventory](results/tests.csv) lists every Rust harness test by name. Counted the outer suite once (the client lock-contention test launches itself). Initial master build took 3m04s including resolution and downloads. The first test run also waited on the build lock and stopped on three overlay failures reporting compilerUnavailable. Installing the exact widget compiler via the repository script passed its checksum, and the original master binary then passed 131/131 default API tests with 124 ignored.

| Execution | Passed | Failed | Ignored or excluded |
|---|---:|---:|---|
| Branch default, cargo test --workspace --locked --no-fail-fast | 342 | 0 | 128 ignored |
| Same with Blood enabled | 345 | 0 | 129 ignored, including new timing probe |
| Original master API PostgreSQL group | 120 | 0 | 4 external/separate API cases excluded |
| Blood API PostgreSQL group | 120 | 0 | Same 4 plus timing probe excluded |
| Blood PostgreSQL startup tests | 2 | 0 | default startup test already covered |
| SDK epoch contract, master and Blood | 1 each | 0 | ran separately via actual SDK test executable |
| Blood package tests | 3 | 0 | none |

Used a disposable loopback postgres:18-bookworm container (PostgreSQL 18.7, matching pg_dump/pg_restore) and temporary SQLite files. No live accounts. The additional workspace run used the CI ignore filters plus --skip measure_catalog. Its remote sqld test returns success without CLOUD_TEST_SQLD_URL and is **not** counted as verified. The SDK parent actually invokes real_backend_epoch_contract with synthetic users. Google live JWKS, staging registry and real ClamAV are unverified. The timing probe ran separately. Existing tests were retained. No branch/line coverage percentage is inferred from pass counts.

In the new tests, compare 400 ordered version pairs, permutations up to 1,024 rows, numeric overflows, malformed strings, duplicate keys, build metadata, blank and non-string translations, and eight concurrent caller threads. Cargo fmt passed. nm showed catalog_order, catalog_latest and catalog_locale in the opt-in binary. The documented cargo run entry point migrated and started on loopback. A six-version synthetic catalog produced the [same parsed JSON](results/catalog.json) as the original binary on /api/v2/catalog/plugins, /api/v2/catalog/plugin-summaries and /api/v3/catalog/items?kind=plugin. The prerelease sorts first, while 1.10.0 remains the latest stable version.

## Measurement protocol

[measure.py](measure.py) archives the master SHA and the experimental commit (implementation 94489f3) to temporary directories. Each has a separate target and source tree. Run the harness from the branch root with absolute paths to the two previously compiled API test executables. Obtain each path from the Running unittests src/main.rs line of cargo test --workspace --locked (or Cargo JSON compiler-artifact output), keeping a separate copy before changing configurations. Use only a disposable, isolated test PostgreSQL URL and install the widget compiler first. Populate Cargo's source cache for offline builds first.

```sh
python3 -u experiments/blood/measure.py "$MASTER_TEST" "$BLOOD_TEST" > times.csv
"$BLOOD_TEST" --ignored --nocapture measure_catalog
bash experiments/blood/optimized.sh
```

Variant order reverses each pair. The single empty-target pair builds all normal dependencies offline. It is descriptive only. A separate upstream Blood source probe overlapped the first few seconds of Rust's empty-target build and was paused for the rest of the comparison. Five further pairs each use cargo clean -p cloud-api in the temporary copy, cargo build --locked --offline -p cloud-api, then an unchanged repeat. This is a cold API package with warm dependencies and warm Blood compiler store. OS file caches remain enabled. Both builds use the repository dev profile. Compiler installation, database migration and fixture population are excluded.

Each test phase runs the precompiled harness including process startup, without compilation. The eight-test group covers catalog_v3 and catalog_pages unit tests and the SQLite publication pipeline. The four PostgreSQL tests cover live revocations and SemVer, verified v3 presentation, punctuation pagination and document cursors. Each launch uses a fresh local port and an isolated SQLite database. The edit changes preferred locale from en to fr in the implementation language, rebuilds and launches. Time ends at HTTP 200 from /health/live with 5 ms polling. This is liveness, not dependency readiness. The three JSON comparisons follow each launch outside the timer. They exercise plugin versions, not the edited locale. Source restoration is outside the timer. No load-generator throughput or production latency is inferred.

The test-profile timing probe sorts 128 rows 500 times per sample and measures 10,000 calls to a no-op export including thread entry, trap check and leave. No-op time excludes marshaling. The separate [optimized harness](optimized.rs) builds the unchanged Rust adapter as a small release test crate with the locked SemVer/JSON versions and a Blood --release archive. It rotates and reverses the three case orders across six rounds, checks the result against Rust and includes row cloning, copying and FFI. Rust cached uses sort_by_cached_key with Reverse so both it and Blood parse only once per row. This separates the algorithmic change from the cross-language implementation. It is not a production-profile backend build.

## Upstream library smoke tests

Five additional upstream tests passed natively, separate from the application totals. I used unmodified package directories copied from the v0.0.22 source tag into a smaller workspace with members pkg/schedule, pkg/tls, pkg/tls/io, pkg/http, pkg/verify, pkg/sql, pkg/sql/sqlite, pkg/pg and pkg/bsqlite. The checks exercise fragmented HTTP request bodies with pipelining, SSE frame output, in-memory SQLite CRUD/row decoding, SQL failure/rollback and a simulated PostgreSQL connection with savepoints. They do not exercise a Blood listener against the backend, or Blood against a real PostgreSQL server.

```sh
blood test --engine native -k 'explicit chunked streaming body' -k 'an event frame writes' \
  -k 'Memory CRUD' -k 'tx, tx_write, and tx_with' -k 'scoped tx, tx_with options'
# ok listed=0 picked=5 executed=5 passed=5 failed=0 skipped=0 refused=0
```
