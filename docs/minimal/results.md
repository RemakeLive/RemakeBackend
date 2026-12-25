# Historical evidence at c6f7d89

See [the durable update](durable.md) for the current build, routes and timings.

Run `python3 docs/minimal/check.py` from the repository root to audit the captured logs. All paths below are in [evidence](evidence). Source baseline cfa05ce on the saved Linux VM, Rust 1.101.0, five available CPUs. No real account data or external test targets.

## Distinct original cases

| Lane | Passed | Evidence |
|---|---:|---|
| Default | 342 | default.log, one workspace lock case repeats in a subprocess |
| PostgreSQL | 121 | postgres.log, 119 API and two startup cases including real server readiness |
| Recovery | 1 | recovery.log, populated schema upgrade and pg_dump/pg_restore |
| SDK | 2 | sdk.log and epoch.log, cloud-api parent and local cloud-client child, no separate app build |
| Loopback sqld | 1 | sqld.log |
| External | 0 of 3 | live Google JWKS, real ClamAV staging packages, staging official registry excluded |
| Total | **467 of 470** | original.tsv reconciled to list.log by target and name |

Two extra native-peer-acceptance cases behind a feature require the app lab and were excluded from the 470. No credit for skipped tests. The SDK parent checks a child launched with a cleared environment. An additional run captured the exact child success line through a pass-through wrapper. No fixture inputs were logged.

The initial workspace build used `cargo test --locked --workspace --no-run`. Three overlay tests first failed with compilerUnavailable. scripts/install-widget-toolchain.sh verified the pinned tools-v0.1.3 digest before the rerun with REMAKE_TOOLCHAIN_BIN. The successful workspace commands were `cargo test --locked --offline --workspace -- --list` and `cargo test --locked --offline --workspace --no-fail-fast`. For postgres, recovery and SDK, append `-- --ignored --exact --test-threads=3` and the exact cloud-api names from each lane. Use only disposable loopback CLOUD_TEST_DATABASE_URL with the isolated clone default and CLOUD_V2_APP_SDK_TEST_BIN pointing to the built real_backend_epoch test. PostgreSQL and clients were Debian 17.12 with SCRAM, matching archive utilities and private data. sqld used the exact ignored cloud-persistence test with CLOUD_TEST_SQLD_URL on loopback, libSQL 0.24.32 executable SHA-256 0863c3fbe68ac9714bca2cec1330def7a0ba5e4a29f199bf60ef46fa0c95b895. Both servers were stopped.

## Route and process observations

[trace.py](trace.py) temporarily recorded Axum MatchedPath, method and status in a test-only build of the original API. It restored the original file. The 252 overlapping API unit/integration cases in route.log produced observed.tsv. **168 of 215** registered method/path pairs matched a response and **159** returned at least one 2xx. Better Auth's wildcard counts once. Redirects, upgrades and negative auth tests can be meaningful without 2xx. Routes outside this middleware or separate process are not credited. These are lower bounds on exercise, with no claim of branch or assertion coverage.

The new core has four explicit operations, all four exercised successfully and without credentials in entry.log. GET providers returned 404. [entry.trace](evidence/entry.trace) covers the compiled service and verify invocations from the tests, including empty starts. The only connect calls were from the Python runner to 127.0.0.1. No service process spawned children. Reproduce from minimal with `strace -f -qq -e trace=execve,execveat,clone,clone3,fork,vfork,socket,connect,bind,listen,accept4 -o entry.trace python3 tests/entry.py`. This describes the measured run only.

The new inventory has one Rust validation case in core.log, four named Python process cases in entry.log and one opt-in SDK case in host.log. None substitutes for an original ID. See [the runbook](../../minimal/README.md) for scope, safety and commands.

## Feedback and maintenance

[iterations.py](iterations.py) creates temporary integration tests in both workspaces and removes them. Both validate light, dark and system themes and reject pink in their native document shapes. Each edit appends a comment to that test. One warm-up then five alternating pairs per command, offline, locked, same VM. Wall time includes Cargo startup. Raw output and individual samples in iterations.log.

| Warm median | Original cloud-contracts | New minimal-cloud |
|---|---:|---:|
| cargo check --test paired_preferences | 216.319 ms | 72.474 ms |
| cargo test --test paired_preferences | 295.751 ms | 132.438 ms |

This measures one shared developer task. Workspace resolution, linking and cache noise affect it. It does not predict a clean build, service latency, or full-contract parity.

The .graph files contain distinct package/version lines from `cargo tree --locked --offline -e normal,build --prefix none --format '{p}'` with repeat markers removed. cloud-api has 487 including ttl-sign-core, ttl-sign-headless, ttl-sign-embedded and ttl-live-discovery. cloud-contracts alone has 42. The core has 57, with no TikTools, signer or provider packages. The optional host has 93. Graphs overlap and should not be added. The core has eight direct dependencies and 399 Rust source lines including its unit test across three files. The bridge adds 81 lines across two files plus a fixture and tests. Original cloud-api/src contains 85 Rust files, main.rs alone 2,052 lines. Smaller scope accounts for most of the difference. Maintaining independent locks adds update work and the bridge depends on Git access to the app repository.
