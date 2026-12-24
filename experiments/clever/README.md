# Clever pagination experiment

Base revision `cfa05cee6e5b82bd93f90935e144b9b9f36123bb` matched remote master at checkout.
This branch keeps Rust as the default. With `clever-pagination`, the notification list
uses Clever to default or clamp its page size, and the PostgreSQL review queue uses
Clever to size the bounded scan before deduplication. The scan caps at 500 starting
at 63 documents. It multiplies only values below that threshold, so checked word
arithmetic cannot overflow. Negative Rust inputs normalize to zero, which has the
same lower bound in both rules. The separate presence bit preserves absent vs zero.

## Run locally

Use Rust 1.100, a C compiler, Node 24, and the
[official Clever quickstart](https://github.com/cleverlang/cleverlang/blob/main/docs/book/01-quickstart.md).
Install Clever 0.4.2 and put its shims on PATH. From the repository root run

```sh
export REMAKE_TOOLCHAIN_BIN="$PWD/target/tiktools-toolchain"
bash scripts/install-widget-toolchain.sh "$REMAKE_TOOLCHAIN_BIN"
bash experiments/clever/verify.sh
cargo build --workspace --locked --features clever-pagination
cargo test --workspace --locked --features clever-pagination --no-fail-fast
cargo test --workspace --locked --no-fail-fast
python3 experiments/clever/benchmark.py
```

For the HTTP flow set CLOUD_TEST_DATABASE_URL to a **disposable** loopback
PostgreSQL database named cloud_test with CREATEDB and run

```sh
cargo test --workspace --locked --features clever-pagination -- overlay_review_flow_publishes_scripted_overlay_over_http --ignored
```

This exercises GET /api/v1/me/notifications and GET /api/v3/moderation/overlays
through the existing API fixture. The normal CLI wrapper does not pass the feature
flag to its nested Cargo invocations. Use the explicit commands above.

## What the checks establish

* [Exact tool output](proof-output.txt) includes the installed build identifier,
  a valid stock conservation law and a false control omitting its precondition.
  Both type-check. A false proof must fail with exit 4. The kernel proved all
  nine pagination laws. Lean was unnecessary. The official installer verified
  SHA-256 and used its documented tar fallback because Landlock was unavailable.
* The feature builds C with `--require-noabort` and generates Rust declarations
  from the same file. The small unsafe boundary passes only scalar values.
  The Rust test compares both rules with the original expressions at 131,079
  signed values, including both extremes and multiplication overflow thresholds,
  plus the absent case. The laws cover the Clever words. They do not verify the
  compiler, FFI, database or HTTP behavior.
* Node exercised JavaScript and direct Wasm at 1,027 unsigned inputs each.
  The JS host uses the BigInt API. These exports do not implement a web server.

## Compatibility and decision

The 10-crate workspace runs Rust, Axum and Tokio. PostgreSQL uses SeaORM and
SQLx, local persistence uses libSQL, and Turso is optional. The dependency graph
includes native SQLite, AWS-LC, QuickJS, pinned plugin and signer crates, and a
separately pinned widget compiler. These still require their original toolchains
and contracts. Clever C interoperability worked for scalar calls. No equivalent
implementation of async routes, migrations, transactions, plugin execution,
storage or peer transport was demonstrated. No production build or deployment
configuration was changed. The experiment directory is outside the production
Docker copy set and is only needed for the opt-in build.

The root npm manifest is Railway infrastructure. The admin and desktop pages
use Vue, TypeScript and Vite. Desktop uses Bun for its frozen build, and the API
embeds the result. No application manifest declares Hono. The dashboard and
consent page remain unchanged. No browser end-to-end or deployed parity claim
follows from building these bundles.

Retain the existing backend. Consider further pure, bounded rules only where the
invariants justify the additional compiler and generated foreign interface.

## Validation on this VM

Linux x86-64, four CPU quota, 16 GiB memory, Rust 1.100.0, Clever 0.4.2,
Node 24.22.3, Bun 1.5.0, PostgreSQL 17.12 and libSQL server 0.24.32.
The [test inventory](test-inventory.tsv) matches target and test names rather
than summing nested harness summaries. It measures test execution, not line coverage.

| Distinct tests | Original | Clever enabled |
| --- | ---: | ---: |
| Default suite | 342 | 343 |
| PostgreSQL including startup and serialized recovery | 122 | 122 |
| SDK parent and child, live Google refresh, loopback sqld | 4 | 4 |
| Passed | 468 | 469 |
| Staging only, not run | 2 | 2 |

The first original run failed three overlay tests with compilerUnavailable.
Installing the checksum-pinned widget binary and setting REMAKE_TOOLCHAIN_BIN
fixed all three. The CLI wrapper initially lacked that setting and managed
pgrust credentials. Database results above use the documented direct Cargo
path with local PostgreSQL clones, not the managed pgrust wrapper.
For the ignored tests we ran the PostgreSQL group, ran the recovery drill
separately with one thread, supplied the workspace real_backend_epoch test
executable via CLOUD_V2_APP_SDK_TEST_BIN to its parent as in CI, and ran the
live Google and disposable loopback CLOUD_TEST_SQLD_URL cases explicitly.
The SDK child runs inside its parent and consumes the fixture over stdin.
The overlay HTTP case also passed separately in both configurations and is
counted only once.

The two staging tests require an independently pinned registry, ClamAV and
nine staging packages. Feature-gated native peer acceptance needs a separate
application checkout and was outside this default inventory. Optional Turso,
release builds, cross-platform builds and deployed behavior remain unverified.
Both web builds passed, including Bun frozen installation and typecheck in a
clean copy that reproduced the embedded files. All 64 admin Vitest tests passed.

## Timing method

The initial workspace debug build took 700.836 s including downloads, with
other setup tasks sharing the VM. Enabling Clever after the baseline took
168.373 s with dependencies cached. These starts have different cache states
and cannot establish a speedup. An unchanged build took 1.051 s on the original
and 1.909 s with Clever. The first and repeat Clever workspace tests took
220.997 s and 20.917 s. The 121-test PostgreSQL group took 91.032 s on the
original and 94.641 s with Clever. These single observations include Cargo
startup and are not throughput measurements.

For matched timings, benchmark.py creates independent Cargo projects containing
the actual host module and build script. It alternates order across three trials,
uses cached source packages offline, and times wall-clock milliseconds.
Clean means an empty target directory, including compilation of the optional
cc build dependency. Warm repeats the unchanged command. Edit changes the
Rust multiplier expression or the equivalent Clever cutoff, then reruns the
command. Each test sample includes building and running the same Rust comparison
test. Check is the compiler feedback loop, not a measure of coding productivity.
These results describe two rules only. OS caches are not flushed.

Median milliseconds from the [raw samples](timings.jsonl)

| Command | Implementation | Clean | Warm | After edit |
| --- | --- | ---: | ---: | ---: |
| build | Rust | 255.03 | 33.34 | 83.37 |
| build | Clever + Rust | 2816.24 | 33.93 | 297.53 |
| check | Rust | 223.5 | 28.69 | 69.99 |
| check | Clever + Rust | 2765.32 | 22.0 | 287.59 |
| test | Rust | 410.73 | 39.62 | 292.91 |
| test | Clever + Rust | 2697.27 | 51.48 | 428.03 |

The opt-in build adds work for clean and edited builds. The unchanged build
difference was below 1 ms in these medians. There is no evidence here for a
full rewrite to speed up development.

After switching back to default Rust the 343 distinct default tests passed.
With the pinned widget compiler in place, `cargo remake test --all` reported
344 passes because it also counts one nested cloud-client harness result.
Its integration stage reported NotRun without managed pgrust credentials,
and the wrapper labels E2E unsupported. See the direct runs above.
