# RemakeBackend Prebind setup control

See the [server experiment](../backend/README.md) for actual SQLx and catalog changes, build graphs and reload timings. The findings below describe only the earlier CLI control.

**[Warm builds and live reload follow-up](warm/README.md)** — six
matched pairs per workload. Alternating save-to-HTTP medians were
5.716 s local and 5.756 s with the Prebind-enabled CLI. The watcher
rebuilds the same cloud-api graph in both modes. The synthetic native
libSQL fixture showed a 7.8 ms paired median saving on consumer edits
and a 144 ms penalty on implementation edits including repinning.

**Keep setup local.** No removable heavy native dependency emerged from the
Linux build graph at `cfa05cee6e5b82bd93f90935e144b9b9f36123bb`. This is a
development-only control experiment. No runtime service, deployment, or
CI command changes. The ordinary CLI and all-features builds use local TOML
formatting. The experiment requires the explicit feature selection below.

## What costs time

[Successful push run 51582208783](https://github.com/RemakeLive/RemakeBackend/actions/runs/51582208783)
on the base commit, Cargo profile times from the job logs, in seconds:

| Job | Operation | Seconds |
|---|---|---:|
| MSRV 1.100.0 | locked workspace check | 218 |
| MSRV | subsequent all-features cloud-client check | 16.96 |
| test 1.100.1 | Forge all-targets/all-features Clippy | 34.70 |
| test | workspace test compilation | 59.24 |
| test | all-features client test compilation | 3.09 |
| test | ignored-test compilation | 0.29 |
| admin-web | cloud-api build | 53.99 |

Jobs overlap. Test job wall time was about 285 s, including setup and
cleanup. The workspace test step took about 66 s up to the next step.
These are historical measurements, not simulated CI or branch timings.

`cargo tree --workspace --locked -e normal` on Linux showed 550 distinct
package lines after removing repeat markers, including roots. Inverse
trees and source inspection explain the limits:

* aws-lc-sys 0.47 via Rustls, ring and the S3 client handle TLS, keys,
  signed requests or storage. Keep these and auth in process.
* libsql-ffi 0.10 belongs to both persistence and better-auth. SeaORM,
  SQLx and optional Turso hold connections, transactions and application
  data. The relay and snapshot code also require network or filesystem
  access. Stdio DTOs would change these lifetimes and trust boundaries.
* rquickjs-sys 0.14 is under ttl-sign-embedded. Signing stays untouched.
  Archive verification and the portable document URL checks enforce trust
  and credential rules. CLI argument parsing can see database URLs.
* pgrust is already a managed executable with a prebuilt install option.
  CI uses a service image. Ordinary dev builds do not build that submodule.

In an initial local devtools Cargo timing report Rustls took 2.9 s,
sqlx-postgres 1.9 s, ring's build script 1.3 s, clap_builder 1.3 s,
TOML 0.5 s and toml_writer 0.1 s. These tasks overlap. The separable
library operation was formatting the built-in setup template. User TOML
parsing must stay local. The standalone CLI drops toml_writer but adds
prebind-lite and hmac-sha256 (159 to 160 normal nodes). In a full workspace
iroh-relay still enables TOML display. Verify with
`cargo tree --workspace --locked -e normal --no-default-features --features devtools/prebind-setup -i toml_writer`.

## Trust and contract

The [first TikTools trial](https://github.com/RemakeLive/plugins-example-tiktools/blob/experiment/prebind-providers/PREBIND-EXPERIMENT.md)
evaluated the rc.1 catalog per plugin. The [second](https://github.com/RemakeLive/plugins-example-tiktools/blob/experiment/prebind-providers-v2/PREBIND-MIGRATION.md)
owns the providers and keeps host permissions with the caller. Follow the
latter approach for this one zero-input operation. Plugin timings and
model, audio and packaging requirements do not transfer here.

The backend had no Prebind pin. The provider pins the rc.3 source commit
from [Prebind](https://github.com/RemakeLive/prebind) matching the v2
Linux SDK. Run `python3 experiments/setup-provider/verify-sdk.py /path/to/plugins-example-tiktools /path/to/prebind`
with the referenced commits present. This verifies the pinned release
index and 38 crate files in both clones. No SDK archive or CLI binary is
used. The client separately pins d0beb44 for Lite environment exclusions,
absent from rc.3. Both Cargo lockfiles are committed.

The Rust export setup v1 render() returns a string. Lite checks the
protocol 2 contract and uses a unit request, 1 MiB maximum frames and
a two-second transport timeout. No user data, paths or config cross the
wire. The CLI excludes inherited environment names and owns file writes.
The child still runs with the user's OS permissions. Use a trusted,
non-shared executable directory. A hash check does not sandbox a child
or prevent replacement between verification and spawn.

The binary digest is compiled into the consumer. The template's SHA-256
is independently fixed from the original 447 bytes. Any intentional
default change requires reviewing and updating that fixture digest.
Missing pins, failed calls and mismatches fail setup before config or
gitignore writes, with no retry or local fallback. Directory creation
still precedes rendering. Existing configurations skip rendering.

## Reproduce from the repository root

Linux x86-64, Rust 1.100.1. Use a clean trusted checkout. For a local
source build the trust decision is the reviewed source plus lockfile.
For an externally supplied artifact obtain its digest independently.
Never derive the trusted pin from an untrusted download.

```sh
cargo build --locked --manifest-path experiments/setup-provider/Cargo.toml
export REMAKE_SETUP_PROVIDER="$PWD/experiments/setup-provider/target/debug/setup-provider"
export REMAKE_SETUP_SHA256="$(sha256sum "$REMAKE_SETUP_PROVIDER" | cut -d' ' -f1)"
export CARGO_ALIAS_REMAKE="run -q --locked -p devtools --no-default-features --features prebind-setup --"
root=$(mktemp -d)
REMAKE_DEV_ROOT="$root" cargo remake setup --json
sha256sum "$root/devtools.toml"
unset CARGO_ALIAS_REMAKE
cargo test --locked -p devtools -p devtools-core --no-default-features --features devtools/prebind-setup
cargo test --locked -p devtools --no-default-features --features prebind-setup provider_overhead -- --ignored --nocapture
cargo test --locked -p devtools -p devtools-core
```

The ordinary alias remains unchanged. On this branch a devtools build
with defaults disabled must select a setup implementation explicitly.
No provider is distributed. This machine's debug provider hash was
`50ccebc19aa6efb4bc82c61f5e622b14d835c87d5e9d8c2aa115531dfc10e98b`.
Toolchain, source paths and profile can change this value.

## Measurements

Four CPU quota, 16 GiB Linux container. Default development profiles,
no wrapper, cached sources, separate empty target directories for each
cold build and cold test. Each warm run immediately reused its own
directory. Commands used `cargo build` and `cargo test` with
`--timings --offline --locked -p devtools -p devtools-core`, adding
`--no-default-features --features devtools/prebind-setup` only on the
provider side. Wall seconds in A/B/A/B order. Both A runs use the
unchanged base commit. B1 used the same existing tests. B2 includes
two extra failure tests, one with an intentional 500 ms deadline.

| Run | Cold build | Warm build | Cold test compile | Cold test total | Warm test total |
|---|---:|---:|---:|---:|---:|
| A1 | 16.354 | 0.148 | 16.30 | 19.050 | 3.088 |
| B1 | 15.550 | 0.197 | 15.96 | 18.720 | 2.970 |
| A2 | 15.693 | 0.154 | 16.28 | 19.267 | 2.936 |
| B2 | 16.862 | 0.160 | 16.02 | 19.289 | 3.556 |

The prebuilt provider cost another 4.241 s cold and 0.033 s warm to
build separately. The cold consumer difference changed sign. Two pairs
are insufficient evidence of a speedup. The full graph retains the
dependency regardless.

| Debug provider phase | Samples | Median | p95 |
|---|---:|---:|---:|
| Verify executable, spawn, handshake and bind | 25 | 24.30 ms | 39.94 ms |
| Render, IPC and output verification | 1000 | 44.87 µs | 90.97 µs |
| Drop and reap | 25 | 5.09 ms | 5.12 ms |

The real setup path uses one call. Alternating 20 fresh directories per
binary with `remake-dev setup --json` gave medians of 21.81 ms local and
52.41 ms remote, excluding Cargo. Both generated files matched the base
byte for byte. Also tested `cargo remake setup --json` with and without the
alias override and confirmed missing-provider failure in experimental mode.
The doctor correctly reported no local pgrust in these disposable roots.

All 49 existing devtools and devtools-core tests passed in both modes.
The experiment also passed missing/wrong artifact and stalled-child
cleanup tests. The ignored timing test ran separately. No Windows,
release-profile, database-backed, web, full backend or deployment parity
is claimed. Historical CI is only a baseline. None of those workloads
uses this provider.
